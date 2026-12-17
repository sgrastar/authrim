import { createArchiveTestConfig, generateArchiveTestWrangler } from './fixtures/log-archive.js';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { toCfWorkerConfig } from '../core/cf-worker-config.js';
import {
  D1_DATABASES,
  KV_NAMESPACES,
  getDOScriptName,
  getRequiredDataRolesForComponent,
} from '../core/naming.js';
import type { WorkerComponent } from '../core/naming.js';
import { loadWorkerCapabilityManifests } from '../core/worker-capabilities.js';
import { toToml } from '../core/wrangler.js';

/**
 * PR A0: a Worker that admits a grant (a marked access token at a consumer, a code, a family, an
 * exchange source, a Tier-2 bound) reads the account's authentication state from
 * SessionRevocationStore (the ar-lib-core Worker's Durable Object) and the account's Core record
 * through the lookup directory and the tenant's Core routes. Without the Durable Object binding
 * every marked account token is "unavailable" (a 503 at UserInfo for a fresh token). This fixes,
 * against the source, the capability manifests and the configuration Setup generates on both
 * deploy paths (Wrangler TOML and cf), that every such Worker receives what admission reads.
 */

const ROOT_DIR = fileURLToPath(new URL('../../../../', import.meta.url));
const PACKAGES_DIR = join(ROOT_DIR, 'packages');

/** The shared entry points that reach `readAccountAuthenticationState` (directly or not). */
const ADMISSION_ENTRY_POINTS =
  /\b(admitGrant|admitPresentedAccessToken|admitExchangeSource|tier2BoundMs|tier2CodeBound|reserveGrantBound|readAccountAuthenticationState|introspectToken|introspectTokenFromContext|createActiveAccessTokenProtectedResourceMiddleware|evaluateEndUserCredentialEligibility)\b/;

/**
 * The Workers that perform grant admission. A new caller fails the test below until it is listed
 * here, which is the moment to give it the bindings in REQUIRED.
 */
const GRANT_ADMISSION_WORKERS = [
  'ar-auth',
  'ar-bridge',
  'ar-management',
  'ar-policy',
  'ar-token',
  'ar-userinfo',
  'ar-vc',
] as const satisfies readonly WorkerComponent[];

/** What admission reads, per binding kind. */
const REQUIRED = {
  durableObjects: [{ name: 'SESSION_REVOCATION_STORE', className: 'SessionRevocationStore' }],
  d1: ['LOOKUP_DB'],
  kv: ['TENANT_RUNTIME_REGISTRY'],
  dataRoles: ['tenant_core/default', 'tenant_core/users', 'lookup'],
} as const;

function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function runtimeSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name === 'dist') return [];
    if (entry.name === '__tests__' || entry.name === '__fixtures__') return [];
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return runtimeSourceFiles(path);
    return /\.(ts|js|svelte)$/.test(entry.name) && !/\.(test|spec|stories)\./.test(entry.name)
      ? [path]
      : [];
  });
}

function packagesReachingAdmission(): Map<string, string[]> {
  const callers = new Map<string, string[]>();
  for (const entry of readdirSync(PACKAGES_DIR, { withFileTypes: true })) {
    // The AWS runtime is not a Worker: it has no bindings, and what these calls read reaches it
    // through its ports, which its own readiness checks.
    if (!entry.isDirectory() || entry.name === 'ar-lib-core' || entry.name === 'ar-runtime-aws')
      continue;
    let files: string[];
    try {
      files = runtimeSourceFiles(join(PACKAGES_DIR, entry.name, 'src'));
    } catch {
      continue;
    }
    const matching = files.filter((file) =>
      ADMISSION_ENTRY_POINTS.test(withoutComments(readFileSync(file, 'utf8')))
    );
    if (matching.length > 0) {
      callers.set(
        entry.name,
        matching.map((file) => file.slice(PACKAGES_DIR.length + 1))
      );
    }
  }
  return callers;
}

function resourceIds() {
  return {
    d1: Object.fromEntries(
      D1_DATABASES.map((database) => [
        database.binding,
        { id: `id-${database.binding.toLowerCase()}`, name: `test-${database.dbType}` },
      ])
    ),
    kv: Object.fromEntries(
      KV_NAMESPACES.map((binding) => [
        binding,
        { id: `id-${binding.toLowerCase()}`, name: `TEST-${binding}` },
      ])
    ),
  };
}

function generated(component: WorkerComponent) {
  const config = createArchiveTestConfig('test');
  config.components.adminUi = false;
  return generateArchiveTestWrangler(component, config, resourceIds());
}

describe('Workers that perform grant admission', () => {
  it('are exactly the Workers this test lists (a new caller must be reviewed here)', () => {
    const callers = packagesReachingAdmission();
    expect(
      [...callers.keys()].sort(),
      JSON.stringify(Object.fromEntries(callers), null, 2)
    ).toEqual([...GRANT_ADMISSION_WORKERS].sort());
  });

  it.each(GRANT_ADMISSION_WORKERS)('%s declares what admission reads', async (component) => {
    const [compiled] = await loadWorkerCapabilityManifests({
      baseDir: ROOT_DIR,
      components: [component],
    });
    for (const binding of REQUIRED.durableObjects) {
      expect(compiled?.manifest.bindings).toContainEqual(
        expect.objectContaining({
          name: binding.name,
          kind: 'durable_object_namespace',
          required: true,
        })
      );
    }
    for (const name of REQUIRED.d1) {
      expect(compiled?.manifest.bindings).toContainEqual(
        expect.objectContaining({ name, kind: 'd1', required: true })
      );
    }
    for (const name of REQUIRED.kv) {
      expect(compiled?.manifest.bindings).toContainEqual(
        expect.objectContaining({ name, kind: 'kv_namespace', required: true })
      );
    }
    expect(getRequiredDataRolesForComponent(component)).toEqual(
      expect.arrayContaining([...REQUIRED.dataRoles])
    );
  });

  it.each(GRANT_ADMISSION_WORKERS)(
    '%s receives them in the generated Wrangler configuration and both TOML forms',
    (component) => {
      const config = generated(component);
      for (const binding of REQUIRED.durableObjects) {
        expect(config.durable_objects?.bindings).toContainEqual({
          name: binding.name,
          class_name: binding.className,
          script_name: getDOScriptName('test'),
        });
        for (const toml of [toToml(config, 'test'), toToml(config)]) {
          expect(toml).toMatch(
            new RegExp(
              `durable_objects\\.bindings\\]\\]\\nname = "${binding.name}"\\nclass_name = "${binding.className}"\\nscript_name = "${getDOScriptName('test')}"`
            )
          );
        }
      }
      for (const name of REQUIRED.d1) {
        expect(config.d1_databases).toContainEqual(expect.objectContaining({ binding: name }));
      }
      for (const name of REQUIRED.kv) {
        expect(config.kv_namespaces).toContainEqual(expect.objectContaining({ binding: name }));
      }
    }
  );

  it.each(GRANT_ADMISSION_WORKERS)('%s receives them on the cf deploy path', (component) => {
    const bindings: Record<string, unknown> = toCfWorkerConfig(generated(component)).env;
    for (const binding of REQUIRED.durableObjects) {
      expect(bindings[binding.name]).toEqual({
        type: 'durable-object',
        worker: getDOScriptName('test'),
        exportName: binding.className,
      });
    }
    for (const name of REQUIRED.d1) {
      expect(bindings[name]).toEqual(expect.objectContaining({ type: 'd1' }));
    }
    for (const name of REQUIRED.kv) {
      expect(bindings[name]).toEqual(expect.objectContaining({ type: 'kv' }));
    }
  });
});
