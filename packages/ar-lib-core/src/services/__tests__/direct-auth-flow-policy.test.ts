import { describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import type { Env } from '../../types/env';
import { directAuthFlowAllowsMethod } from '../direct-auth-flow-policy';

vi.mock('../platform-profiles', () => ({
  resolveNamedProfile: async (_env: unknown, _tenant: string, _kind: string, ref: string) =>
    ref === 'missing'
      ? { kind: 'missing' }
      : {
          kind: 'profile',
          values:
            ref === 'passkey-only'
              ? {
                  'authentication-methods.email_otp.login_enabled': false,
                  'authentication-methods.totp.login_enabled': false,
                }
              : ref === 'external-disabled'
                ? {
                    'authentication-methods.external_provider_usage': [
                      { id: 'provider-a', enabled: false },
                    ],
                  }
                : {},
        },
}));

function database(
  options: {
    assigned?: string;
    assignedByClient?: Record<string, string>;
    clientId?: string | null;
    state?: string;
    profile?: string;
    challenge?: string;
    fail?: boolean;
  } = {}
): DatabaseAdapter {
  return {
    queryOne: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (options.fail) throw new Error('database unavailable');
      const runtime = (ref: string) =>
        JSON.stringify({
          flow_kind: 'login',
          ui: {
            steps: [
              {
                id: 'auth',
                component: 'authentication_method_selector',
                config: { authentication_profile_ref: ref },
              },
            ],
          },
        });
      if (sql.includes('FROM flow_assignments')) {
        const ref = options.assignedByClient?.[String(params[2])] ?? options.assigned;
        return ref ? { runtime_snapshot_json: runtime(ref) } : null;
      }
      if (sql.includes('FROM flow_interactions'))
        return {
          runtime_snapshot_json: runtime(options.profile ?? 'default'),
          kind: 'login',
          state: options.state ?? 'active',
          expires_at: Math.floor(Date.now() / 1000) + 600,
          client_id: options.clientId === undefined ? 'app-a' : options.clientId,
          saml_sp_id: null,
          context_json: JSON.stringify({ authorization_challenge_id: options.challenge }),
        };
      throw new Error('unexpected query');
    }),
  } as unknown as DatabaseAdapter;
}
const env = {} as Env;
const check = (db: DatabaseAdapter, metadata: Record<string, unknown>) =>
  directAuthFlowAllowsMethod(env, db, 'tenant-a', 'app-a', metadata);

describe('Direct Auth service Flow policy at token issuance', () => {
  it('enforces the assigned profile even when the caller omits the interaction', async () => {
    const db = database({ assigned: 'passkey-only' });
    expect(await check(db, { method: 'email_code' })).toBe(false);
    expect(await check(db, { method: 'totp' })).toBe(false);
    expect(await check(db, { method: 'passkey' })).toBe(true);
  });
  it('does not broaden the assigned profile with a wider interaction', async () => {
    expect(
      await check(database({ assigned: 'passkey-only', profile: 'default' }), {
        method: 'email_code',
        runtime_interaction_id: 'int-a',
      })
    ).toBe(false);
  });
  it('enforces a narrower interaction and rejects another client, challenge or expired state', async () => {
    const metadata = { method: 'email_code', runtime_interaction_id: 'int-a' };
    for (const options of [
      { profile: 'passkey-only' },
      { clientId: 'app-b' },
      { state: 'expired' },
      { challenge: 'ch-other' },
    ])
      expect(await check(database(options), metadata)).toBe(false);
    expect(await check(database(), metadata)).toBe(true);
  });
  it('fails closed when profiles or their storage are unavailable', async () => {
    expect(await check(database({ assigned: 'missing' }), { method: 'passkey' })).toBe(false);
    await expect(check(database({ fail: true }), { method: 'passkey' })).rejects.toThrow(
      'database unavailable'
    );
  });
  it('does not bypass a disabled provider id by also recording its friendly slug', async () => {
    expect(
      await check(database({ assigned: 'external-disabled' }), {
        method: 'external_idp',
        provider_id: 'provider-a',
        provider_slug: 'google',
      })
    ).toBe(false);
  });

  it('allows managed Login UI sessions for a tenant or another RP while intersecting both assigned policies', async () => {
    const metadata = { method: 'passkey', runtime_interaction_id: 'int-a' };
    const tenant = database({ clientId: null });
    expect(await check(tenant, metadata)).toBe(false);
    expect(
      await directAuthFlowAllowsMethod(env, tenant, 'tenant-a', 'app-a', metadata, {
        managedSession: true,
      })
    ).toBe(true);
    expect(
      await directAuthFlowAllowsMethod(
        env,
        database({ clientId: 'app-b' }),
        'tenant-a',
        'app-a',
        metadata,
        { managedSession: true }
      )
    ).toBe(true);
    expect(
      await directAuthFlowAllowsMethod(
        env,
        database({ clientId: 'app-b', assignedByClient: { 'app-b': 'passkey-only' } }),
        'tenant-a',
        'app-a',
        { ...metadata, method: 'email_code' },
        { managedSession: true }
      )
    ).toBe(false);
    expect(
      await directAuthFlowAllowsMethod(
        env,
        database({ clientId: null, assigned: 'passkey-only' }),
        'tenant-a',
        'app-a',
        { ...metadata, method: 'email_code' },
        { managedSession: true }
      )
    ).toBe(false);
  });
});
