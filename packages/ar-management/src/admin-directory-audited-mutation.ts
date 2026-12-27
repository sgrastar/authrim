/**
 * Tenant, client, service flow, screen and consent statement writes of the Admin API with an audit
 * record that cannot silently diverge from the change, where the deployment asks for it
 * (`ADMIN_DIRECTORY_AUDIT_CO_COMMIT=enabled`, the AWS runtime's `m3_directory` profile).
 *
 * The change is in the Core database and its audit record in the Admin database: two databases, so
 * no transaction covers both. The protocol is "intent first, marker with the change, outcome after":
 *
 * 1. Admin database: an audit record `<action>.requested` commits, carrying a fresh intent ID. When
 *    it cannot be committed the Core change is not attempted (fail closed).
 * 2. Core database: the change commits in one batch with a marker row (`idempotency_records`,
 *    scope `custom`) naming the intent, or neither commits.
 * 3. Admin database: the outcome record (`<action>`, success or failure) commits, under an ID
 *    derived from the intent's, so there is never more than one outcome per intent.
 * 4. Reconciliation (at the start of every such write): an intent older than the Core transaction
 *    bound and without an outcome is settled from the Core database. The settler first inserts a
 *    `rejected` fence row under the marker's own ID (ON CONFLICT DO NOTHING), then reads that ID:
 *    the change's marker (it committed) means success; the fence means it did not happen, and never
 *    will, since a late change would now fail on the marker's primary key. Two settlers read the
 *    same row and race for the one outcome ID; the loser's batch rolls back.
 *
 * No table is added, no trigger, no SERIALIZABLE and no SELECT ... FOR UPDATE here. With the switch
 * unset (Cloudflare) none of this runs: the handlers write their audit after the change, as before.
 * The switch governs these writes only. End-user lifecycle changes (`user.*`) always
 * co-commit their audit, on both runtimes, through their own protocol and prefixes (ar-lib-core
 * `account-lifecycle/audit.ts`), settled against each account's own Core.
 *
 * An action may have a follow-up outside the Core database (a client's discovery alias): it runs
 * after the Core database has decided and before the outcome is committed, in the request and in
 * reconciliation alike. While it fails the outcome is not committed, so the intent stays for the
 * next reconciliation, which runs the follow-up again (each one is idempotent). The client create
 * and delete share one follow-up that reads the client row and makes the alias match it, so a
 * follow-up run late (by a reconciler) cannot undo a later change; and a client delete settles
 * that client's create intent first when it has no outcome yet.
 *
 * A write of what a tenant signs in with also carries a fence (aws-admin-settings-save-guard.ts):
 * it moves in the intent's batch and names the intent, so a write whose fence was lost has no
 * intent and changes nothing, and `adminDirectoryWriteDecided` tells the next judgement whether the
 * named write may still commit.
 *
 * The intent ID names the resource only through the marker. An action that creates its resource
 * under a fresh UUID (a client) uses that UUID as the intent's: reconciliation then knows the
 * resource even when no marker was committed (the request ended before its Core batch).
 */
import type { Context } from 'hono';
import {
  AdminAuditLogRepository,
  AuditLogDeliveryError,
  batchWasRolledBack,
  createLogger,
  requireDedicatedAdminDatabaseAdapter,
  type AdminAuditLogCreateInput,
  type DatabaseAdapter,
  type Env,
  type FencedOutsideWrite,
  type LookupAliasIndex,
  type OutsideWriteFence,
  type PreparedStatement,
} from '@authrim/ar-lib-core';
import { LOG_ICEBERG_WRITER_TRANSACTION_TIMEOUT_MS } from '@authrim/ar-lib-core/services/log-iceberg-lease';
import { buildAdminAuditRow } from './admin-shared';
import {
  activateLiveTenantDiscoveryAliasDirectory,
  disableTenantDiscoveryAliasDirectoryIfPublished,
  disableTenantDiscoveryAliasIndexIfPublished,
  resolveTenantDiscoveryAliasDirectoryInput,
} from './tenant-alias-directory';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyContext = Context<any, any, any>;

/** The audited actions, each with the code its intent and outcome IDs carry. */
export const ADMIN_DIRECTORY_ACTIONS = {
  'tenant.updated': { code: 'tenant-updated', resourceType: 'tenant' },
  'client.updated': { code: 'client-updated', resourceType: 'client' },
  'client.secret_regenerated': { code: 'client-secret-regenerated', resourceType: 'client' },
  // The created client's ID is the intent's UUID (see runAdminDirectoryAuditedWrite's intentUuid).
  'client.created': { code: 'client-created', resourceType: 'client' },
  'client.deleted': { code: 'client-deleted', resourceType: 'client' },
  // Invitations to sign up to a tenant.
  'tenant_invitation.create': {
    code: 'tenant-invitation-create',
    resourceType: 'tenant_invitation',
  },
  'tenant_invitation.cancel': {
    code: 'tenant-invitation-cancel',
    resourceType: 'tenant_invitation',
  },
  // The external identity providers people sign in with.
  'external_provider.create': {
    code: 'external-provider-create',
    resourceType: 'external_provider',
  },
  'external_provider.update': {
    code: 'external-provider-update',
    resourceType: 'external_provider',
  },
  'external_provider.delete': {
    code: 'external-provider-delete',
    resourceType: 'external_provider',
  },
  // The mapping of what comes in from a connection, set on its provider's row.
  'identity_mapping.inbound.saved': {
    code: 'identity-mapping-inbound-saved',
    resourceType: 'connection',
  },
  // Service flows, their assignments and screens: what a sign-in runs through.
  flow_create: { code: 'flow-create', resourceType: 'flow' },
  flow_update: { code: 'flow-update', resourceType: 'flow' },
  flow_delete: { code: 'flow-delete', resourceType: 'flow' },
  flow_publish: { code: 'flow-publish', resourceType: 'flow' },
  flow_import: { code: 'flow-import', resourceType: 'flow' },
  flow_copy: { code: 'flow-copy', resourceType: 'flow' },
  flow_protection_change: { code: 'flow-protection-change', resourceType: 'flow' },
  rp_service_flow_save: { code: 'rp-service-flow-save', resourceType: 'oauth_client' },
  flow_assignment_upsert: { code: 'flow-assignment-upsert', resourceType: 'flow' },
  flow_assignment_delete: { code: 'flow-assignment-delete', resourceType: 'flow_assignment' },
  'screen.created': { code: 'screen-created', resourceType: 'screen' },
  'screen.updated': { code: 'screen-updated', resourceType: 'screen' },
  'screen.deleted': { code: 'screen-deleted', resourceType: 'screen' },
  // A tenant's built-in screens, made or brought up to date by a request that reads them.
  'screen.defaults_updated': { code: 'screen-defaults-updated', resourceType: 'screen' },
  // Consent statements, their versions, and a version's texts (kept in the version's row).
  'consent_statement.created': {
    code: 'consent-statement-created',
    resourceType: 'consent_statement',
  },
  'consent_statement.updated': {
    code: 'consent-statement-updated',
    resourceType: 'consent_statement',
  },
  'consent_statement.retired': {
    code: 'consent-statement-retired',
    resourceType: 'consent_statement',
  },
  'consent_statement.deleted': {
    code: 'consent-statement-deleted',
    resourceType: 'consent_statement',
  },
  'consent_statement_version.created': {
    code: 'consent-statement-version-created',
    resourceType: 'consent_statement_version',
  },
  'consent_statement_version.updated': {
    code: 'consent-statement-version-updated',
    resourceType: 'consent_statement_version',
  },
  'consent_statement_version.activated': {
    code: 'consent-statement-version-activated',
    resourceType: 'consent_statement_version',
  },
  'consent_statement_version.deleted': {
    code: 'consent-statement-version-deleted',
    resourceType: 'consent_statement_version',
  },
  'consent_statement_localization.saved': {
    code: 'consent-statement-localization-saved',
    resourceType: 'consent_statement_version',
  },
  'consent_statement_localization.deleted': {
    code: 'consent-statement-localization-deleted',
    resourceType: 'consent_statement_version',
  },
} as const;
export type AdminDirectoryAction = keyof typeof ADMIN_DIRECTORY_ACTIONS;

/** The actions whose intent UUID is the ID of the resource they create. */
const RESOURCE_IS_INTENT: ReadonlySet<AdminDirectoryAction> = new Set(['client.created']);

/**
 * What an action does outside the Core database once the Core database has decided, before its
 * outcome is committed. Idempotent: it may run again for the same intent, and in any order with
 * the follow-ups of other intents on the same resource.
 */
type AdminDirectoryFollowUp = (input: {
  env: Env;
  core: DatabaseAdapter;
  tenantId: string;
  resourceId: string;
  /** Whether the change is in the Core database. */
  applied: boolean;
  /** The discovery alias the write named (AdminDirectoryWriteInput.discoveryAlias). */
  discoveryAlias?: LookupAliasIndex;
}) => Promise<void>;

/** How often the client alias follow-up re-reads the Core database before it gives up. */
const CLIENT_ALIAS_ROUNDS = 3;
export const ADMIN_DIRECTORY_CLIENT_ALIAS_UNSETTLED = 'admin_directory_client_alias_unsettled';

async function clientExists(
  core: DatabaseAdapter,
  tenantId: string,
  clientId: string
): Promise<boolean> {
  const row = await core.queryOne<{ client_id: string }>(
    'SELECT client_id FROM oauth_clients WHERE tenant_id = ? AND client_id = ?',
    [tenantId, clientId],
    { consistencyClass: 'primary_required' }
  );
  return row !== null;
}

/**
 * A client's discovery alias made to match the client row, whatever the intent says it did: the
 * one follow-up of the client create and the client delete. It does not trust `applied` (an
 * earlier reading, which a later create or delete can have made stale); it reads the Core database
 * (primary), writes the alias to match, then reads the Core database again, and repeats while the
 * answer changed. After CLIENT_ALIAS_ROUNDS rounds without a stable answer it throws: its intent
 * then stays without an outcome, for the next reconciliation.
 *
 * The writes, and why each is safe however stale the read behind it:
 *
 * - Row present: activateLiveTenantDiscoveryAliasDirectory, which takes the alias from `pending`
 *   to `active` (or leaves `active` as it is) by a write conditional on that state in the Lookup
 *   database. A `disabled` alias is never prepared or activated again, and an alias with no row
 *   (a client never published to discovery, such as the seeded Login UI client) stays absent. So
 *   for this follow-up `disabled` is terminal: a stale "present" that arrives after the delete's
 *   follow-up disabled the alias writes nothing, even if this follow-up then stops before its
 *   re-read (a crash) and its intent already has an outcome.
 *   It never needs disabled -> active: a created client's ID is a fresh UUID, equal to its create
 *   intent's, and its alias is prepared `pending` inside the change, before the Core batch. An
 *   alias is disabled only by this follow-up having read the row as gone (below), which is
 *   final; nothing else on this path disables it.
 * - Row gone: disableTenantDiscoveryAliasDirectoryIfPublished. A stale "gone" cannot race a later
 *   legitimate activation: a follow-up reads the row only after its own intent's change was
 *   decided in the Core database. A create's follow-up then finds the row unless the create was
 *   fenced (its marker ID, the client's ID, is taken by the fence, so that client's Core batch can
 *   never commit: the client never appears) or the client was deleted since (final). A delete runs
 *   only for a client that existed (its handler checked), so after its create committed; a row it
 *   reads as gone was deleted, which is final. So "gone", once read by any follow-up, stays true:
 *   no activation can legitimately follow it.
 *
 * The re-read converges the rest (a reconciler holding a stale read that completes): every alias
 * write of a follow-up is followed by a Core read that starts after that write has committed, and
 * the follow-up ends only when that read agrees with what it wrote.
 */
const clientAliasFollowUp: AdminDirectoryFollowUp = async ({ env, core, tenantId, resourceId }) => {
  const alias = await resolveTenantDiscoveryAliasDirectoryInput(env, {
    tenantId,
    aliasKind: 'client_id',
    aliasValue: resourceId,
  });
  let present = await clientExists(core, tenantId, resourceId);
  for (let round = 0; round < CLIENT_ALIAS_ROUNDS; round += 1) {
    if (present) await activateLiveTenantDiscoveryAliasDirectory(env, alias);
    else await disableTenantDiscoveryAliasDirectoryIfPublished(env, alias);
    const after = await clientExists(core, tenantId, resourceId);
    if (after === present) return;
    present = after;
  }
  throw new Error(ADMIN_DIRECTORY_CLIENT_ALIAS_UNSETTLED);
};

/**
 * A created invitation's discovery alias, prepared `pending` inside the change, activated once the
 * invitation is there. An invitation that is gone (never committed, or cancelled since) leaves its
 * alias as it is: the alias is keyed by the token, which only the row holds, and one that is
 * `pending` or `disabled` resolves nothing. The activation never takes an alias out of `disabled`,
 * so a cancellation that ran meanwhile stands.
 */
const invitationAliasFollowUp: AdminDirectoryFollowUp = async ({
  env,
  core,
  tenantId,
  resourceId,
}) => {
  const invitation = await core.queryOne<{ token: string }>(
    'SELECT token FROM tenant_invitations WHERE tenant_id = ? AND id = ?',
    [tenantId, resourceId],
    { consistencyClass: 'primary_required' }
  );
  if (!invitation) return;
  await activateLiveTenantDiscoveryAliasDirectory(
    env,
    await resolveTenantDiscoveryAliasDirectoryInput(env, {
      tenantId,
      aliasKind: 'invitation_token',
      aliasValue: invitation.token,
    })
  );
};

/**
 * A cancelled invitation's discovery alias, disabled once the row is gone, and left as it is when
 * the cancellation did not commit: the invitation then still stands (or another cancellation took
 * it, whose own follow-up this is). The deleted row held the token, so the alias is found by the
 * index the write named, which the marker keeps. Final: an invitation never comes back, and no
 * follow-up takes an alias out of `disabled`.
 */
const cancelledInvitationAliasFollowUp: AdminDirectoryFollowUp = async ({
  env,
  tenantId,
  applied,
  discoveryAlias,
}) => {
  if (!applied) return;
  if (!discoveryAlias) throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
  await disableTenantDiscoveryAliasIndexIfPublished(env, { tenantId, index: discoveryAlias });
};

const FOLLOW_UPS: Partial<Record<AdminDirectoryAction, AdminDirectoryFollowUp>> = {
  // The created client's alias was prepared (pending) inside the change, before its Core batch.
  'client.created': clientAliasFollowUp,
  // The delete touches the alias only here, after the Core database has decided.
  'client.deleted': clientAliasFollowUp,
  'tenant_invitation.create': invitationAliasFollowUp,
  // The cancellation touches the alias only here, after the Core database has decided.
  'tenant_invitation.cancel': cancelledInvitationAliasFollowUp,
};

async function followUp(
  env: Env,
  core: DatabaseAdapter,
  action: AdminDirectoryAction,
  input: {
    tenantId: string;
    resourceId: string | null;
    applied: boolean;
    discoveryAlias?: LookupAliasIndex;
  }
): Promise<void> {
  const run = FOLLOW_UPS[action];
  if (!run) return;
  if (input.resourceId === null) {
    // A change that did not happen and does not name its resource (a delete whose request ended
    // before its Core batch: only the marker names the client) changed nothing outside the Core
    // database either: a delete writes the alias only in this follow-up.
    if (!input.applied) return;
    throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
  }
  await run({ ...input, env, core, resourceId: input.resourceId });
}

/** Admin audit IDs: `<prefix><code>-<uuid>`. The intents are found by this prefix alone. */
export const ADMIN_DIRECTORY_INTENT_PREFIX = 'admin-directory-intent-';
export const ADMIN_DIRECTORY_OUTCOME_PREFIX = 'admin-directory-outcome-';
/** The first string after every intent ID (`-` is followed by `.` in code point order). */
const INTENT_PREFIX_END = 'admin-directory-intent.';
/** Core marker IDs; HTTP idempotency IDs cannot have this shape. */
export const ADMIN_DIRECTORY_MARKER_PREFIX = '__authrim_internal_admin_directory_write_v1__:';
export const ADMIN_DIRECTORY_MARKER_METHOD = 'INTERNAL_ADMIN_DIRECTORY_WRITE';
const MARKER_PATH = 'internal/admin-directory-write';
/** A marker no outcome has acknowledged yet never expires; after the outcome, a day. */
const UNSETTLED_EXPIRES_AT = Number.MAX_SAFE_INTEGER;
const SETTLED_TTL_SECONDS = 86_400;
/**
 * A fence outlives any request that could still try to commit its change: far longer than an
 * invocation may run. It is never acknowledged; it expires on its own.
 */
const FENCE_TTL_SECONDS = 86_400;
/**
 * An intent is settled by reconciliation only once any Core transaction its request started has
 * ended: every Admin connection, the Core one included, bounds a transaction by this timeout
 * (ar-runtime-aws admin-database.ts). The margin keeps a request that is still between its intent
 * and its Core batch from being fenced; the fence keeps the result correct either way.
 */
export const ADMIN_DIRECTORY_INTENT_SETTLE_AFTER_MS =
  LOG_ICEBERG_WRITER_TRANSACTION_TIMEOUT_MS + 60_000;
const RECONCILE_LIMIT = 20;
const RECONCILE_ACTOR = 'system:admin-directory-reconcile';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CODES = Object.values(ADMIN_DIRECTORY_ACTIONS).map((entry) => entry.code);
const INTENT_ID = new RegExp(
  `^${ADMIN_DIRECTORY_INTENT_PREFIX}(${CODES.join('|')})-(${UUID})$`,
  'u'
);

export const ADMIN_DIRECTORY_CO_COMMIT_INVALID = 'admin_directory_audit_co_commit_invalid';
export const ADMIN_DIRECTORY_MARKER_INVALID = 'admin_directory_marker_invalid';

/**
 * Whether this deployment records tenant and client writes this way. Unset: off. Any value other
 * than `enabled` is refused, so a typo never quietly falls back to the audit written after.
 */
export function adminDirectoryAuditCoCommitEnabled(
  env: Pick<Env, 'ADMIN_DIRECTORY_AUDIT_CO_COMMIT'>
): boolean {
  const value = env.ADMIN_DIRECTORY_AUDIT_CO_COMMIT;
  if (value === undefined) return false;
  if (value === 'enabled') return true;
  throw new Error(ADMIN_DIRECTORY_CO_COMMIT_INVALID);
}

function actionOfCode(code: string): AdminDirectoryAction {
  const found = (Object.keys(ADMIN_DIRECTORY_ACTIONS) as AdminDirectoryAction[]).find(
    (action) => ADMIN_DIRECTORY_ACTIONS[action].code === code
  );
  if (!found) throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
  return found;
}

export function adminDirectoryIntentRecordId(action: AdminDirectoryAction, uuid: string): string {
  return `${ADMIN_DIRECTORY_INTENT_PREFIX}${ADMIN_DIRECTORY_ACTIONS[action].code}-${uuid}`;
}

export function adminDirectoryOutcomeRecordId(intentRecordId: string): string {
  if (!INTENT_ID.test(intentRecordId)) throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
  return `${ADMIN_DIRECTORY_OUTCOME_PREFIX}${intentRecordId.slice(ADMIN_DIRECTORY_INTENT_PREFIX.length)}`;
}

export function adminDirectoryMarkerId(uuid: string): string {
  if (!new RegExp(`^${UUID}$`, 'u').test(uuid)) throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
  return `${ADMIN_DIRECTORY_MARKER_PREFIX}${uuid}`;
}

function parseIntentRecordId(id: string): { action: AdminDirectoryAction; uuid: string } | null {
  const match = INTENT_ID.exec(id);
  return match ? { action: actionOfCode(match[1]), uuid: match[2] } : null;
}

/** What the marker says, digested so a row that was changed afterwards is not believed. */
interface MarkerBody {
  version: 1;
  intentId: string;
  tenantId: string;
  action: AdminDirectoryAction;
  resourceType: string;
  resourceId: string | null;
  /**
   * For a change whose follow-up can no longer read the alias's value: its index, as the Lookup
   * database keeps it (a one-way digest). It is in no audit record.
   */
  discoveryAlias?: LookupAliasIndex;
}

async function digest(body: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const MARKER_COLUMNS = `(id, tenant_id, scope, actor_id, method, path, resource_id, idempotency_key,
  body_hash, status, response_status, response_body, created_at, updated_at, expires_at)`;

/**
 * A marker for the change's own Core batch, selected from the row the change writes. Called with
 * no source the marker is written unconditionally: the batch alone ties it to the change, so every
 * statement that decides whether the change applies must then carry `expectedRowsAffected` (a
 * change that does not apply rolls the batch back, the marker with it).
 */
export interface AdminDirectoryMarkerSource {
  /** The table the change writes (a code constant, never input). */
  table: 'tenants' | 'oauth_clients';
  /** Selects the changed row exactly when the change applies (in the same batch). */
  where: string;
  params: readonly unknown[];
}

export type AdminDirectoryMarker = (source?: AdminDirectoryMarkerSource) => {
  id: string;
  statement: PreparedStatement;
};

function markerFactory(input: {
  uuid: string;
  body: string;
  bodyHash: string;
  tenantId: string;
  actorId: string;
  resourceId: string | null;
  nowSeconds: number;
}): AdminDirectoryMarker {
  const id = adminDirectoryMarkerId(input.uuid);
  return (source) => {
    if (source !== undefined && source.table !== 'tenants' && source.table !== 'oauth_clients')
      throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
    return {
      id,
      statement: {
        sql: `INSERT INTO idempotency_records ${MARKER_COLUMNS}
          SELECT CAST(? AS TEXT), CAST(? AS TEXT), 'custom', CAST(? AS TEXT), CAST(? AS TEXT),
            CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), 'completed', 200,
            CAST(? AS TEXT), CAST(? AS BIGINT), CAST(? AS BIGINT), CAST(? AS BIGINT)${
              source === undefined ? '' : `\n          FROM ${source.table} WHERE ${source.where}`
            }`,
        params: [
          id,
          input.tenantId,
          input.actorId,
          ADMIN_DIRECTORY_MARKER_METHOD,
          MARKER_PATH,
          input.resourceId,
          `admin-directory-write:${input.uuid}`,
          input.bodyHash,
          input.body,
          input.nowSeconds,
          input.nowSeconds,
          UNSETTLED_EXPIRES_AT,
          ...(source?.params ?? []),
        ],
      },
    };
  };
}

interface MarkerRow {
  id: string;
  tenant_id: string;
  method: string;
  status: string;
  idempotency_key: string;
  body_hash: string;
  response_body: string | null;
}

/**
 * Settles one intent in the Core database: the fence first (a no-op when the marker or an earlier
 * fence holds the ID), then the row under that ID decides. Answers whether the change committed.
 */
export async function settleAdminDirectoryIntent(
  core: DatabaseAdapter,
  input: { tenantId: string; uuid: string; now?: number }
): Promise<{ applied: false } | { applied: true; marker: MarkerBody }> {
  const id = adminDirectoryMarkerId(input.uuid);
  const nowSeconds = Math.floor((input.now ?? Date.now()) / 1000);
  const body = '{}';
  await core.execute(
    `INSERT INTO idempotency_records ${MARKER_COLUMNS}
      VALUES (?, ?, 'custom', ?, ?, ?, NULL, ?, ?, 'rejected', 409, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING`,
    [
      id,
      input.tenantId,
      RECONCILE_ACTOR,
      ADMIN_DIRECTORY_MARKER_METHOD,
      MARKER_PATH,
      `admin-directory-write:${input.uuid}`,
      await digest(body),
      body,
      nowSeconds,
      nowSeconds,
      nowSeconds + FENCE_TTL_SECONDS,
    ]
  );
  const row = await core.queryOne<MarkerRow>(
    `SELECT id, tenant_id, method, status, idempotency_key, body_hash, response_body
       FROM idempotency_records WHERE id = ? AND scope = 'custom'`,
    [id],
    { consistencyClass: 'primary_required' }
  );
  if (
    !row ||
    row.tenant_id !== input.tenantId ||
    row.method !== ADMIN_DIRECTORY_MARKER_METHOD ||
    row.idempotency_key !== `admin-directory-write:${input.uuid}`
  )
    throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
  if (row.status === 'rejected') return { applied: false };
  if (row.status !== 'completed' || typeof row.response_body !== 'string')
    throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
  if (row.body_hash !== (await digest(row.response_body)))
    throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
  const marker = JSON.parse(row.response_body) as MarkerBody;
  if (
    marker.version !== 1 ||
    marker.tenantId !== input.tenantId ||
    !Object.hasOwn(ADMIN_DIRECTORY_ACTIONS, marker.action) ||
    parseIntentRecordId(marker.intentId)?.uuid !== input.uuid
  )
    throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
  return { applied: true, marker };
}

/**
 * Whether a write named by a fence is decided: its marker, or the fence row that rejects it, is in
 * the Core database. A recent one with neither may still be running; an older one is settled here,
 * and so never commits later. Its outcome is left to reconciliation.
 */
export async function adminDirectoryWriteDecided(
  write: FencedOutsideWrite,
  core: DatabaseAdapter,
  now: number = Date.now()
): Promise<boolean> {
  const uuid = parseIntentRecordId(write.intentId)?.uuid;
  if (uuid === undefined) throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
  const row = await core.queryOne<{ id: string }>(
    "SELECT id FROM idempotency_records WHERE id = ? AND scope = 'custom'",
    [adminDirectoryMarkerId(uuid)],
    { consistencyClass: 'primary_required' }
  );
  if (row) return true;
  if (now - write.requestedAt < ADMIN_DIRECTORY_INTENT_SETTLE_AFTER_MS) return false;
  await settleAdminDirectoryIntent(core, { tenantId: write.tenantId, uuid, now });
  return true;
}

/** Once its outcome is committed, the marker may expire like any other completed record. */
async function acknowledgeMarker(core: DatabaseAdapter, uuid: string, now: number): Promise<void> {
  const nowSeconds = Math.floor(now / 1000);
  await core.execute(
    `UPDATE idempotency_records SET expires_at = ?, updated_at = ?
      WHERE id = ? AND scope = 'custom' AND method = ? AND status = 'completed' AND expires_at = ?`,
    [
      nowSeconds + SETTLED_TTL_SECONDS,
      nowSeconds,
      adminDirectoryMarkerId(uuid),
      ADMIN_DIRECTORY_MARKER_METHOD,
      UNSETTLED_EXPIRES_AT,
    ]
  );
}

/**
 * One admin audit record in one Admin batch (the receipt and the encrypted record, each required
 * to write exactly one row), read back once committed. A second record under the same ID fails its
 * batch: the receipt then no longer matches the record's guard. `first` commits with the record.
 */
async function commitRecord(
  env: Env,
  admin: DatabaseAdapter,
  row: AdminAuditLogCreateInput,
  first: readonly PreparedStatement[] = []
): Promise<void> {
  const prepared = await new AdminAuditLogRepository(admin, env).prepareAuditLog(row);
  await admin.batch([...first, ...prepared.statements]);
  await prepared.confirm();
}

async function recordExists(admin: DatabaseAdapter, id: string): Promise<boolean> {
  const row = await admin.queryOne<{ id: string }>(
    "SELECT id FROM admin_audit_log WHERE id = ? AND event_kind = 'receipt'",
    [id],
    { consistencyClass: 'primary_required' }
  );
  return row?.id === id;
}

/**
 * Settles the intents left without an outcome (their request ended before writing it), oldest
 * first and a few at a time. Each outcome is recorded as the reconciler's, not as an
 * administrator's. Another reconciler settling the same intent at the same time loses the outcome
 * ID to it: that one is skipped. Any other failure is thrown.
 */
export async function reconcileAdminDirectoryIntents(input: {
  env: Env;
  admin: DatabaseAdapter;
  core: DatabaseAdapter;
  now?: number;
  limit?: number;
}): Promise<{ settled: number }> {
  const now = input.now ?? Date.now();
  const limit = input.limit ?? RECONCILE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new Error('admin_directory_reconcile_limit_invalid');
  const pending = await input.admin.query<{ id: string; tenant_id: string }>(
    `SELECT i.id AS id, i.tenant_id AS tenant_id FROM admin_audit_log i
      WHERE i.event_kind = 'receipt' AND i.id >= ? AND i.id < ? AND i.created_at < ?
        AND NOT EXISTS (
          SELECT 1 FROM admin_audit_log o
           WHERE o.id = '${ADMIN_DIRECTORY_OUTCOME_PREFIX}' || SUBSTR(i.id, ${ADMIN_DIRECTORY_INTENT_PREFIX.length + 1})
        )
      ORDER BY i.id LIMIT ?`,
    [
      ADMIN_DIRECTORY_INTENT_PREFIX,
      INTENT_PREFIX_END,
      now - ADMIN_DIRECTORY_INTENT_SETTLE_AFTER_MS,
      limit,
    ],
    { consistencyClass: 'primary_required' }
  );
  let settled = 0;
  for (const intent of pending)
    if (await settleOneAdminDirectoryIntent({ ...input, intent, now })) settled += 1;
  return { settled };
}

/**
 * Settles one intent that has no outcome yet, as reconciliation does (whatever its age: settling
 * fences a change still in flight, which then cannot commit): the Core database decides whether
 * the change happened, the action's follow-up runs, and the outcome is recorded as the
 * reconciler's. Answers whether this call recorded the outcome; false when another settler had
 * already recorded it, or when the ID is not one of ours. A follow-up that fails throws, and the
 * intent stays unsettled.
 */
async function settleOneAdminDirectoryIntent(input: {
  env: Env;
  admin: DatabaseAdapter;
  core: DatabaseAdapter;
  intent: { id: string; tenant_id: string };
  now: number;
}): Promise<boolean> {
  const { intent, now } = input;
  const parsed = parseIntentRecordId(intent.id);
  // Not one of ours after all (the range is a prefix only): never touched.
  if (!parsed) return false;
  const result = await settleAdminDirectoryIntent(input.core, {
    tenantId: intent.tenant_id,
    uuid: parsed.uuid,
    now,
  });
  const resourceId = result.applied
    ? result.marker.resourceId
    : RESOURCE_IS_INTENT.has(parsed.action)
      ? parsed.uuid
      : null;
  // Before the outcome: while the follow-up fails the intent stays unsettled (and this throws).
  await followUp(input.env, input.core, parsed.action, {
    tenantId: intent.tenant_id,
    resourceId,
    applied: result.applied,
    ...(result.applied ? { discoveryAlias: result.marker.discoveryAlias } : {}),
  });
  const outcomeId = adminDirectoryOutcomeRecordId(intent.id);
  const actor = {
    admin_actor_type: 'system',
    admin_actor_id: RECONCILE_ACTOR,
    admin_auth_method: 'deferred',
  };
  try {
    await commitRecord(input.env, input.admin, {
      id: outcomeId,
      tenant_id: intent.tenant_id,
      admin_user_id: 'system',
      action: parsed.action,
      resource_type: result.applied
        ? result.marker.resourceType
        : ADMIN_DIRECTORY_ACTIONS[parsed.action].resourceType,
      ...(resourceId !== null ? { resource_id: resourceId } : {}),
      result: result.applied ? 'success' : 'failure',
      severity: result.applied ? 'info' : 'warn',
      ip_address: 'internal',
      user_agent: 'internal',
      metadata: {
        intent_id: intent.id,
        reconciled: true,
        ...(result.applied ? {} : { reason: 'not_applied' }),
        ...actor,
      },
      inline_metadata: actor,
      created_at: now,
    });
  } catch (error) {
    if (await recordExists(input.admin, outcomeId)) return false;
    throw error;
  }
  if (result.applied) {
    try {
      await acknowledgeMarker(input.core, parsed.uuid, now);
    } catch {
      // The marker then never expires; the outcome is recorded either way.
    }
  }
  return true;
}

/**
 * The action that must have its outcome before an action on the same resource starts: a client
 * delete waits for that client's create. The created client's ID is its create intent's UUID
 * (RESOURCE_IS_INTENT), so that intent is found by ID.
 */
const SETTLED_BEFORE: Partial<Record<AdminDirectoryAction, AdminDirectoryAction>> = {
  'client.deleted': 'client.created',
};

/**
 * Settles, now and whatever its age, the intent of the action SETTLED_BEFORE names for this
 * resource when it has no outcome yet (settleOneAdminDirectoryIntent). A failure refuses the write
 * that asked, before its own intent.
 */
async function settleIntentBefore(input: {
  env: Env;
  admin: DatabaseAdapter;
  core: DatabaseAdapter;
  action: AdminDirectoryAction;
  tenantId: string;
  resourceId: string;
}): Promise<void> {
  const before = SETTLED_BEFORE[input.action];
  if (!before || !new RegExp(`^${UUID}$`, 'u').test(input.resourceId)) return;
  const intentId = adminDirectoryIntentRecordId(before, input.resourceId);
  const intent = await input.admin.queryOne<{ id: string; tenant_id: string }>(
    `SELECT i.id AS id, i.tenant_id AS tenant_id FROM admin_audit_log i
      WHERE i.id = ? AND i.event_kind = 'receipt' AND i.tenant_id = ?
        AND NOT EXISTS (SELECT 1 FROM admin_audit_log o WHERE o.id = ?)`,
    [intentId, input.tenantId, adminDirectoryOutcomeRecordId(intentId)],
    { consistencyClass: 'primary_required' }
  );
  if (!intent) return;
  await settleOneAdminDirectoryIntent({
    env: input.env,
    admin: input.admin,
    core: input.core,
    intent,
    now: Date.now(),
  });
}

/** Another judged write moved the fence first: no intent was recorded and nothing was changed. */
export class AdminDirectoryFenceLostError extends Error {
  constructor() {
    super('admin_directory_fence_lost');
    this.name = 'AdminDirectoryFenceLostError';
  }
}

export interface AdminDirectoryWriteInput<T> {
  action: AdminDirectoryAction;
  resourceId: string;
  /** The tenant the record is kept under; the request's routed tenant when omitted. */
  tenantId?: string;
  /** The Core connection the change writes through (the marker and the settling use it too). */
  core: DatabaseAdapter;
  /** What the intent record says was asked for, besides its ID. */
  intentMetadata?: Record<string, unknown>;
  /**
   * Required for an action that creates its resource (`client.created`), and refused for any
   * other: the resource's own fresh UUID, equal to `resourceId`, used as the intent's UUID.
   */
  intentUuid?: string;
  /**
   * The index of the discovery alias the follow-up acts on, where the change removes the row that
   * holds the alias's value (`tenant_invitation.cancel`).
   */
  discoveryAlias?: LookupAliasIndex;
  /** Moved with the intent, naming it; when it was lost, AdminDirectoryFenceLostError is thrown. */
  fence?: OutsideWriteFence;
  /**
   * The change: one Core batch that includes `marker(...)`'s statement, selected from the row it
   * writes. `applied: false` is a change that committed without touching that row (a version
   * conflict, a row gone): its marker was not written, so its outcome is a failure.
   */
  change: (marker: AdminDirectoryMarker) => Promise<{
    value: T;
    applied: boolean;
    /** The outcome record's metadata (besides the intent ID). */
    metadata?: Record<string, unknown>;
  }>;
}

/**
 * Runs one audited directory write (see the file comment). Throws `AuditLogDeliveryError` when the
 * intent cannot be recorded (nothing was changed). When the change throws, the intent is settled at
 * once (fenced), its outcome recorded, and the error rethrown. An outcome that cannot be recorded
 * after a change that committed does not undo the change: its intent stays for reconciliation, and
 * the change's value is answered.
 */
export async function runAdminDirectoryAuditedWrite<T>(
  c: AnyContext,
  input: AdminDirectoryWriteInput<T>
): Promise<T> {
  const env = c.env as Env;
  const routed = input.tenantId ?? (c.get('tenantId') as unknown);
  const tenantId = typeof routed === 'string' ? routed.trim() : '';
  if (!tenantId)
    throw new AuditLogDeliveryError('admin_audit_tenant_required', input.action, 'unknown');
  if (!c.get('adminAuth'))
    throw new AuditLogDeliveryError('admin_audit_actor_required', input.action, tenantId);
  const admin = requireDedicatedAdminDatabaseAdapter(env, 'admin-directory-audit');
  const log = createLogger().module('ADMIN_DIRECTORY_AUDIT');

  // Earlier requests' unsettled intents first; a failure here refuses this write too.
  await reconcileAdminDirectoryIntents({ env, admin, core: input.core });

  const { resourceType } = ADMIN_DIRECTORY_ACTIONS[input.action];
  if (
    RESOURCE_IS_INTENT.has(input.action)
      ? input.intentUuid !== input.resourceId ||
        !new RegExp(`^${UUID}$`, 'u').test(input.intentUuid ?? '')
      : input.intentUuid !== undefined
  )
    throw new Error(ADMIN_DIRECTORY_MARKER_INVALID);
  // Per resource, in order: a delete of a client does not start while that client's create has
  // no outcome (its follow-up could otherwise run after this delete's). The remaining window, a
  // reconciler still holding an older read of the client, converges by the follow-up's own
  // re-read (clientAliasFollowUp).
  await settleIntentBefore({
    env,
    admin,
    core: input.core,
    action: input.action,
    tenantId,
    resourceId: input.resourceId,
  });
  const uuid = input.intentUuid ?? crypto.randomUUID();
  const intentId = adminDirectoryIntentRecordId(input.action, uuid);
  const intentRow = await buildAdminAuditRow(
    c,
    {
      action: `${input.action}.requested`,
      resourceType,
      resourceId: input.resourceId,
      result: 'success',
      metadata: { ...(input.intentMetadata ?? {}), intent_id: intentId },
      id: intentId,
    },
    { tenantId }
  );
  try {
    const named = { intentId, tenantId, requestedAt: Date.now() };
    await commitRecord(env, admin, intentRow, input.fence?.statementsNaming(named));
  } catch (error) {
    if (input.fence && batchWasRolledBack(error) && (await input.fence.moved().catch(() => false)))
      throw new AdminDirectoryFenceLostError();
    log.error('Directory write refused: its intent was not recorded', {
      action: input.action,
    });
    throw new AuditLogDeliveryError(
      error instanceof AuditLogDeliveryError ? error.message : 'admin_audit_write_failed',
      input.action,
      tenantId
    );
  }

  const body = JSON.stringify({
    version: 1,
    intentId,
    tenantId,
    action: input.action,
    resourceType,
    resourceId: input.resourceId,
    ...(input.discoveryAlias ? { discoveryAlias: input.discoveryAlias } : {}),
  } satisfies MarkerBody);
  const marker = markerFactory({
    uuid,
    body,
    bodyHash: await digest(body),
    tenantId,
    actorId: intentRow.admin_user_id ?? 'system',
    resourceId: input.resourceId,
    nowSeconds: Math.floor(Date.now() / 1000),
  });

  const outcome = async (applied: boolean, metadata: Record<string, unknown>) =>
    commitRecord(
      env,
      admin,
      await buildAdminAuditRow(
        c,
        {
          action: input.action,
          resourceType,
          resourceId: input.resourceId,
          result: applied ? 'success' : 'failure',
          metadata: {
            ...metadata,
            ...(applied ? {} : { reason: 'not_applied' }),
            intent_id: intentId,
          },
          id: adminDirectoryOutcomeRecordId(intentId),
        },
        { tenantId }
      )
    );

  let result: Awaited<ReturnType<AdminDirectoryWriteInput<T>['change']>>;
  try {
    result = await input.change(marker);
  } catch (error) {
    // The Core batch may or may not have committed (its answer may be what was lost): settle it
    // now, fencing a commit still in flight, and record what the Core database says.
    try {
      const settled = await settleAdminDirectoryIntent(input.core, { tenantId, uuid });
      await followUp(env, input.core, input.action, {
        tenantId,
        resourceId: input.resourceId,
        applied: settled.applied,
        discoveryAlias: input.discoveryAlias,
      });
      await outcome(settled.applied, settled.applied ? { settled_after_error: true } : {});
      if (settled.applied) await acknowledgeMarker(input.core, uuid, Date.now());
    } catch {
      log.error('Directory write outcome left for reconciliation', { action: input.action });
    }
    throw error;
  }
  // "Not applied" is the change's own reading (a row count, or a row read back after the commit),
  // which a lost answer or a later deletion can make wrong. The Core database decides: the marker
  // means it committed; otherwise the fence now keeps it from ever committing.
  let applied: boolean;
  try {
    applied =
      result.applied || (await settleAdminDirectoryIntent(input.core, { tenantId, uuid })).applied;
  } catch {
    log.error('Directory write outcome left for reconciliation', { action: input.action });
    return result.value;
  }
  // A follow-up that fails is this request's failure (the change itself is what it is): its intent
  // stays without an outcome, and reconciliation runs the follow-up again.
  try {
    await followUp(env, input.core, input.action, {
      tenantId,
      resourceId: input.resourceId,
      applied,
      discoveryAlias: input.discoveryAlias,
    });
  } catch (error) {
    log.error('Directory write follow-up left for reconciliation', { action: input.action });
    throw error;
  }
  try {
    await outcome(applied, {
      ...(result.metadata ?? {}),
      ...(applied && !result.applied ? { settled_after_error: true } : {}),
    });
    if (applied) await acknowledgeMarker(input.core, uuid, Date.now());
  } catch {
    // The change is what it is; its intent is settled by a later reconciliation.
    log.error('Directory write outcome left for reconciliation', { action: input.action });
  }
  return result.value;
}
