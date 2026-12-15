import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types';
import {
  createD1ConsistencyRequest,
  createLookupBlindIndex,
  loadVerifiedLookupBucketAssignmentProvider,
  lookupVirtualBucket,
  LookupRouteResolver,
  parseGuestDevicesJson,
  validateAccountRouteProjection,
  validateAccountDirectoryPublication,
  type AccountDirectoryPublication,
  type ControlLookupHmacRotationSourceShardView,
  type ControlLookupHmacRotationVerificationShardView,
  type ControlLookupHmacRotationView,
  type Env,
  type LookupBlindIndex,
  type LookupBlindIndexKey,
  type ResolvedLookupMembership,
  type AccountRouteProjection,
} from '@authrim/ar-lib-core';
import { LOOKUP_MAX_VIRTUAL_BUCKET } from '@authrim/ar-lib-core/services/lookup-directory/contract';
import type { DirectoryJobProcessor } from './directory-scheduled';
import { createLookupBucketWriteResolver } from './lookup-bucket-write-route';
import { loadLookupHmacRuntimeKeys } from './lookup-hmac-runtime';
import {
  NOT_RETIRED_FOR_ACCOUNT_SQL,
  notRetiredForAccountParams,
} from './account-directory-reservation';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;

interface SourceCursor {
  afterCreatedAt: number;
  afterId: string;
}

interface VerificationCursor {
  afterVirtualBucket: number;
  afterIndexKind: string;
  afterNormalizationVersion: number;
  afterIdentifierBlindDigest: string;
  afterTenantId: string;
  afterAccountId: string;
}

interface CoreSourceRow {
  id: string;
  tenant_id: string;
  user_id: string;
  created_at: number | string;
  account_route_generation: number | string;
  payload_json: string;
}

interface EmailSourceRow {
  id: string;
  tenant_id: string;
  owner_id: string;
  email: string;
  created_at: number | string;
}

interface ExternalSubjectSourceRow {
  id: string;
  authority_id: string;
  authority_kind: 'linked_identity' | 'passkey' | 'anonymous_device';
  tenant_id: string;
  user_id: string;
  provider_id: string;
  provider_user_id: string;
  linked_at: number | string;
}

type SourceRow = CoreSourceRow | EmailSourceRow | ExternalSubjectSourceRow;

interface LookupReflectionRow {
  tenant_id: string;
  account_id: string;
  route_projection_json: string;
  lifecycle_state: string;
}

interface ReservationReflectionRow {
  account_id: string;
  claim_state: string;
  created_at?: number | string;
}

interface VerificationRow {
  virtual_bucket: number | string;
  index_kind: 'account_id' | 'email_exact' | 'external_subject';
  normalization_version: number | string;
  hmac_key_generation: number | string;
  identifier_blind_digest: string;
  tenant_id: string;
  account_id: string;
  route_schema_version: number | string;
  account_route_generation: number | string;
  required_binding_route_generation: number | string;
  residency_policy_id: string;
  route_projection_json: string;
  tenant_lifecycle_state: string;
  runtime_route_status: string;
  lifecycle_state: string;
}

interface VerificationFlags {
  currentRowsValid: boolean;
  reservationsValid: boolean;
  routeReferencesValid: boolean;
}

function integer(value: unknown, minimum: number, code: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) throw new Error(code);
  return parsed;
}

function identifier(value: unknown, code: string): string {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) throw new Error(code);
  return value;
}

function binding(env: Env, bindingRef: string, code: string): D1Database {
  if (!/^[A-Z][A-Z0-9_]{0,127}$/u.test(bindingRef)) throw new Error(code);
  const value = (env as unknown as Record<string, unknown>)[bindingRef];
  if (!value || typeof value !== 'object') throw new Error(code);
  const candidate = value as Partial<D1Database>;
  if (
    typeof candidate.prepare !== 'function' ||
    typeof candidate.batch !== 'function' ||
    typeof candidate.withSession !== 'function'
  ) {
    throw new Error(code);
  }
  return value as D1Database;
}

function primary(database: D1Database): D1DatabaseSession {
  if (typeof database.withSession !== 'function') throw new Error('d1_sessions_api_required');
  return database.withSession('first-primary');
}

function cursor(value: Record<string, unknown>): SourceCursor {
  if (Object.keys(value).length === 0) return { afterCreatedAt: 0, afterId: '' };
  if (
    Object.keys(value).length !== 2 ||
    Object.keys(value).some((key) => !['after_created_at', 'after_id'].includes(key))
  ) {
    throw new Error('lookup_hmac_reindex_cursor_invalid');
  }
  const afterCreatedAt = integer(value.after_created_at, 0, 'lookup_hmac_reindex_cursor_invalid');
  const afterId = value.after_id;
  if (typeof afterId !== 'string' || (afterId !== '' && !SAFE_ID.test(afterId))) {
    throw new Error('lookup_hmac_reindex_cursor_invalid');
  }
  return { afterCreatedAt, afterId };
}

function encodedCursor(value: SourceCursor): Record<string, unknown> {
  return { after_created_at: value.afterCreatedAt, after_id: value.afterId };
}

function verificationCursor(value: Record<string, unknown>): VerificationCursor | null {
  if (Object.keys(value).length === 0) return null;
  const expectedKeys = [
    'after_virtual_bucket',
    'after_index_kind',
    'after_normalization_version',
    'after_identifier_blind_digest',
    'after_tenant_id',
    'after_account_id',
  ];
  if (
    Object.keys(value).length !== expectedKeys.length ||
    Object.keys(value).some((key) => !expectedKeys.includes(key))
  ) {
    throw new Error('lookup_hmac_verification_cursor_invalid');
  }
  const afterVirtualBucket = integer(
    value.after_virtual_bucket,
    0,
    'lookup_hmac_verification_cursor_invalid'
  );
  if (afterVirtualBucket > LOOKUP_MAX_VIRTUAL_BUCKET) {
    throw new Error('lookup_hmac_verification_cursor_invalid');
  }
  const afterNormalizationVersion = integer(
    value.after_normalization_version,
    1,
    'lookup_hmac_verification_cursor_invalid'
  );
  if (
    typeof value.after_index_kind !== 'string' ||
    !['account_id', 'email_exact', 'external_subject'].includes(value.after_index_kind) ||
    typeof value.after_identifier_blind_digest !== 'string' ||
    value.after_identifier_blind_digest.length === 0 ||
    value.after_identifier_blind_digest.length > 256 ||
    typeof value.after_tenant_id !== 'string' ||
    value.after_tenant_id.length === 0 ||
    value.after_tenant_id.length > 256 ||
    typeof value.after_account_id !== 'string' ||
    value.after_account_id.length === 0 ||
    value.after_account_id.length > 256
  ) {
    throw new Error('lookup_hmac_verification_cursor_invalid');
  }
  return {
    afterVirtualBucket,
    afterIndexKind: value.after_index_kind,
    afterNormalizationVersion,
    afterIdentifierBlindDigest: value.after_identifier_blind_digest,
    afterTenantId: value.after_tenant_id,
    afterAccountId: value.after_account_id,
  };
}

function encodedVerificationCursor(value: VerificationCursor | null): Record<string, unknown> {
  if (!value) return {};
  return {
    after_virtual_bucket: value.afterVirtualBucket,
    after_index_kind: value.afterIndexKind,
    after_normalization_version: value.afterNormalizationVersion,
    after_identifier_blind_digest: value.afterIdentifierBlindDigest,
    after_tenant_id: value.afterTenantId,
    after_account_id: value.afterAccountId,
  };
}

function accountId(userId: string): string {
  return `account:${identifier(userId, 'lookup_hmac_reindex_user_invalid')}`;
}

function sourceTimestamp(row: SourceRow, sourceKind: string): number {
  return integer(
    sourceKind === 'external_subject'
      ? (row as ExternalSubjectSourceRow).linked_at
      : (row as CoreSourceRow | EmailSourceRow).created_at,
    1,
    'lookup_hmac_reindex_source_time_invalid'
  );
}

function sourceId(row: SourceRow): string {
  return identifier(row.id, 'lookup_hmac_reindex_source_id_invalid');
}

function sourceQuery(source: ControlLookupHmacRotationSourceShardView): string {
  switch (source.sourceKind) {
    case 'account_id':
      return `SELECT account.id, account.tenant_id, account.user_id,
                     account.created_at, account.account_route_generation, outbox.payload_json
                FROM identity_accounts account
                JOIN core_event_outbox outbox
                  ON outbox.tenant_id = account.tenant_id
                 AND outbox.outbox_kind = 'account_routing'
                 AND outbox.subject_id = account.id
                 AND outbox.event_type = 'account_created'
                 AND outbox.route_generation = account.account_route_generation
               WHERE account.lifecycle_state = 'active'
                 AND account.directory_publication_state = 'active'
                 AND outbox.status = 'succeeded'
                 AND account.created_at < ?
                 AND (account.created_at > ? OR (account.created_at = ? AND account.id > ?))
               ORDER BY account.created_at, account.id LIMIT ?`;
    case 'email_exact':
      return `SELECT account_id AS id, tenant_id, user_id AS owner_id, email, created_at
                FROM account_pii_records
               WHERE email IS NOT NULL AND email <> ''
                 AND lifecycle_state = 'active' AND created_at < ?
                 AND (created_at > ? OR (created_at = ? AND account_id > ?))
               ORDER BY created_at, account_id LIMIT ?`;
    case 'external_subject':
      if (source.dataRole === 'tenant_pii') {
        return `SELECT 'linked:' || id AS id, id AS authority_id,
                       'linked_identity' AS authority_kind,
                       tenant_id, user_id, provider_id, provider_user_id, linked_at
                  FROM linked_identities
                 WHERE linked_at < ?
                   AND (linked_at > ? OR (linked_at = ? AND 'linked:' || id > ?))
                 ORDER BY linked_at, 'linked:' || id LIMIT ?`;
      }
      return `SELECT 'passkey:' || id AS id, id AS authority_id,
                     'passkey' AS authority_kind,
                     tenant_id, user_id,
                     'urn:authrim:passkey:' || lower(rp_id) AS provider_id,
                     credential_id AS provider_user_id, created_at AS linked_at
                FROM passkeys
               WHERE rp_id IS NOT NULL AND rp_id <> ''
                 AND created_at < ?
                 AND (created_at > ? OR (created_at = ? AND 'passkey:' || id > ?))
               ORDER BY created_at, 'passkey:' || id LIMIT ?`;
  }
}

async function sourceRows(
  source: ControlLookupHmacRotationSourceShardView,
  session: D1DatabaseSession,
  sourceCursor: SourceCursor,
  limit: number
): Promise<SourceRow[]> {
  const result = await session
    .prepare(sourceQuery(source))
    .bind(
      source.cutoffAt,
      sourceCursor.afterCreatedAt,
      sourceCursor.afterCreatedAt,
      sourceCursor.afterId,
      limit
    )
    .all<SourceRow>();
  if (source.sourceKind !== 'external_subject' || source.dataRole === 'tenant_pii') {
    return result.results;
  }
  const guestResult = await session
    .prepare(
      `SELECT tenant_id, user_id, primary_device_id, primary_resume_credential_hash,
              devices_json, created_at, updated_at
         FROM guest_accounts
        WHERE devices_json <> '[]' OR primary_resume_credential_hash IS NOT NULL`
    )
    .bind()
    .all<{
      tenant_id: string;
      user_id: string;
      primary_device_id: string | null;
      primary_resume_credential_hash: string | null;
      devices_json: string;
      created_at: number | string;
      updated_at: number | string;
    }>();
  const anonymousRows: ExternalSubjectSourceRow[] = [];
  for (const guest of guestResult.results) {
    const devices = parseGuestDevicesJson(guest.devices_json, guest);
    for (const device of devices) {
      if (device.is_active !== 1 || !device.resume_credential_hash) continue;
      const syntheticId = `anonymous:${device.id}`;
      if (device.created_at >= source.cutoffAt) continue;
      if (
        device.created_at < sourceCursor.afterCreatedAt ||
        (device.created_at === sourceCursor.afterCreatedAt && syntheticId <= sourceCursor.afterId)
      ) {
        continue;
      }
      anonymousRows.push({
        id: syntheticId,
        authority_id: device.id,
        authority_kind: 'anonymous_device',
        tenant_id: guest.tenant_id,
        user_id: guest.user_id,
        provider_id: 'urn:authrim:guest-resume:v1',
        provider_user_id: device.resume_credential_hash,
        linked_at: device.created_at,
      });
    }
  }
  const merged = [...(result.results as ExternalSubjectSourceRow[]), ...anonymousRows];
  merged.sort((left, right) => {
    const leftAt = Number(left.linked_at);
    const rightAt = Number(right.linked_at);
    if (leftAt !== rightAt) return leftAt - rightAt;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
  return merged.slice(0, limit);
}

function currentAndSourceKeys(
  operation: ControlLookupHmacRotationView,
  keys: Awaited<ReturnType<typeof loadLookupHmacRuntimeKeys>>
): { current: LookupBlindIndexKey; source: LookupBlindIndexKey } {
  const current = keys.readKeys.find((key) => key.generation === operation.candidate.generation);
  const source = keys.readKeys.find((key) => key.generation === operation.source.generation);
  if (
    !current ||
    !source ||
    keys.state.current.generation !== operation.candidate.generation ||
    keys.state.previous?.generation !== operation.source.generation ||
    !['dual_read', 'reindexing', 'verifying'].includes(keys.state.rotationState)
  ) {
    throw new Error('lookup_hmac_reindex_key_state_mismatch');
  }
  return { current, source };
}

function publicationFromCoreRow(
  row: CoreSourceRow,
  source: ControlLookupHmacRotationSourceShardView
): Promise<AccountDirectoryPublication> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload_json) as unknown;
  } catch {
    throw new Error('lookup_hmac_reindex_publication_invalid');
  }
  return validateAccountDirectoryPublication(parsed as AccountDirectoryPublication).then(
    (publication) => {
      const target = publication.routeProjection.targets.filter(
        (candidate) => candidate.dataRole === 'tenant_core/users'
      );
      if (
        publication.tenantId !== row.tenant_id ||
        publication.accountId !== row.id ||
        row.id !== accountId(row.user_id) ||
        publication.routeProjection.accountRouteGeneration !==
          integer(row.account_route_generation, 1, 'lookup_hmac_reindex_route_invalid') ||
        target.length !== 1 ||
        target[0].shardId !== source.shardId ||
        target[0].bindingRef !== source.bindingRef ||
        target[0].requiredBindingRouteGeneration > source.routeGeneration
      ) {
        throw new Error('lookup_hmac_reindex_route_invalid');
      }
      return publication;
    }
  );
}

async function accountMembership(
  env: Env,
  source: ControlLookupHmacRotationSourceShardView,
  tenantId: string,
  userId: string,
  sourceKey: LookupBlindIndexKey,
  resolver: LookupRouteResolver
): Promise<ResolvedLookupMembership> {
  const expectedAccountId = accountId(userId);
  const index = await createLookupBlindIndex('account_id', expectedAccountId, sourceKey);
  const memberships = (
    await resolver.resolveMemberships({
      indexes: [index],
      consistency: createD1ConsistencyRequest('primary_required'),
    })
  ).filter(
    (membership) => membership.tenantId === tenantId && membership.accountId === expectedAccountId
  );
  if (memberships.length !== 1) throw new Error('lookup_hmac_reindex_account_route_missing');
  const membership = memberships[0];
  const sourceTarget = membership.routeProjection.targets.filter(
    (target) => target.dataRole === source.dataRole
  );
  if (
    sourceTarget.length !== 1 ||
    sourceTarget[0].shardId !== source.shardId ||
    sourceTarget[0].bindingRef !== source.bindingRef ||
    sourceTarget[0].requiredBindingRouteGeneration > source.routeGeneration
  ) {
    throw new Error('lookup_hmac_reindex_source_route_mismatch');
  }
  const coreTarget = membership.routeProjection.targets.filter(
    (target) => target.dataRole === 'tenant_core/users'
  );
  if (coreTarget.length !== 1) throw new Error('lookup_hmac_reindex_core_route_invalid');
  const core = primary(
    binding(env, coreTarget[0].bindingRef, 'lookup_hmac_reindex_core_unavailable')
  );
  const row = await core
    .prepare(
      `SELECT account.id, account.tenant_id, account.user_id,
              account.created_at, account.account_route_generation, outbox.payload_json
         FROM identity_accounts account
         JOIN core_event_outbox outbox
           ON outbox.tenant_id = account.tenant_id
          AND outbox.outbox_kind = 'account_routing'
          AND outbox.subject_id = account.id
          AND outbox.event_type = 'account_created'
          AND outbox.route_generation = account.account_route_generation
        WHERE account.tenant_id = ? AND account.id = ?
          AND account.lifecycle_state = 'active'
          AND account.directory_publication_state = 'active'
          AND outbox.status = 'succeeded'`
    )
    .bind(tenantId, expectedAccountId)
    .first<CoreSourceRow>();
  if (!row) throw new Error('lookup_hmac_reindex_core_account_missing');
  const publication = await validateAccountDirectoryPublication(
    JSON.parse(row.payload_json) as AccountDirectoryPublication
  );
  if (
    JSON.stringify(publication.routeProjection) !== JSON.stringify(membership.routeProjection) ||
    publication.accountId !== expectedAccountId ||
    publication.tenantId !== tenantId
  ) {
    throw new Error('lookup_hmac_reindex_core_route_mismatch');
  }
  return membership;
}

function rawIdentifier(
  sourceKind: ControlLookupHmacRotationSourceShardView['sourceKind'],
  row: SourceRow
): {
  tenantId: string;
  accountId: string;
  value: string | { issuer: string; subject: string };
} {
  if (sourceKind === 'account_id') {
    const core = row as CoreSourceRow;
    return { tenantId: core.tenant_id, accountId: core.id, value: core.id };
  }
  if (sourceKind === 'email_exact') {
    const emailRow = row as EmailSourceRow;
    if (typeof emailRow.email !== 'string' || emailRow.email.length === 0) {
      throw new Error('lookup_hmac_reindex_email_invalid');
    }
    return {
      tenantId: emailRow.tenant_id,
      accountId: accountId(emailRow.owner_id),
      value: emailRow.email,
    };
  }
  const external = row as ExternalSubjectSourceRow;
  return {
    tenantId: external.tenant_id,
    accountId: accountId(external.user_id),
    value: { issuer: external.provider_id, subject: external.provider_user_id },
  };
}

/**
 * Checks that the source generation's reservation is committed for this account and returns when
 * it was acquired (null for an account id, which has no reservation). The new generation's
 * reservation inherits that time: it is the same claim on the same identifier, and a removal
 * decides what it may release by the time a reservation was acquired (see
 * AccountDirectoryRemovalCoordinator).
 */
async function verifySourceReservation(input: {
  lookupForBucket: (virtualBucket: number) => Promise<D1Database>;
  sourceIndex: LookupBlindIndex;
  tenantId: string;
  accountId: string;
}): Promise<number | null> {
  if (input.sourceIndex.indexKind === 'account_id') return null;
  const row = await primary(await input.lookupForBucket(input.sourceIndex.virtualBucket))
    .prepare(
      `SELECT account_id, claim_state, created_at FROM lookup_identifier_claims
        WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
          AND index_kind = ? AND normalization_version = ? AND hmac_key_generation = ?
          AND identifier_blind_digest = ? AND claim_id = ''`
    )
    .bind(
      input.sourceIndex.virtualBucket,
      input.tenantId,
      input.sourceIndex.indexKind,
      input.sourceIndex.normalizationVersion,
      input.sourceIndex.hmacKeyGeneration,
      input.sourceIndex.digest
    )
    .first<ReservationReflectionRow>();
  if (row?.account_id !== input.accountId || row.claim_state !== 'committed') {
    throw new Error('lookup_hmac_reindex_source_reservation_invalid');
  }
  const createdAt = Number(row.created_at);
  return Number.isSafeInteger(createdAt) && createdAt >= 1 ? createdAt : null;
}

/**
 * Whether the account's route of the identifier in the current generation is retired (its
 * deletion retired it, spec §4 T). Such an index is finished for the reindex: it is never
 * reserved or projected for the account again, and a deleted account's source row is on its way
 * out (or already erased).
 */
async function currentIndexRetired(input: {
  lookupForBucket: (virtualBucket: number) => Promise<D1Database>;
  currentIndex: LookupBlindIndex;
  tenantId: string;
  accountId: string;
}): Promise<boolean> {
  const row = await primary(await input.lookupForBucket(input.currentIndex.virtualBucket))
    .prepare(`SELECT CASE WHEN ${NOT_RETIRED_FOR_ACCOUNT_SQL} THEN 0 ELSE 1 END AS retired`)
    .bind(...notRetiredForAccountParams(input.tenantId, input.accountId, input.currentIndex))
    .first<{ retired: number | string }>();
  return Number(row?.retired) === 1;
}

async function upsertCurrentIdentifier(input: {
  lookupForBucket: (virtualBucket: number) => Promise<D1Database>;
  operationId: string;
  currentIndex: LookupBlindIndex;
  tenantId: string;
  accountId: string;
  routeProjection: AccountDirectoryPublication['routeProjection'];
  now: number;
  /** When the source generation's reservation was acquired; the new reservation takes that time. */
  sourceReservationCreatedAt: number | null;
}): Promise<'projected' | 'reservation_not_committed'> {
  const lookup = primary(await input.lookupForBucket(input.currentIndex.virtualBucket));
  if (input.currentIndex.indexKind !== 'account_id') {
    await lookup
      .prepare(
        `INSERT INTO lookup_identifier_claims (
           claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
           hmac_key_generation, identifier_blind_digest, claim_id, account_id,
           claim_state, operation_id, committed_at, created_at, updated_at
         ) SELECT 'reservation', ?, ?, ?, ?, ?, ?, '', ?, 'committed', ?, ?, ?, ?
            WHERE ${NOT_RETIRED_FOR_ACCOUNT_SQL}
         ON CONFLICT (
           claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
           hmac_key_generation, identifier_blind_digest, claim_id
         ) DO NOTHING`
      )
      .bind(
        input.currentIndex.virtualBucket,
        input.tenantId,
        input.currentIndex.indexKind,
        input.currentIndex.normalizationVersion,
        input.currentIndex.hmacKeyGeneration,
        input.currentIndex.digest,
        input.accountId,
        `hmac-reindex:${input.operationId}`,
        input.now,
        // Not the time of the reindex: a reservation that looks newer than a removal prepared
        // before it was created is taken for a later add, and that removal leaves it behind.
        Math.min(input.sourceReservationCreatedAt ?? input.now, input.now),
        input.now,
        ...notRetiredForAccountParams(input.tenantId, input.accountId, input.currentIndex)
      )
      .run();
    const reservation = await lookup
      .prepare(
        `SELECT account_id, claim_state FROM lookup_identifier_claims
          WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
            AND index_kind = ? AND normalization_version = ? AND hmac_key_generation = ?
            AND identifier_blind_digest = ? AND claim_id = ''`
      )
      .bind(
        input.currentIndex.virtualBucket,
        input.tenantId,
        input.currentIndex.indexKind,
        input.currentIndex.normalizationVersion,
        input.currentIndex.hmacKeyGeneration,
        input.currentIndex.digest
      )
      .first<ReservationReflectionRow>();
    if (reservation?.account_id !== input.accountId || reservation.claim_state !== 'committed') {
      throw new Error('lookup_hmac_reindex_reservation_conflict');
    }
  }
  const projection = JSON.stringify(input.routeProjection);
  // A retired route of this account (its deletion retired the index) is never revived: every
  // write below reads that in its own statement (see currentIndexRetired for the check before).
  const retiredParams = notRetiredForAccountParams(
    input.tenantId,
    input.accountId,
    input.currentIndex
  );
  const publicationCounter = await lookup
    .prepare(`SELECT 1 AS present FROM lookup_bucket_counters WHERE virtual_bucket = ?`)
    .bind(input.currentIndex.virtualBucket)
    .first<{ present: number }>();
  if (publicationCounter?.present !== 1) {
    throw new Error('lookup_hmac_reindex_publication_counter_missing');
  }
  // A route is written only while the account's reservation of the identifier is still committed,
  // read in the same statement (the shape of OWNS_RESERVATION_SQL in the directory coordinator).
  const reservationParams =
    input.currentIndex.indexKind === 'account_id'
      ? []
      : [
          input.currentIndex.virtualBucket,
          input.tenantId,
          input.currentIndex.indexKind,
          input.currentIndex.normalizationVersion,
          input.currentIndex.hmacKeyGeneration,
          input.currentIndex.digest,
          input.accountId,
        ];
  const holdsReservation =
    input.currentIndex.indexKind === 'account_id'
      ? '1 = 1'
      : `EXISTS (
           SELECT 1 FROM lookup_identifier_claims reservation
            WHERE reservation.claim_kind = 'reservation'
              AND reservation.virtual_bucket = ? AND reservation.tenant_id = ?
              AND reservation.index_kind = ? AND reservation.normalization_version = ?
              AND reservation.hmac_key_generation = ? AND reservation.identifier_blind_digest = ?
              AND reservation.claim_id = ''
              AND reservation.account_id = ? AND reservation.claim_state = 'committed'
         )`;
  await lookup.batch([
    lookup
      .prepare(
        `UPDATE lookup_bucket_counters
            SET estimated_active_identifier_count = estimated_active_identifier_count + 1,
                reconciliation_cursor = 'identifier-batch',
                reconciliation_error_code = NULL,
                updated_at = ?,
                successful_route_publication_count = successful_route_publication_count + 1,
                publication_counter_updated_at = CASE
                  WHEN publication_counter_updated_at >= ? THEN publication_counter_updated_at
                  ELSE ?
                END
          WHERE virtual_bucket = ?
            AND (
              NOT EXISTS (
                SELECT 1 FROM lookup_identifiers
                 WHERE virtual_bucket = ? AND index_kind = ? AND normalization_version = ?
                   AND hmac_key_generation = ? AND identifier_blind_digest = ?
                   AND tenant_id = ? AND account_id = ?
              )
              OR EXISTS (
                SELECT 1 FROM lookup_identifiers
                 WHERE virtual_bucket = ? AND index_kind = ? AND normalization_version = ?
                   AND hmac_key_generation = ? AND identifier_blind_digest = ?
                   AND tenant_id = ? AND account_id = ?
                   AND lifecycle_state <> 'active' AND retired_at IS NULL
                   AND route_projection_json = ? AND account_route_generation = ?
              )
            )
            AND ${holdsReservation}
            AND ${NOT_RETIRED_FOR_ACCOUNT_SQL}`
      )
      .bind(
        input.now,
        input.now,
        input.now,
        input.currentIndex.virtualBucket,
        input.currentIndex.virtualBucket,
        input.currentIndex.indexKind,
        input.currentIndex.normalizationVersion,
        input.currentIndex.hmacKeyGeneration,
        input.currentIndex.digest,
        input.tenantId,
        input.accountId,
        input.currentIndex.virtualBucket,
        input.currentIndex.indexKind,
        input.currentIndex.normalizationVersion,
        input.currentIndex.hmacKeyGeneration,
        input.currentIndex.digest,
        input.tenantId,
        input.accountId,
        projection,
        input.routeProjection.accountRouteGeneration,
        ...reservationParams,
        ...retiredParams
      ),
    lookup
      .prepare(
        `INSERT INTO lookup_identifiers (
         virtual_bucket, index_kind, normalization_version, hmac_key_generation,
         identifier_blind_digest, tenant_id, account_id, route_schema_version,
         account_route_generation, required_binding_route_generation, residency_policy_id,
         route_projection_json, tenant_lifecycle_state, runtime_route_status,
         lifecycle_state, created_at, updated_at
       ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'active', 'active', ?, ?
        WHERE ${holdsReservation} AND ${NOT_RETIRED_FOR_ACCOUNT_SQL}
       ON CONFLICT(
         virtual_bucket, index_kind, normalization_version, hmac_key_generation,
         identifier_blind_digest, tenant_id, account_id
       ) DO UPDATE SET lifecycle_state = 'active', disabled_at = NULL, updated_at = excluded.updated_at
       WHERE lookup_identifiers.route_projection_json = excluded.route_projection_json
         AND lookup_identifiers.account_route_generation = excluded.account_route_generation
         AND lookup_identifiers.retired_at IS NULL`
      )
      .bind(
        input.currentIndex.virtualBucket,
        input.currentIndex.indexKind,
        input.currentIndex.normalizationVersion,
        input.currentIndex.hmacKeyGeneration,
        input.currentIndex.digest,
        input.tenantId,
        input.accountId,
        input.routeProjection.schemaVersion,
        input.routeProjection.accountRouteGeneration,
        Math.max(
          ...input.routeProjection.targets.map((target) => target.requiredBindingRouteGeneration)
        ),
        input.routeProjection.residencyPolicyId,
        projection,
        input.now,
        input.now,
        ...reservationParams,
        ...retiredParams
      ),
  ]);
  if (input.currentIndex.indexKind !== 'account_id') {
    // The reservation can be released between the check above and the batch (the email
    // replacement releases the old address when it completes, and a removal does too): the batch
    // then wrote nothing, and this identifier is finished as far as the directory is concerned.
    // The authority check that follows decides what else is left to do.
    const held = await lookup
      .prepare(
        `SELECT account_id, claim_state FROM lookup_identifier_claims
          WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
            AND index_kind = ? AND normalization_version = ? AND hmac_key_generation = ?
            AND identifier_blind_digest = ? AND claim_id = ''`
      )
      .bind(...reservationParams.slice(0, 6))
      .first<ReservationReflectionRow>();
    if (held?.account_id !== input.accountId || held.claim_state !== 'committed') {
      return 'reservation_not_committed';
    }
  }
  const reflected = await lookup
    .prepare(
      `SELECT tenant_id, account_id, route_projection_json, lifecycle_state
         FROM lookup_identifiers
        WHERE virtual_bucket = ? AND index_kind = ? AND normalization_version = ?
          AND hmac_key_generation = ? AND identifier_blind_digest = ?
          AND tenant_id = ? AND account_id = ?`
    )
    .bind(
      input.currentIndex.virtualBucket,
      input.currentIndex.indexKind,
      input.currentIndex.normalizationVersion,
      input.currentIndex.hmacKeyGeneration,
      input.currentIndex.digest,
      input.tenantId,
      input.accountId
    )
    .first<LookupReflectionRow>();
  if (
    reflected?.tenant_id !== input.tenantId ||
    reflected.account_id !== input.accountId ||
    reflected.route_projection_json !== projection ||
    reflected.lifecycle_state !== 'active'
  ) {
    throw new Error('lookup_hmac_reindex_reflection_failed');
  }
  return 'projected';
}

async function sourceStillAuthoritative(
  source: ControlLookupHmacRotationSourceShardView,
  session: D1DatabaseSession,
  row: SourceRow
): Promise<boolean> {
  if (source.sourceKind === 'account_id') {
    const core = row as CoreSourceRow;
    const reflected = await session
      .prepare(
        `SELECT account.account_route_generation, outbox.payload_json
           FROM identity_accounts account
           JOIN core_event_outbox outbox
             ON outbox.tenant_id = account.tenant_id
            AND outbox.outbox_kind = 'account_routing'
            AND outbox.subject_id = account.id
            AND outbox.event_type = 'account_created'
            AND outbox.route_generation = account.account_route_generation
          WHERE account.tenant_id = ? AND account.id = ?
            AND account.lifecycle_state = 'active'
            AND account.directory_publication_state = 'active'
            AND outbox.status = 'succeeded'`
      )
      .bind(core.tenant_id, core.id)
      .first<{ account_route_generation: number | string; payload_json: string }>();
    return (
      reflected !== null &&
      integer(reflected.account_route_generation, 1, 'lookup_hmac_reindex_route_invalid') ===
        integer(core.account_route_generation, 1, 'lookup_hmac_reindex_route_invalid') &&
      reflected.payload_json === core.payload_json
    );
  }
  if (source.sourceKind === 'email_exact') {
    const emailRow = row as EmailSourceRow;
    const reflected = await session
      .prepare(
        `SELECT account_id AS id FROM account_pii_records
          WHERE account_id = ? AND tenant_id = ? AND user_id = ?
            AND email = ? AND lifecycle_state = 'active'`
      )
      .bind(emailRow.id, emailRow.tenant_id, emailRow.owner_id, emailRow.email)
      .first<{ id: string }>();
    return reflected?.id === emailRow.id;
  }
  const external = row as ExternalSubjectSourceRow;
  if (external.authority_kind === 'passkey') {
    const reflected = await session
      .prepare(
        `SELECT id FROM passkeys
          WHERE id = ? AND tenant_id = ? AND user_id = ? AND credential_id = ?
            AND rp_id = ?`
      )
      .bind(
        external.authority_id,
        external.tenant_id,
        external.user_id,
        external.provider_user_id,
        external.provider_id.slice('urn:authrim:passkey:'.length)
      )
      .first<{ id: string }>();
    return reflected?.id === external.authority_id;
  }
  if (external.authority_kind === 'anonymous_device') {
    const guest = await session
      .prepare(
        `SELECT primary_device_id, primary_resume_credential_hash, devices_json, created_at, updated_at
           FROM guest_accounts
          WHERE tenant_id = ? AND user_id = ?`
      )
      .bind(external.tenant_id, external.user_id)
      .first<{
        primary_device_id: string | null;
        primary_resume_credential_hash: string | null;
        devices_json: string;
        created_at: number | string;
        updated_at: number | string;
      }>();
    if (!guest) return false;
    return parseGuestDevicesJson(guest.devices_json, guest).some(
      (device) =>
        device.id === external.authority_id &&
        device.resume_credential_hash === external.provider_user_id &&
        device.is_active === 1
    );
  }
  const reflected = await session
    .prepare(
      `SELECT id FROM linked_identities
        WHERE id = ? AND tenant_id = ? AND user_id = ? AND provider_id = ?
          AND provider_user_id = ?`
    )
    .bind(
      external.authority_id,
      external.tenant_id,
      external.user_id,
      external.provider_id,
      external.provider_user_id
    )
    .first<{ id: string }>();
  return reflected?.id === external.authority_id;
}

/**
 * An email replacement that has not finished owns the old address in the directory: it moves the
 * old reservation to 'releasing' itself, releases it only once the new address is verified, and
 * verifies that release by account. The old address leaving the authority is that replacement's
 * own switch, not a stale projection, so the reindex must not release (or touch) the row: another
 * account could take the address before the replacement completes, and the replacement would
 * then stop in blocked_forward_repair. The replacement records the blind digests it will release
 * in the same database as the email values the reindex reads, so one read decides it. Only email
 * values can be replaced this way among the reindex sources (the other replaceable identifier,
 * a SCIM user name, is not a reindex source), so no other source kind is checked.
 */
async function unfinishedEmailReplacementOwns(
  source: ControlLookupHmacRotationSourceShardView,
  session: D1DatabaseSession,
  input: { tenantId: string; accountId: string; index: LookupBlindIndex }
): Promise<boolean> {
  if (source.sourceKind !== 'email_exact') return false;
  const rows = await session
    .prepare(
      `SELECT projections_json
         FROM pii_identity_operations
        WHERE operation_kind = 'identifier_replacement'
          AND tenant_id = ? AND account_id IN (?, ?)
          AND identifier_kind = 'email_exact'
          AND state NOT IN ('completed', 'canceled')`
    )
    .bind(input.tenantId, input.accountId, input.accountId.replace(/^account:/, ''))
    .all<{ projections_json: string | null }>();
  for (const row of rows.results ?? []) {
    if (!row.projections_json) continue;
    try {
      const parsed = JSON.parse(row.projections_json) as Array<{
        identifier_side?: string;
        hmac_key_generation?: number;
        normalization_version?: number;
        virtual_bucket?: number;
        blind_digest?: string;
      }>;
      if (
        Array.isArray(parsed) &&
        parsed.some(
          (projection) =>
            projection.identifier_side === 'old' &&
            projection.hmac_key_generation === input.index.hmacKeyGeneration &&
            projection.normalization_version === input.index.normalizationVersion &&
            projection.virtual_bucket === input.index.virtualBucket &&
            projection.blind_digest === input.index.digest
        )
      ) {
        return true;
      }
    } catch {
      // Ignore malformed JSON row
    }
  }
  return false;
}

/**
 * The authority no longer has the identifier this run projected into the new generation: take the
 * projection back. The route is disabled, and the reservation this run created is released (not
 * left in `releasing`, which nothing advances for a reindex row, and which would refuse every
 * later add of the identifier). A reservation held by another operation is not ours to release:
 * its holder removes it, and then the route stays as that holder's.
 */
async function disableStaleCurrentIdentifier(input: {
  lookupForBucket: (virtualBucket: number) => Promise<D1Database>;
  operationId: string;
  index: LookupBlindIndex;
  tenantId: string;
  accountId: string;
  now: number;
}): Promise<void> {
  const lookup = primary(await input.lookupForBucket(input.index.virtualBucket));
  const reindexOperationId = `hmac-reindex:${input.operationId}`;
  const key = [
    input.index.virtualBucket,
    input.tenantId,
    input.index.indexKind,
    input.index.normalizationVersion,
    input.index.hmacKeyGeneration,
    input.index.digest,
  ];
  const statements = [
    lookup
      .prepare(
        `UPDATE lookup_bucket_counters
            SET estimated_active_identifier_count = CASE
                  WHEN estimated_active_identifier_count > 0
                  THEN estimated_active_identifier_count - 1
                  ELSE 0
                END,
                reconciliation_cursor = 'identifier-batch',
                reconciliation_error_code = NULL,
                updated_at = ?
          WHERE virtual_bucket = ?
            AND EXISTS (
              SELECT 1 FROM lookup_identifiers
               WHERE virtual_bucket = ? AND index_kind = ? AND normalization_version = ?
                 AND hmac_key_generation = ? AND identifier_blind_digest = ?
                 AND tenant_id = ? AND account_id = ? AND lifecycle_state = 'active'
                 AND NOT EXISTS (
                   SELECT 1 FROM lookup_identifier_claims reservation
                    WHERE reservation.claim_kind = 'reservation'
                      AND reservation.virtual_bucket = lookup_identifiers.virtual_bucket
                      AND reservation.tenant_id = lookup_identifiers.tenant_id
                      AND reservation.index_kind = lookup_identifiers.index_kind
                      AND reservation.normalization_version = lookup_identifiers.normalization_version
                      AND reservation.hmac_key_generation = lookup_identifiers.hmac_key_generation
                      AND reservation.identifier_blind_digest = lookup_identifiers.identifier_blind_digest
                      AND reservation.claim_id = ''
                      AND reservation.account_id = lookup_identifiers.account_id
                      AND reservation.operation_id <> ?
                      AND reservation.claim_state IN ('reserved', 'committed')
                 )
            )`
      )
      .bind(
        input.now,
        input.index.virtualBucket,
        input.index.virtualBucket,
        input.index.indexKind,
        input.index.normalizationVersion,
        input.index.hmacKeyGeneration,
        input.index.digest,
        input.tenantId,
        input.accountId,
        reindexOperationId
      ),
    lookup
      .prepare(
        `UPDATE lookup_identifiers
            SET lifecycle_state = 'disabled', disabled_at = ?, updated_at = ?
          WHERE virtual_bucket = ? AND index_kind = ? AND normalization_version = ?
            AND hmac_key_generation = ? AND identifier_blind_digest = ?
            AND tenant_id = ? AND account_id = ? AND lifecycle_state = 'active'
            AND NOT EXISTS (
              SELECT 1 FROM lookup_identifier_claims reservation
               WHERE reservation.claim_kind = 'reservation'
                 AND reservation.virtual_bucket = lookup_identifiers.virtual_bucket
                 AND reservation.tenant_id = lookup_identifiers.tenant_id
                 AND reservation.index_kind = lookup_identifiers.index_kind
                 AND reservation.normalization_version = lookup_identifiers.normalization_version
                 AND reservation.hmac_key_generation = lookup_identifiers.hmac_key_generation
                 AND reservation.identifier_blind_digest = lookup_identifiers.identifier_blind_digest
                 AND reservation.claim_id = ''
                 AND reservation.account_id = lookup_identifiers.account_id
                 AND reservation.operation_id <> ?
                 AND reservation.claim_state IN ('reserved', 'committed')
            )`
      )
      .bind(
        input.now,
        input.now,
        input.index.virtualBucket,
        input.index.indexKind,
        input.index.normalizationVersion,
        input.index.hmacKeyGeneration,
        input.index.digest,
        input.tenantId,
        input.accountId,
        reindexOperationId
      ),
  ];
  if (input.index.indexKind !== 'account_id') {
    statements.push(
      lookup
        .prepare(
          `UPDATE lookup_identifier_claims
              SET claim_state = 'released', lease_expires_at = NULL,
                  released_at = COALESCE(released_at, ?), updated_at = ?
            WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
              AND index_kind = ? AND normalization_version = ? AND hmac_key_generation = ?
              AND identifier_blind_digest = ? AND claim_id = ''
              AND account_id = ? AND operation_id = ?
              AND claim_state IN ('committed', 'releasing')`
        )
        .bind(input.now, input.now, ...key, input.accountId, reindexOperationId)
    );
  }
  await lookup.batch(statements);
}

async function publicationForRow(input: {
  env: Env;
  source: ControlLookupHmacRotationSourceShardView;
  row: SourceRow;
  sourceKey: LookupBlindIndexKey;
  resolver: LookupRouteResolver;
}): Promise<AccountDirectoryPublication> {
  if (input.source.sourceKind === 'account_id') {
    return publicationFromCoreRow(input.row as CoreSourceRow, input.source);
  }
  const raw = rawIdentifier(input.source.sourceKind, input.row);
  const membership = await accountMembership(
    input.env,
    input.source,
    raw.tenantId,
    raw.accountId.slice('account:'.length),
    input.sourceKey,
    input.resolver
  );
  return validateAccountDirectoryPublication({
    operationId: `hmac-reindex-route:${input.source.operationId}`,
    tenantId: membership.tenantId,
    accountId: membership.accountId,
    idempotencyKey: `hmac-reindex-route:${input.source.operationId}`,
    routeProjection: membership.routeProjection,
    indexes: [await createLookupBlindIndex('account_id', membership.accountId, input.sourceKey)],
  });
}

async function verificationRows(
  database: D1Database,
  keyGeneration: number,
  after: VerificationCursor | null,
  limit: number
): Promise<VerificationRow[]> {
  const session = primary(database);
  const query = after
    ? session
        .prepare(
          `SELECT virtual_bucket, index_kind, normalization_version, hmac_key_generation,
                  identifier_blind_digest, tenant_id, account_id, route_schema_version,
                  account_route_generation, required_binding_route_generation,
                  residency_policy_id, route_projection_json, tenant_lifecycle_state,
                  runtime_route_status, lifecycle_state
             FROM lookup_identifiers
            WHERE hmac_key_generation = ? AND lifecycle_state = 'active'
              AND (
                virtual_bucket, index_kind, normalization_version,
                identifier_blind_digest, tenant_id, account_id
              ) > (?, ?, ?, ?, ?, ?)
            ORDER BY virtual_bucket, index_kind, normalization_version,
                     identifier_blind_digest, tenant_id, account_id
            LIMIT ?`
        )
        .bind(
          keyGeneration,
          after.afterVirtualBucket,
          after.afterIndexKind,
          after.afterNormalizationVersion,
          after.afterIdentifierBlindDigest,
          after.afterTenantId,
          after.afterAccountId,
          limit
        )
    : session
        .prepare(
          `SELECT virtual_bucket, index_kind, normalization_version, hmac_key_generation,
                  identifier_blind_digest, tenant_id, account_id, route_schema_version,
                  account_route_generation, required_binding_route_generation,
                  residency_policy_id, route_projection_json, tenant_lifecycle_state,
                  runtime_route_status, lifecycle_state
             FROM lookup_identifiers
            WHERE hmac_key_generation = ? AND lifecycle_state = 'active'
            ORDER BY virtual_bucket, index_kind, normalization_version,
                     identifier_blind_digest, tenant_id, account_id
            LIMIT ?`
        )
        .bind(keyGeneration, limit);
  const result = await query.all<VerificationRow>();
  return result.results;
}

function routeProjection(row: VerificationRow): AccountRouteProjection | null {
  try {
    const parsed = JSON.parse(row.route_projection_json) as unknown;
    return validateAccountRouteProjection(parsed as AccountRouteProjection);
  } catch {
    return null;
  }
}

async function verifyCurrentRow(input: {
  env: Env;
  row: VerificationRow;
  shard: ControlLookupHmacRotationVerificationShardView;
  assignments: Awaited<ReturnType<typeof loadVerifiedLookupBucketAssignmentProvider>>;
}): Promise<VerificationFlags> {
  const flags: VerificationFlags = {
    currentRowsValid: true,
    reservationsValid: true,
    routeReferencesValid: true,
  };
  const rowBucket = integer(input.row.virtual_bucket, 0, 'lookup_hmac_verification_row_invalid');
  const normalizationVersion = integer(
    input.row.normalization_version,
    1,
    'lookup_hmac_verification_row_invalid'
  );
  const hmacKeyGeneration = integer(
    input.row.hmac_key_generation,
    1,
    'lookup_hmac_verification_row_invalid'
  );
  const accountRouteGeneration = integer(
    input.row.account_route_generation,
    1,
    'lookup_hmac_verification_row_invalid'
  );
  const requiredBindingGeneration = integer(
    input.row.required_binding_route_generation,
    1,
    'lookup_hmac_verification_row_invalid'
  );
  const projection = routeProjection(input.row);
  const digestValid = /^[a-f0-9]{64}$/u.test(input.row.identifier_blind_digest);
  const expectedBucket = digestValid
    ? await lookupVirtualBucket(input.row.index_kind, input.row.identifier_blind_digest)
    : -1;
  let assignmentMatches = false;
  try {
    const assignment = await input.assignments.resolveActiveAssignment(rowBucket);
    assignmentMatches =
      assignment.lookupShardId === input.shard.lookupShardId &&
      assignment.bindingRef === input.shard.bindingRef;
  } catch {
    assignmentMatches = false;
  }
  const maximumBindingGeneration = projection
    ? Math.max(...projection.targets.map((target) => target.requiredBindingRouteGeneration))
    : -1;
  if (
    rowBucket > LOOKUP_MAX_VIRTUAL_BUCKET ||
    !digestValid ||
    expectedBucket !== rowBucket ||
    !SAFE_ID.test(input.row.tenant_id) ||
    !SAFE_ID.test(input.row.account_id) ||
    normalizationVersion !== 1 ||
    input.row.tenant_lifecycle_state !== 'active' ||
    input.row.runtime_route_status !== 'active' ||
    input.row.lifecycle_state !== 'active' ||
    !projection ||
    projection.schemaVersion !== integer(input.row.route_schema_version, 1, 'invalid') ||
    projection.accountRouteGeneration !== accountRouteGeneration ||
    projection.residencyPolicyId !== input.row.residency_policy_id ||
    maximumBindingGeneration !== requiredBindingGeneration ||
    !assignmentMatches
  ) {
    flags.currentRowsValid = false;
  }
  if (input.row.index_kind !== 'account_id') {
    const reservation = await primary(
      binding(input.env, input.shard.bindingRef, 'lookup_hmac_verification_binding_unavailable')
    )
      .prepare(
        `SELECT account_id, claim_state FROM lookup_identifier_claims
          WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
            AND index_kind = ? AND normalization_version = ? AND hmac_key_generation = ?
            AND identifier_blind_digest = ? AND claim_id = ''`
      )
      .bind(
        rowBucket,
        input.row.tenant_id,
        input.row.index_kind,
        normalizationVersion,
        hmacKeyGeneration,
        input.row.identifier_blind_digest
      )
      .first<ReservationReflectionRow>();
    flags.reservationsValid =
      reservation?.account_id === input.row.account_id && reservation.claim_state === 'committed';
  }
  const coreTargets =
    projection?.targets.filter((target) => target.dataRole === 'tenant_core/users') ?? [];
  if (coreTargets.length !== 1) {
    flags.routeReferencesValid = false;
  } else {
    try {
      const core = primary(
        binding(input.env, coreTargets[0].bindingRef, 'lookup_hmac_verification_core_unavailable')
      );
      const authoritative = await core
        .prepare(
          `SELECT account.account_route_generation, outbox.payload_json
             FROM identity_accounts account
             JOIN core_event_outbox outbox
               ON outbox.tenant_id = account.tenant_id
              AND outbox.outbox_kind = 'account_routing'
              AND outbox.subject_id = account.id
              AND outbox.event_type = 'account_created'
              AND outbox.route_generation = account.account_route_generation
            WHERE account.tenant_id = ? AND account.id = ?
              AND account.lifecycle_state = 'active'
              AND account.directory_publication_state = 'active'
              AND outbox.status = 'succeeded'`
        )
        .bind(input.row.tenant_id, input.row.account_id)
        .first<{ account_route_generation: number | string; payload_json: string }>();
      let publication: AccountDirectoryPublication | null = null;
      if (authoritative) {
        try {
          publication = await validateAccountDirectoryPublication(
            JSON.parse(authoritative.payload_json) as AccountDirectoryPublication
          );
        } catch {
          publication = null;
        }
      }
      flags.routeReferencesValid =
        publication?.tenantId === input.row.tenant_id &&
        publication.accountId === input.row.account_id &&
        integer(authoritative?.account_route_generation, 1, 'invalid') === accountRouteGeneration &&
        JSON.stringify(publication.routeProjection) === JSON.stringify(projection);
    } catch (error) {
      if (
        error instanceof Error &&
        ['lookup_hmac_verification_core_unavailable', 'd1_sessions_api_required'].includes(
          error.message
        )
      ) {
        throw error;
      }
      flags.routeReferencesValid = false;
    }
  }
  return flags;
}

function andFlags(left: VerificationFlags, right: VerificationFlags): VerificationFlags {
  return {
    currentRowsValid: left.currentRowsValid && right.currentRowsValid,
    reservationsValid: left.reservationsValid && right.reservationsValid,
    routeReferencesValid: left.routeReferencesValid && right.routeReferencesValid,
  };
}

export function createLookupHmacReindexProcessor(env: Env): DirectoryJobProcessor {
  return async (input) => {
    const control = env.CONTROL;
    if (!control?.claimNextLookupHmacRotation) return { cursor: {}, processedRows: 0 };
    const operation = await control.claimNextLookupHmacRotation({ ownerId: input.ownerId });
    if (!operation) return { cursor: {}, processedRows: 0 };
    const mutation = {
      operationId: operation.operationId,
      ownerId: input.ownerId,
      fencingToken: operation.fencingToken,
    };
    if (operation.state === 'grace') {
      if (!control.completeLookupHmacRotationGrace) {
        throw new Error('lookup_hmac_reindex_control_unavailable');
      }
      if (
        operation.graceExpiresAt !== null &&
        Math.floor(input.nowMs() / 1000) >= operation.graceExpiresAt
      ) {
        await control.completeLookupHmacRotationGrace(mutation);
      }
      return { cursor: { operation_id: operation.operationId }, processedRows: 0 };
    }
    if (operation.state === 'verifying') {
      if (
        !control.getNextLookupHmacRotationVerificationShard ||
        !control.checkpointLookupHmacRotationVerificationShard ||
        !control.finalizeLookupHmacRotationVerification
      ) {
        throw new Error('lookup_hmac_reindex_control_unavailable');
      }
      const environmentId = env.AUTHRIM_ENVIRONMENT_NAME;
      if (
        !environmentId ||
        !env.TENANT_RUNTIME_REGISTRY ||
        !env.TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS
      ) {
        throw new Error('lookup_hmac_reindex_registry_unavailable');
      }
      const assignments = await loadVerifiedLookupBucketAssignmentProvider({
        store: env.TENANT_RUNTIME_REGISTRY,
        environmentId,
        publicJwks: env.TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS,
      });
      const shard = await control.getNextLookupHmacRotationVerificationShard(mutation);
      if (!shard) {
        await control.finalizeLookupHmacRotationVerification(mutation);
        return { cursor: { operation_id: operation.operationId }, processedRows: 0 };
      }
      const after = verificationCursor(shard.cursor);
      const lookup = binding(env, shard.bindingRef, 'lookup_hmac_verification_binding_unavailable');
      const rows = await verificationRows(
        lookup,
        operation.candidate.generation,
        after,
        input.rowLimit
      );
      let nextCursor = after;
      let processedRows = 0;
      let flags: VerificationFlags = {
        currentRowsValid: shard.currentRowsValid,
        reservationsValid: shard.reservationsValid,
        routeReferencesValid: shard.routeReferencesValid,
      };
      for (const row of rows) {
        if (processedRows >= input.rowLimit || input.nowMs() >= input.deadlineMs) break;
        let rowFlags: VerificationFlags;
        try {
          rowFlags = await verifyCurrentRow({ env, row, shard, assignments });
        } catch (error) {
          if (
            error instanceof Error &&
            [
              'lookup_hmac_verification_binding_unavailable',
              'lookup_hmac_verification_core_unavailable',
              'd1_sessions_api_required',
            ].includes(error.message)
          ) {
            throw error;
          }
          rowFlags = {
            currentRowsValid: false,
            reservationsValid: false,
            routeReferencesValid: false,
          };
        }
        flags = andFlags(flags, rowFlags);
        nextCursor = {
          afterVirtualBucket: integer(
            row.virtual_bucket,
            0,
            'lookup_hmac_verification_row_invalid'
          ),
          afterIndexKind: String(row.index_kind),
          afterNormalizationVersion: integer(
            row.normalization_version,
            1,
            'lookup_hmac_verification_row_invalid'
          ),
          afterIdentifierBlindDigest: String(row.identifier_blind_digest),
          afterTenantId: String(row.tenant_id),
          afterAccountId: String(row.account_id),
        };
        processedRows += 1;
      }
      const complete = processedRows === rows.length && rows.length < input.rowLimit;
      await control.checkpointLookupHmacRotationVerificationShard({
        ...mutation,
        lookupShardId: shard.lookupShardId,
        cursor: encodedVerificationCursor(nextCursor),
        currentRowCount: shard.currentRowCount + processedRows,
        result: flags,
        complete,
      });
      return { cursor: { operation_id: operation.operationId }, processedRows };
    }
    if (operation.state !== 'reindexing') {
      return { cursor: { operation_id: operation.operationId }, processedRows: 0 };
    }
    if (
      !control.getNextLookupHmacRotationSource ||
      !control.checkpointLookupHmacRotationSource ||
      !control.beginLookupHmacRotationVerification
    ) {
      throw new Error('lookup_hmac_reindex_control_unavailable');
    }
    const source = await control.getNextLookupHmacRotationSource(mutation);
    if (!source) {
      await control.beginLookupHmacRotationVerification(mutation);
      return { cursor: { operation_id: operation.operationId }, processedRows: 0 };
    }
    const sourceCursor = cursor(source.cursor);
    const sourceDatabase = binding(
      env,
      source.bindingRef,
      'lookup_hmac_reindex_source_unavailable'
    );
    const sourceSession = primary(sourceDatabase);
    const rows = await sourceRows(source, sourceSession, sourceCursor, input.rowLimit);
    const runtimeKeys = await loadLookupHmacRuntimeKeys(env, { bypassCache: true });
    const keys = currentAndSourceKeys(operation, runtimeKeys);
    const environmentId = env.AUTHRIM_ENVIRONMENT_NAME;
    if (
      !environmentId ||
      !env.TENANT_RUNTIME_REGISTRY ||
      !env.TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS
    ) {
      throw new Error('lookup_hmac_reindex_registry_unavailable');
    }
    const assignments = await loadVerifiedLookupBucketAssignmentProvider({
      store: env.TENANT_RUNTIME_REGISTRY,
      environmentId,
      publicJwks: env.TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS,
    });
    const resolver = new LookupRouteResolver(
      env as unknown as Record<string, unknown>,
      assignments,
      { memoryCacheTtlMs: 1 }
    );
    const lookupForBucket = await createLookupBucketWriteResolver(env);
    let processedRows = 0;
    let successfulRows = 0;
    let nextCursor = sourceCursor;
    for (const row of rows) {
      if (processedRows >= input.rowLimit || input.nowMs() >= input.deadlineMs) break;
      const raw = rawIdentifier(source.sourceKind, row);
      const [sourceIndex, currentIndex, ...accountIndexes] = await Promise.all([
        createLookupBlindIndex(source.sourceKind, raw.value, keys.source),
        createLookupBlindIndex(source.sourceKind, raw.value, keys.current),
        createLookupBlindIndex('account_id', raw.accountId, keys.source),
        createLookupBlindIndex('account_id', raw.accountId, keys.current),
      ]);
      // Decided before the route is resolved: a deleted account's route is retired, so its
      // leftover source rows (a passkey a deletion keeps, say) have no route to resolve. The
      // row's own current index, or the account's `account_id` index under either key, retired:
      // done, nothing is reserved or projected. It counts as processed (the cursor moves past
      // it) but not as a successful reindex.
      let retired = false;
      for (const index of [currentIndex, ...accountIndexes]) {
        if (
          await currentIndexRetired({
            lookupForBucket,
            currentIndex: index,
            tenantId: raw.tenantId,
            accountId: raw.accountId,
          })
        ) {
          retired = true;
          break;
        }
      }
      if (retired) {
        nextCursor = {
          afterCreatedAt: sourceTimestamp(row, source.sourceKind),
          afterId: sourceId(row),
        };
        processedRows += 1;
        continue;
      }
      const publication = await publicationForRow({
        env,
        source,
        row,
        sourceKey: keys.source,
        resolver,
      });
      if (publication.tenantId !== raw.tenantId || publication.accountId !== raw.accountId) {
        throw new Error('lookup_hmac_reindex_publication_mismatch');
      }
      let projected: 'projected' | 'reservation_not_committed' = 'reservation_not_committed';
      try {
        const sourceReservationCreatedAt = await verifySourceReservation({
          lookupForBucket,
          sourceIndex,
          tenantId: raw.tenantId,
          accountId: raw.accountId,
        });
        projected = await upsertCurrentIdentifier({
          lookupForBucket,
          operationId: operation.operationId,
          currentIndex,
          tenantId: raw.tenantId,
          accountId: raw.accountId,
          routeProjection: publication.routeProjection,
          now: Math.floor(input.nowMs() / 1000),
          sourceReservationCreatedAt,
        });
      } catch (error) {
        // A retry may read a source row just before its unlink releases either generation.
        // Only these ownership conflicts can be treated as stale, and only after a primary
        // authority check. Storage errors and conflicts of a live link still fail the batch.
        // The existing stale cleanup below preserves other operations and email replacements.
        if (
          !(error instanceof Error) ||
          ![
            'lookup_hmac_reindex_source_reservation_invalid',
            'lookup_hmac_reindex_reservation_conflict',
          ].includes(error.message) ||
          (await sourceStillAuthoritative(source, sourceSession, row))
        ) {
          throw error;
        }
      }
      const authoritative = await sourceStillAuthoritative(source, sourceSession, row);
      if (projected === 'reservation_not_committed' && authoritative) {
        // The reservation was released after this run checked it, so no route was written, yet
        // the authority still has the link: marking the row done would leave a link without a
        // route in the new generation, and nothing later looks for it (the verification compares
        // counts, which another account's new route can make up). Fail the row instead: the
        // cursor stays, and the next run projects it again once the reservation has settled
        // (the same way a reservation held by someone else fails with
        // lookup_hmac_reindex_reservation_conflict).
        throw new Error('lookup_hmac_reindex_reservation_not_committed');
      }
      if (
        !authoritative &&
        !(await unfinishedEmailReplacementOwns(source, sourceSession, {
          tenantId: raw.tenantId,
          accountId: raw.accountId,
          index: currentIndex,
        }))
      ) {
        await disableStaleCurrentIdentifier({
          lookupForBucket,
          operationId: operation.operationId,
          index: currentIndex,
          tenantId: raw.tenantId,
          accountId: raw.accountId,
          now: Math.floor(input.nowMs() / 1000),
        });
      }
      nextCursor = {
        afterCreatedAt: sourceTimestamp(row, source.sourceKind),
        afterId: sourceId(row),
      };
      processedRows += 1;
      if (authoritative) successfulRows += 1;
    }
    const complete = processedRows === rows.length && rows.length < input.rowLimit;
    await control.checkpointLookupHmacRotationSource({
      ...mutation,
      sourceKind: source.sourceKind,
      shardId: source.shardId,
      cursor: encodedCursor(nextCursor),
      sourceRowCount: source.sourceRowCount + successfulRows,
      complete,
    });
    return {
      cursor: { operation_id: operation.operationId },
      processedRows,
    };
  };
}
