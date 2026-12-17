import { describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import {
  authorizationCodeAuthorityPort,
  resolveAuthCodeStoreForCode,
  selectAuthCodeStoreForIssue,
} from '@authrim/ar-lib-core/utils/auth-code-store';
import { createAuthRuntimePorts } from '../../auth-runtime';
import { PostgresAuthorizationCodeStore } from '../postgres-authorization-code';
import type { PostgresQueryClient } from '../postgres-transient-state';

const NOW = 1_800_000_000_000;

function fakeDb() {
  const admitted: unknown[][] = [];
  const query = vi.fn(async (sql: string, values: unknown[]) => {
    if (sql.includes('LEFT JOIN authrim_aws_authorization_code_admissions')) {
      return { rows: [{ now_ms: NOW, document: { v: 1, live: [] }, revision: 0 }] };
    }
    if (sql.includes('WITH admitted')) {
      admitted.push(values);
      return { rows: [{ expires_at_ms: NOW + 60_000 }] };
    }
    return { rows: [] };
  });
  return { db: { query } as unknown as PostgresQueryClient, admitted };
}

function compose(
  authorizationCodes: Parameters<typeof createAuthRuntimePorts>[0]['authorizationCodes'],
  extra: Partial<Parameters<typeof createAuthRuntimePorts>[0]> = {}
) {
  const accountAuthentication = {
    getAccountStateRpc: vi.fn(async () => ({ lifecycle: 'active', revokedAfterMs: 41 })),
  };
  const ports = createAuthRuntimePorts({
    state: {} as never,
    accountAuthentication: accountAuthentication as never,
    authorizationCodes,
    rateLimit: { check: vi.fn() },
    replayGuard: { record: vi.fn(), isRecorded: vi.fn() },
    lifecycleCore: null,
    ...extra,
  });
  return { ports, accountAuthentication };
}

const AUTHORITY_METHODS = [
  'storeCodeRpc',
  'consumeCodeRpc',
  'registerIssuedTokensV2Rpc',
  'abandonIssuedTokensRpc',
  'attachReplayedIssueRpc',
  'settleRpc',
  'authorityInfoRpc',
];

describe('authorization code port composition', () => {
  it('offers every authority operation over PostgreSQL, named as the Cloudflare store RPCs', async () => {
    const { db, admitted } = fakeDb();
    const { ports, accountAuthentication } = compose(new PostgresAuthorizationCodeStore(db));
    const codes = ports.authorizationCodes;
    for (const name of AUTHORITY_METHODS) {
      expect(typeof (codes as Record<string, unknown>)[name]).toBe('function');
    }
    await expect(codes?.authorityInfoRpc?.()).resolves.toEqual({ authorityVersion: 1 });
    // A code stored without a bound gets the account's epoch-relative bound.
    await expect(
      codes?.storeCodeRpc?.({
        code: 'c'.repeat(64),
        tenantId: 'tenant-a',
        clientId: 'rp',
        redirectUri: 'https://rp.example.test/cb',
        userId: 'user-a',
        scope: 'openid',
      })
    ).resolves.toEqual({
      success: true,
      expiresAt: NOW + 60_000,
      bound: { kind: 'bound', ms: 42, source: 'store_assigned' },
    });
    expect(accountAuthentication.getAccountStateRpc).toHaveBeenCalledWith(
      'tenant-a',
      'user-a',
      'account:user-a'
    );
    expect(admitted[0][10]).toBe(42);
  });

  it('offers only store on a backend without the authority, and refuses it where redemption is required', () => {
    const store = { store: vi.fn() };
    const { ports } = compose(store);
    expect(Object.keys(ports.authorizationCodes ?? {})).toEqual(['store']);
    expect(() => compose(store, { requireAuthorizationCodeAuthority: true })).toThrow(
      'auth_runtime_authorization_code_authority_requires_postgresql'
    );
    expect(() =>
      compose(new PostgresAuthorizationCodeStore(fakeDb().db), {
        requireAuthorizationCodeAuthority: true,
      })
    ).not.toThrow();
  });

  it('is what the code store selection answers with, for issuing and for redeeming', () => {
    const { ports } = compose(new PostgresAuthorizationCodeStore(fakeDb().db));
    const env = { AUTH_RUNTIME_PORTS: ports } as unknown as Env;
    expect(authorizationCodeAuthorityPort(env)).toBe(ports.authorizationCodes);
    const issue = selectAuthCodeStoreForIssue(env, {
      tenantId: 'tenant-a',
      sub: 'user-a',
      clientId: 'rp',
      randomCode: 'RANDOM',
      shardCount: 4,
    });
    expect(issue).toMatchObject({ code: 'RANDOM', shardIndex: null });
    expect(issue.stub).toBe(ports.authorizationCodes);
    expect(resolveAuthCodeStoreForCode(env, { tenantId: 'tenant-a', code: '3_RANDOM' }).stub).toBe(
      ports.authorizationCodes
    );
    // Store only: no authority, so the selection still needs the Durable Object binding.
    const storeOnly = compose({ store: vi.fn() }).ports;
    expect(() =>
      resolveAuthCodeStoreForCode({ AUTH_RUNTIME_PORTS: storeOnly } as unknown as Env, {
        tenantId: 'tenant-a',
        code: 'RANDOM',
      })
    ).toThrow('auth_code_store_unavailable');
  });
});
