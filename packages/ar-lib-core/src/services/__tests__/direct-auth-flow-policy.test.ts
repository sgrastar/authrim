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
                  'authentication-methods.email_otp.signup_enabled': false,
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
    assigned?: string | null;
    assignedByClient?: Record<string, string>;
    assignedByKind?: Partial<Record<'login' | 'registration', string | null>>;
    flowKind?: 'login' | 'registration';
    clientId?: string | null;
    targetType?: 'tenant' | 'oidc_client' | 'saml_sp';
    tenantAssigned?: string | null;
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
          flow_kind: options.flowKind ?? 'login',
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
        const kind = sql.includes("a.flow_kind = 'registration'") ? 'registration' : 'login';
        const ref =
          sql.includes("a.target_type = 'tenant'") && Object.hasOwn(options, 'tenantAssigned')
            ? options.tenantAssigned
            : options.assignedByKind && Object.hasOwn(options.assignedByKind, kind)
              ? options.assignedByKind[kind]
              : (options.assignedByClient?.[String(params[2])] ??
                (options.assigned === undefined ? 'default' : options.assigned));
        return ref ? { runtime_snapshot_json: runtime(ref) } : null;
      }
      if (sql.includes('FROM flow_interactions'))
        return {
          runtime_snapshot_json: runtime(options.profile ?? 'default'),
          kind: options.flowKind ?? 'login',
          state: options.state ?? 'active',
          expires_at: Math.floor(Date.now() / 1000) + 600,
          client_id: options.clientId === undefined ? 'app-a' : options.clientId,
          saml_sp_id: null,
          context_json: JSON.stringify({
            authorization_challenge_id: options.challenge,
            target_type: options.targetType,
          }),
        };
      throw new Error('unexpected query');
    }),
  } as unknown as DatabaseAdapter;
}
const env = {} as Env;
const check = (db: DatabaseAdapter, metadata: Record<string, unknown>) =>
  directAuthFlowAllowsMethod(env, db, 'tenant-a', 'app-a', metadata);

describe('Direct Auth service Flow policy at token issuance', () => {
  it('rejects credentials without a bound Flow instead of using an implicit path', async () => {
    expect(await check(database(), { method: 'passkey' })).toBe(false);
    expect(
      await directAuthFlowAllowsMethod(
        env,
        database(),
        'tenant-a',
        'app-a',
        { method: 'passkey' },
        { managedSession: true }
      )
    ).toBe(false);
  });
  it('issues final credentials only for completed unexpired RP interactions', async () => {
    for (const state of ['created', 'active', 'failed', 'expired', 'completed']) {
      expect(
        await directAuthFlowAllowsMethod(
          env,
          database({ state }),
          'tenant-a',
          'app-a',
          { method: 'passkey', runtime_interaction_id: 'int-a' },
          { requireCompleted: true }
        )
      ).toBe(state === 'completed');
    }
  });
  it('requires the RP registration assignment independently of its login assignment', async () => {
    const metadata = { method: 'email_code', usage: 'signup', runtime_interaction_id: 'int-a' };
    expect(
      await check(
        database({ flowKind: 'registration', assignedByKind: { registration: null } }),
        metadata
      )
    ).toBe(false);
    expect(
      await check(
        database({ flowKind: 'registration', assignedByKind: { registration: 'passkey-only' } }),
        metadata
      )
    ).toBe(false);
    expect(
      await check(
        database({ flowKind: 'registration', assignedByKind: { registration: 'default' } }),
        metadata
      )
    ).toBe(true);
  });

  it('refuses RP token issuance without its service definition', async () => {
    expect(
      await check(database({ assigned: null }), {
        method: 'passkey',
        runtime_interaction_id: 'int-a',
      })
    ).toBe(false);
  });
  it('enforces the assigned profile on the bound interaction', async () => {
    const db = database({ assigned: 'passkey-only' });
    expect(await check(db, { method: 'email_code', runtime_interaction_id: 'int-a' })).toBe(false);
    expect(await check(db, { method: 'totp', runtime_interaction_id: 'int-a' })).toBe(false);
    expect(await check(db, { method: 'passkey', runtime_interaction_id: 'int-a' })).toBe(true);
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
    expect(
      await check(database({ assigned: 'missing' }), {
        method: 'passkey',
        runtime_interaction_id: 'int-a',
      })
    ).toBe(false);
    await expect(
      check(database({ fail: true }), { method: 'passkey', runtime_interaction_id: 'int-a' })
    ).rejects.toThrow('database unavailable');
  });
  it('does not bypass a disabled provider id by also recording its friendly slug', async () => {
    expect(
      await check(database({ assigned: 'external-disabled' }), {
        method: 'external_idp',
        runtime_interaction_id: 'int-a',
        provider_id: 'provider-a',
        provider_slug: 'google',
      })
    ).toBe(false);
  });

  it('uses the Login UI tenant assignment independently of the RP Direct Auth definition', async () => {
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
        database({ clientId: 'app-b', targetType: 'tenant' }),
        'tenant-a',
        'app-a',
        metadata,
        { managedSession: true }
      )
    ).toBe(true);
    expect(
      await directAuthFlowAllowsMethod(
        env,
        database({
          clientId: 'app-b',
          targetType: 'tenant',
          assignedByClient: { 'app-b': 'passkey-only' },
        }),
        'tenant-a',
        'app-a',
        { ...metadata, method: 'email_code' },
        { managedSession: true }
      )
    ).toBe(true);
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

  it('does not lend a Login UI Flow to RP credentials or an RP Flow to managed credentials', async () => {
    const metadata = { method: 'passkey', runtime_interaction_id: 'int-a' };
    expect(await check(database({ targetType: 'tenant' }), metadata)).toBe(false);
    expect(
      await directAuthFlowAllowsMethod(env, database(), 'tenant-a', 'app-a', metadata, {
        managedSession: true,
      })
    ).toBe(false);
    expect(
      await directAuthFlowAllowsMethod(
        env,
        database({ targetType: 'tenant', tenantAssigned: null }),
        'tenant-a',
        'app-a',
        metadata,
        { managedSession: true }
      )
    ).toBe(false);
  });
});
