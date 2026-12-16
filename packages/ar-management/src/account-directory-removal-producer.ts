import {
  createLookupBlindIndexes,
  LOOKUP_PASSKEY_ISSUER_PREFIX,
  LOOKUP_PASSKEY_SUBJECT_MAX_BYTES,
  guestDirectoryRemovalOperationPrefix,
  parseGuestDevicesJson,
  CanonicalIdentityRepository,
  captureAccountDeletionSnapshot,
  deleteAnonymizationMappingStatement,
  forgetCachedAnonymizedUserId,
  DIRECTORY_REMOVAL_ACCOUNT_HELD,
  insertPreparedAccountDirectoryRemovals,
  insertPreparedUnpublishedAccountRemovals,
  markAccountDirectoryRemovalReady,
  validateAccountDirectoryPublication,
  validateAccountDirectoryRemovalPublication,
  type AccountDirectoryPublication,
  type AccountDirectoryPublishResult,
  type AccountDirectoryRemovalPublication,
  type DatabaseAdapter,
  type Env,
  type GuestDeletionProgress,
  type GuestDeletionReceiptV2,
  type LookupBlindIndex,
  type LookupBlindIndexKey,
  type PreparedStatement,
  accountPiiOperationErasureStatement,
} from '@authrim/ar-lib-core';
import { loadLookupHmacRuntimeKeys } from './lookup-hmac-runtime';
import { createLookupBucketWriteResolver } from './lookup-bucket-write-route';

const MAX_INDEXES_PER_REMOVAL = 24;

interface EmailRow {
  email: string | null;
}

interface ExternalSubjectRow {
  provider_id: string;
  provider_user_id: string;
}

interface PasskeySubjectRow {
  credential_id: string;
  rp_id: string;
}

interface GuestResumeCredentialSubjectRow {
  resume_credential_hash: string;
}

interface AccountRouteRow {
  id: string;
  account_route_generation: number | string;
  payload_json: string;
}

export interface PrepareAccountDirectoryRemovalInput {
  tenantId: string;
  userId: string;
  core: DatabaseAdapter;
  pii: DatabaseAdapter;
}

function hex(value: ArrayBuffer): string {
  return Array.from(new Uint8Array(value), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function operationPrefix(tenantId: string, accountId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`account-delete\0${tenantId}\0${accountId}`)
  );
  return `account-delete:${hex(digest).slice(0, 32)}`;
}

function parseEmail(row: EmailRow | null): string | null {
  if (!row || row.email === null) return null;
  if (typeof row.email !== 'string') throw new Error('account_directory_removal_email_invalid');
  return row.email;
}

function indexIdentity(index: LookupBlindIndex): string {
  return `${index.indexKind}:${index.normalizationVersion}:${index.hmacKeyGeneration}:${index.digest}`;
}

function chunks<T>(values: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let offset = 0; offset < values.length; offset += size) {
    result.push(values.slice(offset, offset + size));
  }
  return result.length > 0 ? result : [[]];
}

async function activeRoute(
  core: DatabaseAdapter,
  tenantId: string,
  accountId: string
): Promise<AccountDirectoryPublication> {
  const row = await core.queryOne<AccountRouteRow>(
    `SELECT account.id, account.account_route_generation, outbox.payload_json
      FROM identity_accounts account
      JOIN core_event_outbox outbox
         ON outbox.tenant_id = account.tenant_id
        AND outbox.outbox_kind = 'account_routing'
        AND outbox.subject_id = account.id
        AND outbox.event_type = 'account_created'
        AND outbox.route_generation = account.account_route_generation
      WHERE account.tenant_id = ? AND account.id = ?
        AND account.lifecycle_state IN ('active', 'deprovisioned')
        AND account.directory_publication_state = 'active'
      ORDER BY CASE outbox.status WHEN 'succeeded' THEN 0 ELSE 1 END, outbox.id
      LIMIT 1`,
    [tenantId, accountId]
  );
  if (!row || row.id !== accountId) throw new Error('account_directory_removal_route_missing');
  const publication = await validateAccountDirectoryPublication(
    JSON.parse(row.payload_json) as AccountDirectoryPublication
  );
  if (
    publication.tenantId !== tenantId ||
    publication.accountId !== accountId ||
    publication.routeProjection.accountRouteGeneration !== Number(row.account_route_generation)
  ) {
    throw new Error('account_directory_removal_route_mismatch');
  }
  return publication;
}

async function existingRemovals(
  core: DatabaseAdapter,
  tenantId: string,
  accountId: string
): Promise<AccountDirectoryRemovalPublication[]> {
  const rows = await core.query<{ payload_json: string }>(
    `SELECT payload_json FROM core_event_outbox
      WHERE tenant_id = ? AND outbox_kind = 'account_routing'
        AND subject_id = ? AND event_type = 'account_deleted'
      ORDER BY id`,
    [tenantId, accountId]
  );
  return Promise.all(
    rows.map((row) =>
      validateAccountDirectoryRemovalPublication(
        JSON.parse(row.payload_json) as AccountDirectoryRemovalPublication
      )
    )
  );
}

/**
 * The account's directory removals: its account_id indexes with each chunk of the identifiers it
 * holds now (its address, linked identities, passkeys, guest resume credentials), plus
 * `extraIndexes` (what an unpublished creation reserved), on the given route.
 */
async function accountRemovalPublications(
  env: Env,
  input: PrepareAccountDirectoryRemovalInput,
  routeProjection: AccountDirectoryRemovalPublication['routeProjection'],
  extraIndexes: readonly LookupBlindIndex[]
): Promise<AccountDirectoryRemovalPublication[]> {
  const accountId = `account:${input.userId}`;
  const [emailRow, externalSubjects, passkeySubjects, guestResumeCredentials, runtimeKeys] =
    await Promise.all([
      input.pii.queryOne<EmailRow>(
        `SELECT email
           FROM account_pii_records
          WHERE tenant_id = ? AND user_id = ? AND lifecycle_state = 'active'`,
        [input.tenantId, input.userId]
      ),
      input.pii.query<ExternalSubjectRow>(
        `SELECT provider_id, provider_user_id FROM linked_identities
        WHERE tenant_id = ? AND user_id = ? ORDER BY provider_id, provider_user_id`,
        [input.tenantId, input.userId]
      ),
      input.core.query<PasskeySubjectRow>(
        `SELECT credential_id, rp_id FROM passkeys
        WHERE tenant_id = ? AND user_id = ? AND rp_id IS NOT NULL AND rp_id <> ''
        ORDER BY rp_id, credential_id`,
        [input.tenantId, input.userId]
      ),
      input.core
        .queryOne<{
          primary_device_id: string | null;
          primary_resume_credential_hash: string | null;
          devices_json: string;
          created_at: number | string;
          updated_at: number | string;
        }>(
          `SELECT primary_device_id, primary_resume_credential_hash, devices_json, created_at, updated_at
             FROM guest_accounts
            WHERE tenant_id = ? AND user_id = ?`,
          [input.tenantId, input.userId]
        )
        .then((guestRow): GuestResumeCredentialSubjectRow[] =>
          guestRow
            ? parseGuestDevicesJson(guestRow.devices_json, guestRow)
                .filter((d) => d.is_active === 1 && d.resume_credential_hash.length > 0)
                .map((d) => ({ resume_credential_hash: d.resume_credential_hash }))
                .sort((a, b) => a.resume_credential_hash.localeCompare(b.resume_credential_hash))
            : []
        ),
      loadLookupHmacRuntimeKeys(env),
    ]);
  const email = parseEmail(emailRow);
  const accountIndexes = Array.from(
    new Map(
      [
        ...extraIndexes.filter((index) => index.indexKind === 'account_id'),
        ...(await createLookupBlindIndexes('account_id', accountId, runtimeKeys.readKeys)),
      ].map((index) => [indexIdentity(index), index])
    ).values()
  );
  const removable = [
    ...extraIndexes.filter((index) => index.indexKind !== 'account_id'),
    ...(email ? await createLookupBlindIndexes('email_exact', email, runtimeKeys.readKeys) : []),
    ...(
      await Promise.all(
        [
          ...externalSubjects.map((subject) => ({
            issuer: subject.provider_id,
            subject: subject.provider_user_id,
          })),
          ...passkeySubjects.map((passkey) => ({
            issuer: `urn:authrim:passkey:${passkey.rp_id.toLowerCase()}`,
            subject: passkey.credential_id,
          })),
          ...guestResumeCredentials.map((credential) => ({
            issuer: 'urn:authrim:guest-resume:v1',
            subject: credential.resume_credential_hash,
          })),
        ].map((subject) =>
          createLookupBlindIndexes('external_subject', subject, runtimeKeys.readKeys)
        )
      )
    ).flat(),
  ];
  const uniqueRemovable = Array.from(
    new Map(removable.map((index) => [indexIdentity(index), index])).values()
  ).sort((left, right) => indexIdentity(left).localeCompare(indexIdentity(right)));
  const prefix = await operationPrefix(input.tenantId, accountId);
  const publications = await Promise.all(
    chunks(uniqueRemovable, MAX_INDEXES_PER_REMOVAL - accountIndexes.length).map((chunk, index) =>
      validateAccountDirectoryRemovalPublication({
        operationId: `${prefix}:${index + 1}`,
        tenantId: input.tenantId,
        accountId,
        idempotencyKey: `${prefix}:${index + 1}`,
        routeProjection,
        scope: 'account',
        indexes: [...accountIndexes, ...chunk],
      })
    )
  );
  return publications;
}

export async function prepareAccountDirectoryRemoval(
  env: Env,
  input: PrepareAccountDirectoryRemovalInput,
  now = Math.floor(Date.now() / 1000)
): Promise<AccountDirectoryRemovalPublication[]> {
  if (!Number.isSafeInteger(now) || now < 1) throw new Error('invalid_directory_removal_time');
  const accountId = `account:${input.userId}`;
  const existing = await existingRemovals(input.core, input.tenantId, accountId);
  if (existing.length > 0) return existing;

  const route = await activeRoute(input.core, input.tenantId, accountId);
  const publications = await accountRemovalPublications(env, input, route.routeProjection, []);
  try {
    // Refused while a legal hold stands on the account, in the same write that moves it to
    // `deleting` (after which no hold can be placed): a held account is left as it was.
    await insertPreparedAccountDirectoryRemovals(input.core, publications, now);
  } catch (error) {
    if (error instanceof Error && error.message === DIRECTORY_REMOVAL_ACCOUNT_HELD) {
      throw new AccountDeletionHeldError();
    }
    throw error;
  }
  return publications;
}

export async function markAccountDirectoryRemovalsReady(
  core: DatabaseAdapter,
  publications: readonly AccountDirectoryRemovalPublication[],
  now = Math.floor(Date.now() / 1000)
): Promise<void> {
  for (const publication of publications) {
    await markAccountDirectoryRemovalReady(core, publication.operationId, now);
  }
}

/** A legal hold stands on the account a deletion was about to erase. */
export class AccountDeletionHeldError extends Error {
  constructor() {
    super('account_deletion_legal_hold');
    this.name = 'AccountDeletionHeldError';
  }
}

/**
 * The directory removal of an account whose route was never published (an unfinished sign-up's
 * creation that stopped): on its creation's route, with what the creation reserved and what the
 * account holds now, prepared with the account's move to `deleting` and its creation's
 * publication blocked (insertPreparedUnpublishedAccountRemovals). A retry adopts the removals an
 * earlier attempt prepared. A legal hold refuses it (AccountDeletionHeldError).
 */
export async function prepareUnpublishedAccountDirectoryRemoval(
  env: Env,
  input: PrepareAccountDirectoryRemovalInput & { creation: AccountDirectoryPublication },
  now = Math.floor(Date.now() / 1000)
): Promise<AccountDirectoryRemovalPublication[]> {
  if (!Number.isSafeInteger(now) || now < 1) throw new Error('invalid_directory_removal_time');
  const accountId = `account:${input.userId}`;
  const existing = await existingRemovals(input.core, input.tenantId, accountId);
  if (existing.length > 0) return existing;
  const creation = await validateAccountDirectoryPublication(input.creation);
  if (creation.tenantId !== input.tenantId || creation.accountId !== accountId) {
    throw new Error('account_directory_removal_route_mismatch');
  }
  const publications = await accountRemovalPublications(
    env,
    input,
    creation.routeProjection,
    creation.indexes
  );
  try {
    await insertPreparedUnpublishedAccountRemovals(input.core, publications, now);
  } catch (error) {
    if (error instanceof Error && error.message === DIRECTORY_REMOVAL_ACCOUNT_HELD) {
      throw new AccountDeletionHeldError();
    }
    throw error;
  }
  return publications;
}

/**
 * Confirms the account is `deleting` with no legal hold before any of its PII is erased (holds are
 * refused for an account being deleted); a hold refuses the move: then nothing is erased
 * (AccountDeletionHeldError). Called after the directory removal is prepared, which already moved
 * the account to `deleting` under the same hold check (a retried deletion that adopts a prepared
 * removal comes here with no new check). An account already deleted, or none at all (rows from
 * before canonical accounts), has nothing to fence.
 */
export async function fenceAccountDeletion(
  core: DatabaseAdapter,
  input: { tenantId: string; userId: string }
): Promise<void> {
  const repository = new CanonicalIdentityRepository(core, input.tenantId);
  const account = await repository.findAccountByLegacyUserId(input.userId, {
    includeInactive: true,
    consistencyClass: 'primary_required',
  });
  if (!account || account.lifecycle_state === 'deleted') return;
  if (!(await repository.transitionAccountLifecycle(account.id, 'deleting'))) {
    throw new AccountDeletionHeldError();
  }
}

/**
 * Whether a deletion of the account stopped part way: its directory removal is still only
 * prepared (it becomes pending at the end of the deletion), so a retried deletion goes on with it
 * even after the user can no longer be read.
 */
export async function hasUnfinishedAccountDeletion(
  core: DatabaseAdapter,
  input: { tenantId: string; userId: string }
): Promise<boolean> {
  const row = await core.queryOne<{ found: number }>(
    `SELECT 1 AS found FROM core_event_outbox
      WHERE tenant_id = ? AND outbox_kind = 'account_routing'
        AND subject_id = ? AND event_type = 'account_deleted'
        AND status = 'prepared'
      LIMIT 1`,
    [input.tenantId, `account:${input.userId}`]
  );
  return row !== null;
}

/** How many times an erasure batch PostgreSQL broke a deadlock with runs, in all. */
const ERASURE_DEADLOCK_ATTEMPTS = 3;

function isPostgresDeadlock(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 3; depth++) {
    if (typeof current === 'object' && (current as { code?: unknown }).code === '40P01')
      return true;
    current = typeof current === 'object' ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}

/**
 * Runs the erasure batch, again when PostgreSQL broke a deadlock with it (the batch takes the
 * epoch before the rows, a write the row before the epoch). The batch is rolled back whole and
 * does the same again (the marker is inserted once, the rest erases).
 */
async function runErasureBatch(
  pii: DatabaseAdapter,
  statements: Parameters<DatabaseAdapter['batch']>[0]
): Promise<Awaited<ReturnType<DatabaseAdapter['batch']>>> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await pii.batch(statements);
    } catch (error) {
      if (
        attempt >= ERASURE_DEADLOCK_ATTEMPTS ||
        pii.getType() !== 'postgres' ||
        !isPostgresDeadlock(error)
      ) {
        throw error;
      }
    }
  }
}

/** The account's PII freeze marker (F1): from here no write puts a value back for the account. */
function accountMarkerStatement(tenantId: string, userId: string, now: number): PreparedStatement {
  return {
    sql: `INSERT INTO pii_erasure_tombstones (
        tenant_id, erasure_kind, record_id, user_id, erasure_state, created_at, updated_at
      ) VALUES (?, 'account_marker', ?, ?, 'deleted', ?, ?)
      ON CONFLICT (tenant_id, erasure_kind, record_id) DO NOTHING`,
    params: [tenantId, userId, userId, now, now],
  };
}

/**
 * F3 and F4: the account's unfinished identifier replacements canceled, and their outbox rows
 * blocked. The identifier change tables name the account by its user id (self-service, SCIM) or
 * by its account id: both are matched.
 */
function replacementCancelStatements(
  tenantId: string,
  userId: string,
  now: number
): PreparedStatement[] {
  const accountIds = [userId, `account:${userId}`];
  return [
    {
      sql: `UPDATE pii_identity_operations
          SET state = 'canceled', error_code = 'account_deleted', lease_owner = NULL,
              lease_expires_at = NULL, next_attempt_at = NULL, updated_at = ?
        WHERE operation_kind = 'identifier_replacement'
          AND tenant_id = ? AND account_id IN (?, ?) AND state NOT IN ('completed', 'canceled')`,
      params: [now, tenantId, ...accountIds],
    },
    {
      sql: `UPDATE pii_event_outbox
          SET status = 'blocked', last_error = 'account_deleted', lock_owner = NULL,
              lock_expires_at = NULL, next_attempt_at = 0, updated_at = ?
        WHERE topic = 'identifier.replacement' AND tenant_id = ?
          AND partition_key IN (
            SELECT operation_id FROM pii_identity_operations
             WHERE operation_kind = 'identifier_replacement'
               AND tenant_id = ? AND account_id IN (?, ?)
          )
          AND status IN ('pending', 'processing', 'retry')`,
      params: [now, tenantId, tenantId, ...accountIds],
    },
  ];
}

/**
 * The deletion's PII freeze (spec §4 F), one PII batch with no expected counts: the marker (F1),
 * the replacements canceled (F3) and their outbox rows blocked (F4), then the anchor moved to
 * `erasing` (F2; created for an account that has none, values kept). Idempotent.
 */
export function accountPiiFreezeStatements(
  input: { tenantId: string; userId: string; subjectId: string | null },
  now: number
): PreparedStatement[] {
  return [
    accountMarkerStatement(input.tenantId, input.userId, now),
    ...replacementCancelStatements(input.tenantId, input.userId, now),
    {
      sql: `INSERT INTO account_pii_records (
          tenant_id, account_id, user_id, subject_id, lifecycle_state, claims_json,
          custom_attributes_json, version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'erasing', '{}', '{}', 1, ?, ?)
        ON CONFLICT (tenant_id, account_id) DO UPDATE SET
          lifecycle_state = CASE WHEN account_pii_records.lifecycle_state = 'active'
            THEN 'erasing' ELSE account_pii_records.lifecycle_state END,
          version = account_pii_records.version + 1,
          updated_at = excluded.updated_at`,
      params: [
        input.tenantId,
        `account:${input.userId}`,
        input.userId,
        input.subjectId ?? input.userId,
        now,
        now,
      ],
    },
  ];
}

/**
 * The account's PII erasure without the freeze: the replacement history scrubbed, every identity
 * operation neutralised (pii-operation-neutralisation.ts), linked identities, screen responses
 * and subject identifiers deleted, the anchor's values cleared (it moves to `deleted`), the audit
 * pseudonym deleted. Converges when repeated.
 */
export function accountPiiErasureStatements(
  input: { tenantId: string; userId: string },
  now: number
): PreparedStatement[] {
  const accountIds = [input.userId, `account:${input.userId}`];
  return [
    {
      sql: `UPDATE pii_audit_events
          SET old_value_json = NULL, new_value_json = NULL, raw_values_erased_at = ?
        WHERE event_kind = 'identifier_replacement'
          AND raw_values_erased_at IS NULL
          AND operation_id IN (
            SELECT operation_id FROM pii_identity_operations
             WHERE operation_kind = 'identifier_replacement'
               AND tenant_id = ? AND account_id IN (?, ?) AND state IN ('completed', 'canceled')
          )`,
      params: [now, input.tenantId, ...accountIds],
    },
    accountPiiOperationErasureStatement({ tenantId: input.tenantId, userId: input.userId, now }),
    {
      sql: 'DELETE FROM linked_identities WHERE tenant_id = ? AND user_id = ?',
      params: [input.tenantId, input.userId],
    },
    {
      // What the person answered to login screens (their response records).
      sql: 'DELETE FROM screen_responses WHERE tenant_id = ? AND user_id = ?',
      params: [input.tenantId, input.userId],
    },
    {
      sql: `DELETE FROM subject_identifiers
        WHERE tenant_id = ? AND (user_id = ? OR subject_id = ?)`,
      params: [input.tenantId, input.userId, input.userId],
    },
    {
      sql: `UPDATE account_pii_records
          SET email = NULL, phone_number = NULL, preferred_username = NULL, display_name = NULL,
              claims_json = '{}', custom_attributes_json = '{}',
              lifecycle_state = 'deleted', version = version + 1, updated_at = ?
        WHERE tenant_id = ? AND user_id = ?`,
      params: [now, input.tenantId, input.userId],
    },
    // The user's audit pseudonym: without it the unified event log's records of the user no
    // longer lead to the user. Deletion and anonymization write the tombstone before this, so a
    // late audit write does not create the mapping again.
    deleteAnonymizationMappingStatement(input.tenantId, input.userId),
  ];
}

/** Runs a PII batch of the deletion (freeze or erasure) with the PostgreSQL guest epoch bump. */
export async function runAccountPiiDeletionBatch(
  pii: DatabaseAdapter,
  input: PreparedStatement[],
  now: number
): Promise<void> {
  const statements = [...input];
  if (pii.getType() === 'postgres') {
    statements.unshift({
      sql: `UPDATE pii_coordination_state
          SET epoch_or_version = epoch_or_version + 1, updated_at = ?
        WHERE scope_id = '__shard__' AND namespace = 'guest_mutation_epoch' AND state_key = 'singleton'`,
      params: [now],
    });
  }
  const results = await runErasureBatch(pii, statements);
  if (results.length !== statements.length || results.some((result) => !result.success)) {
    throw new Error('account_pii_erasure_batch_failed');
  }
}

/** The account's custom attributes in its Core row (the erasure's Core half). */
export async function eraseAccountCoreCustomFields(
  core: DatabaseAdapter,
  input: { tenantId: string; userId: string }
): Promise<void> {
  // No trigger guards them there (it would break restoring a backup taken mid-deletion):
  // upsertUserCustomFieldValue refuses an account being deleted, whose lifecycle never goes back.
  // Re-run whole when a deletion is retried.
  await core.execute(
    `UPDATE identity_accounts
        SET custom_fields_json = '{}'
      WHERE tenant_id = ? AND user_id = ? AND custom_fields_json != '{}'`,
    [input.tenantId, input.userId]
  );
}

export async function eraseAccountPiiAfterDirectoryRemovalPrepared(
  pii: DatabaseAdapter,
  input: { tenantId: string; userId: string; core: DatabaseAdapter },
  now = Math.floor(Date.now() / 1000)
): Promise<void> {
  if (!Number.isSafeInteger(now) || now < 1) throw new Error('invalid_directory_removal_time');
  const account = await new CanonicalIdentityRepository(
    input.core,
    input.tenantId
  ).findAccountByLegacyUserId(input.userId, {
    includeInactive: true,
    consistencyClass: 'primary_required',
  });
  if (account) await captureAccountDeletionSnapshot(pii, account);
  // The fence, in the batch that erases: from here no write puts a value back for the account
  // (account_pii_records moves to 'deleted' and pii_erasure_tombstones records 'account_marker').
  await runAccountPiiDeletionBatch(
    pii,
    [
      accountMarkerStatement(input.tenantId, input.userId, now),
      ...replacementCancelStatements(input.tenantId, input.userId, now),
      ...accountPiiErasureStatements(input, now),
    ],
    now
  );
  forgetCachedAnonymizedUserId(input.tenantId, input.userId);
  await eraseAccountCoreCustomFields(input.core, input);
}

export async function attemptImmediateAccountDirectoryRemovals(
  binding: Env['ACCOUNT_DIRECTORY'],
  publications: readonly AccountDirectoryRemovalPublication[]
): Promise<AccountDirectoryPublishResult[]> {
  const results: AccountDirectoryPublishResult[] = [];
  for (const publication of publications) {
    if (binding?.removeAccountDirectory) {
      try {
        const result = await binding.removeAccountDirectory(publication);
        if (
          result.status === 201 &&
          result.accountId === publication.accountId &&
          result.operationId === publication.operationId
        ) {
          results.push(result);
          continue;
        }
      } catch {
        // The routing outbox owns retry.
      }
    }
    results.push({
      status: 202,
      accountId: publication.accountId,
      operationId: publication.operationId,
    });
  }
  return results;
}

// Guest-specific bounded capture. Ordinary deletion above keeps its existing contract.
export interface GuestDirectoryCapturePage {
  publications: AccountDirectoryRemovalPublication[];
  cursor: string | null;
  highWater: string | null;
  done: boolean;
}
const GUEST_CAPTURE_PAGE = 8;
function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
async function guestRemovalOperation(
  route: GuestDeletionReceiptV2,
  source: string
): Promise<string> {
  const suffix = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
  return `${await guestDirectoryRemovalOperationPrefix(route)}${hex(suffix).slice(0, 32)}`;
}
/** Pinned key generations must remain available; a rotation never silently changes a captured page. */
export async function guestDirectoryCaptureKeys(
  env: Env,
  generations: readonly number[]
): Promise<LookupBlindIndexKey[]> {
  const runtime = await loadLookupHmacRuntimeKeys(env, { bypassCache: true });
  const keys = generations.map((generation) =>
    runtime.readKeys.find((key) => key.generation === generation)
  );
  if (keys.some((key) => !key)) throw new Error('guest_directory_hmac_generation_unavailable');
  return keys.filter((key): key is LookupBlindIndexKey => !!key);
}
/** One frozen source page, no complete-account materialization or Promise.all fanout. */
export async function captureGuestDirectoryPage(input: {
  route: GuestDeletionReceiptV2;
  progress: GuestDeletionProgress;
  core: DatabaseAdapter;
  pii: DatabaseAdapter;
  keys: readonly LookupBlindIndexKey[];
}): Promise<GuestDirectoryCapturePage> {
  const { route, progress, core, pii } = input;
  if (
    route.execution.phase !== 'erasure_started' ||
    input.keys.length < 1 ||
    input.keys.length > 2 ||
    input.keys.some((key) => !progress.pinnedHmacGenerations.includes(key.generation))
  )
    throw new Error('guest_directory_capture_invalid');
  const accountIndexes = await createLookupBlindIndexes('account_id', route.accountId, input.keys);
  const publication = async (
    source: string,
    indexes: LookupBlindIndex[]
  ): Promise<AccountDirectoryRemovalPublication> => {
    const operationId = await guestRemovalOperation(route, source);
    return validateAccountDirectoryRemovalPublication({
      operationId,
      idempotencyKey: operationId,
      tenantId: route.tenantId,
      accountId: route.accountId,
      routeProjection: route.routeProjection,
      scope: 'account',
      indexes: [...accountIndexes, ...indexes],
    });
  };
  if (progress.stage === 'capture_email') {
    const row = await pii.queryOne<{ email: string | null; char_length: number | string }>(
      `SELECT CASE WHEN email IS NOT NULL AND length(email) <= 4096 THEN email ELSE NULL END AS email,
              CASE WHEN email IS NOT NULL THEN length(email) ELSE 0 END AS char_length
       FROM account_pii_records WHERE tenant_id = ? AND user_id = ? AND lifecycle_state = 'active'`,
      [route.tenantId, route.userId],
      { consistencyClass: 'primary_required' }
    );
    if (
      row &&
      (Number(row.char_length) > 4096 || (row.email !== null && utf8Bytes(row.email) > 4096))
    ) {
      throw new Error('guest_directory_email_invalid');
    }
    const email = parseEmail(row);
    return {
      publications: [
        await publication(
          'account',
          email ? await createLookupBlindIndexes('email_exact', email, input.keys) : []
        ),
      ],
      cursor: null,
      highWater: null,
      done: true,
    };
  }
  const kind = progress.stage;
  if (kind === 'capture_resume') {
    const guestRow = await core.queryOne<{
      primary_device_id: string | null;
      primary_resume_credential_hash: string | null;
      devices_json: string;
      created_at: number | string;
      updated_at: number | string;
    }>(
      `SELECT primary_device_id, primary_resume_credential_hash, devices_json, created_at, updated_at
         FROM guest_accounts
        WHERE tenant_id = ? AND user_id = ?`,
      [route.tenantId, route.userId],
      { consistencyClass: 'primary_required' }
    );
    const allDevices = guestRow
      ? parseGuestDevicesJson(guestRow.devices_json, guestRow).sort((a, b) =>
          a.id < b.id ? -1 : a.id > b.id ? 1 : 0
        )
      : [];
    const high = progress.highWater ?? allDevices.at(-1)?.id ?? null;
    if (high === null) return { publications: [], cursor: null, highWater: null, done: true };
    if (typeof high !== 'string' || utf8Bytes(high) > 256)
      throw new Error('guest_directory_capture_invalid');
    const cursorValue = progress.cursor ?? '';
    const rows = allDevices
      .filter((device) => device.id > cursorValue && device.id <= high)
      .slice(0, GUEST_CAPTURE_PAGE);
    const publications: AccountDirectoryRemovalPublication[] = [];
    let bytes = 0;
    const issuer = 'urn:authrim:guest-resume:v1';
    for (const row of rows) {
      if (!row.id || utf8Bytes(row.id) > 256 || !row.resume_credential_hash)
        throw new Error('guest_directory_subject_invalid');
      bytes += utf8Bytes(row.id + issuer + row.resume_credential_hash);
      if (bytes > 32768) throw new Error('guest_directory_capture_budget_exceeded');
      publications.push(
        await publication(
          `${kind}:${row.id}`,
          await createLookupBlindIndexes(
            'external_subject',
            { issuer, subject: row.resume_credential_hash },
            input.keys
          )
        )
      );
    }
    const cursor = rows.at(-1)?.id ?? progress.cursor;
    return { publications, cursor, highWater: high, done: rows.length === 0 || cursor === high };
  }
  let source: DatabaseAdapter, table: string, columns: string, predicate: string;
  if (kind === 'capture_linked') {
    source = pii;
    table = 'linked_identities';
    columns = `id, CASE WHEN length(provider_id) <= 2048 THEN provider_id ELSE NULL END AS issuer, CASE WHEN length(provider_user_id) <= 1024 THEN provider_user_id ELSE NULL END AS subject`;
    predicate = 'tenant_id = ? AND user_id = ?';
  } else if (kind === 'capture_passkeys') {
    source = core;
    table = 'passkeys';
    columns = `id, CASE WHEN rp_id IS NULL OR rp_id = '' THEN 0 ELSE 1 END AS directory_eligible, CASE WHEN length(rp_id) <= 253 THEN rp_id ELSE NULL END AS issuer, CASE WHEN length(credential_id) <= ${LOOKUP_PASSKEY_SUBJECT_MAX_BYTES} THEN credential_id ELSE NULL END AS subject`;
    predicate = 'tenant_id = ? AND user_id = ?';
  } else throw new Error('guest_directory_capture_invalid');
  const high =
    progress.highWater ??
    (
      await source.queryOne<{ high: string | null }>(
        `SELECT MAX(id) AS high FROM ${table} WHERE ${predicate}`,
        [route.tenantId, route.userId],
        { consistencyClass: 'primary_required' }
      )
    )?.high ??
    null;
  if (high === null) return { publications: [], cursor: null, highWater: null, done: true };
  if (typeof high !== 'string' || utf8Bytes(high) > 256)
    throw new Error('guest_directory_capture_invalid');
  const rows = await source.query<{
    id: string;
    issuer: string | null;
    subject: string | null;
    directory_eligible?: number;
  }>(
    `SELECT ${columns} FROM ${table} WHERE ${predicate} AND id > ? AND id <= ? ORDER BY id LIMIT ?`,
    [route.tenantId, route.userId, progress.cursor ?? '', high, GUEST_CAPTURE_PAGE],
    { consistencyClass: 'primary_required' }
  );
  const publications: AccountDirectoryRemovalPublication[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (!row.id || utf8Bytes(row.id) > 256) throw new Error('guest_directory_subject_invalid');
    // The existing directory contract has no RP-derived index for these legitimate credentials.
    // Keep their PKs in the cursor and later drain every credential, including skipped rows.
    if (kind === 'capture_passkeys' && row.directory_eligible === 0) continue;
    if (!row.issuer || !row.subject) throw new Error('guest_directory_subject_invalid');
    if (
      kind === 'capture_linked' &&
      (utf8Bytes(row.issuer) > 2048 || utf8Bytes(row.subject) > 1024)
    ) {
      throw new Error('guest_directory_subject_invalid');
    }
    if (kind === 'capture_passkeys' && utf8Bytes(row.subject) > LOOKUP_PASSKEY_SUBJECT_MAX_BYTES) {
      throw new Error('guest_directory_subject_invalid');
    }
    const issuer =
      kind === 'capture_passkeys'
        ? `${LOOKUP_PASSKEY_ISSUER_PREFIX}${row.issuer.toLowerCase()}`
        : row.issuer;
    bytes += new TextEncoder().encode(row.id + issuer + row.subject).length;
    if (bytes > 32768) throw new Error('guest_directory_capture_budget_exceeded');
    publications.push(
      await publication(
        `${kind}:${row.id}`,
        await createLookupBlindIndexes(
          'external_subject',
          { issuer, subject: row.subject },
          input.keys
        )
      )
    );
  }
  const cursor = rows.at(-1)?.id ?? progress.cursor;
  return { publications, cursor, highWater: high, done: rows.length === 0 || cursor === high };
}

interface GuestReservationIdentity {
  virtual_bucket: number | string;
  tenant_id: string;
  index_kind: string;
  normalization_version: number | string;
  hmac_key_generation: number | string;
  identifier_blind_digest: string;
  account_id: string;
  operation_id: string;
  claim_state: string;
}
/** One original upgrade page; owned/absent rows retain the same-op released sentinel. */
export async function releaseGuestReservationPage(
  env: Env,
  input: {
    route: GuestDeletionReceiptV2;
    progress: GuestDeletionProgress;
    pii: DatabaseAdapter;
  }
): Promise<{ cursor: string | null; highWater: string | null; done: boolean }> {
  const { route, progress, pii } = input;
  if (progress.stage !== 'release_reservations' || route.execution.phase !== 'erasure_started')
    throw new Error('guest_reservation_page_invalid');
  const high =
    progress.highWater ??
    (
      await pii.queryOne<{ high: string | null }>(
        `SELECT MAX(operation_id) AS high FROM pii_identity_operations WHERE operation_kind='guest_upgrade' AND tenant_id=? AND user_id=?`,
        [route.tenantId, route.userId],
        { consistencyClass: 'primary_required' }
      )
    )?.high ??
    null;
  if (high === null) return { cursor: null, highWater: null, done: true };
  const row = await pii.queryOne<{
    operation_id: string;
    method: string;
    request_token_hash: string;
    reservation_publication_json: string | null;
    publication_chars: number | string | null;
    created_at: number | string;
  }>(
    `SELECT operation_id, operation_mode AS method, value_sha256 AS request_token_hash,
            CASE WHEN length(projections_json) <= 4096 THEN projections_json ELSE NULL END AS reservation_publication_json,
            length(projections_json) AS publication_chars, created_at
       FROM pii_identity_operations
      WHERE operation_kind = 'guest_upgrade' AND tenant_id = ? AND user_id = ?
        AND operation_id > ? AND operation_id <= ?
      ORDER BY operation_id LIMIT 1`,
    [route.tenantId, route.userId, progress.cursor ?? '', high],
    { consistencyClass: 'primary_required' }
  );
  if (!row) return { cursor: progress.cursor, highWater: high, done: true };
  if (
    utf8Bytes(row.operation_id) > 256 ||
    Number(row.publication_chars) > 4096 ||
    (row.reservation_publication_json !== null &&
      utf8Bytes(row.reservation_publication_json) > 4096)
  )
    throw new Error('guest_reservation_page_invalid');
  if (row.reservation_publication_json) {
    const publication = await validateAccountDirectoryPublication(
      JSON.parse(row.reservation_publication_json) as AccountDirectoryPublication
    );
    if (
      publication.operationId !==
        (row.method === 'email'
          ? `account-email-addition:${row.operation_id}`
          : `guest-upgrade-route:${row.operation_id}`) ||
      publication.idempotencyKey !== row.request_token_hash ||
      publication.tenantId !== route.tenantId ||
      publication.accountId !== route.accountId ||
      publication.routeProjection.accountRouteGeneration !== route.accountRouteGeneration ||
      publication.indexes.length > 6
    )
      throw new Error('guest_reservation_owner_changed');
    const lookupForBucket = await createLookupBucketWriteResolver(env);
    const now = Math.floor(Date.now() / 1000),
      created = Number(row.created_at);
    if (!Number.isSafeInteger(created) || created < 0)
      throw new Error('guest_reservation_page_invalid');
    for (const index of publication.indexes.filter((entry) => entry.indexKind !== 'account_id')) {
      const lookup = (await lookupForBucket(index.virtualBucket)).withSession('first-primary');
      await lookup
        .prepare(
          `INSERT INTO lookup_identifier_claims(claim_kind,virtual_bucket,tenant_id,index_kind,normalization_version,hmac_key_generation,identifier_blind_digest,claim_id,account_id,claim_state,operation_id,lease_expires_at,created_at,updated_at,released_at)
        VALUES('reservation',?,?,?,?,?,?,'',?,'released',?,NULL,?,?,?) ON CONFLICT(claim_kind,virtual_bucket,tenant_id,index_kind,normalization_version,hmac_key_generation,identifier_blind_digest,claim_id)
        DO UPDATE SET claim_state='released',lease_expires_at=NULL,released_at=COALESCE(lookup_identifier_claims.released_at,excluded.released_at),updated_at=excluded.updated_at
        WHERE lookup_identifier_claims.account_id=excluded.account_id AND lookup_identifier_claims.operation_id=excluded.operation_id AND lookup_identifier_claims.claim_state IN ('reserved','released')`
        )
        .bind(
          index.virtualBucket,
          publication.tenantId,
          index.indexKind,
          index.normalizationVersion,
          index.hmacKeyGeneration,
          index.digest,
          publication.accountId,
          publication.operationId,
          created,
          now,
          now
        )
        .run();
      // The write resolver compares fresh primary reflection across a migration's mirror too.
      const identityParams = [
        index.virtualBucket,
        publication.tenantId,
        index.indexKind,
        index.normalizationVersion,
        index.hmacKeyGeneration,
        index.digest,
      ];
      const reflected = await lookup
        .prepare(
          `SELECT virtual_bucket,tenant_id,index_kind,normalization_version,hmac_key_generation,identifier_blind_digest,account_id,operation_id,claim_state FROM lookup_identifier_claims WHERE claim_kind='reservation' AND virtual_bucket=? AND tenant_id=? AND index_kind=? AND normalization_version=? AND hmac_key_generation=? AND identifier_blind_digest=? AND claim_id=''`
        )
        .bind(...identityParams)
        .first<GuestReservationIdentity>();
      const validNumber = (value: unknown) =>
        (typeof value === 'number' ||
          (typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/u.test(value))) &&
        Number.isSafeInteger(Number(value)) &&
        Number(value) >= 0;
      const validIdentity = (value: unknown) =>
        typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u.test(value);
      const matchesIndex = (value: GuestReservationIdentity) =>
        value.tenant_id === publication.tenantId &&
        validNumber(value.virtual_bucket) &&
        Number(value.virtual_bucket) === index.virtualBucket &&
        value.index_kind === index.indexKind &&
        validNumber(value.normalization_version) &&
        Number(value.normalization_version) === index.normalizationVersion &&
        validNumber(value.hmac_key_generation) &&
        Number(value.hmac_key_generation) === index.hmacKeyGeneration &&
        value.identifier_blind_digest === index.digest &&
        validIdentity(value.account_id) &&
        validIdentity(value.operation_id);
      if (!reflected || !matchesIndex(reflected))
        throw new Error('guest_reservation_release_unverified');
      if (
        reflected.account_id === publication.accountId &&
        reflected.operation_id === publication.operationId &&
        reflected.claim_state === 'released'
      ) {
        // One mirror may have committed the same release on an earlier retry. Its original release
        // timestamp can differ; the converged ownership/state proof is the existing owned contract.
        continue;
      }
      // pinReservation precedes reserve: a normal 409 can leave this publication unowned.
      // Only regular, converged different operations are positive non-ownership evidence. The SQL
      // above never changes their rows; future generic old-op replay remains its existing limit.
      if (
        reflected.operation_id === publication.operationId ||
        !['reserved', 'committed', 'releasing', 'released'].includes(reflected.claim_state)
      )
        throw new Error('guest_reservation_release_unverified');
    }
  }
  return { cursor: row.operation_id, highWater: high, done: row.operation_id === high };
}
