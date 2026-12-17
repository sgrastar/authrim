/**
 * The session-client helpers on a runtime with ports: the sessionClients port answers, the
 * Durable Object binding is never touched, and a missing port is a named refusal (except the
 * clean-up after logout, which never throws).
 */
import { describe, expect, it, vi } from 'vitest';
import type { SessionClientRecord } from '../../durable-objects/SessionClientStore';
import type { SessionClientsPort } from '../../types/auth-runtime-ports';
import {
  listSessionClientsFromStore,
  purgeEndedSessionsFromSessionClientStore,
  registerSessionClientInStore,
  resolveLogoutTargetsFromSessionClientStore,
  resolveSessionIdFromOidcSidStore,
} from '../session-client-store';

const T = 'tenant-a';

function record(overrides: Partial<SessionClientRecord> = {}): SessionClientRecord {
  return {
    id: 'record-1',
    tenant_id: T,
    session_id: 'session-1',
    client_id: 'rp-a',
    oidc_sid: 'sid-a',
    first_token_at: 1,
    last_token_at: 2,
    last_seen_at: null,
    ...overrides,
  };
}

function portEnv(port?: Partial<SessionClientsPort>) {
  const binding = { idFromName: vi.fn(), get: vi.fn() };
  const env = {
    AUTH_RUNTIME_PORTS: { sessions: {}, ...(port ? { sessionClients: port } : {}) },
    SESSION_CLIENT_STORE: binding,
  } as unknown as Parameters<typeof registerSessionClientInStore>[0];
  return { env, binding };
}

describe('session clients through the runtime port', () => {
  it('registers the client with its sid and subject in one port call', async () => {
    const register = vi.fn().mockResolvedValue(record({ oidc_sub: 'pairwise' }));
    const { env, binding } = portEnv({ register });
    const client = await registerSessionClientInStore(env, T, {
      session_id: 'session-1',
      client_id: 'rp-a',
      oidc_sid: 'sid-a',
      oidc_sub: 'pairwise',
    });
    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith({
      tenantId: T,
      sessionId: 'session-1',
      clientId: 'rp-a',
      oidcSid: 'sid-a',
      oidcSub: 'pairwise',
    });
    expect(client).toMatchObject({ client_id: 'rp-a', oidc_sid: 'sid-a', oidc_sub: 'pairwise' });
    expect(binding.idFromName).not.toHaveBeenCalled();
  });

  it('passes a registration failure to the caller', async () => {
    const { env } = portEnv({ register: vi.fn().mockRejectedValue(new Error('mismatch')) });
    await expect(
      registerSessionClientInStore(env, T, { session_id: 's', client_id: 'c', oidc_sid: 'x' })
    ).rejects.toThrow('mismatch');
  });

  it('lists and resolves through the port', async () => {
    const list = vi.fn().mockResolvedValue([record()]);
    const resolveOidcSid = vi.fn().mockResolvedValue('session-1');
    const { env, binding } = portEnv({ list, resolveOidcSid });
    expect(await listSessionClientsFromStore(env, T, 'session-1')).toEqual([
      expect.objectContaining({ id: 'record-1', oidc_sid: 'sid-a' }),
    ]);
    expect(list).toHaveBeenCalledWith({ tenantId: T, sessionId: 'session-1' });
    expect(await resolveSessionIdFromOidcSidStore(env, T, 'sid-a')).toBe('session-1');
    expect(resolveOidcSid).toHaveBeenCalledWith({ tenantId: T, oidcSid: 'sid-a' });
    expect(binding.idFromName).not.toHaveBeenCalled();
  });

  it('refuses by name without the port instead of answering "nothing stored"', async () => {
    const { env } = portEnv();
    const refusal = { code: 'session_client_store_unavailable' };
    await expect(
      registerSessionClientInStore(env, T, { session_id: 's', client_id: 'c' })
    ).rejects.toMatchObject(refusal);
    await expect(listSessionClientsFromStore(env, T, 's')).rejects.toMatchObject(refusal);
    await expect(resolveSessionIdFromOidcSidStore(env, T, 'sid')).rejects.toMatchObject(refusal);
  });

  it('builds logout targets from stored records without probing the older layout', async () => {
    const list = vi.fn().mockResolvedValue([record({ oidc_sid: undefined })]);
    const register = vi.fn().mockResolvedValue(record({ oidc_sid: 'derived' }));
    const { env, binding } = portEnv({ list, register });
    const repository = {
      listLogoutCandidateClientIds: vi.fn().mockResolvedValue(['rp-b']),
      hydrateLogoutTargetsFromSessionClients: vi.fn(async (clients: unknown[]) => ({ clients })),
    };
    const targets = await resolveLogoutTargetsFromSessionClientStore(
      env,
      T,
      'session-1',
      repository as never,
      'https://issuer.example'
    );
    expect(repository.listLogoutCandidateClientIds).not.toHaveBeenCalled();
    expect(register).toHaveBeenCalledTimes(1);
    expect(targets).toEqual({ clients: [expect.objectContaining({ oidc_sid: 'derived' })] });
    expect(binding.idFromName).not.toHaveBeenCalled();
  });

  it('purges each ended session once and never throws', async () => {
    const purgeEndedSessions = vi.fn().mockResolvedValue(undefined);
    const { env } = portEnv({ purgeEndedSessions });
    await purgeEndedSessionsFromSessionClientStore(env, T, ['a', 'b', 'a']);
    expect(purgeEndedSessions).toHaveBeenCalledWith({ tenantId: T, sessionIds: ['a', 'b'] });

    const failing = portEnv({ purgeEndedSessions: vi.fn().mockRejectedValue(new Error('down')) });
    await expect(
      purgeEndedSessionsFromSessionClientStore(failing.env, T, ['a'])
    ).resolves.toBeUndefined();
    await expect(
      purgeEndedSessionsFromSessionClientStore(portEnv().env, T, ['a'])
    ).resolves.toBeUndefined();
  });
});
