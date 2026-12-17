import { describe, expect, it, vi } from 'vitest';
import {
  AUTHORIZATION_CODE_AUTHORITY_METHODS,
  authorizationCodeAuthorityPort,
  resolveAuthCodeStoreForCode,
  selectAuthCodeStoreForIssue,
} from '../auth-code-store';
import { RuntimePortUnavailableError } from '../runtime-ports';
import {
  buildAuthCodeShardInstanceName,
  buildDOInstanceName,
  getAuthCodeShardIndex,
} from '../tenant-context';
import type { Env } from '../../types/env';

/** A namespace whose ids and stubs record the instance name they were derived from. */
function envWithNamespace() {
  const idFromName = vi.fn((name: string) => ({ name }));
  const get = vi.fn((id: { name: string }) => ({ stubFor: id.name }));
  const env = { AUTH_CODE_STORE: { idFromName, get } } as unknown as Env;
  return { env, idFromName };
}

const base = { tenantId: 'acme', sub: 'user-1', clientId: 'client-1', randomCode: 'RANDOM' };

describe('selectAuthCodeStoreForIssue', () => {
  it('follows the session shard (modulo the shard count) when the session id is sharded', () => {
    const { env, idFromName } = envWithNamespace();
    const target = selectAuthCodeStoreForIssue(env, {
      ...base,
      sessionId: 'g1:apac:7:session_abc',
      shardCount: 4,
    });
    expect(target.shardIndex).toBe(3);
    expect(target.code).toBe('3_RANDOM');
    expect(target.instanceName).toBe(buildAuthCodeShardInstanceName(3, 'acme'));
    expect(idFromName).toHaveBeenCalledWith(target.instanceName);
    expect(target.stub).toEqual({ stubFor: target.instanceName });
  });

  it('falls back to the user and client hash without a usable session', () => {
    const { env } = envWithNamespace();
    const expected = getAuthCodeShardIndex('user-1', 'client-1', 8);
    for (const sessionId of [undefined, 'not-a-sharded-session']) {
      const target = selectAuthCodeStoreForIssue(env, { ...base, sessionId, shardCount: 8 });
      expect(target.shardIndex).toBe(expected);
      expect(target.code).toBe(`${expected}_RANDOM`);
      expect(target.instanceName).toBe(buildAuthCodeShardInstanceName(expected, 'acme'));
    }
  });

  it('with sharding off keeps the code unprefixed on the tenant legacy instance', () => {
    const { env } = envWithNamespace();
    const target = selectAuthCodeStoreForIssue(env, {
      ...base,
      sessionId: 'g1:apac:7:session_abc',
      shardCount: 0,
    });
    expect(target.shardIndex).toBeNull();
    expect(target.code).toBe('RANDOM');
    expect(target.instanceName).toBe(buildDOInstanceName('auth-code', 'acme'));
  });

  it('refuses with auth_code_store_unavailable when the store is not provided', () => {
    expect(() => selectAuthCodeStoreForIssue({} as Env, { ...base, shardCount: 4 })).toThrow(
      RuntimePortUnavailableError
    );
    try {
      selectAuthCodeStoreForIssue({} as Env, { ...base, shardCount: 4 });
    } catch (error) {
      expect((error as RuntimePortUnavailableError).code).toBe('auth_code_store_unavailable');
    }
  });
});

describe('resolveAuthCodeStoreForCode', () => {
  it('routes a sharded code to the shard it names', () => {
    const { env } = envWithNamespace();
    const resolved = resolveAuthCodeStoreForCode(env, {
      tenantId: 'acme',
      code: '2_OPAQUE',
      currentShardCount: 4,
    });
    expect(resolved.actualShardIndex).toBe(2);
    expect(resolved.instanceName).toBe(buildAuthCodeShardInstanceName(2, 'acme'));
    expect(resolved.stub).toEqual({ stubFor: resolved.instanceName });
  });

  it('remaps a shard that no longer exists after a scale-down', () => {
    const { env } = envWithNamespace();
    const resolved = resolveAuthCodeStoreForCode(env, {
      tenantId: 'acme',
      code: '35_OPAQUE',
      currentShardCount: 32,
    });
    expect(resolved.actualShardIndex).toBe(3);
    expect(resolved.instanceName).toBe(buildAuthCodeShardInstanceName(3, 'acme'));
  });

  it('routes a code without a shard prefix to the tenant legacy instance', () => {
    const { env } = envWithNamespace();
    for (const code of ['LEGACYCODE', 'x_OPAQUE', '5_']) {
      const resolved = resolveAuthCodeStoreForCode(env, { tenantId: 'acme', code });
      expect(resolved.actualShardIndex).toBeUndefined();
      expect(resolved.instanceName).toBe(buildDOInstanceName('auth-code', 'acme'));
    }
  });

  it('needs the current shard count for a sharded code', () => {
    const { env } = envWithNamespace();
    expect(() => resolveAuthCodeStoreForCode(env, { tenantId: 'acme', code: '1_OPAQUE' })).toThrow(
      TypeError
    );
  });

  it('refuses with auth_code_store_unavailable when the store is not provided', () => {
    try {
      resolveAuthCodeStoreForCode({} as Env, { tenantId: 'acme', code: 'LEGACY' });
      expect.unreachable();
    } catch (error) {
      expect((error as RuntimePortUnavailableError).code).toBe('auth_code_store_unavailable');
    }
  });

  it('issue and redeem agree on the instance for the same code', () => {
    const { env } = envWithNamespace();
    for (const shardCount of [0, 4]) {
      const issued = selectAuthCodeStoreForIssue(env, { ...base, shardCount });
      const redeemed = resolveAuthCodeStoreForCode(env, {
        tenantId: 'acme',
        code: issued.code,
        currentShardCount: shardCount,
      });
      expect(redeemed.instanceName).toBe(issued.instanceName);
    }
  });
});

describe('code authority port of a runtime', () => {
  function authorityPort(methods: readonly string[] = AUTHORIZATION_CODE_AUTHORITY_METHODS) {
    const port: Record<string, unknown> = { store: vi.fn() };
    for (const name of methods) port[name] = vi.fn();
    return port;
  }

  it('answers issue and redemption with the port, ahead of any binding, without shards', () => {
    const port = authorityPort();
    const { env, idFromName } = envWithNamespace();
    const withPorts = { ...env, AUTH_RUNTIME_PORTS: { authorizationCodes: port } } as Env;
    const issued = selectAuthCodeStoreForIssue(withPorts, {
      ...base,
      sessionId: 'g1:apac:7:session_abc',
      shardCount: 4,
    });
    expect(issued).toEqual({
      code: 'RANDOM',
      instanceName: buildDOInstanceName('auth-code', 'acme'),
      shardIndex: null,
      stub: port,
    });
    // A code that looks shard-prefixed needs no shard count: there is one store.
    const redeemed = resolveAuthCodeStoreForCode(withPorts, { tenantId: 'acme', code: '2_OPAQUE' });
    expect(redeemed.stub).toBe(port);
    expect(redeemed.actualShardIndex).toBeUndefined();
    expect(idFromName).not.toHaveBeenCalled();
  });

  it('is absent for a runtime without ports or with a store-only port', () => {
    expect(authorizationCodeAuthorityPort({})).toBeNull();
    expect(
      authorizationCodeAuthorityPort({
        AUTH_RUNTIME_PORTS: { authorizationCodes: { store: vi.fn() } },
      } as unknown as Env)
    ).toBeNull();
    const storeOnly = {
      AUTH_RUNTIME_PORTS: { authorizationCodes: { store: vi.fn() } },
    } as unknown as Env;
    try {
      resolveAuthCodeStoreForCode(storeOnly, { tenantId: 'acme', code: 'LEGACY' });
      expect.unreachable();
    } catch (error) {
      expect((error as RuntimePortUnavailableError).code).toBe('auth_code_store_unavailable');
    }
  });

  it('refuses a port offering only some of the operations', () => {
    for (const missing of AUTHORIZATION_CODE_AUTHORITY_METHODS) {
      const env = {
        AUTH_RUNTIME_PORTS: {
          authorizationCodes: authorityPort(
            AUTHORIZATION_CODE_AUTHORITY_METHODS.filter((name) => name !== missing)
          ),
        },
      } as unknown as Env;
      expect(() => resolveAuthCodeStoreForCode(env, { tenantId: 'acme', code: 'X' })).toThrow(
        'auth_code_authority_port_incomplete'
      );
    }
  });
});
