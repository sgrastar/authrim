/**
 * A passkey's Lookup route (`external_subject`, the passkey issuer of its RP ID and its credential
 * id), published from the account's Core database.
 *
 * A passkey registered together with its route row (an enrolment link writes the passkey and a
 * `prepared` route row in one batch) gets that row from buildPasskeyRouteOutboxInput, built by the
 * very code that later publishes it, so the publication finds the row equal to its own and takes it
 * over. A row left `prepared` (the process ended between the batch and the publication) is found by
 * recoverPreparedPasskeyRoutes and published from it; a row whose passkey is gone is removed.
 */
import {
  accountDirectoryOutboxId,
  isCanonicalAccountIdForUser,
  passkeyCredentialLookupSubject,
  validateAccountDirectoryPublication,
  type AccountDirectoryPublication,
  type AccountDirectoryPublishResult,
  type AccountRouteProjection,
  type DatabaseSource,
  type Env,
} from '@authrim/ar-lib-core';
import {
  buildAccountExternalSubjectAddition,
  publishAccountExternalSubjectAddition,
  validatePreparedAddition,
  type IdentifierAdditionDependencies,
} from './account-identifier-addition';
import { lookupWriteRouteFromEnv } from './account-store-resolver';

/** The operation id prefix of every passkey route publication (15 bytes as a LIKE pattern). */
export const PASSKEY_ROUTE_OPERATION_PREFIX = 'passkey-route-';

/** The passkey whose route is published, and the account route it points at. */
export interface PasskeyRoutePublicationInput {
  operationId: string;
  idempotencyKey: string;
  tenantId: string;
  accountId: string;
  userId: string;
  passkeyId: string;
  credentialId: string;
  rpId: string;
  routeProjection: AccountRouteProjection;
}

export interface PasskeyRouteOutboxBuildInput {
  tenantId: string;
  accountId: string;
  userId: string;
  passkeyId: string;
  credentialId: string;
  rpId: string;
  /** The key the later publication is called with (its payload carries it). */
  idempotencyKey: string;
  routeProjection: AccountRouteProjection;
  /** The account's route generation as its Core row holds it; must be the projection's. */
  accountRouteGeneration: number;
  /** Milliseconds. */
  now: number;
}

/** The `core_event_outbox` row a passkey's registration writes `prepared` with the passkey. */
export interface PasskeyRouteOutboxInput {
  id: string;
  operationId: string;
  routeGeneration: number;
  routeSchemaVersion: number;
  hmacKeyGeneration: number;
  payloadJson: string;
  createdAtSeconds: number;
  updatedAtSeconds: number;
}

export type PasskeyRouteDependencies = Pick<
  IdentifierAdditionDependencies,
  'tenantCoreUsers' | 'directory' | 'now'
> & {
  lookupForBucket: (virtualBucket: number) => Promise<DatabaseSource>;
};

/**
 * The Lookup write route, built from `env` on its first use only (when a reservation needs it):
 * a publication answered from its finished row never builds it, as before the route was injected.
 */
export function lookupWriteRouteOnFirstUse(
  env: Env
): (virtualBucket: number) => Promise<DatabaseSource> {
  let route: Promise<(virtualBucket: number) => Promise<DatabaseSource>> | null = null;
  return async (virtualBucket) => {
    route ??= lookupWriteRouteFromEnv(env).catch((error: unknown) => {
      route = null;
      throw error;
    });
    return (await route)(virtualBucket);
  };
}

/**
 * A directory that publishes nothing: a publication through it leaves its row `pending`, which the
 * routing job publishes. For callers without a directory binding (or that leave publication to the
 * routing job on purpose).
 */
export const DEFERRED_ACCOUNT_DIRECTORY: IdentifierAdditionDependencies['directory'] = {
  publishAccountDirectory: async () => {
    throw new Error('account_directory_unavailable');
  },
};

export function passkeyRouteOperationIdFor(passkeyId: string): string {
  return `${PASSKEY_ROUTE_OPERATION_PREFIX}${passkeyId}`;
}

/**
 * The outbox row of a passkey's route publication, with the payload the publication itself builds
 * (buildAccountExternalSubjectAddition), so the publication run after the passkey's batch finds
 * an equal payload and takes the row as its own.
 */
export async function buildPasskeyRouteOutboxInput(
  env: Env,
  input: PasskeyRouteOutboxBuildInput,
  tenantCoreUsers?: IdentifierAdditionDependencies['tenantCoreUsers']
): Promise<PasskeyRouteOutboxInput> {
  if (
    !isCanonicalAccountIdForUser(input.accountId, input.userId) ||
    !Number.isSafeInteger(input.now) ||
    input.now < 1000 ||
    input.routeProjection.accountRouteGeneration !== input.accountRouteGeneration
  ) {
    throw new Error('passkey_route_outbox_input_invalid');
  }
  const operationId = passkeyRouteOperationIdFor(input.passkeyId);
  const publication = await buildAccountExternalSubjectAddition(
    env,
    {
      operationId,
      idempotencyKey: input.idempotencyKey,
      tenantId: input.tenantId,
      accountId: input.accountId,
      externalSubject: passkeyCredentialLookupSubject({
        rpId: input.rpId,
        credentialId: input.credentialId,
      }),
      routeProjection: input.routeProjection,
    },
    tenantCoreUsers
  );
  const seconds = Math.floor(input.now / 1000);
  return {
    id: accountDirectoryOutboxId(operationId),
    operationId,
    routeGeneration: publication.routeProjection.accountRouteGeneration,
    routeSchemaVersion: publication.routeProjection.schemaVersion,
    hmacKeyGeneration: Math.max(...publication.indexes.map((index) => index.hmacKeyGeneration)),
    payloadJson: JSON.stringify(publication),
    createdAtSeconds: seconds,
    updatedAtSeconds: seconds,
  };
}

interface PasskeyRow {
  id: string;
  user_id: string;
  credential_id: string;
  rp_id: string | null;
}

/**
 * Publishes the route of a passkey its account's Core database holds: the passkey is read again
 * there and must be the user's, with the credential id and RP ID named; then the route is added
 * (reservation, outbox row, directory publication). 201 when the directory published it, 202 when
 * the outbox row is left `pending` for the routing job.
 */
export async function publishPasskeyRoute(
  env: Env,
  input: PasskeyRoutePublicationInput,
  dependencies: PasskeyRouteDependencies
): Promise<AccountDirectoryPublishResult> {
  if (!isCanonicalAccountIdForUser(input.accountId, input.userId)) {
    throw new Error('auth_passkey_route_input_invalid');
  }
  const passkey = await dependencies.tenantCoreUsers.queryOne<PasskeyRow>(
    `SELECT id, user_id, credential_id, rp_id FROM passkeys
      WHERE id = ? AND tenant_id = ? AND user_id = ?`,
    [input.passkeyId, input.tenantId, input.userId]
  );
  if (
    !passkey ||
    passkey.id !== input.passkeyId ||
    passkey.user_id !== input.userId ||
    passkey.credential_id !== input.credentialId ||
    !passkey.rp_id ||
    passkeyCredentialLookupSubject({
      rpId: passkey.rp_id,
      credentialId: passkey.credential_id,
    }).issuer !==
      passkeyCredentialLookupSubject({
        rpId: input.rpId,
        credentialId: input.credentialId,
      }).issuer
  ) {
    throw new Error('auth_passkey_route_authority_not_found');
  }
  return publishAccountExternalSubjectAddition(
    env,
    {
      operationId: input.operationId,
      idempotencyKey: input.idempotencyKey,
      tenantId: input.tenantId,
      accountId: input.accountId,
      externalSubject: passkeyCredentialLookupSubject({
        rpId: input.rpId,
        credentialId: input.credentialId,
      }),
      routeProjection: input.routeProjection,
    },
    {
      tenantCoreUsers: dependencies.tenantCoreUsers,
      directory: dependencies.directory,
      lookupForBucket: dependencies.lookupForBucket,
      ...(dependencies.now ? { now: dependencies.now } : {}),
    }
  );
}

export interface PasskeyRouteRecoveryOptions {
  /** Rows younger than this may belong to a registration still publishing them. */
  olderThanSeconds?: number;
  /** Rows looked at in this call. */
  limit: number;
  /** Checked before each row: true stops the call (the row and the rest wait for a later one). */
  shouldStop?: () => boolean;
}

export interface PasskeyRouteRecoveryResult {
  /** Rows the directory published (201). */
  published: number;
  /** Rows left `pending` for the routing job (202). */
  pending: number;
  /** Rows removed because their passkey no longer exists. */
  deleted: number;
  /**
   * Rows that failed; they stay `prepared` for a later run (or for the publication to take over),
   * moved behind the rows not yet tried (their `updated_at` set to now).
   */
  failed: number;
  /** Rows may remain that this call did not reach (a full page, or stopped before a row). */
  more: boolean;
}

interface PreparedRouteRow {
  id: string;
  tenant_id: string;
  subject_id: string;
  operation_id: string;
  payload_json: string;
}

const DEFAULT_RECOVERY_AGE_SECONDS = 60;
const MAX_RECOVERY_LIMIT = 500;

/** A short stable code for a failed row: a code-shaped message, never free text that may carry data. */
function recoveryErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return /^[a-z][a-z0-9_]{2,63}$/u.test(message) ? message : 'passkey_route_recovery_failed';
}

/**
 * Publishes passkey route rows left `prepared` on one Core database, least recently tried first
 * (by `updated_at`, then id): a row whose
 * passkey still exists is published from the row itself (its stored publication, checked against
 * the passkey); a row whose passkey is gone is deleted, by a statement that deletes nothing while
 * the row is no longer `prepared` or the passkey exists.
 */
export async function recoverPreparedPasskeyRoutes(
  env: Env,
  dependencies: PasskeyRouteDependencies,
  options: PasskeyRouteRecoveryOptions
): Promise<PasskeyRouteRecoveryResult> {
  const olderThanSeconds = options.olderThanSeconds ?? DEFAULT_RECOVERY_AGE_SECONDS;
  if (
    !Number.isSafeInteger(options.limit) ||
    options.limit < 1 ||
    options.limit > MAX_RECOVERY_LIMIT ||
    !Number.isSafeInteger(olderThanSeconds) ||
    olderThanSeconds < 0
  ) {
    throw new Error('passkey_route_recovery_options_invalid');
  }
  const nowSeconds = dependencies.now?.() ?? Math.floor(Date.now() / 1000);
  const rows = await dependencies.tenantCoreUsers.query<PreparedRouteRow>(
    `SELECT id, tenant_id, subject_id, operation_id, payload_json
       FROM core_event_outbox
      WHERE outbox_kind = 'account_routing' AND event_type = 'identifier_added'
        AND status = 'prepared' AND operation_id LIKE '${PASSKEY_ROUTE_OPERATION_PREFIX}%'
        AND updated_at <= ?
      ORDER BY updated_at, id
      LIMIT ${options.limit}`,
    [nowSeconds - olderThanSeconds],
    { consistencyClass: 'primary_required' }
  );
  const result: PasskeyRouteRecoveryResult = {
    published: 0,
    pending: 0,
    deleted: 0,
    failed: 0,
    more: rows.length === options.limit,
  };
  for (const row of rows) {
    if (options.shouldStop?.()) {
      result.more = true;
      break;
    }
    try {
      const outcome = await recoverPreparedPasskeyRoute(env, dependencies, row);
      result[outcome] += 1;
    } catch (error) {
      result.failed += 1;
      // Moved to the back: a row that keeps failing must not be the first one tried on every run,
      // or enough of them would keep the rows behind them from ever being reached. It stays
      // `prepared`, so the publication of its passkey can still take it over.
      try {
        await dependencies.tenantCoreUsers.execute(
          `UPDATE core_event_outbox
              SET attempt_count = attempt_count + 1, updated_at = ?, last_error_code = ?
            WHERE id = ? AND status = 'prepared'`,
          [nowSeconds, recoveryErrorCode(error), row.id]
        );
      } catch {
        // The row keeps its place; the next run tries it again.
      }
    }
  }
  return result;
}

async function recoverPreparedPasskeyRoute(
  env: Env,
  dependencies: PasskeyRouteDependencies,
  row: PreparedRouteRow
): Promise<'published' | 'pending' | 'deleted'> {
  if (
    !row.operation_id.startsWith(PASSKEY_ROUTE_OPERATION_PREFIX) ||
    row.id !== accountDirectoryOutboxId(row.operation_id)
  ) {
    throw new Error('passkey_route_recovery_row_invalid');
  }
  const passkeyId = row.operation_id.slice(PASSKEY_ROUTE_OPERATION_PREFIX.length);
  const passkey = await dependencies.tenantCoreUsers.queryOne<PasskeyRow>(
    'SELECT id, user_id, credential_id, rp_id FROM passkeys WHERE id = ? AND tenant_id = ?',
    [passkeyId, row.tenant_id],
    { consistencyClass: 'primary_required' }
  );
  if (!passkey) {
    await dependencies.tenantCoreUsers.execute(
      `DELETE FROM core_event_outbox
        WHERE id = ? AND tenant_id = ? AND outbox_kind = 'account_routing'
          AND event_type = 'identifier_added' AND status = 'prepared'
          AND NOT EXISTS (SELECT 1 FROM passkeys WHERE id = ? AND tenant_id = ?)`,
      [row.id, row.tenant_id, passkeyId, row.tenant_id]
    );
    return 'deleted';
  }
  if (!passkey.rp_id) throw new Error('passkey_route_recovery_authority_missing');
  let stored: AccountDirectoryPublication;
  try {
    stored = await validateAccountDirectoryPublication(
      JSON.parse(row.payload_json) as AccountDirectoryPublication
    );
  } catch {
    throw new Error('passkey_route_recovery_row_invalid');
  }
  const input: PasskeyRoutePublicationInput = {
    operationId: row.operation_id,
    idempotencyKey: stored.idempotencyKey,
    tenantId: row.tenant_id,
    accountId: row.subject_id,
    userId: passkey.user_id,
    passkeyId,
    credentialId: passkey.credential_id,
    rpId: passkey.rp_id,
    routeProjection: stored.routeProjection,
  };
  // The stored publication must be this passkey's: same operation, tenant, account and key. The
  // publication then rebuilds it from the passkey and refuses a row whose payload differs.
  await validatePreparedAddition(stored, {
    operationId: input.operationId,
    idempotencyKey: input.idempotencyKey,
    tenantId: input.tenantId,
    accountId: input.accountId,
    externalSubject: passkeyCredentialLookupSubject({
      rpId: input.rpId,
      credentialId: input.credentialId,
    }),
    routeProjection: input.routeProjection,
  });
  const published = await publishPasskeyRoute(env, input, dependencies);
  return published.status === 201 ? 'published' : 'pending';
}
