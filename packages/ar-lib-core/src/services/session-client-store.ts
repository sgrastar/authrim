import type { Env } from '../types/env';
import type { SessionClientStore } from '../durable-objects/SessionClientStore';
import type {
  HydratedSessionClientLogoutTargets,
  SessionClientRepository,
} from '../repositories/core/session-client';
import type { CreateSessionClientInput, SessionClient } from '../repositories/core/session-client';
import type { SessionClientRecord } from '../durable-objects/SessionClientStore';
import { deriveOidcSid } from '../utils/session-helper';
import { createLogger } from '../utils/logger';
import { RuntimePortUnavailableError } from '../utils/runtime-ports';

const log = createLogger().module('SESSION-CLIENT-STORE');
const LEGACY_DISCOVERY_CONCURRENCY = 20;

export interface SessionClientStoreEnv {
  SESSION_CLIENT_STORE?: Env['SESSION_CLIENT_STORE'];
  AUTH_RUNTIME_PORTS?: Env['AUTH_RUNTIME_PORTS'];
}

type SessionClientsPort = NonNullable<NonNullable<Env['AUTH_RUNTIME_PORTS']>['sessionClients']>;

/** The refusal name when a runtime with ports has no session-client store. */
const SESSION_CLIENTS_PORT = 'session_client_store';

/**
 * The session-client store of a runtime with ports, null on a runtime without ports (the Durable
 * Object binding is used there). A runtime with ports but without this store is refused by name:
 * it has no binding to fall back to, and skipping would leave relying parties without logout.
 */
function sessionClientsPort(env: SessionClientStoreEnv): SessionClientsPort | null {
  if (!env.AUTH_RUNTIME_PORTS) return null;
  const port = env.AUTH_RUNTIME_PORTS.sessionClients;
  if (!port) throw new RuntimePortUnavailableError(SESSION_CLIENTS_PORT);
  return port;
}

function sessionClientStoreName(tenantId: string, sessionId: string): string {
  return `${tenantId}:${sessionId}`;
}

function oidcSidAliasStoreName(tenantId: string, oidcSid: string): string {
  return `${tenantId}:oidc-sid:${oidcSid}`;
}

function getSessionClientStoreStub(
  env: SessionClientStoreEnv,
  tenantId: string,
  sessionId: string
): DurableObjectStub<SessionClientStore> | null {
  if (!env.SESSION_CLIENT_STORE) {
    return null;
  }
  const id = env.SESSION_CLIENT_STORE.idFromName(sessionClientStoreName(tenantId, sessionId));
  return env.SESSION_CLIENT_STORE.get(id);
}

function recordToSessionClient(record: SessionClientRecord): SessionClient {
  return {
    id: record.id,
    tenant_id: record.tenant_id,
    session_id: record.session_id,
    client_id: record.client_id,
    ...(record.oidc_sid ? { oidc_sid: record.oidc_sid } : {}),
    ...(record.oidc_sub ? { oidc_sub: record.oidc_sub } : {}),
    first_token_at: record.first_token_at,
    last_token_at: record.last_token_at,
    last_seen_at: record.last_seen_at,
  };
}

export async function registerSessionClientInStore(
  env: SessionClientStoreEnv,
  tenantId: string,
  input: CreateSessionClientInput
): Promise<SessionClient | null> {
  const port = sessionClientsPort(env);
  if (port) {
    // The client record and its sid alias are one write on this store.
    const record = await port.register({
      tenantId,
      sessionId: input.session_id,
      clientId: input.client_id,
      ...(input.oidc_sid ? { oidcSid: input.oidc_sid } : {}),
      ...(input.oidc_sub ? { oidcSub: input.oidc_sub } : {}),
    });
    return recordToSessionClient(record);
  }
  const stub = getSessionClientStoreStub(env, tenantId, input.session_id);
  if (!stub) {
    return null;
  }

  const record = await stub.registerClientRpc({
    tenantId,
    sessionId: input.session_id,
    clientId: input.client_id,
    oidcSid: input.oidc_sid,
    ...(input.oidc_sub ? { oidcSub: input.oidc_sub } : {}),
  });

  if (input.oidc_sid && env.SESSION_CLIENT_STORE) {
    const aliasId = env.SESSION_CLIENT_STORE.idFromName(
      oidcSidAliasStoreName(tenantId, input.oidc_sid)
    );
    await env.SESSION_CLIENT_STORE.get(aliasId).registerOidcSidAliasRpc({
      tenantId,
      oidcSid: input.oidc_sid,
      sessionId: input.session_id,
    });
  }
  return recordToSessionClient(record);
}

export async function resolveSessionIdFromOidcSidStore(
  env: SessionClientStoreEnv,
  tenantId: string,
  oidcSid: string
): Promise<string | null> {
  const port = sessionClientsPort(env);
  if (port) return port.resolveOidcSid({ tenantId, oidcSid });
  if (!env.SESSION_CLIENT_STORE) {
    return null;
  }
  const aliasId = env.SESSION_CLIENT_STORE.idFromName(oidcSidAliasStoreName(tenantId, oidcSid));
  return env.SESSION_CLIENT_STORE.get(aliasId).resolveOidcSidAliasRpc({ tenantId, oidcSid });
}

export async function listSessionClientsFromStore(
  env: SessionClientStoreEnv,
  tenantId: string,
  sessionId: string
): Promise<SessionClient[] | null> {
  const port = sessionClientsPort(env);
  if (port) return (await port.list({ tenantId, sessionId })).map(recordToSessionClient);
  const stub = getSessionClientStoreStub(env, tenantId, sessionId);
  if (!stub) {
    return null;
  }

  const records = await stub.listClientsRpc({ tenantId, sessionId });
  return records.map(recordToSessionClient);
}

async function loadLegacyCodeFlowRecord(
  env: SessionClientStoreEnv,
  tenantId: string,
  oidcSid: string,
  clientId: string
): Promise<SessionClientRecord | null> {
  // Records keyed by a derived sid exist only in the Durable Object store's older layout.
  if (env.AUTH_RUNTIME_PORTS) return null;
  const legacyStub = getSessionClientStoreStub(env, tenantId, oidcSid);
  if (!legacyStub) return null;

  try {
    const records = await legacyStub.listClientsRpc({ tenantId, sessionId: oidcSid });
    return (
      records.find(
        (record) =>
          record.tenant_id === tenantId &&
          record.session_id === oidcSid &&
          record.client_id === clientId
      ) ?? null
    );
  } catch (error) {
    log.warn('Failed to inspect legacy code-flow session-client record', {
      clientId,
      error: error instanceof Error ? error.message : 'unknown_error',
    });
    return null;
  }
}

async function repairClientForRawSession(
  env: SessionClientStoreEnv,
  tenantId: string,
  sessionId: string,
  issuer: string,
  record: SessionClientRecord
): Promise<SessionClient> {
  const oidcSid = record.oidc_sid ?? (await deriveOidcSid(sessionId, record.client_id, issuer));
  const repaired: SessionClient = {
    ...recordToSessionClient(record),
    session_id: sessionId,
    oidc_sid: oidcSid,
  };

  try {
    return (
      (await registerSessionClientInStore(env, tenantId, {
        session_id: sessionId,
        client_id: record.client_id,
        oidc_sid: oidcSid,
        ...(record.oidc_sub ? { oidc_sub: record.oidc_sub } : {}),
      })) ?? repaired
    );
  } catch (error) {
    // The current logout can still send the correct RP-facing sid from the repaired
    // in-memory record. Keep the durable failure visible for operational repair.
    log.warn('Failed to persist repaired session-client record', {
      clientId: record.client_id,
      error: error instanceof Error ? error.message : 'unknown_error',
    });
    return repaired;
  }
}

async function discoverLegacyCodeFlowClients(
  env: SessionClientStoreEnv,
  tenantId: string,
  sessionId: string,
  issuer: string,
  clientIds: string[]
): Promise<SessionClient[]> {
  const discovered: SessionClient[] = [];
  for (let offset = 0; offset < clientIds.length; offset += LEGACY_DISCOVERY_CONCURRENCY) {
    const batch = clientIds.slice(offset, offset + LEGACY_DISCOVERY_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (clientId) => {
        const oidcSid = await deriveOidcSid(sessionId, clientId, issuer);
        const record = await loadLegacyCodeFlowRecord(env, tenantId, oidcSid, clientId);
        if (!record) return null;
        return repairClientForRawSession(env, tenantId, sessionId, issuer, {
          ...record,
          oidc_sid: oidcSid,
        });
      })
    );
    discovered.push(...results.filter((value): value is SessionClient => value !== null));
  }
  return discovered;
}

export async function resolveLogoutTargetsFromSessionClientStore(
  env: SessionClientStoreEnv,
  tenantId: string,
  sessionId: string,
  repository: SessionClientRepository,
  issuer: string
): Promise<HydratedSessionClientLogoutTargets | null> {
  const storedClients = await listSessionClientsFromStore(env, tenantId, sessionId);
  if (!storedClients) {
    return null;
  }

  const sessionClients = await Promise.all(
    storedClients.map((client) =>
      client.oidc_sid
        ? Promise.resolve(client)
        : repairClientForRawSession(env, tenantId, sessionId, issuer, client)
    )
  );

  // Old code-flow records were stored in a DO named from the derived sid instead
  // of the raw session key. Probe only logout-capable clients, and only while the
  // raw store is empty or contains a legacy record. A store behind ports never had that layout.
  if (
    !env.AUTH_RUNTIME_PORTS &&
    (storedClients.length === 0 || storedClients.some((client) => !client.oidc_sid))
  ) {
    const knownClientIds = new Set(sessionClients.map((client) => client.client_id));
    const candidateClientIds = (await repository.listLogoutCandidateClientIds()).filter(
      (clientId) => !knownClientIds.has(clientId)
    );
    sessionClients.push(
      ...(await discoverLegacyCodeFlowClients(env, tenantId, sessionId, issuer, candidateClientIds))
    );
  }

  return repository.hydrateLogoutTargetsFromSessionClients(sessionClients);
}

/** How many ended sessions are removed from the store at once. */
const PURGE_CONCURRENCY = 10;

/**
 * Remove what the store holds for ended sessions: each session's client records and the oidc sid
 * aliases pointing at it. Call only after those sessions' relying parties have been told (the
 * logout notices read the records), from the same work after the response. Never throws: what a
 * failed removal leaves is removed by the store's expiry.
 */
export async function purgeEndedSessionsFromSessionClientStore(
  env: SessionClientStoreEnv,
  tenantId: string,
  sessionIds: string[]
): Promise<void> {
  if (env.AUTH_RUNTIME_PORTS) {
    const port = env.AUTH_RUNTIME_PORTS.sessionClients;
    if (!port) {
      log.warn('No session-client store to remove ended sessions from', {
        code: `${SESSION_CLIENTS_PORT}_unavailable`,
      });
      return;
    }
    try {
      await port.purgeEndedSessions({ tenantId, sessionIds: [...new Set(sessionIds)] });
    } catch (error) {
      log.warn('Failed to remove ended sessions from the session-client store', {
        error: error instanceof Error ? error.message : 'unknown_error',
      });
    }
    return;
  }
  const store = env.SESSION_CLIENT_STORE;
  if (!store) {
    return;
  }
  const unique = [...new Set(sessionIds)];
  for (let offset = 0; offset < unique.length; offset += PURGE_CONCURRENCY) {
    await Promise.all(
      unique.slice(offset, offset + PURGE_CONCURRENCY).map(async (sessionId) => {
        try {
          const stub = store.get(store.idFromName(sessionClientStoreName(tenantId, sessionId)));
          const { oidcSids } = await stub.deleteSessionRpc({ tenantId, sessionId });
          await Promise.all(
            oidcSids.map((oidcSid) =>
              store
                .get(store.idFromName(oidcSidAliasStoreName(tenantId, oidcSid)))
                .deleteOidcSidAliasRpc({ tenantId, oidcSid, sessionId })
            )
          );
        } catch (error) {
          log.warn('Failed to remove ended session from SessionClientStore', {
            sessionId,
            error: error instanceof Error ? error.message : 'unknown_error',
          });
        }
      })
    );
  }
}

export async function resolveLegacyLogoutTargetsFromOidcSidStore(
  env: SessionClientStoreEnv,
  tenantId: string,
  oidcSid: string,
  clientId: string,
  repository: SessionClientRepository
): Promise<HydratedSessionClientLogoutTargets | null> {
  const record = await loadLegacyCodeFlowRecord(env, tenantId, oidcSid, clientId);
  if (!record) return null;
  return repository.hydrateLogoutTargetsFromSessionClients([
    {
      ...recordToSessionClient(record),
      oidc_sid: oidcSid,
    },
  ]);
}
