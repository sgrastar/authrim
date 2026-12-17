/**
 * The enrolment link row and the account gate, as SQL that D1 (SQLite) and PostgreSQL run alike.
 *
 * One row per user in `core_coordination_state`:
 *   scope_id = tenant id, namespace = 'end_user_credential_enrolment', state_key = 'user:<id>'
 *   status            'issued' | 'consumed' | 'revoked' (a CHECK on both engines)
 *   epoch_or_version  the link version: every write sets it to the version it read plus one and
 *                     is gated on that version (compare-and-swap)
 *   correlation_id    the operation that last wrote the row; a consumed row's operation also
 *                     names the passkey it created (deriveEnrolmentPasskeyId)
 *   expires_at        expiry in milliseconds
 *   created_at        the instant (ms) the current link was issued, rewritten by every issue.
 *                     `value_json` cannot be read portably in SQL (no json_extract), so the issue
 *                     instant is kept in this real column too, for the fence that refuses links
 *                     issued before a cut-over (`created_at >= minIssuedAtMs`).
 *   value_json        EnrolmentLinkValue
 */
import type { DatabaseAdapter } from '../../db/adapter';
import type { CoreLifecycleCommitGate } from '../account-lifecycle/core-store';
import { accountDirectoryOutboxId } from '../lookup-directory/publication';
import { isSha256Hex } from './token';
import {
  ENROLMENT_LINK_NAMESPACE,
  type AccountGateSnapshot,
  type EnrolmentLinkRecord,
  type EnrolmentLinkStatus,
  type EnrolmentLinkValue,
} from './types';

export function enrolmentStateKey(userId: string): string {
  return `user:${userId}`;
}

/** The row's primary key over `core_coordination_state` (optionally aliased). */
export function linkKeySql(alias = ''): string {
  return `${alias}scope_id = ? AND ${alias}namespace = '${ENROLMENT_LINK_NAMESPACE}' AND ${alias}state_key = ?`;
}

export function linkKeyParams(tenantId: string, userId: string): [string, string] {
  return [tenantId, enrolmentStateKey(userId)];
}

/**
 * The gate a co-committed statement selects from: the link row exactly as the operation's own
 * write leaves it (its status, its new version and this operation's id), so the statement lands
 * exactly when that write did and never on a row another operation wrote.
 */
export function linkWriteGate(input: {
  tenantId: string;
  userId: string;
  status: EnrolmentLinkStatus;
  version: number;
  operationId: string;
}): CoreLifecycleCommitGate {
  return {
    table: 'core_coordination_state',
    where: `${linkKeySql()} AND status = '${input.status}' AND epoch_or_version = ? AND correlation_id = ?`,
    params: [...linkKeyParams(input.tenantId, input.userId), input.version, input.operationId],
  };
}

const VALUE_KEYS = new Set([
  'v',
  'tokenSha256',
  'accountId',
  'issuedBy',
  'issuedAtMs',
  'issuerEnvironmentId',
  'allowAdditional',
  'reasonHash',
  'loginOrigin',
  'rpId',
  'accountMetadataAtIssue',
  'lifecycleStateAtIssue',
  'revokedAfterMsAtIssue',
]);

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Parses `value_json` strictly: version 1, every field of its type, no unknown field. Anything
 * else is null, which every operation treats as no usable link.
 */
export function parseEnrolmentLinkValue(
  text: string | null | undefined
): EnrolmentLinkValue | null {
  if (typeof text !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const value = parsed as Record<string, unknown>;
  if (Object.keys(value).some((key) => !VALUE_KEYS.has(key))) return null;
  if (
    value.v !== 1 ||
    !isSha256Hex(value.tokenSha256) ||
    !nonEmpty(value.accountId) ||
    !nonEmpty(value.issuedBy) ||
    !Number.isSafeInteger(value.issuedAtMs) ||
    (value.issuedAtMs as number) < 0 ||
    !nonEmpty(value.issuerEnvironmentId) ||
    typeof value.allowAdditional !== 'boolean' ||
    (value.reasonHash !== undefined && !nonEmpty(value.reasonHash)) ||
    !nonEmpty(value.loginOrigin) ||
    !nonEmpty(value.rpId) ||
    (value.accountMetadataAtIssue !== null && typeof value.accountMetadataAtIssue !== 'string') ||
    !nonEmpty(value.lifecycleStateAtIssue) ||
    (value.revokedAfterMsAtIssue !== null && !Number.isSafeInteger(value.revokedAfterMsAtIssue))
  )
    return null;
  return value as unknown as EnrolmentLinkValue;
}

/** `value_json` for a value; keys in a fixed order, the optional reason hash only when given. */
export function serializeEnrolmentLinkValue(value: EnrolmentLinkValue): string {
  return JSON.stringify({
    v: 1,
    tokenSha256: value.tokenSha256,
    accountId: value.accountId,
    issuedBy: value.issuedBy,
    issuedAtMs: value.issuedAtMs,
    issuerEnvironmentId: value.issuerEnvironmentId,
    allowAdditional: value.allowAdditional,
    ...(value.reasonHash === undefined ? {} : { reasonHash: value.reasonHash }),
    loginOrigin: value.loginOrigin,
    rpId: value.rpId,
    accountMetadataAtIssue: value.accountMetadataAtIssue,
    lifecycleStateAtIssue: value.lifecycleStateAtIssue,
    revokedAfterMsAtIssue: value.revokedAfterMsAtIssue,
  });
}

/** PostgreSQL returns BIGINT as text; D1 as a number. */
function integer(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

interface LinkRow {
  status: string | null;
  epoch_or_version: number | string;
  correlation_id: string | null;
  expires_at: number | string | null;
  created_at: number | string;
  value_json: string | null;
}

const STATUSES: ReadonlySet<string> = new Set(['issued', 'consumed', 'revoked']);

/**
 * The user's link row, read from the primary. A row whose status or version cannot be read
 * throws (the CHECK makes that impossible short of a broken database).
 */
export async function readEnrolmentLink(
  adapter: DatabaseAdapter,
  tenantId: string,
  userId: string
): Promise<EnrolmentLinkRecord | null> {
  const row = await adapter.queryOne<LinkRow>(
    `SELECT status, epoch_or_version, correlation_id, expires_at, created_at, value_json
       FROM core_coordination_state
      WHERE ${linkKeySql()}`,
    linkKeyParams(tenantId, userId),
    { consistencyClass: 'primary_required' }
  );
  if (!row) return null;
  const version = integer(row.epoch_or_version);
  const issuedAtMs = integer(row.created_at);
  if (typeof row.status !== 'string' || !STATUSES.has(row.status) || version === null)
    throw new Error('enrolment_link_row_invalid');
  return {
    tenantId,
    userId,
    status: row.status as EnrolmentLinkStatus,
    version,
    correlationId: row.correlation_id ?? null,
    expiresAtMs: integer(row.expires_at),
    issuedAtMs: issuedAtMs ?? 0,
    value: parseEnrolmentLinkValue(row.value_json),
  };
}

interface AccountRow {
  id: string;
  lifecycle_state: string;
  directory_publication_state: string;
  metadata_json: string | null;
  account_route_generation: number | string;
}

/** The account columns the operations are gated on, read from the primary; null when absent. */
export async function readAccountGateSnapshot(
  adapter: DatabaseAdapter,
  tenantId: string,
  userId: string
): Promise<AccountGateSnapshot | null> {
  const row = await adapter.queryOne<AccountRow>(
    `SELECT id, lifecycle_state, directory_publication_state, metadata_json,
            account_route_generation
       FROM identity_accounts
      WHERE tenant_id = ? AND user_id = ?`,
    [tenantId, userId],
    { consistencyClass: 'primary_required' }
  );
  if (!row) return null;
  const generation = integer(row.account_route_generation);
  if (generation === null) throw new Error('enrolment_account_row_invalid');
  return {
    tenantId,
    userId,
    accountId: row.id,
    lifecycleState: row.lifecycle_state,
    directoryPublicationState: row.directory_publication_state,
    metadataJson: row.metadata_json ?? null,
    accountRouteGeneration: generation,
  };
}

/**
 * The active gate over `identity_accounts` (columns prefixed by `alias`): the observed account,
 * active and published, with `metadata_json` exactly the observed text (IS NULL when it was
 * null). Every lifecycle transition rewrites `metadata_json`, so a suspension followed by a
 * re-activation between the read and the write still refuses; a write that leaves the lifecycle
 * and the metadata alone (a sign-in time, `updated_at`) does not. With `routeGeneration`, the
 * account's route generation must also be the observed one.
 */
export function accountGateSql(
  snapshot: AccountGateSnapshot,
  alias = '',
  options: { routeGeneration?: boolean } = {}
): { sql: string; params: unknown[] } {
  const metadata =
    snapshot.metadataJson === null ? `${alias}metadata_json IS NULL` : `${alias}metadata_json = ?`;
  return {
    sql: `${alias}id = ? AND ${alias}tenant_id = ? AND ${alias}user_id = ?
      AND ${alias}lifecycle_state = 'active' AND ${alias}directory_publication_state = 'active'
      AND ${metadata}${options.routeGeneration ? ` AND ${alias}account_route_generation = ?` : ''}`,
    params: [
      snapshot.accountId,
      snapshot.tenantId,
      snapshot.userId,
      ...(snapshot.metadataJson === null ? [] : [snapshot.metadataJson]),
      ...(options.routeGeneration ? [snapshot.accountRouteGeneration] : []),
    ],
  };
}

/**
 * The hold statement that opens every gated batch: it changes no column, but on PostgreSQL it
 * takes the account row's lock, so a lifecycle change, a passkey registration (which holds the
 * same row) or another link write for the user waits for this batch, and the statements after
 * it read a snapshot taken after any such change committed.
 */
export function accountHoldStatement(
  snapshot: AccountGateSnapshot,
  options: { routeGeneration?: boolean } = {}
): { sql: string; params: unknown[] } {
  const gate = accountGateSql(snapshot, '', options);
  return {
    sql: `UPDATE identity_accounts SET updated_at = updated_at WHERE ${gate.sql}`,
    params: gate.params,
  };
}

/** `NOT EXISTS` a passkey of the user (the "no passkey yet" policy). */
export const NO_PASSKEY_SQL = `NOT EXISTS (SELECT 1 FROM passkeys p WHERE p.tenant_id = ? AND p.user_id = ?)`;

/**
 * The passkey id a consumption creates: `enrol-` and the first 32 hex characters of
 * SHA-256(tenant id, user id, operation id, joined by newlines). Whoever holds a consumed row
 * (its correlation_id is the operation id) can find the passkey and its route publication.
 */
export async function deriveEnrolmentPasskeyId(
  tenantId: string,
  userId: string,
  operationId: string
): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${tenantId}\n${userId}\n${operationId}`)
  );
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
    ''
  );
  return `enrol-${hex.slice(0, 32)}`;
}

/** The route publication's operation id for a passkey (as every passkey route uses). */
export function passkeyRouteOperationId(passkeyId: string): string {
  return `passkey-route-${passkeyId}`;
}

/** The `core_event_outbox` id of a passkey's route publication. */
export function passkeyRouteOutboxId(passkeyId: string): string {
  return accountDirectoryOutboxId(passkeyRouteOperationId(passkeyId));
}

/** Outbox states in which a route publication is under way or done (not merely prepared). */
export const PUBLISHED_OUTBOX_STATUSES = ['pending', 'leased', 'retry', 'succeeded'] as const;

export async function passkeyExists(
  adapter: DatabaseAdapter,
  tenantId: string,
  userId: string
): Promise<boolean> {
  return (
    (await adapter.queryOne<{ id: string }>(
      'SELECT id FROM passkeys WHERE tenant_id = ? AND user_id = ? LIMIT 1',
      [tenantId, userId],
      { consistencyClass: 'primary_required' }
    )) !== null
  );
}

/**
 * Whether a consumed row no longer needs its route publication row: the publication has left
 * `prepared`, or the passkey it was for has been removed.
 */
export async function consumedLinkPublished(
  adapter: DatabaseAdapter,
  link: EnrolmentLinkRecord
): Promise<boolean> {
  if (link.status !== 'consumed') return true;
  if (!link.correlationId) return false;
  const passkeyId = await deriveEnrolmentPasskeyId(link.tenantId, link.userId, link.correlationId);
  const row = await adapter.queryOne<{ status: string }>(
    'SELECT status FROM core_event_outbox WHERE id = ? AND tenant_id = ?',
    [passkeyRouteOutboxId(passkeyId), link.tenantId],
    { consistencyClass: 'primary_required' }
  );
  if (row !== null && (PUBLISHED_OUTBOX_STATUSES as readonly string[]).includes(row.status))
    return true;
  // A passkey that has since been removed has no route left to publish.
  const passkey = await adapter.queryOne<{ id: string }>(
    'SELECT id FROM passkeys WHERE id = ? AND tenant_id = ?',
    [passkeyId, link.tenantId],
    { consistencyClass: 'primary_required' }
  );
  return passkey === null;
}

/** Whether the account is (still) as observed: same row, active, same metadata text. */
export function accountStillAsObserved(
  current: AccountGateSnapshot,
  observed: AccountGateSnapshot
): boolean {
  return current.accountId === observed.accountId && current.metadataJson === observed.metadataJson;
}

/**
 * Whether a link still belongs to the account as it stands: the same account row, with
 * `metadata_json` exactly the text the issuer saw (null equals null). Every lifecycle transition
 * rewrites `metadata_json`, so a link issued before a suspension and re-activation is no longer
 * bound and must not be used; a write that leaves the metadata alone keeps the link usable.
 */
export function enrolmentLinkBoundToAccount(
  link: Pick<EnrolmentLinkRecord, 'value'>,
  account: Pick<AccountGateSnapshot, 'accountId' | 'metadataJson'>
): boolean {
  const value = link.value;
  if (!value) return false;
  return (
    value.accountId === account.accountId && value.accountMetadataAtIssue === account.metadataJson
  );
}

export function accountActive(account: AccountGateSnapshot): boolean {
  return account.lifecycleState === 'active' && account.directoryPublicationState === 'active';
}

/** Whether an error (or one of its causes) is a UNIQUE / primary-key violation. */
export function isUniqueViolation(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== null && current !== undefined && !seen.has(current)) {
    seen.add(current);
    const message =
      current instanceof Error ? current.message : typeof current === 'string' ? current : '';
    if (/unique constraint|duplicate key/iu.test(message)) return true;
    current =
      typeof current === 'object' && 'cause' in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return false;
}
