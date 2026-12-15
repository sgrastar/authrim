/**
 * The account deletion's routing bookkeeping (spec S6 PR 2a §3, §4 R, §5): the accept row
 * (`account-routing-removal:X:accept`, the SQL saga marker, carrying the account's current-key
 * `account_id` indexes), its read-back and legacy rebuild, the recollected removal set (one
 * content-addressed row per member) and the set-persisted check.
 */
import {
  accountDeletionAcceptOperationId,
  accountDeletionAcceptRowId,
  accountDeletionRowIdPrefix,
  accountDirectoryRemovalOutboxId,
  createLookupBlindIndexes,
  directoryIdentityLookupSubject,
  HOLDS_ACCOUNT_DELETION_SQL,
  LEGACY_REMOVAL_ROWS_SQL,
  legacyRemovalRowsParams,
  parseGuestDevicesJson,
  validateAccountDirectoryPublication,
  validateAccountDirectoryRemovalPublication,
  type AccountDirectoryPublication,
  type AccountDirectoryRemovalPublication,
  type DatabaseAdapter,
  type LookupBlindIndex,
  type LookupBlindIndexKey,
  type PreparedStatement,
} from '@authrim/ar-lib-core';

type RouteProjection = AccountDirectoryRemovalPublication['routeProjection'];

export interface AccountDeletionRowsInput {
  tenantId: string;
  userId: string;
  accountId: string;
  deletionId: string;
}

/** The identity of an index (every field, the bucket included). */
export function indexIdentity(index: LookupBlindIndex): string {
  return [
    index.indexKind,
    index.normalizationVersion,
    index.hmacKeyGeneration,
    index.virtualBucket,
    index.digest,
  ].join(':');
}

function compareIndexes(left: LookupBlindIndex, right: LookupBlindIndex): number {
  const keys: Array<keyof LookupBlindIndex> = [
    'indexKind',
    'normalizationVersion',
    'hmacKeyGeneration',
    'virtualBucket',
    'digest',
  ];
  for (const key of keys) {
    const a = left[key];
    const b = right[key];
    if (a === b) continue;
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    return String(a) < String(b) ? -1 : 1;
  }
  return 0;
}

/** One key order for every index, whatever it was read from (the wire payload is byte-compared). */
function normalizeIndex(index: LookupBlindIndex): LookupBlindIndex {
  return {
    indexKind: index.indexKind,
    normalizationVersion: index.normalizationVersion,
    hmacKeyGeneration: index.hmacKeyGeneration,
    digest: index.digest,
    virtualBucket: index.virtualBucket,
  };
}

function sortedUnique(indexes: readonly LookupBlindIndex[]): LookupBlindIndex[] {
  return Array.from(
    new Map(indexes.map((index) => [indexIdentity(index), normalizeIndex(index)])).values()
  ).sort(compareIndexes);
}

/** Canonical JSON: sorted keys, no whitespace (the hash input of a content-addressed row). */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function hex(value: ArrayBuffer): string {
  return Array.from(new Uint8Array(value), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(value: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

/** The account's current-key `account_id` indexes (S1). */
export function currentAccountIndexes(
  accountId: string,
  keys: readonly LookupBlindIndexKey[]
): Promise<LookupBlindIndex[]> {
  return createLookupBlindIndexes('account_id', accountId, keys);
}

/**
 * The account's route as its creation published it (P) or was to publish it (U): the
 * `account_created` row of the account's current route generation.
 */
export async function readAccountCreationRoute(
  core: DatabaseAdapter,
  input: { tenantId: string; accountId: string; routeGeneration: number }
): Promise<RouteProjection> {
  const row = await core.queryOne<{ payload_json: string }>(
    `SELECT payload_json FROM core_event_outbox
      WHERE tenant_id = ? AND outbox_kind = 'account_routing' AND subject_id = ?
        AND event_type = 'account_created' AND route_generation = ?
      ORDER BY CASE status WHEN 'succeeded' THEN 0 ELSE 1 END, id
      LIMIT 1`,
    [input.tenantId, input.accountId, input.routeGeneration],
    { consistencyClass: 'primary_required' }
  );
  if (!row) throw new Error('account_directory_removal_route_missing');
  const publication = await validateAccountDirectoryPublication(
    JSON.parse(row.payload_json) as AccountDirectoryPublication
  );
  if (
    publication.tenantId !== input.tenantId ||
    publication.accountId !== input.accountId ||
    publication.routeProjection.accountRouteGeneration !== input.routeGeneration
  ) {
    throw new Error('account_directory_removal_route_mismatch');
  }
  return publication.routeProjection;
}

/** The accept row's publication: the account's current-key `account_id` indexes only. */
export function acceptPublication(
  input: AccountDeletionRowsInput,
  routeProjection: RouteProjection,
  accountIndexes: readonly LookupBlindIndex[]
): Promise<AccountDirectoryRemovalPublication> {
  const operationId = accountDeletionAcceptOperationId(input.deletionId);
  return validateAccountDirectoryRemovalPublication({
    operationId,
    idempotencyKey: operationId,
    tenantId: input.tenantId,
    accountId: input.accountId,
    routeProjection,
    scope: 'account',
    indexes: sortedUnique(accountIndexes),
  });
}

const REMOVAL_COLUMNS = `id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
            operation_id, route_generation, route_schema_version, hmac_key_generation,
            payload_json, status, attempt_count, created_at, updated_at`;

function removalValues(publication: AccountDirectoryRemovalPublication, nowSeconds: number) {
  return [
    accountDirectoryRemovalOutboxId(publication.operationId),
    publication.operationId,
    publication.routeProjection.accountRouteGeneration,
    publication.routeProjection.schemaVersion,
    Math.max(...publication.indexes.map((index) => index.hmacKeyGeneration)),
    JSON.stringify(publication),
    nowSeconds,
    nowSeconds,
  ];
}

/**
 * Acceptance statement 4: the accept row, selected from the account through the commit gate
 * (CG, unqualified `identity_accounts` columns) and the route generation. A plain INSERT: a second
 * one is a primary-key error, never a silent no-op.
 */
export function acceptRowInsertStatement(
  publication: AccountDirectoryRemovalPublication,
  gate: { where: string; params: readonly unknown[] },
  nowSeconds: number
): PreparedStatement {
  return {
    sql: `INSERT INTO core_event_outbox (${REMOVAL_COLUMNS})
          SELECT ?, tenant_id, 'account_routing', 'account.routing', 'account_deleted',
                 'account', id, ?, ?, ?, ?, ?, 'prepared', 0, ?, ?
            FROM identity_accounts
           WHERE ${gate.where} AND account_route_generation = ?`,
    params: [
      ...removalValues(publication, nowSeconds),
      ...gate.params,
      publication.routeProjection.accountRouteGeneration,
    ],
    expectedRowsAffected: 1,
  };
}

async function readRow(
  core: DatabaseAdapter,
  tenantId: string,
  id: string
): Promise<{ payload_json: string; status: string } | null> {
  return core.queryOne<{ payload_json: string; status: string }>(
    `SELECT payload_json, status FROM core_event_outbox
      WHERE tenant_id = ? AND id = ? AND outbox_kind = 'account_routing'
        AND event_type = 'account_deleted'`,
    [tenantId, id],
    { consistencyClass: 'primary_required' }
  );
}

/** Whether the deletion's accept row exists. */
export async function acceptRowExists(
  core: DatabaseAdapter,
  input: AccountDeletionRowsInput
): Promise<boolean> {
  return (
    (await readRow(core, input.tenantId, accountDeletionAcceptRowId(input.deletionId))) !== null
  );
}

/** Whether the account has legacy removal rows of this deletion (`…:X:<n>`). */
export async function hasLegacyRemovalRows(
  core: DatabaseAdapter,
  input: Omit<AccountDeletionRowsInput, 'userId'>
): Promise<boolean> {
  const row = await core.queryOne<{ found: number }>(
    `SELECT 1 AS found FROM core_event_outbox WHERE ${LEGACY_REMOVAL_ROWS_SQL} LIMIT 1`,
    legacyRemovalRowsParams(input),
    { consistencyClass: 'primary_required' }
  );
  return row !== null;
}

/**
 * The stored accept row, validated as the deletion's (tenant, account, scope `account`, operation
 * `X:accept`, `account_id` indexes only) and adopted as stored; null when there is none.
 */
export async function readAcceptRow(
  core: DatabaseAdapter,
  input: AccountDeletionRowsInput
): Promise<AccountDirectoryRemovalPublication | null> {
  const row = await readRow(core, input.tenantId, accountDeletionAcceptRowId(input.deletionId));
  if (!row) return null;
  const publication = await validateAccountDirectoryRemovalPublication(
    JSON.parse(row.payload_json) as AccountDirectoryRemovalPublication
  );
  if (
    publication.tenantId !== input.tenantId ||
    publication.accountId !== input.accountId ||
    publication.scope !== 'account' ||
    publication.operationId !== accountDeletionAcceptOperationId(input.deletionId) ||
    publication.indexes.some((index) => index.indexKind !== 'account_id')
  ) {
    throw new Error('account_deletion_accept_row_invalid');
  }
  return publication;
}

/** Every removal row of the deletion (`…:X:%`: accept, content-addressed and legacy), validated. */
export async function readDeletionRows(
  core: DatabaseAdapter,
  input: Pick<AccountDeletionRowsInput, 'tenantId' | 'accountId' | 'deletionId'>
): Promise<Array<{ status: string; publication: AccountDirectoryRemovalPublication }>> {
  const rows = await core.query<{ payload_json: string; status: string }>(
    `SELECT payload_json, status FROM core_event_outbox
      WHERE tenant_id = ? AND outbox_kind = 'account_routing' AND subject_id = ?
        AND event_type = 'account_deleted' AND id LIKE ?
      ORDER BY id`,
    [input.tenantId, input.accountId, `${accountDeletionRowIdPrefix(input.deletionId)}%`],
    { consistencyClass: 'primary_required' }
  );
  return Promise.all(
    rows.map(async (row) => ({
      status: row.status,
      publication: await validateAccountDirectoryRemovalPublication(
        JSON.parse(row.payload_json) as AccountDirectoryRemovalPublication
      ),
    }))
  );
}

/**
 * The legacy / reassert rebuild of the accept row (spec §5 step 1): selected from the account while
 * it is deleting or deleted (and, for a legacy deletion, has its legacy rows), `ON CONFLICT DO
 * NOTHING`, then read back. A stored row is adopted as it is.
 */
export async function rebuildAcceptRow(
  core: DatabaseAdapter,
  input: AccountDeletionRowsInput & {
    routeProjection: RouteProjection;
    accountIndexes: readonly LookupBlindIndex[];
    requireLegacyRows: boolean;
    nowSeconds: number;
  }
): Promise<AccountDirectoryRemovalPublication> {
  const stored = await readAcceptRow(core, input);
  if (stored) return stored;
  const publication = await acceptPublication(input, input.routeProjection, input.accountIndexes);
  const legacy = input.requireLegacyRows
    ? `AND EXISTS (SELECT 1 FROM core_event_outbox legacy WHERE ${LEGACY_REMOVAL_ROWS_SQL.replace(
        /\b(tenant_id|outbox_kind|subject_id|event_type|id)\b/g,
        'legacy.$1'
      )})`
    : '';
  await core.execute(
    `INSERT INTO core_event_outbox (${REMOVAL_COLUMNS})
     SELECT ?, account.tenant_id, 'account_routing', 'account.routing', 'account_deleted',
            'account', account.id, ?, ?, ?, ?, ?, 'prepared', 0, ?, ?
       FROM identity_accounts account
      WHERE account.tenant_id = ? AND account.id = ?
        AND account.lifecycle_state IN ('deleting', 'deleted') ${legacy}
     ON CONFLICT (id) DO NOTHING`,
    [
      ...removalValues(publication, input.nowSeconds),
      input.tenantId,
      input.accountId,
      ...(input.requireLegacyRows ? legacyRemovalRowsParams(input) : []),
    ]
  );
  const adopted = await readAcceptRow(core, input);
  if (!adopted) throw new Error('account_deletion_accept_row_missing');
  return adopted;
}

/** The route a legacy deletion's rows were prepared on (its earliest legacy row's). */
export async function readLegacyRoute(
  core: DatabaseAdapter,
  input: Pick<AccountDeletionRowsInput, 'tenantId' | 'accountId' | 'deletionId'>
): Promise<RouteProjection | null> {
  const row = await core.queryOne<{ payload_json: string }>(
    `SELECT payload_json FROM core_event_outbox WHERE ${LEGACY_REMOVAL_ROWS_SQL}
      ORDER BY created_at, id LIMIT 1`,
    legacyRemovalRowsParams(input),
    { consistencyClass: 'primary_required' }
  );
  if (!row) return null;
  const publication = await validateAccountDirectoryRemovalPublication(
    JSON.parse(row.payload_json) as AccountDirectoryRemovalPublication
  );
  if (publication.tenantId !== input.tenantId || publication.accountId !== input.accountId) {
    throw new Error('account_deletion_legacy_row_invalid');
  }
  return publication.routeProjection;
}

interface ProjectionRow {
  identifier_side?: unknown;
  hmac_key_generation?: unknown;
  normalization_version?: unknown;
  virtual_bucket?: unknown;
  blind_digest?: unknown;
}

function projectionIndexes(kind: string | null, json: string | null): LookupBlindIndex[] {
  if (!json || (kind !== 'email_exact' && kind !== 'external_subject')) return [];
  const parsed = JSON.parse(json) as unknown;
  if (!Array.isArray(parsed)) throw new Error('account_deletion_projection_invalid');
  return (parsed as ProjectionRow[]).map((entry) => {
    const index = {
      indexKind: kind,
      normalizationVersion: Number(entry.normalization_version),
      hmacKeyGeneration: Number(entry.hmac_key_generation),
      virtualBucket: Number(entry.virtual_bucket),
      digest: entry.blind_digest,
    };
    if (
      !Number.isSafeInteger(index.normalizationVersion) ||
      !Number.isSafeInteger(index.hmacKeyGeneration) ||
      !Number.isSafeInteger(index.virtualBucket) ||
      typeof index.digest !== 'string'
    ) {
      throw new Error('account_deletion_projection_invalid');
    }
    return index as LookupBlindIndex;
  });
}

/** What recollect found: S1 and the members M (spec §4 R). */
export interface AccountRemovalSet {
  accountIndexes: LookupBlindIndex[];
  members: LookupBlindIndex[];
}

/**
 * R: the sets read after the freeze. S1 = current-key `account_id` indexes; S1′ = stored
 * `account_id` indexes of S3 and of existing `X:%` rows; S2 = email (`active`/`erasing`), linked
 * identities, passkeys, guest resume credentials; S3 = indexes of every `account_created` /
 * `identifier_added` row; S4 = directory identity links; S5 = both sides of every replacement's
 * projections. M = S1′ ∪ S2 ∪ S3 ∪ S4 ∪ S5 − S1.
 */
export async function collectAccountRemovalSet(input: {
  core: DatabaseAdapter;
  pii: DatabaseAdapter;
  rows: AccountDeletionRowsInput;
  keys: readonly LookupBlindIndexKey[];
}): Promise<AccountRemovalSet> {
  const { core, pii, keys } = input;
  const { tenantId, userId, accountId } = input.rows;
  const primary = { consistencyClass: 'primary_required' as const };
  const s1 = await currentAccountIndexes(accountId, keys);
  const [emailRow, linked, passkeys, guest, routingRows, links, replacements, existing] =
    await Promise.all([
      pii.queryOne<{ email: string | null }>(
        `SELECT email FROM account_pii_records
          WHERE tenant_id = ? AND user_id = ? AND lifecycle_state IN ('active', 'erasing')`,
        [tenantId, userId],
        primary
      ),
      pii.query<{ provider_id: string; provider_user_id: string }>(
        `SELECT provider_id, provider_user_id FROM linked_identities
          WHERE tenant_id = ? AND user_id = ?`,
        [tenantId, userId],
        primary
      ),
      core.query<{ credential_id: string; rp_id: string }>(
        `SELECT credential_id, rp_id FROM passkeys
          WHERE tenant_id = ? AND user_id = ? AND rp_id IS NOT NULL AND rp_id <> ''`,
        [tenantId, userId],
        primary
      ),
      core.queryOne<{
        primary_device_id: string | null;
        primary_resume_credential_hash: string | null;
        devices_json: string;
        created_at: number | string;
        updated_at: number | string;
      }>(
        `SELECT primary_device_id, primary_resume_credential_hash, devices_json, created_at, updated_at
           FROM guest_accounts WHERE tenant_id = ? AND user_id = ?`,
        [tenantId, userId],
        primary
      ),
      core.query<{ payload_json: string }>(
        `SELECT payload_json FROM core_event_outbox
          WHERE tenant_id = ? AND outbox_kind = 'account_routing' AND subject_id = ?
            AND event_type IN ('account_created', 'identifier_added')`,
        [tenantId, accountId],
        primary
      ),
      core.query<{ connector_id: string | null; directory_subject: string | null }>(
        `SELECT connector_id, directory_subject FROM directory_migration_user_states
          WHERE tenant_id = ? AND record_kind = 'identity_link' AND user_id = ?`,
        [tenantId, userId],
        primary
      ),
      pii.query<{ identifier_kind: string | null; projections_json: string | null }>(
        `SELECT identifier_kind, projections_json FROM pii_identity_operations
          WHERE tenant_id = ? AND operation_kind = 'identifier_replacement'
            AND account_id IN (?, ?)`,
        [tenantId, userId, accountId],
        primary
      ),
      readDeletionRows(core, input.rows),
    ]);
  const s3: LookupBlindIndex[] = routingRows.flatMap((row) => {
    const payload = JSON.parse(row.payload_json) as { indexes?: unknown };
    return Array.isArray(payload.indexes) ? (payload.indexes as LookupBlindIndex[]) : [];
  });
  const s1Prime = [
    ...s3.filter((index) => index.indexKind === 'account_id'),
    ...existing.flatMap((row) =>
      row.publication.indexes.filter((index) => index.indexKind === 'account_id')
    ),
  ];
  const subjects = [
    ...linked.map((row) => ({ issuer: row.provider_id, subject: row.provider_user_id })),
    ...passkeys.map((row) => ({
      issuer: `urn:authrim:passkey:${row.rp_id.toLowerCase()}`,
      subject: row.credential_id,
    })),
    ...(guest
      ? parseGuestDevicesJson(guest.devices_json, guest)
          .filter((device) => device.is_active === 1 && device.resume_credential_hash.length > 0)
          .map((device) => ({
            issuer: 'urn:authrim:guest-resume:v1',
            subject: device.resume_credential_hash,
          }))
      : []),
    ...links.flatMap((row) =>
      row.connector_id && row.directory_subject
        ? [
            directoryIdentityLookupSubject({
              connectorId: row.connector_id,
              directorySubject: row.directory_subject,
            }),
          ]
        : []
    ),
  ];
  const s2AndS4 = [
    ...(emailRow?.email ? await createLookupBlindIndexes('email_exact', emailRow.email, keys) : []),
    ...(
      await Promise.all(
        subjects.map((subject) => createLookupBlindIndexes('external_subject', subject, keys))
      )
    ).flat(),
  ];
  const s5 = replacements.flatMap((row) =>
    projectionIndexes(row.identifier_kind, row.projections_json)
  );
  const current = new Set(s1.map(indexIdentity));
  const members = sortedUnique([...s1Prime, ...s2AndS4, ...s3, ...s5]).filter(
    (index) => !current.has(indexIdentity(index))
  );
  return { accountIndexes: sortedUnique(s1), members };
}

/** The content-addressed row of one member: `X:i:<d32>` over S1 ∪ {m}. */
export async function memberPublication(
  rows: AccountDeletionRowsInput,
  routeProjection: RouteProjection,
  accountIndexes: readonly LookupBlindIndex[],
  member: LookupBlindIndex
): Promise<AccountDirectoryRemovalPublication> {
  const indexes = sortedUnique([...accountIndexes, member]);
  const hashInput = canonicalJson({
    v: 1,
    tenantId: rows.tenantId,
    accountId: rows.accountId,
    scope: 'account',
    routeProjection,
    indexes,
  });
  const d32 = (await sha256Hex(hashInput)).slice(0, 32);
  const operationId = `${rows.deletionId}:i:${d32}`;
  return validateAccountDirectoryRemovalPublication({
    operationId,
    idempotencyKey: operationId,
    tenantId: rows.tenantId,
    accountId: rows.accountId,
    routeProjection,
    scope: 'account',
    indexes,
  });
}

/**
 * Inserts one content-addressed row per member while the account holds X (`ON CONFLICT DO
 * NOTHING`: an existing row is never rewritten), then reads each back: the stored payload must
 * equal the wire payload byte for byte.
 */
export async function persistAccountRemovalSet(
  core: DatabaseAdapter,
  input: {
    rows: AccountDeletionRowsInput;
    routeProjection: RouteProjection;
    set: AccountRemovalSet;
    nowSeconds: number;
  }
): Promise<AccountDirectoryRemovalPublication[]> {
  const publications = await Promise.all(
    input.set.members.map((member) =>
      memberPublication(input.rows, input.routeProjection, input.set.accountIndexes, member)
    )
  );
  if (publications.length === 0) return [];
  const acceptId = accountDeletionAcceptRowId(input.rows.deletionId);
  await core.batch(
    publications.map((publication) => ({
      sql: `INSERT INTO core_event_outbox (${REMOVAL_COLUMNS})
            SELECT ?, account.tenant_id, 'account_routing', 'account.routing', 'account_deleted',
                   'account', account.id, ?, ?, ?, ?, ?, 'prepared', 0, ?, ?
              FROM identity_accounts account
             WHERE account.id = ? AND account.tenant_id = ? AND ${HOLDS_ACCOUNT_DELETION_SQL}
            ON CONFLICT (id) DO NOTHING`,
      params: [
        ...removalValues(publication, input.nowSeconds),
        input.rows.accountId,
        input.rows.tenantId,
        input.rows.tenantId,
        acceptId,
      ],
    }))
  );
  for (const publication of publications) {
    const stored = await readRow(
      core,
      input.rows.tenantId,
      accountDirectoryRemovalOutboxId(publication.operationId)
    );
    if (!stored) throw new Error('account_deletion_removal_row_missing');
    if (stored.payload_json !== JSON.stringify(publication)) {
      throw new Error('account_deletion_removal_row_mismatch');
    }
  }
  return publications;
}

/** Set persisted: every identity of S1 ∪ M appears in some `X:%` row (before any erasure). */
export async function verifyAccountRemovalSetPersisted(
  core: DatabaseAdapter,
  input: { rows: AccountDeletionRowsInput; set: AccountRemovalSet }
): Promise<void> {
  const stored = new Set(
    (await readDeletionRows(core, input.rows)).flatMap((row) =>
      row.publication.indexes.map(indexIdentity)
    )
  );
  for (const index of [...input.set.accountIndexes, ...input.set.members]) {
    if (!stored.has(indexIdentity(index))) throw new Error('account_deletion_set_not_persisted');
  }
}
