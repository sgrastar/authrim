/**
 * An administrator's update of an existing user's profile (CanonicalRuntimeUserWriter
 * `updateExistingUser`; spec S6 PR 3 §2.1–2.2). It writes only the submitted fields, never the
 * lifecycle, under one audited operation (`user.updated`) in units whose safety rests on
 * compare-and-set in the databases, never on clocks:
 *
 * - U0 (Core): the lease `metadata_json.profile_update_lease = { operation_id, until_ms }`, written
 *   by a compare-and-set on the exact `metadata_json` text read. `until_ms` only says when another
 *   operation may take the lease over. A taker of an expired lease first advances the PII record's
 *   version (bumpAccountPiiRecordVersion) before it reads anything else, so the old owner's PII
 *   write either committed before (and is read) or can never commit.
 * - Read under ownership: the PII record (values and version) and the Core row. Every comparison
 *   is made on this read, never on one from before U0.
 * - U1 (Core, one batch): the submitted verification flags with their contacts, a phone whose
 *   value changes made unverified, `updated_at`, the `account.updated` event and the audit marker,
 *   all gated on the lease-bearing text (a superseded owner's batch can no longer match it).
 * - U2 (PII): ONE compare-and-set at the version read under the lease (mutateAccountPiiRecordAt).
 * - Copies (optional, the caller's step): the schema-managed copies of the profile values (and the
 *   tenant's own custom fields sent with them), written after U2 and before U3, while this
 *   operation owns the lease: their Core write gated on the lease-bearing text, their PII write ONE
 *   compare-and-set at the version U2 left (so U2's own compare-and-set at the version read under
 *   the lease is never disturbed, and U3 reads the record they leave). Never before the intent.
 * - U3 (Core, one batch): the references recomputed from the PII record read just before it (the
 *   subject's profile document, `pii_field_keys_json`, the phone contact), and the lease removed;
 *   gated on the lease-bearing text. It runs whenever U0 applied, except when U2's result is
 *   unknown: the lease is then left to expire, so the next owner takes it over and fences first.
 *
 * A Core compare-and-set that misses re-reads the row and continues only while its own lease is in
 * the new text (a lifecycle transition or a sign-in keeps the key and changes the text), else
 * stops. No lock, no SELECT ... FOR UPDATE, no SERIALIZABLE, no trigger; the metadata is read and
 * written by parsing it here, never with JSON SQL functions.
 *
 * Known limit: whole-record syncs (CanonicalRuntimeUserWriter `syncFromRuntimeUser`: SCIM, CSV
 * import, sign-in and self-service flows, PII-only erasure) are not serialised with this update;
 * they neither take nor read the lease (their metadata writes only keep its key). If one overlaps
 * an admin update of the same account within the same moments, the references (subject document,
 * reference keys, phone contact) or the phone verification can be left out of step with the PII
 * record at rest, as two overlapping syncs already could before this update existed; the next
 * admin update's references unit recomputes them. Closing it needs the sync's reference
 * publication to merge by compare-and-set and a phone generation every phone writer maintains
 * (follow-up).
 */
import type { DatabaseAdapter, PreparedStatement } from '../../db/adapter';
import { SUBJECT_UPDATED_AT_FORWARD_SQL } from '../../services/identity-assurance';
import { parseAccountMetadata } from '../../services/account-lifecycle/decide';
import {
  beginAccountLifecycleAudit,
  type AccountLifecycleAudit,
  type AccountLifecycleAuditRun,
} from '../../services/account-lifecycle/audit';
import {
  isLifecycleCasMiss,
  type CoreLifecycleCommitGate,
} from '../../services/account-lifecycle/core-store';
import {
  bumpAccountPiiRecordVersion,
  extractSensitiveFieldFromPiiRecord,
  mutateAccountPiiRecordAt,
  readAccountPiiRecord,
  type AccountPiiRecordRow,
} from '../pii/account-pii-record';
import { CanonicalAccountRemovedError } from './account-removed-error';
import {
  buildCoreAccountWebhookOutboxInsert,
  gateAccountWebhookOutboxInsert,
  isRemovedLifecycleState,
  isStoredProfileAttributeRef,
  PROFILE_UPDATE_LEASE_KEY,
  type StoredProfileAttributeRef,
} from './canonical-identity';
import { encodeCanonicalSensitiveValueRef } from './canonical-runtime-user-projection';

/** How long a lease holds before another operation may take it over. */
export const PROFILE_UPDATE_LEASE_MS = 120_000;
/** Compare-and-set misses a unit re-reads and retries over (each a concurrent Core write). */
const CAS_ATTEMPTS = 5;

/** The profile fields kept as references in the subject's profile document, by catalog entry. */
export const PROFILE_FIELD_TO_CATALOG_ID = {
  name: 'field.canonical.name',
  given_name: 'field.canonical.given_name',
  family_name: 'field.canonical.family_name',
  middle_name: 'field.canonical.middle_name',
  nickname: 'field.canonical.nickname',
  preferred_username: 'field.canonical.preferred_username',
  profile: 'field.canonical.profile',
  picture: 'field.canonical.picture',
  website: 'field.canonical.website',
  gender: 'field.canonical.gender',
  birthdate: 'field.canonical.birthdate',
  zoneinfo: 'field.canonical.zoneinfo',
  locale: 'field.canonical.locale',
} as const;

type CatalogProfileField = keyof typeof PROFILE_FIELD_TO_CATALOG_ID;
const CATALOG_FIELDS = Object.keys(PROFILE_FIELD_TO_CATALOG_ID) as CatalogProfileField[];

/** A field this update writes: a catalog profile field or the phone number (never the email). */
export type ExistingUserUpdateField = CatalogProfileField | 'phone_number';

export function isExistingUserUpdateField(value: string): value is ExistingUserUpdateField {
  return value === 'phone_number' || Object.hasOwn(PROFILE_FIELD_TO_CATALOG_ID, value);
}

export interface ExistingUserProfileChanges {
  emailVerified?: boolean;
  phoneNumberVerified?: boolean;
  /** Only the submitted fields; null removes one. */
  fields?: Partial<Record<ExistingUserUpdateField, string | null>>;
}

export type ExistingUserUpdateCorePhase = 'applied' | 'not_applied' | 'unknown';
export type ExistingUserUpdatePiiPhase =
  | 'not_needed'
  | 'applied'
  | 'partially_applied'
  | 'failed'
  | 'unknown'
  | 'not_attempted';

/**
 * The references unit (U3: references recomputed from the PII record, lease released):
 * `confirmed` when it committed, `unconfirmed` when it was attempted and not proven,
 * `not_attempted` when it was not run (no lease to release, or the lease is kept on purpose).
 */
export type ExistingUserUpdateReferencesPhase = 'confirmed' | 'unconfirmed' | 'not_attempted';

/**
 * The caller's copy step: `applied`, `failed` (known not to be wholly written), `unknown` (it
 * threw: not known), `not_attempted` (the update stopped before it), `not_needed` (no step).
 */
export type ExistingUserUpdateCopiesPhase =
  | 'not_needed'
  | 'applied'
  | 'failed'
  | 'unknown'
  | 'not_attempted';

export interface ExistingUserUpdatePhases {
  core: ExistingUserUpdateCorePhase;
  pii: ExistingUserUpdatePiiPhase;
  references: ExistingUserUpdateReferencesPhase;
  copies: ExistingUserUpdateCopiesPhase;
}

/** What the copy step is given: the update's fence. */
export interface ExistingUserUpdateCopyFence {
  /** Whether an `identity_accounts.metadata_json` text, as read, carries this operation's lease. */
  ownsLease: (metadataJson: string | null) => boolean;
  /** The PII record version its ONE PII compare-and-set must find (0: no record). */
  piiVersion: number;
  /**
   * The phone this update changed and asked to verify (U3 verifies it while the record holds
   * it at the version this update's writes leave); null when it verifies none. A copy of the
   * phone's verification flag is the final one: verified when the record at `piiVersion` holds
   * this phone. If U3 then does not verify it, the update reports the copies as failed.
   */
  verifyPhone: { phone: string | null } | null;
}

/**
 * A write the update runs under its lease after U2 (see the module comment). Resolves `applied`
 * (with whether it wrote the PII record: it then advanced its version by one) or `failed` (known
 * not to be wholly written); throws when that is not known.
 */
export type ExistingUserUpdateCopyStep = (fence: ExistingUserUpdateCopyFence) => Promise<
  | {
      status: 'applied';
      piiWritten: boolean;
      /** It copied the phone as verified on `fence.verifyPhone` (U3 must then verify it). */
      phoneVerifiedCopied?: boolean;
    }
  | { status: 'failed' }
>;

/** Why an update stopped without its Core unit. */
export type ExistingUserUpdateStop =
  | { reason: 'update_in_progress'; retryAfterSeconds: number }
  | { reason: 'account_removed' }
  /** Another operation took the lease over (this one ran past its lease). */
  | { reason: 'lease_lost' }
  /** The Core unit did not commit and never will (its marker's ID is fenced). */
  | { reason: 'core_not_committed' };

export type ExistingUserUpdateResult =
  /** Another operation holds the lease: nothing was written, no audit record either. */
  | { status: 'in_progress'; retryAfterSeconds: number }
  | {
      status: 'ran';
      operationId: string;
      phases: ExistingUserUpdatePhases;
      /** The submitted PII field names whose stored value differed (read under the lease). */
      piiFieldsChanged: ExistingUserUpdateField[];
      stopped?: ExistingUserUpdateStop;
      /**
       * Records the outcome (success only when Core applied, PII applied or was not needed and
       * the references unit was confirmed),
       * with `extra` added (field names and states only, never values). Never throws; false when
       * it was not recorded, always when Core is unknown (reconciliation settles that intent).
       */
      recordOutcome(extra?: Record<string, unknown>): Promise<boolean>;
    };

/** What this request's PII write produced for the phone (the record version and value). */
interface WrittenPhone {
  version: number;
  phone: string | null;
}

interface AccountRow {
  id: string;
  user_id: string;
  lifecycle_state: string;
  metadata_json: string | null;
  primary_subject_id: string | null;
  phone_number_verified: number | string | boolean | null;
  pii_field_keys_json: string | null;
  registration_state: string | null;
}

interface Lease {
  operationId: string;
  untilMs: number;
}

/** The lease in the metadata: none, a well-formed one, or something else (taken over as expired). */
function readLease(metadata: Record<string, unknown>): Lease | 'malformed' | null {
  if (!Object.hasOwn(metadata, PROFILE_UPDATE_LEASE_KEY)) return null;
  const value = metadata[PROFILE_UPDATE_LEASE_KEY];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'malformed';
  const { operation_id: operationId, until_ms: untilMs } = value as Record<string, unknown>;
  if (typeof operationId !== 'string' || !operationId) return 'malformed';
  if (typeof untilMs !== 'number' || !Number.isSafeInteger(untilMs)) return 'malformed';
  return { operationId, untilMs };
}

function heldByAnother(lease: Lease | 'malformed' | null, operationId: string, nowMs: number) {
  return lease !== null && lease !== 'malformed' && lease.operationId !== operationId
    ? lease.untilMs > nowMs
      ? { retryAfterSeconds: Math.max(1, Math.ceil((lease.untilMs - nowMs) / 1000)) }
      : null
    : null;
}

function ownsLease(account: AccountRow | null, operationId: string): boolean {
  if (!account || isRemovedLifecycleState(account.lifecycle_state)) return false;
  const lease = readLease(parseAccountMetadata(account.metadata_json));
  return lease !== null && lease !== 'malformed' && lease.operationId === operationId;
}

async function readAccount(
  core: DatabaseAdapter,
  tenantId: string,
  userId: string
): Promise<AccountRow | null> {
  const row = await core.queryOne<AccountRow>(
    `SELECT id, user_id, lifecycle_state, metadata_json, primary_subject_id,
            phone_number_verified, pii_field_keys_json, registration_state
       FROM identity_accounts WHERE tenant_id = ? AND user_id = ? LIMIT 1`,
    [tenantId, userId],
    { consistencyClass: 'primary_required' }
  );
  return row ? { ...row, metadata_json: row.metadata_json ?? null } : null;
}

/**
 * Whether another admin update holds the account's profile update lease now (a read: the lease is
 * taken by compare-and-set in updateExistingUserProfile). For callers with writes of their own
 * before the update, so a request that would be refused is refused before them.
 */
export async function readProfileUpdateLeaseConflict(
  core: DatabaseAdapter,
  input: { tenantId: string; userId: string; now?: number }
): Promise<{ retryAfterSeconds: number } | null> {
  const account = await readAccount(core, input.tenantId, input.userId);
  if (!account || isRemovedLifecycleState(account.lifecycle_state)) return null;
  return heldByAnother(
    readLease(parseAccountMetadata(account.metadata_json)),
    '',
    input.now ?? Date.now()
  );
}

/** The account row's compare-and-set predicate on a text carrying this operation's lease. */
function leaseGate(
  account: AccountRow,
  tenantId: string,
  leaseText: string
): CoreLifecycleCommitGate {
  return {
    table: 'identity_accounts',
    where: `id = ? AND tenant_id = ? AND metadata_json = ?
             AND lifecycle_state NOT IN ('deleting', 'deleted')`,
    params: [account.id, tenantId, leaseText],
  };
}

type AcquireResult =
  | { kind: 'acquired'; tookOver: boolean }
  | { kind: 'held'; retryAfterSeconds: number }
  | { kind: 'removed' };

/** U0: the lease, by compare-and-set on the text read (re-read on a miss). */
async function acquireLease(
  core: DatabaseAdapter,
  input: { tenantId: string; userId: string; operationId: string; now: () => number }
): Promise<AcquireResult> {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
    const account = await readAccount(core, input.tenantId, input.userId);
    if (!account || isRemovedLifecycleState(account.lifecycle_state)) return { kind: 'removed' };
    const metadata = parseAccountMetadata(account.metadata_json);
    const lease = readLease(metadata);
    const nowMs = input.now();
    const held = heldByAnother(lease, input.operationId, nowMs);
    if (held) return { kind: 'held', ...held };
    const nextText = JSON.stringify({
      ...metadata,
      [PROFILE_UPDATE_LEASE_KEY]: {
        operation_id: input.operationId,
        until_ms: nowMs + PROFILE_UPDATE_LEASE_MS,
      },
    });
    const [result] = await core.batch(
      [
        {
          sql: `UPDATE identity_accounts SET metadata_json = ?
                 WHERE id = ? AND tenant_id = ? AND lifecycle_state NOT IN ('deleting', 'deleted')
                   AND ${account.metadata_json === null ? 'metadata_json IS NULL' : 'metadata_json = ?'}`,
          params: [
            nextText,
            account.id,
            input.tenantId,
            ...(account.metadata_json === null ? [] : [account.metadata_json]),
          ],
        },
      ],
      { retry: false }
    );
    if (result?.rowsAffected === 1) return { kind: 'acquired', tookOver: lease !== null };
  }
  // Every attempt lost to another write of the row: as busy as a held lease.
  return { kind: 'held', retryAfterSeconds: 1 };
}

function boolInt(value: boolean): number {
  return value ? 1 : 0;
}

function contactId(userId: string, kind: 'email' | 'phone'): string {
  return `contact:${userId}:${kind}`;
}

/** U1: the Core unit, every statement gated on the lease-bearing text. */
function coreUnitStatements(input: {
  account: AccountRow;
  tenantId: string;
  userId: string;
  leaseText: string;
  emailVerified?: boolean;
  phoneNumberVerified?: boolean;
  nowMs: number;
  run: AccountLifecycleAuditRun;
}): PreparedStatement[] {
  const gate = leaseGate(input.account, input.tenantId, input.leaseText);
  const sets: string[] = [];
  const params: unknown[] = [];
  if (input.emailVerified !== undefined) {
    sets.push('email_verified = ?');
    params.push(boolInt(input.emailVerified));
  }
  if (input.phoneNumberVerified !== undefined) {
    sets.push('phone_number_verified = ?');
    params.push(boolInt(input.phoneNumberVerified));
  }
  const contact = (kind: 'email' | 'phone', verified: boolean): PreparedStatement => ({
    sql: `UPDATE contact_points SET verification_state = ?, updated_at = ?
           WHERE id = ? AND tenant_id = ? AND lifecycle_state = 'active'
             AND EXISTS (SELECT 1 FROM identity_accounts WHERE ${gate.where})`,
    params: [
      verified ? 'verified' : 'unverified',
      input.nowMs,
      contactId(input.userId, kind),
      input.tenantId,
      ...gate.params,
    ],
  });
  return [
    {
      sql: `UPDATE identity_accounts
               SET ${[...sets, 'updated_at = CASE WHEN updated_at > ? THEN updated_at ELSE ? END'].join(', ')}
             WHERE ${gate.where}`,
      params: [...params, input.nowMs, input.nowMs, ...gate.params],
      expectedRowsAffected: 1,
    },
    ...(input.emailVerified !== undefined ? [contact('email', input.emailVerified)] : []),
    ...(input.phoneNumberVerified !== undefined
      ? [contact('phone', input.phoneNumberVerified)]
      : []),
    gateAccountWebhookOutboxInsert(
      buildCoreAccountWebhookOutboxInsert({
        tenantId: input.tenantId,
        userId: input.userId,
        eventType: 'account.updated',
        registrationState: input.account.registration_state === 'guest' ? 'guest' : 'registered',
        changedField: 'profile',
      }),
      `${gate.where} AND account_type = 'user' AND directory_publication_state = 'active'`,
      gate.params
    ),
    input.run.coCommit(gate),
  ];
}

function parseStringArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function present(value: unknown): boolean {
  return value !== null && value !== undefined;
}

/**
 * U3's statements: the references recomputed from the PII record (`record`; none without an
 * active one), and the lease removed, all gated on the lease-bearing text read.
 */
function referenceUnitStatements(input: {
  account: AccountRow;
  subject: { id: string; profile_json: string } | null;
  record: AccountPiiRecordRow | null;
  tenantId: string;
  userId: string;
  /**
   * This request changed the phone and asked it to be verified: the PII record version and phone
   * its write produced. Applied only while the record read is still that one.
   */
  verifyPhone: WrittenPhone | null;
  nowMs: number;
}): PreparedStatement[] {
  const leaseText = input.account.metadata_json as string;
  // The lease-bearing text, and the reference keys as read: a reference write by any writer
  // between the read and this unit makes it miss (and re-read).
  const leased = leaseGate(input.account, input.tenantId, leaseText);
  const keysText = input.account.pii_field_keys_json;
  const gate: CoreLifecycleCommitGate = {
    ...leased,
    where: `${leased.where} AND ${keysText === null ? 'pii_field_keys_json IS NULL' : 'pii_field_keys_json = ?'}`,
    params: [...leased.params, ...(keysText === null ? [] : [keysText])],
  };
  const metadata = parseAccountMetadata(leaseText);
  delete metadata[PROFILE_UPDATE_LEASE_KEY];
  // Never NULL: writers that patch the metadata in SQL read it as an object.
  const releasedText = JSON.stringify(metadata);
  // Without an active record (being erased) only the lease is released: no reference changes.
  const record = input.record?.lifecycle_state === 'active' ? input.record : null;
  const statements: PreparedStatement[] = [];
  const accountSets: string[] = [];
  const accountParams: unknown[] = [];
  let accountGuard = '';
  const accountGuardParams: unknown[] = [];
  if (record) {
    const ref = (field: string): StoredProfileAttributeRef => ({
      $ref: encodeCanonicalSensitiveValueRef({
        tenantId: input.tenantId,
        userId: input.userId,
        field: field as Parameters<typeof encodeCanonicalSensitiveValueRef>[0]['field'],
      }),
    });
    const keys = new Set(parseStringArray(input.account.pii_field_keys_json));
    for (const key of ['email', 'phone_number', ...CATALOG_FIELDS]) keys.delete(key);
    if (present(record.email)) keys.add('email');
    if (present(record.phone_number)) keys.add('phone_number');
    let nextProfileText: string | null = null;
    if (input.subject) {
      const profile = parseProfile(input.subject.profile_json);
      for (const field of CATALOG_FIELDS) {
        const catalogId = PROFILE_FIELD_TO_CATALOG_ID[field];
        if (present(extractSensitiveFieldFromPiiRecord(record, field))) {
          profile[catalogId] = ref(field);
          keys.add(field);
        } else {
          if (isStoredProfileAttributeRef(profile[catalogId])) delete profile[catalogId];
          if (isStoredProfileAttributeRef(profile[field])) delete profile[field];
        }
      }
      const text = JSON.stringify(profile);
      if (text !== input.subject.profile_json) nextProfileText = text;
    } else {
      for (const field of CATALOG_FIELDS)
        if (present(extractSensitiveFieldFromPiiRecord(record, field))) keys.add(field);
    }
    accountSets.push('pii_field_keys_json = ?');
    accountParams.push(JSON.stringify([...keys].sort()));
    // Another write of the record since this request's (a different version or phone) leaves the
    // verification state as found.
    const verifyChangedPhone = verifiesPhone(record, input.verifyPhone);
    const phoneVerified = verifyChangedPhone || Number(input.account.phone_number_verified) === 1;
    if (verifyChangedPhone) accountSets.push('phone_number_verified = 1');

    // The subject's profile document, compared on its own text: every statement matches only
    // while it is the text read (or, after the subject's own statement, the text written), so
    // the batch applies whole or not at all (D1 checks row counts after commit).
    const subjectHolds = (text: string) => ({
      sql: 'EXISTS (SELECT 1 FROM identity_subjects WHERE id = ? AND tenant_id = ? AND profile_json = ?)',
      params: [input.subject?.id, input.tenantId, text],
    });
    const before =
      input.subject && nextProfileText !== null ? subjectHolds(input.subject.profile_json) : null;
    const after = input.subject && nextProfileText !== null ? subjectHolds(nextProfileText) : null;
    // The contact first: the document is then the one read, or (already) the one this writes.
    const contactGuard = before && after ? ` AND (${before.sql} OR ${after.sql})` : '';
    const contactGuardParams = before && after ? [...before.params, ...after.params] : [];
    statements.push(
      present(record.phone_number)
        ? {
            sql: `INSERT INTO contact_points (
                    id, tenant_id, subject_id, account_id, contact_type, purpose, normalized_hash,
                    value_storage_ref, display_label, is_primary, verification_state,
                    lifecycle_state, created_at, updated_at, deleted_at)
                  SELECT CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT),
                         'phone', 'primary', CAST(? AS TEXT), CAST(? AS TEXT), NULL, 1,
                         CAST(? AS TEXT), 'active', CAST(? AS BIGINT), CAST(? AS BIGINT), NULL
                    FROM identity_accounts WHERE ${gate.where}${contactGuard}
                  ON CONFLICT (id) DO UPDATE SET
                    subject_id = excluded.subject_id, account_id = excluded.account_id,
                    normalized_hash = excluded.normalized_hash,
                    value_storage_ref = excluded.value_storage_ref, is_primary = 1,
                    verification_state = excluded.verification_state, lifecycle_state = 'active',
                    updated_at = excluded.updated_at, deleted_at = NULL`,
            params: [
              contactId(input.userId, 'phone'),
              input.tenantId,
              input.account.primary_subject_id,
              input.account.id,
              `canonical-sensitive:${input.userId}:phone`,
              ref('phone_number').$ref,
              phoneVerified ? 'verified' : 'unverified',
              input.nowMs,
              input.nowMs,
              ...gate.params,
              ...contactGuardParams,
            ],
          }
        : {
            sql: `UPDATE contact_points SET lifecycle_state = 'deleted', updated_at = ?, deleted_at = ?
                   WHERE id = ? AND tenant_id = ? AND lifecycle_state <> 'deleted'
                     AND EXISTS (SELECT 1 FROM identity_accounts WHERE ${gate.where})${contactGuard}`,
            params: [
              input.nowMs,
              input.nowMs,
              contactId(input.userId, 'phone'),
              input.tenantId,
              ...gate.params,
              ...contactGuardParams,
            ],
          }
    );
    if (input.subject && nextProfileText !== null && after) {
      statements.push({
        sql: `UPDATE identity_subjects SET profile_json = ?, ${SUBJECT_UPDATED_AT_FORWARD_SQL}
               WHERE id = ? AND tenant_id = ? AND profile_json = ?
                 AND EXISTS (SELECT 1 FROM identity_accounts WHERE ${gate.where})`,
        params: [
          nextProfileText,
          input.nowMs,
          input.nowMs,
          input.subject.id,
          input.tenantId,
          input.subject.profile_json,
          ...gate.params,
        ],
      });
      // The account's own statement (last, the one whose row count is checked) needs the
      // document as written.
      accountGuard = ` AND ${after.sql}`;
      accountGuardParams.push(...after.params);
    }
  }
  statements.push({
    sql: `UPDATE identity_accounts
             SET ${[
               ...accountSets,
               'metadata_json = ?',
               'updated_at = CASE WHEN updated_at > ? THEN updated_at ELSE ? END',
             ].join(', ')}
           WHERE ${gate.where}${accountGuard}`,
    params: [
      ...accountParams,
      releasedText,
      input.nowMs,
      input.nowMs,
      ...gate.params,
      ...accountGuardParams,
    ],
    expectedRowsAffected: 1,
  });
  return statements;
}

function parseProfile(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch {
    // A document that is not an object is replaced only by references (it has no other content).
  }
  return {};
}

/** Whether U3 verifies the phone on this record (the version and phone this update wrote). */
function verifiesPhone(record: AccountPiiRecordRow, verifyPhone: WrittenPhone | null): boolean {
  return (
    verifyPhone !== null &&
    Number(record.version) === verifyPhone.version &&
    (record.phone_number ?? null) === verifyPhone.phone
  );
}

/**
 * U3: the references recomputed from the PII record read now, and the lease released. True when
 * it committed; false when it is not proven (the lease is no longer this operation's, the account
 * is removed, or a database did not answer).
 */
async function recomputeAndRelease(input: {
  core: DatabaseAdapter;
  pii: DatabaseAdapter;
  tenantId: string;
  userId: string;
  operationId: string;
  verifyPhone: WrittenPhone | null;
  now: () => number;
  /** Set when the committed unit verified the phone. */
  verified?: { phone: boolean };
}): Promise<boolean> {
  try {
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
      const account = await readAccount(input.core, input.tenantId, input.userId);
      if (!account || !ownsLease(account, input.operationId)) return false;
      const record = await readAccountPiiRecord(input.pii, input.tenantId, input.userId, {
        includeInactive: true,
        queryOptions: { consistencyClass: 'primary_required' },
      });
      const subject = account.primary_subject_id
        ? await input.core.queryOne<{ id: string; profile_json: string }>(
            'SELECT id, profile_json FROM identity_subjects WHERE id = ? AND tenant_id = ?',
            [account.primary_subject_id, input.tenantId],
            { consistencyClass: 'primary_required' }
          )
        : null;
      try {
        await input.core.batch(
          referenceUnitStatements({
            account,
            subject,
            record,
            tenantId: input.tenantId,
            userId: input.userId,
            verifyPhone: input.verifyPhone,
            nowMs: input.now(),
          }),
          { retry: false }
        );
        if (input.verified)
          input.verified.phone = record !== null && verifiesPhone(record, input.verifyPhone);
        return true;
      } catch (error) {
        if (!isLifecycleCasMiss(error)) return false;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function outcomeOf(phases: ExistingUserUpdatePhases): {
  result: 'success' | 'failure';
  errorCode?: string;
} {
  if (phases.core === 'applied') {
    if (phases.pii !== 'applied' && phases.pii !== 'not_needed')
      return { result: 'failure', errorCode: 'user_update_partial' };
    if (phases.copies !== 'applied' && phases.copies !== 'not_needed')
      return { result: 'failure', errorCode: 'user_update_partial' };
    // Never more than proven: the references unit must have committed too.
    return phases.references === 'confirmed'
      ? { result: 'success' }
      : { result: 'failure', errorCode: 'user_update_references_unconfirmed' };
  }
  return { result: 'failure', errorCode: 'user_update_not_applied' };
}

/** See the module comment. `audit.action` must be `user.updated`. */
export async function updateExistingUserProfile(
  stores: { core: DatabaseAdapter; pii: DatabaseAdapter },
  input: {
    userId: string;
    tenantId: string;
    changes: ExistingUserProfileChanges;
    audit: AccountLifecycleAudit;
    /** The copy step, run under the lease after U2 (never before the intent). */
    copies?: ExistingUserUpdateCopyStep;
    now?: () => number;
  }
): Promise<ExistingUserUpdateResult> {
  if (input.audit.action !== 'user.updated') throw new Error('existing_user_update_audit_invalid');
  const { core, pii } = stores;
  const { tenantId, userId, changes } = input;
  const now = input.now ?? Date.now;
  const submitted = Object.entries(changes.fields ?? {}).filter(
    (entry): entry is [ExistingUserUpdateField, string | null] =>
      entry[1] !== undefined && isExistingUserUpdateField(entry[0])
  );
  if (
    submitted.length !== Object.values(changes.fields ?? {}).filter((v) => v !== undefined).length
  )
    throw new Error('existing_user_update_field_invalid');

  // Refused before its intent when another update holds the lease now (U0 decides again).
  const first = await readAccount(core, tenantId, userId);
  if (!first || isRemovedLifecycleState(first.lifecycle_state))
    throw new CanonicalAccountRemovedError();
  const busy = heldByAnother(readLease(parseAccountMetadata(first.metadata_json)), '', now());
  if (busy) return { status: 'in_progress', ...busy };

  const operationId = crypto.randomUUID();
  const run = await beginAccountLifecycleAudit({
    audit: input.audit,
    core,
    tenantId,
    userId,
    operationId,
    now,
  });
  let piiFieldsChanged: ExistingUserUpdateField[] = [];
  /** Phases without `copies` did not reach the copy step. */
  type StepPhases = Omit<ExistingUserUpdatePhases, 'copies'> & {
    copies?: ExistingUserUpdateCopiesPhase;
  };
  const copiesPending: ExistingUserUpdateCopiesPhase = input.copies
    ? 'not_attempted'
    : 'not_needed';
  const finish = (
    stepPhases: StepPhases,
    stopped?: ExistingUserUpdateStop
  ): Extract<ExistingUserUpdateResult, { status: 'ran' }> => {
    const phases: ExistingUserUpdatePhases = { copies: copiesPending, ...stepPhases };
    return ranResult(phases, stopped);
  };
  const ranResult = (
    phases: ExistingUserUpdatePhases,
    stopped?: ExistingUserUpdateStop
  ): Extract<ExistingUserUpdateResult, { status: 'ran' }> => ({
    status: 'ran',
    operationId,
    phases,
    piiFieldsChanged,
    ...(stopped ? { stopped } : {}),
    async recordOutcome(extra = {}) {
      if (phases.core === 'unknown') return false;
      const outcome = outcomeOf(phases);
      return run.finishWithResult({
        result: outcome.result,
        metadata: {
          ...extra,
          operation_id: operationId,
          phases,
          pii_fields_changed: piiFieldsChanged,
          ...(outcome.errorCode ? { error_code: outcome.errorCode } : {}),
          ...(stopped ? { stop_reason: stopped.reason } : {}),
        },
      });
    },
  });
  const notAttempted: ExistingUserUpdatePiiPhase =
    submitted.length > 0 ? 'not_attempted' : 'not_needed';
  const refs = (confirmed: boolean): ExistingUserUpdateReferencesPhase =>
    confirmed ? 'confirmed' : 'unconfirmed';

  // U0
  let acquired: AcquireResult;
  try {
    acquired = await acquireLease(core, { tenantId, userId, operationId, now });
  } catch (error) {
    // The lease may or may not be written (it then expires); Core's unit was never sent.
    await finish({
      core: 'not_applied',
      pii: notAttempted,
      references: 'not_attempted',
    }).recordOutcome({ stop_reason: 'lease_unknown' });
    throw error;
  }
  if (acquired.kind === 'removed')
    return finish(
      { core: 'not_applied', pii: notAttempted, references: 'not_attempted' },
      { reason: 'account_removed' }
    );
  if (acquired.kind === 'held')
    return finish(
      { core: 'not_applied', pii: notAttempted, references: 'not_attempted' },
      { reason: 'update_in_progress', retryAfterSeconds: acquired.retryAfterSeconds }
    );
  const release = async (verifyPhone: WrittenPhone | null = null, verified?: { phone: boolean }) =>
    refs(
      await recomputeAndRelease({
        core,
        pii,
        tenantId,
        userId,
        operationId,
        verifyPhone,
        now,
        ...(verified ? { verified } : {}),
      })
    );

  // Everything after U0 is finalised: an error whose PII write was not attempted (or is proven
  // not applied) still runs U3 and records the outcome with the phases known, then rethrows.
  let corePhase: 'applied' | 'not_applied' = 'not_applied';
  let piiAttempted = false;
  let finished = false;
  const done = (
    phases: StepPhases,
    stopped?: ExistingUserUpdateStop
  ): Extract<ExistingUserUpdateResult, { status: 'ran' }> => {
    finished = true;
    return finish(phases, stopped);
  };
  try {
    return await afterLease();
  } catch (error) {
    if (!finished && !piiAttempted) {
      const references = await release();
      await finish({ core: corePhase, pii: notAttempted, references }).recordOutcome({
        stop_reason: 'read_failed',
      });
    }
    throw error;
  }

  async function afterLease(): Promise<Extract<ExistingUserUpdateResult, { status: 'ran' }>> {
    // The old owner of an expired lease is fenced out of PII before anything is read.
    if (acquired.kind === 'acquired' && acquired.tookOver) {
      let bumped: 'bumped' | 'gone';
      try {
        bumped = await bumpAccountPiiRecordVersion(pii, { tenantId, userId });
      } catch {
        // Not fenced: the lease is kept (not released) so the next owner fences first.
        return done(
          { core: 'not_applied', pii: notAttempted, references: 'not_attempted' },
          { reason: 'update_in_progress', retryAfterSeconds: PROFILE_UPDATE_LEASE_MS / 1000 }
        );
      }
      if (bumped === 'gone') {
        const references = await release();
        return done(
          { core: 'not_applied', pii: notAttempted, references },
          { reason: 'account_removed' }
        );
      }
    }

    // Read under ownership.
    let account = await readAccount(core, tenantId, userId);
    if (!account || isRemovedLifecycleState(account.lifecycle_state))
      return done(
        { core: 'not_applied', pii: notAttempted, references: 'not_attempted' },
        { reason: 'account_removed' }
      );
    if (!ownsLease(account, operationId))
      return done(
        { core: 'not_applied', pii: notAttempted, references: 'not_attempted' },
        { reason: 'lease_lost' }
      );
    const record = await readAccountPiiRecord(pii, tenantId, userId, {
      includeInactive: true,
      queryOptions: { consistencyClass: 'primary_required' },
    });
    if (record && record.lifecycle_state !== 'active') {
      const references = await release();
      return done(
        { core: 'not_applied', pii: notAttempted, references },
        { reason: 'account_removed' }
      );
    }
    piiFieldsChanged = submitted
      .filter(
        ([field, value]) => (extractSensitiveFieldFromPiiRecord(record, field) ?? null) !== value
      )
      .map(([field]) => field)
      .sort();
    const piiNeeded = piiFieldsChanged.length > 0;
    const phoneChanges = piiFieldsChanged.includes('phone_number');

    // U1
    let coreApplied = false;
    for (let attempt = 0; attempt < CAS_ATTEMPTS && !coreApplied; attempt += 1) {
      try {
        await core.batch(
          coreUnitStatements({
            account,
            tenantId,
            userId,
            leaseText: account.metadata_json as string,
            ...(changes.emailVerified !== undefined
              ? { emailVerified: changes.emailVerified }
              : {}),
            // A phone whose value changes is unverified until U3 (verified there when asked).
            ...(phoneChanges
              ? { phoneNumberVerified: false }
              : changes.phoneNumberVerified !== undefined
                ? { phoneNumberVerified: changes.phoneNumberVerified }
                : {}),
            nowMs: now(),
            run,
          }),
          // A lost acknowledgement is resolved from Core (the marker), never replayed blindly.
          { retry: false }
        );
        coreApplied = true;
      } catch (error) {
        if (!isLifecycleCasMiss(error)) {
          // No acknowledgement: Core decides, once and for all (the marker's ID is fenced).
          let applied: boolean;
          try {
            applied = await run.resolveCore();
          } catch {
            // Core unknown: the lease is kept (no U3).
            return done({ core: 'unknown', pii: notAttempted, references: 'not_attempted' });
          }
          if (!applied) {
            const references = await release();
            return done(
              { core: 'not_applied', pii: notAttempted, references },
              { reason: 'core_not_committed' }
            );
          }
          coreApplied = true;
          break;
        }
        // A concurrent write of the row (a lifecycle transition, a sign-in): go on only while the
        // new text still carries this lease.
        const next = await readAccount(core, tenantId, userId);
        if (!next || isRemovedLifecycleState(next.lifecycle_state))
          return done(
            { core: 'not_applied', pii: notAttempted, references: 'not_attempted' },
            { reason: 'account_removed' }
          );
        if (!ownsLease(next, operationId))
          return done(
            { core: 'not_applied', pii: notAttempted, references: 'not_attempted' },
            { reason: 'lease_lost' }
          );
        account = next;
      }
    }
    if (!coreApplied) {
      const references = await release();
      return done(
        { core: 'not_applied', pii: notAttempted, references },
        { reason: 'update_in_progress', retryAfterSeconds: 1 }
      );
    }
    corePhase = 'applied';

    // U2
    let verifyPhone: WrittenPhone | null = null;
    if (piiNeeded) {
      let written: 'applied' | 'missed';
      piiAttempted = true;
      try {
        written = await mutateAccountPiiRecordAt(pii, {
          tenantId,
          userId,
          accountId: account.id,
          subjectId: account.primary_subject_id,
          expected: record,
          setFields: Object.fromEntries(submitted),
          now: now(),
        });
      } catch {
        // No acknowledgement: the lease is kept, so the next owner fences this write first.
        return done({ core: 'applied', pii: 'unknown', references: 'not_attempted' });
      }
      if (written === 'missed') {
        const references = await release();
        return done({ core: 'applied', pii: 'failed', references });
      }
      // The version the write produced (an update advances the one read; an insert starts at 1).
      if (phoneChanges && changes.phoneNumberVerified === true) {
        const phone = submitted.find(([field]) => field === 'phone_number')?.[1] ?? null;
        verifyPhone = { version: record ? Number(record.version) + 1 : 1, phone };
      }
    }
    const piiPhase = (references: ExistingUserUpdateReferencesPhase): ExistingUserUpdatePiiPhase =>
      !piiNeeded ? 'not_needed' : references === 'confirmed' ? 'applied' : 'partially_applied';

    // Copies: after U2 (its compare-and-set stays at the version read under the lease), before U3
    // (which reads the record they leave), fenced by this lease and the version U2 left.
    let copies: ExistingUserUpdateCopiesPhase = 'not_needed';
    let phoneVerifiedCopied = false;
    if (input.copies) {
      const recordVersion = record ? Number(record.version) : 0;
      const piiVersion = piiNeeded ? (record ? recordVersion + 1 : 1) : recordVersion;
      let copied: Awaited<ReturnType<ExistingUserUpdateCopyStep>>;
      try {
        copied = await input.copies({
          ownsLease: (metadataJson) => {
            const lease = readLease(parseAccountMetadata(metadataJson));
            return lease !== null && lease !== 'malformed' && lease.operationId === operationId;
          },
          piiVersion,
          verifyPhone: verifyPhone ? { phone: verifyPhone.phone } : null,
        });
      } catch {
        // Not known whether it was written: the lease is kept (no U3), so the next owner's
        // takeover fences it (the PII version bump, a new lease text).
        return done({
          core: 'applied',
          pii: piiPhase('not_attempted'),
          references: 'not_attempted',
          copies: 'unknown',
        });
      }
      copies = copied.status;
      phoneVerifiedCopied = copied.status === 'applied' && copied.phoneVerifiedCopied === true;
      // Its PII write advanced the version by one: the phone verification is bound to that.
      if (copied.status === 'applied' && copied.piiWritten && verifyPhone)
        verifyPhone = { ...verifyPhone, version: verifyPhone.version + 1 };
    }

    // U3
    const verified = { phone: false };
    const references = await release(verifyPhone, verified);
    // A copy that says verified while U3 did not (provably) verify is not the final state.
    if (phoneVerifiedCopied && !verified.phone) copies = 'failed';
    return done({ core: 'applied', pii: piiPhase(references), references, copies });
  }
}
