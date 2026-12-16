/**
 * PR A0 deployment precondition and token family id:
 * - `<env>-ar-lib-core` (the shared Durable Objects) deploys with the immediate code update
 *   strategy on every path (REST deployment, generated Wrangler configuration in both TOML forms,
 *   the rollback script); every other Worker keeps `{mode:'deferred', max_delay:300}`;
 * - AUTHRIM_TOKEN_FAMILY_ID is generated once, kept in the lock, strictly validated, append-only,
 *   emitted into every Worker's vars, and never part of an error message;
 * - the D17 self-trust listing reports and removes nothing, and says its inventory is incomplete.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createArchiveTestConfig, generateArchiveTestWrangler } from './fixtures/log-archive.js';
import { workerDeploymentCodeUpdateStrategy } from '../core/cloudflare.js';
import { buildResourceIdsFromLock, toToml } from '../core/wrangler.js';
import {
  AuthrimLockSchema,
  createLockFile,
  mergeLockFiles,
  type AuthrimLock,
} from '../core/lock.js';
import { WORKER_COMPONENTS } from '../core/naming.js';
import {
  assertTokenFamilyIdAppendOnly,
  ensureLockTokenFamilyId,
  generateTokenFamilyId,
  parseGeneratedTokenFamilyId,
  parseTokenFamilyIdList,
  selfTrustListing,
  selfTrustListingFromGeneratedConfig,
  knownOwnIssuers,
  TOKEN_FAMILY_ID_VAR,
} from '../core/token-family-id.js';

const ID_A = 'AAAAAAAAAAAAAAAAAAAAAA';
const ID_B = 'BBBBBBBBBBBBBBBBBBBBB_';
const ID_C = 'ccccccccccccccccccccc-';

function emptyLock(): AuthrimLock {
  return createLockFile('test', { d1: [], kv: [], queues: [], r2: [] });
}

function generated(component: (typeof WORKER_COMPONENTS)[number], tokenFamilyId?: string) {
  const config = createArchiveTestConfig('test');
  config.components.adminUi = false;
  return generateArchiveTestWrangler(component, config, {
    d1: {},
    kv: {},
    ...(tokenFamilyId === undefined ? {} : { tokenFamilyId }),
  });
}

describe('immediate Durable Object code update for ar-lib-core only', () => {
  it('pins the REST deployment strategy per Worker', () => {
    expect(workerDeploymentCodeUpdateStrategy('test-ar-lib-core')).toEqual({ mode: 'immediate' });
    for (const component of WORKER_COMPONENTS.filter((name) => name !== 'ar-lib-core')) {
      expect(workerDeploymentCodeUpdateStrategy(`test-${component}`)).toEqual({
        mode: 'deferred',
        max_delay: 300,
      });
    }
  });

  it('carries the strategy in the generated configuration and both TOML forms of ar-lib-core only', () => {
    const core = generated('ar-lib-core');
    expect(core.durable_objects?.code_update_strategy).toEqual({ mode: 'immediate' });
    const envToml = toToml(core, 'test');
    expect(envToml).toContain(
      '[env.test.durable_objects.code_update_strategy]\nmode = "immediate"\n'
    );
    // After the bindings block.
    expect(envToml.indexOf('[env.test.durable_objects.code_update_strategy]')).toBeGreaterThan(
      envToml.lastIndexOf('[[env.test.durable_objects.bindings]]')
    );
    const rootToml = toToml(core);
    expect(rootToml).toContain('[durable_objects.code_update_strategy]\nmode = "immediate"\n');
    expect(rootToml.indexOf('[durable_objects.code_update_strategy]')).toBeGreaterThan(
      rootToml.lastIndexOf('[[durable_objects.bindings]]')
    );

    for (const component of ['ar-auth', 'ar-token', 'ar-vc', 'ar-management'] as const) {
      const other = generated(component);
      expect(other.durable_objects?.code_update_strategy).toBeUndefined();
      expect(toToml(other, 'test')).not.toContain('code_update_strategy');
      expect(toToml(other)).not.toContain('code_update_strategy');
    }
  });

  it('rolls ar-lib-core back with the immediate mode flag, and no other Worker', () => {
    const script = readFileSync(
      new URL('../../../../scripts/rollback-all.sh', import.meta.url),
      'utf8'
    );
    expect(script).toMatch(
      /if \[ "\$package_name" = "ar-lib-core" \]; then\s+code_update_args=\(--durable-objects-code-update-mode immediate\)/u
    );
    expect(script).toContain('wrangler rollback --env "${DEPLOY_ENV}" "${code_update_args[@]}"');
    expect(script.match(/--durable-objects-code-update-mode/gu)).toHaveLength(1);
  });
});

describe('AUTHRIM_TOKEN_FAMILY_ID', () => {
  it('generates 128 random bits as 22 base64url characters', () => {
    const ids = new Set(Array.from({ length: 50 }, () => generateTokenFamilyId()));
    expect(ids.size).toBe(50);
    for (const id of ids) {
      expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/u);
      expect(parseTokenFamilyIdList(id)).toEqual([id]);
    }
  });

  it('is generated once and kept across re-deploys', () => {
    const first = ensureLockTokenFamilyId(emptyLock());
    expect(first.generated).toBe(true);
    expect(first.lock.tokenFamilyId).toMatch(/^[A-Za-z0-9_-]{22}$/u);
    const again = ensureLockTokenFamilyId(first.lock);
    expect(again.generated).toBe(false);
    expect(again.lock.tokenFamilyId).toBe(first.lock.tokenFamilyId);
    // Persisted and read back through the lock schema.
    const reread = AuthrimLockSchema.parse(JSON.parse(JSON.stringify(first.lock)));
    expect(ensureLockTokenFamilyId(reread)).toEqual({ lock: reread, generated: false });
  });

  it.each([
    ['empty', ''],
    ['too short', 'AAAAAAAAAAAAAAAAAAAAA'],
    ['not base64url', 'AAAAAAAAAAAAAAAAAAAAA='],
    ['the reserved value', 'unset'],
    ['a duplicate', `${ID_A},${ID_A}`],
    ['an empty entry', `${ID_A},`],
  ])(
    'refuses %s with token_family_id_invalid, without the value in the message',
    (_label, value) => {
      expect(() => parseTokenFamilyIdList(value)).toThrow(/^token_family_id_invalid$/u);
      expect(() => ensureLockTokenFamilyId({ tokenFamilyId: value })).toThrow(
        /^token_family_id_invalid$/u
      );
      const parsed = AuthrimLockSchema.safeParse({ ...emptyLock(), tokenFamilyId: value });
      expect(parsed.success).toBe(false);
    }
  );

  it('only ever appends: a replaced, shortened, reordered or removed list is a mismatch', () => {
    expect(() => assertTokenFamilyIdAppendOnly(undefined, ID_A)).not.toThrow();
    expect(() => assertTokenFamilyIdAppendOnly(undefined, undefined)).not.toThrow();
    expect(() => assertTokenFamilyIdAppendOnly(ID_A, ID_A)).not.toThrow();
    expect(() => assertTokenFamilyIdAppendOnly(ID_A, `${ID_A},${ID_B}`)).not.toThrow();
    for (const [previous, next] of [
      [ID_A, ID_B],
      [`${ID_A},${ID_B}`, ID_A],
      [`${ID_A},${ID_B}`, `${ID_B},${ID_A}`],
      [ID_A, undefined],
      [`${ID_A},${ID_B}`, `${ID_A},${ID_C}`],
    ] as const) {
      expect(() => assertTokenFamilyIdAppendOnly(previous, next)).toThrow(
        /^token_family_id_mismatch$/u
      );
    }
    expect(() => assertTokenFamilyIdAppendOnly(ID_A, 'unset')).toThrow(
      /^token_family_id_invalid$/u
    );
  });

  it('refuses a lock merge that would replace the list, and keeps it when the new data has none', () => {
    const lock = { ...emptyLock(), tokenFamilyId: ID_A };
    expect(mergeLockFiles(lock, {}).tokenFamilyId).toBe(ID_A);
    expect(mergeLockFiles(lock, { tokenFamilyId: `${ID_A},${ID_B}` }).tokenFamilyId).toBe(
      `${ID_A},${ID_B}`
    );
    expect(() => mergeLockFiles(lock, { tokenFamilyId: ID_B })).toThrow('token_family_id_mismatch');
  });

  it('is emitted into the vars of every Worker, and read back from the generated TOML', () => {
    const lock = { ...emptyLock(), tokenFamilyId: `${ID_A},${ID_B}` };
    const resourceIds = buildResourceIdsFromLock(lock);
    expect(resourceIds.tokenFamilyId).toBe(`${ID_A},${ID_B}`);
    for (const component of [
      'ar-lib-core',
      'ar-auth',
      'ar-token',
      'ar-userinfo',
      'ar-management',
      'ar-vc',
      'ar-bridge',
    ] as const) {
      const config = generated(component, resourceIds.tokenFamilyId);
      expect(config.vars[TOKEN_FAMILY_ID_VAR]).toBe(`${ID_A},${ID_B}`);
      expect(parseGeneratedTokenFamilyId(toToml(config, 'test'), 'test')).toBe(`${ID_A},${ID_B}`);
      expect(parseGeneratedTokenFamilyId(toToml(config), 'test')).toBe(`${ID_A},${ID_B}`);
    }
    // A lock without one emits none (an older environment until its next deploy generates it).
    const without = generated('ar-token');
    expect(without.vars[TOKEN_FAMILY_ID_VAR]).toBeUndefined();
    expect(parseGeneratedTokenFamilyId(toToml(without, 'test'), 'test')).toBeUndefined();
    // An invalid value never reaches a generated configuration.
    expect(() => generated('ar-token', 'unset')).toThrow(/^token_family_id_invalid$/u);
  });

  it('fails closed on a malformed or repeated generated entry', () => {
    expect(() =>
      parseGeneratedTokenFamilyId(`[env.test.vars]\nAUTHRIM_TOKEN_FAMILY_ID = ${ID_A}\n`, 'test')
    ).toThrow('token_family_id_invalid');
    expect(() =>
      parseGeneratedTokenFamilyId(
        `[env.test.vars]\nAUTHRIM_TOKEN_FAMILY_ID = "${ID_A}"\nAUTHRIM_TOKEN_FAMILY_ID = "${ID_B}"\n`,
        'test'
      )
    ).toThrow('token_family_id_invalid');
    // Another environment's section is not this one's.
    expect(
      parseGeneratedTokenFamilyId(`[env.other.vars]\nAUTHRIM_TOKEN_FAMILY_ID = "${ID_A}"\n`, 'test')
    ).toBeUndefined();
  });
});

describe('self-trust listing (D17, best effort)', () => {
  const own = knownOwnIssuers(['https://Auth.Example.com/']);

  it('lists TRUSTED_JWT_ISSUERS entries that exactly match a known own issuer, and removes nothing', () => {
    const value =
      'https://auth.example.com:https://auth.example.com/.well-known/jwks.json,' +
      'https://auth.example.com/vci:https://auth.example.com/jwks,' +
      'https://auth.example.com.evil:https://evil.example/jwks,' +
      'https://auth.example.com/other:https://auth.example.com/jwks,' +
      'https://partner.example:https://partner.example/jwks';
    const listing = selfTrustListing({
      ownIssuers: own,
      trustedJwtIssuers: [{ component: 'ar-token', value }],
    });
    expect(listing.matches).toEqual([
      { component: 'ar-token', issuer: 'https://auth.example.com' },
      { component: 'ar-token', issuer: 'https://auth.example.com/vci' },
    ]);
    expect(listing.lines[0]).toContain('own_issuer_trust_entry_present');
    expect(listing.lines.join('\n')).toContain('The inventory is incomplete');
    expect(listing.lines.join('\n')).toContain('Remove every self-trust entry by hand');
    expect(listing.lines.join('\n')).toContain('Setup removes nothing');
  });

  it('reads the JSON form and the generated token Worker configuration', () => {
    const json = JSON.stringify([
      { issuer: 'https://auth.example.com/oauth/admin-agent', jwks_uri: 'https://x/jwks' },
    ]);
    expect(
      selfTrustListing({
        ownIssuers: own,
        trustedJwtIssuers: [{ component: 'ar-token', value: json }],
      }).matches
    ).toEqual([{ component: 'ar-token', issuer: 'https://auth.example.com/oauth/admin-agent' }]);

    const toml = [
      '[env.test.vars]',
      'ISSUER_URL = "https://auth.example.com"',
      `TRUSTED_JWT_ISSUERS = ${JSON.stringify('https://auth.example.com:https://auth.example.com/jwks')}`,
      '',
    ].join('\n');
    expect(selfTrustListingFromGeneratedConfig(toml, 'test').matches).toHaveLength(1);
    const none = selfTrustListingFromGeneratedConfig(
      '[env.test.vars]\nISSUER_URL = "https://a.example"\n',
      'test'
    );
    expect(none.matches).toEqual([]);
    expect(none.lines.join('\n')).toContain('The inventory is incomplete');
  });
});

describe('retained Wrangler configuration of ar-lib-core', () => {
  it('requires the immediate strategy in the environment section', async () => {
    const { wranglerConfigHasImmediateCodeUpdate } = await import('../core/deploy.js');
    const withIt =
      '[env.test]\nname = "x"\n\n[env.test.durable_objects.code_update_strategy]\nmode = "immediate"\n';
    expect(wranglerConfigHasImmediateCodeUpdate(withIt, 'test')).toBe(true);
    expect(wranglerConfigHasImmediateCodeUpdate('[env.test]\nname = "x"\n', 'test')).toBe(false);
    expect(
      wranglerConfigHasImmediateCodeUpdate(withIt.replace('"immediate"', '"deferred"'), 'test')
    ).toBe(false);
    // Another environment's strategy does not count.
    expect(wranglerConfigHasImmediateCodeUpdate(withIt, 'prod')).toBe(false);
  });
});
