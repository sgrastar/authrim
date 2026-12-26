import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ADMIN_UI_ROUTE_PATTERNS, LOGIN_UI_PATHS } from '@authrim/ar-lib-core';
import { isAwsDiscoveryRoute } from '@authrim/ar-discovery/aws-discovery';
import inventoryJson from './route-inventory.json';
import {
  AWS_ROUTE_INVENTORY,
  assertInventoryMatchesRouter,
  inventoryForStage,
  isAdminPath,
  isLoginApiPath,
  isServedApiPath,
  isServedLoginUiPath,
  loginUiRefusedPath,
  matchesInventoryEntry,
  parseAwsRouteInventory,
} from './route-inventory';

const router = { loginUiPaths: LOGIN_UI_PATHS, adminUiRoutePatterns: ADMIN_UI_ROUTE_PATTERNS };

describe('route inventory against the Cloudflare router', () => {
  it('classifies every login UI path exactly once and lists the admin UI patterns', () => {
    expect(() => assertInventoryMatchesRouter(router)).not.toThrow();
    for (const path of LOGIN_UI_PATHS) {
      const entries = AWS_ROUTE_INVENTORY.filter((entry) => entry.pattern === path);
      expect(entries).toHaveLength(1);
      expect(entries[0].cloudflareRouterList).toBe('LOGIN_UI_PATHS');
      expect(entries[0].role).toBe('login-ui');
      expect(['supported', 'refused']).toContain(entries[0].aws);
    }
  });

  it('fails when the router gains a login UI path without a classification', () => {
    expect(() =>
      assertInventoryMatchesRouter({
        ...router,
        loginUiPaths: [...LOGIN_UI_PATHS, '/passwordless'],
      })
    ).toThrow('aws_route_inventory_login_path_unclassified:/passwordless');
    expect(() =>
      assertInventoryMatchesRouter({
        ...router,
        loginUiPaths: LOGIN_UI_PATHS.filter((path) => path !== '/ciba'),
      })
    ).toThrow('aws_route_inventory_login_path_unknown:/ciba');
  });

  it('keeps the admin rows equal to the admin UI route patterns', () => {
    const admin = AWS_ROUTE_INVENTORY.filter((entry) => entry.cloudflareRouterList === 'ADMIN');
    expect(admin.map((entry) => entry.pattern).sort()).toEqual([...ADMIN_UI_ROUTE_PATTERNS].sort());
    expect(admin.every((entry) => entry.role === 'admin' && entry.servedFrom === 'existing')).toBe(
      true
    );
    expect(() =>
      assertInventoryMatchesRouter({
        ...router,
        adminUiRoutePatterns: [...ADMIN_UI_ROUTE_PATTERNS, '/console/*'],
      })
    ).toThrow('aws_route_inventory_admin_paths_differ');
  });

  it('classifies the login UI paths as supported or refused with what they wait for', () => {
    const byPattern = new Map(AWS_ROUTE_INVENTORY.map((entry) => [entry.pattern, entry]));
    for (const path of [
      '/login',
      '/reauth',
      '/consent',
      '/error',
      '/logged-out',
      '/logout-complete',
      '/statements',
      '/callback',
      '/api/set-language',
    ]) {
      expect(byPattern.get(path)).toMatchObject({ aws: 'supported', servedFrom: 'B1' });
    }
    for (const path of ['/signup', '/verify-email-code', '/account', '/invite', '/discover']) {
      expect(byPattern.get(path)).toMatchObject({ aws: 'supported', servedFrom: 'C' });
    }
    for (const path of ['/device', '/ciba'])
      expect(byPattern.get(path)).toMatchObject({ aws: 'refused', refusedUntil: 'F' });
    // Passkey enrolment is a login UI path of the router, served from the second login stage.
    expect(byPattern.get('/enroll')).toMatchObject({
      aws: 'supported',
      servedFrom: 'B2',
      loginOriginOnly: true,
      cloudflareRouterList: 'LOGIN_UI_PATHS',
    });
    // It is the only path bound to the login origin, so an issuer host apart from it has all others.
    expect(AWS_ROUTE_INVENTORY.filter((entry) => entry.loginOriginOnly)).toHaveLength(1);
    expect(isServedLoginUiPath('/enroll/passkey', 'D')).toBe(true);
    expect(isServedLoginUiPath('/enroll/passkey', 'D', false)).toBe(false);
    expect(isServedLoginUiPath('/login', 'D', false)).toBe(true);
    expect(loginUiRefusedPath('/device/step')?.pattern).toBe('/device');
    expect(loginUiRefusedPath('/signup/step')).toBeUndefined();
    expect(loginUiRefusedPath('/login')).toBeUndefined();
  });

  it('serves the discovery page only for an invitation link', () => {
    expect(
      AWS_ROUTE_INVENTORY.filter((entry) => entry.requiredQueryParameter).map((entry) => [
        entry.pattern,
        entry.requiredQueryParameter,
      ])
    ).toEqual([['/discover', 'invite_token']]);
    const link = new URLSearchParams('invite_token=abc&lang=ja');
    expect(isServedLoginUiPath('/discover', 'D', true, link)).toBe(true);
    expect(isServedLoginUiPath('/discover', 'D', false, link)).toBe(true);
    expect(isServedLoginUiPath('/discover', 'B2', true, link)).toBe(false);
    expect(loginUiRefusedPath('/discover', link)).toBeUndefined();
    for (const query of [undefined, '', 'invite_token=', 'token=abc'].map((value) =>
      value === undefined ? undefined : new URLSearchParams(value)
    )) {
      expect(isServedLoginUiPath('/discover', 'D', true, query)).toBe(false);
      expect(loginUiRefusedPath('/discover', query)?.pattern).toBe('/discover');
    }
    expect(isServedLoginUiPath('/invite', 'D')).toBe(true);
  });
});

describe('route inventory against the mounted discovery routes', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../../../ar-discovery/src/aws-discovery.ts', import.meta.url)),
    'utf8'
  );
  const mounted = [...source.matchAll(/'(\/\.well-known\/[^']+)'/gu)].map((match) => match[1]);

  it('mounts every stage A API entry and lists every mounted route', () => {
    const stageA = AWS_ROUTE_INVENTORY.filter(
      (entry) => entry.role === 'api' && entry.servedFrom === 'A'
    ).map((entry) => entry.pattern);
    expect(mounted.length).toBeGreaterThan(0);
    expect([...stageA].sort()).toEqual([...new Set(mounted)].sort());
    for (const path of stageA) {
      expect(isAwsDiscoveryRoute('GET', path)).toBe(true);
      expect(isServedApiPath('GET', path, 'A')).toBe(true);
    }
  });

  it('serves the login UI public reads from B1 only, GET or otherwise, and nothing beside them', () => {
    for (const path of [
      '/api/auth/authentication-methods',
      '/api/auth/tenant-status',
      '/api/auth/discovery',
      '/api/v1/consent-statements/terms',
    ]) {
      expect(isServedApiPath('GET', path, 'A')).toBe(false);
      expect(isServedApiPath('GET', path, 'B1')).toBe(true);
      expect(isLoginApiPath(path)).toBe(true);
    }
    for (const path of [
      '/api/v1/consent-statements',
      '/api/auth/discovery/grant',
      '/api/auth/discovery/email/start',
      '/api/sessions/status',
      '/auth/login-challenge',
      '/authorize',
    ]) {
      expect(isServedApiPath('GET', path, 'B1')).toBe(false);
      expect(isServedApiPath('POST', path, 'B2')).toBe(false);
    }
  });

  it('serves no later-stage API path at stage A', () => {
    for (const path of ['/authorize', '/logout', '/api/auth/passkey/options', '/auth/consent']) {
      expect(isServedApiPath('POST', path, 'A')).toBe(false);
      expect(isServedApiPath('POST', path, 'C')).toBe(true);
    }
    expect(isServedApiPath('GET', '/health/ready', 'A')).toBe(true);
    expect(isServedApiPath('BREW', '/health/ready', 'A')).toBe(false);
  });
});

describe('route inventory document', () => {
  it('has exactly the known keys on every entry', () => {
    const allowed = [
      'pattern',
      'match',
      'role',
      'origin',
      'servedOnSeparateLoginHost',
      'loginOriginOnly',
      'requiredQueryParameter',
      'servedFrom',
      'cloudflareRouterList',
      'aws',
      'refusedUntil',
    ];
    expect(Object.keys(inventoryJson)).toEqual(['entries']);
    for (const entry of inventoryJson.entries) {
      for (const key of Object.keys(entry)) expect(allowed).toContain(key);
    }
    expect(AWS_ROUTE_INVENTORY).toHaveLength(inventoryJson.entries.length);
  });

  it('refuses an unknown key, an unknown value, a refused entry without its stage and a duplicate', () => {
    const base = {
      pattern: '/x',
      match: 'exact',
      role: 'api',
      origin: 'api',
      servedOnSeparateLoginHost: false,
      servedFrom: 'A',
      aws: 'supported',
    };
    expect(() => parseAwsRouteInventory({ entries: [base] })).not.toThrow();
    for (const broken of [
      { ...base, extra: true },
      { ...base, role: 'tenant' },
      { ...base, servedFrom: 'E' },
      { ...base, aws: 'refused' },
      { ...base, refusedUntil: 'F' },
      { ...base, pattern: '/x*' },
      { ...base, match: 'exact', pattern: '/x/*' },
      { ...base, pattern: 'x' },
      // Only a login UI path can be bound to the login origin, and the key is there only to say so.
      { ...base, loginOriginOnly: true },
      { ...base, role: 'login-ui', origin: 'login-lambda', loginOriginOnly: false },
      // Only a supported login UI path can depend on its query.
      { ...base, requiredQueryParameter: 'token' },
      { ...base, role: 'login-ui', origin: 'login-lambda', requiredQueryParameter: '' },
      {
        ...base,
        role: 'login-ui',
        origin: 'login-lambda',
        aws: 'refused',
        refusedUntil: 'F',
        requiredQueryParameter: 'token',
      },
    ]) {
      expect(() => parseAwsRouteInventory({ entries: [broken] })).toThrow(
        'aws_route_inventory_invalid'
      );
    }
    const missing: Record<string, unknown> = { ...base };
    delete missing.aws;
    expect(() => parseAwsRouteInventory({ entries: [missing] })).toThrow(
      'aws_route_inventory_invalid'
    );
    expect(() => parseAwsRouteInventory({ entries: [base, base] })).toThrow(
      'aws_route_inventory_invalid'
    );
    expect(() => parseAwsRouteInventory({ entries: [base], version: 1 })).toThrow(
      'aws_route_inventory_invalid'
    );
  });

  it('matches exact, subtree and slash-star patterns as documented', () => {
    const find = (pattern: string) => {
      const entry = AWS_ROUTE_INVENTORY.find((e) => e.pattern === pattern);
      if (!entry) throw new Error(`no entry ${pattern}`);
      return entry;
    };
    expect(matchesInventoryEntry(find('/login'), '/login')).toBe(true);
    expect(matchesInventoryEntry(find('/login'), '/login/next')).toBe(true);
    expect(matchesInventoryEntry(find('/login'), '/loginx')).toBe(false);
    expect(matchesInventoryEntry(find('/admin/*'), '/admin')).toBe(false);
    expect(matchesInventoryEntry(find('/admin'), '/admin')).toBe(true);
    expect(matchesInventoryEntry(find('/authorize'), '/authorize/x')).toBe(false);
    expect(isAdminPath('/api/admin/users')).toBe(true);
    expect(isAdminPath('/api/administrators')).toBe(false);
    expect(isLoginApiPath('/api/auth/passkey/verify')).toBe(true);
    expect(isLoginApiPath('/.well-known/jwks.json')).toBe(false);
  });

  it('pins the edge behaviour totals of the complete inventory', () => {
    const full = inventoryForStage('D');
    const behaviours = (keep: (e: (typeof full)[number]) => boolean) => full.filter(keep).length;
    const adminBehaviours = behaviours((e) => e.role === 'admin');
    const loginBehaviours = behaviours((e) => e.role === 'login-ui');
    // An API path a broader API pattern already covers needs no behaviour of its own.
    const loginApi = full.filter((e) => e.role === 'api' && e.servedOnSeparateLoginHost);
    const covered = (e: (typeof full)[number]) =>
      loginApi.some(
        (other) =>
          other !== e &&
          other.pattern.endsWith('/*') &&
          (e.pattern.endsWith('/*') ? e.pattern : `${e.pattern}/`).startsWith(
            other.pattern.slice(0, -1)
          )
      );
    const loginHostApi = loginApi.filter((e) => !covered(e)).length;
    const separateLoginUi = full.filter(
      (e) =>
        e.role === 'login-ui' &&
        (e.origin !== 'login-lambda' ||
          loginApi.some(
            (api) =>
              api.pattern.endsWith('/*') &&
              (e.pattern.endsWith('/*') ? e.pattern : `${e.pattern}/`).startsWith(
                api.pattern.slice(0, -1)
              )
          ))
    ).length;
    expect(loginApi.filter(covered).map((e) => e.pattern)).toEqual([
      '/api/auth/authentication-methods',
      '/api/auth/tenant-status',
      '/api/auth/discovery',
      '/api/v1/consent-statements/*',
      '/api/v1/auth/passkey-enrolment/*',
    ]);
    expect(adminBehaviours).toBe(7);
    expect(loginBehaviours).toBe(18);
    expect(adminBehaviours + loginBehaviours).toBe(25);
    expect(separateLoginUi + loginHostApi).toBe(6);
    expect(inventoryForStage('A').some((e) => e.role === 'login-ui')).toBe(false);
  });
});
