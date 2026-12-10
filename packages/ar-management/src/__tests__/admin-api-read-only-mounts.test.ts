/**
 * The read-only Admin API gate (`adminApiReadOnlyMiddleware`) only helps where it is mounted.
 * These checks read each Worker's route file and fail when an administrator's write route sits
 * ahead of the gate, or outside it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_API_READ_ONLY_ALLOWED_WRITES,
  ADMIN_API_READ_ONLY_REFUSED_READS,
} from '@authrim/ar-lib-core';

const PACKAGES = join(__dirname, '..', '..', '..');
const read = (path: string) => readFileSync(join(PACKAGES, path), 'utf8');

const GATE =
  /app\.use\(\s*'(\/api\/admin(?:-init-setup)?\/\*)',\s*adminApiReadOnlyMiddleware\(\)\s*\)/gu;
/** A handler or sub-app registration on the main app, with the first path literal after it. */
const REGISTRATION =
  /\bapp\.(get|post|put|patch|delete|all|on|route|use)\(\s*(?:\[[^\]]*\]\s*,\s*)?[`']([^`']*)[`']/gu;

function gateOffsets(source: string): Map<string, number> {
  const found = new Map<string, number>();
  for (const match of source.matchAll(GATE)) {
    if (!found.has(match[1])) found.set(match[1], match.index);
  }
  return found;
}

function registrationsBefore(source: string, offset: number, prefix: string) {
  const hits: string[] = [];
  for (const match of source.matchAll(REGISTRATION)) {
    if (match.index >= offset) break;
    const [, method, path] = match;
    const covers = path === '/' || path === '*' || path === prefix || path.startsWith(`${prefix}/`);
    if (!covers) continue;
    // Earlier middleware answers nothing by itself. A handler does, reads included: some reads
    // write, and the gate refuses those only when it runs first.
    if (method === 'use') continue;
    hits.push(`${method} ${path}`);
  }
  return hits;
}

describe('read-only Admin API gate: where it is mounted', () => {
  it.each([
    ['ar-management/src/index.ts', ['/api/admin/*']],
    ['ar-saml/src/index.ts', ['/api/admin/*']],
    ['ar-bridge/src/index.ts', ['/api/admin/*']],
    ['ar-auth/src/index.ts', ['/api/admin/*', '/api/admin-init-setup/*']],
  ])('%s mounts the gate ahead of every admin write route', (file, patterns) => {
    const source = read(file);
    const gates = gateOffsets(source);
    for (const pattern of patterns) {
      const offset = gates.get(pattern);
      expect(offset, `${file} does not mount the gate on ${pattern}`).toBeTypeOf('number');
      const prefix = pattern.slice(0, -2);
      expect(registrationsBefore(source, offset ?? 0, prefix)).toEqual([]);
    }
  });

  it('ar-management mounts the gate ahead of CSRF, authentication and the rollout fence', () => {
    const source = read('ar-management/src/index.ts');
    const gate = gateOffsets(source).get('/api/admin/*') ?? Number.MAX_SAFE_INTEGER;
    for (const later of [
      "app.use('/api/admin/*', csrfProtectionMiddleware());",
      'adminAuthMiddleware({ plane:',
      "app.use('/api/admin/*', releaseRolloutMutationFenceMiddleware());",
    ]) {
      const offset = source.indexOf(later);
      expect(offset, later).toBeGreaterThan(-1);
      expect(gate).toBeLessThan(offset);
    }
  });

  it('ar-saml, ar-bridge: the gate comes before authentication', () => {
    for (const file of ['ar-saml/src/index.ts', 'ar-bridge/src/index.ts']) {
      const source = read(file);
      const gate = gateOffsets(source).get('/api/admin/*') ?? Number.MAX_SAFE_INTEGER;
      const auth = source.indexOf("app.use('/api/admin/*', adminAuthMiddleware(");
      expect(auth).toBeGreaterThan(-1);
      expect(gate).toBeLessThan(auth);
    }
  });

  it('ar-policy: every write route an administrator authenticates to has the gate first', () => {
    const source = read('ar-policy/src/index.ts');
    const routes = [
      ...source.matchAll(
        /\b\w+\.(post|put|patch|delete)\(\s*'([^']+)',\s*(?:\/\/[^\n]*\n\s*)*(\w+)\(/gu
      ),
    ];
    const adminWrites = routes.filter((match) => {
      const end = source.indexOf('async (c)', match.index);
      return source.slice(match.index, end).includes('adminAuthMiddleware(');
    });
    expect(adminWrites.map((match) => `${match[1]} ${match[2]}`).sort()).toEqual([
      'delete /tuples',
      'post /invalidate',
      'post /write',
    ]);
    for (const match of adminWrites) {
      expect(match[3], `${match[1]} ${match[2]}`).toBe('adminApiReadOnlyMiddleware');
    }
  });

  it('every request the gate lets through names a route that exists', () => {
    const sources = [
      read('ar-auth/src/admin-setup-api.ts'),
      read('ar-management/src/index.ts'),
    ].join('\n');
    for (const entry of ADMIN_API_READ_ONLY_ALLOWED_WRITES) {
      const [method, path] = entry.split(' ');
      expect(source(sources, method, path), entry).toBe(true);
    }
  });

  it('every read the gate refuses names a GET route that exists', () => {
    const index = read('ar-management/src/index.ts');
    // Routers mounted under a prefix register their routes without it.
    const mounted: Array<[prefix: string, file: string]> = [
      ['/api/admin', 'ar-management/src/routes/settings-v2/index.ts'],
      ['/api/admin', 'ar-management/src/routes/policy/index.ts'],
      ['/api/admin/me/keyring', 'ar-management/src/routes/admin-management/my-keyring-factor.ts'],
    ];
    for (const { route } of ADMIN_API_READ_ONLY_REFUSED_READS) {
      const found =
        source(index, 'get', route) ||
        mounted.some(
          ([prefix, file]) =>
            route.startsWith(`${prefix}/`) && source(read(file), 'get', route.slice(prefix.length))
        );
      expect(found, route).toBe(true);
    }
  });
});

function source(sources: string, method: string, path: string): boolean {
  return new RegExp(`\\.${method.toLowerCase()}\\(\\s*'${path}'`, 'u').test(sources);
}
