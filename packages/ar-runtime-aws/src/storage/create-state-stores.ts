/** Explicit backend selection; no implicit fallback or dual writing. */
import type { AwsStateStores } from './state-ports';
import { PostgresTransientStateStore, type PostgresQueryClient } from './postgres-transient-state';
import { PostgresAccountAuthStateStore } from './postgres-account-auth-state';
import { PostgresAuthorizationCodeStore } from './postgres-authorization-code';
import { PostgresRateLimitStore } from './postgres-rate-limit';
import { PostgresReplayGuardStore } from './postgres-replay-guard';
import { PostgresPersistentNameIDRegistry } from './postgres-persistent-nameid';
import { PostgresTokenRevocationStore } from './postgres-token-revocation';
import { PostgresSessionClientStore } from './postgres-session-clients';
import { PostgresRefreshFamilyStore } from './postgres-refresh-families';
import {
  DynamoStateTable,
  DynamoTransientStateStore,
  DynamoAccountAuthStateStore,
  DynamoAuthorizationCodeStore,
  DynamoRateLimitStore,
  DynamoReplayGuardStore,
  DynamoPersistentNameIDRegistry,
  type DynamoStateOptions,
} from './dynamodb-state';

export function createAwsStateStores(
  input:
    | { backend: 'postgresql'; db: PostgresQueryClient }
    | ({ backend: 'dynamodb' } & DynamoStateOptions)
): AwsStateStores {
  if (input.backend === 'postgresql') {
    const accountAuthentication = new PostgresAccountAuthStateStore(input.db);
    return {
      state: new PostgresTransientStateStore(input.db),
      accountAuthentication,
      authorizationCodes: new PostgresAuthorizationCodeStore(input.db),
      rateLimit: new PostgresRateLimitStore(input.db),
      replayGuard: new PostgresReplayGuardStore(input.db),
      persistentNameIDs: new PostgresPersistentNameIDRegistry(input.db),
      tokenRevocation: new PostgresTokenRevocationStore(input.db),
      sessionClients: new PostgresSessionClientStore(input.db),
      // A family created without a bound gets the epoch-relative one from the account's
      // authentication state, as a code stored without one does (auth-runtime.ts).
      refreshFamilies: new PostgresRefreshFamilyStore(input.db, {
        readRevocationEpoch: async (tenantId, userId) =>
          (await accountAuthentication.getAccountStateRpc(tenantId, userId, `account:${userId}`))
            .revokedAfterMs,
      }),
    };
  }
  if (input.backend !== 'dynamodb') throw new Error('aws_state_backend_unsupported');
  const table = new DynamoStateTable(input);
  return {
    state: new DynamoTransientStateStore(table),
    accountAuthentication: new DynamoAccountAuthStateStore(table),
    authorizationCodes: new DynamoAuthorizationCodeStore(table),
    rateLimit: new DynamoRateLimitStore(table),
    replayGuard: new DynamoReplayGuardStore(table),
    persistentNameIDs: new DynamoPersistentNameIDRegistry(table),
  };
}
