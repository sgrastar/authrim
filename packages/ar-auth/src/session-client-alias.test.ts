// The sid alias of an implicit or hybrid response, where its record is required: recorded through
// the session-clients port, or a 503 description when it cannot be.
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import { recordRequiredSidAlias } from './session-client-alias';

const ALIAS = { sessionId: 'session-1', clientId: 'app', oidcSid: 'sid-1', oidcSub: 'sub-1' };

function record() {
  return {
    id: 'record-1',
    tenant_id: 'tenant-1',
    session_id: 'session-1',
    client_id: 'app',
    oidc_sid: 'sid-1',
    first_token_at: 1,
    last_token_at: 1,
    last_seen_at: 1,
  };
}

describe('recordRequiredSidAlias', () => {
  it('records the client and its alias in one port write', async () => {
    const register = vi.fn(async () => record());
    const env = { AUTH_RUNTIME_PORTS: { sessionClients: { register } } } as unknown as Env;
    expect(await recordRequiredSidAlias(env, 'tenant-1', ALIAS)).toBeNull();
    expect(register).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      sessionId: 'session-1',
      clientId: 'app',
      oidcSid: 'sid-1',
      oidcSub: 'sub-1',
    });
  });

  it('answers the alias as unavailable when the write fails', async () => {
    const register = vi.fn(async () => Promise.reject(new Error('alias names another session')));
    const env = { AUTH_RUNTIME_PORTS: { sessionClients: { register } } } as unknown as Env;
    expect(await recordRequiredSidAlias(env, 'tenant-1', ALIAS)).toBe('oidc_sid_alias_unavailable');
  });

  it('answers the alias as unavailable when the runtime has no session-clients port', async () => {
    const env = { AUTH_RUNTIME_PORTS: {} } as unknown as Env;
    expect(await recordRequiredSidAlias(env, 'tenant-1', ALIAS)).toBe('oidc_sid_alias_unavailable');
  });
});
