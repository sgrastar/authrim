import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  ALLOWED,
  ENTRIES,
  NARROWED,
  REPO,
  bindingReferences,
  classify,
  reachableFiles,
  runtimeSpecifiers,
  staleAllowances,
} from './aws-binding-reachability.mjs';

test('every binding the AWS sign-in mounts can reach is provided, behind a port or allowed', () => {
  const rows = classify();
  assert.ok(rows.length > 0);
  assert.deepEqual(
    rows.filter((row) => row.status === 'finding'),
    []
  );
  assert.deepEqual(staleAllowances(rows), []);
});

test('each allowance gives its reason', () => {
  for (const bindings of Object.values(ALLOWED))
    for (const reason of Object.values(bindings)) assert.ok(reason.length > 10, reason);
});

test('reads the four mounts and the shared library behind them', () => {
  const files = reachableFiles();
  for (const entry of [
    'packages/ar-auth/src/aws-oidc-end-user.ts',
    'packages/ar-token/src/aws-token.ts',
    'packages/ar-userinfo/src/aws-userinfo.ts',
    'packages/ar-management/src/aws-token-management.ts',
    'packages/ar-management/src/revoke.ts',
    'packages/ar-management/src/introspect.ts',
    'packages/ar-lib-core/src/index.ts',
  ])
    assert.ok(
      files.some((file) => file.endsWith(entry)),
      entry
    );
  assert.ok(!files.some((file) => /\.test\.ts$/u.test(file)));
});

test('narrows a module only where its mount reaches it, for the routes it serves there', () => {
  for (const [file, narrowing] of Object.entries(NARROWED)) {
    assert.ok(narrowing.reason.length > 10, file);
    assert.ok(ENTRIES.includes(narrowing.mount), file);
    // Without its mount, nothing reaches the narrowed module.
    const others = reachableFiles(ENTRIES.filter((entry) => entry !== narrowing.mount));
    assert.ok(!others.some((reached) => reached.endsWith(file)), file);
    // The mount's routes are registered in it with handlers imported from the modules followed.
    const source = readFileSync(join(REPO, file), 'utf8');
    const imported = new Map();
    for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*'(\.[^']+)'/gu))
      for (const name of match[1].split(',')) imported.set(name.trim(), match[2]);
    for (const route of narrowing.routes) {
      const registered = [
        ...source.matchAll(new RegExp(String.raw`app\.post\('${route}',\s*([^;\n]+)\)`, 'gu')),
      ];
      assert.equal(registered.length, 1, route);
      const args = registered[0][1]
        .replace(/\([^()]*\)/gu, '')
        .split(',')
        .map((arg) => arg.trim())
        .filter(Boolean);
      assert.ok(args.length >= 1, route);
      for (const name of args) {
        assert.match(name, /^\w+$/u, route);
        if (imported.has(name)) {
          assert.ok(narrowing.follow.includes(imported.get(name)), `${route}: ${name}`);
        }
      }
      assert.ok(narrowing.follow.includes(imported.get(args[args.length - 1])), route);
    }
    // No other handler is registered on these routes (any method).
    for (const route of narrowing.routes)
      assert.equal(
        [
          ...source.matchAll(
            new RegExp(String.raw`app\.(?:get|put|patch|delete|all|on)\('${route}'`, 'gu')
          ),
        ].length,
        0,
        route
      );
  }
});

test('follows runtime imports only', () => {
  const source = [
    "import type { A } from './types';",
    "import { type B, type C } from './only-types';",
    "export type { D } from './more-types';",
    "import { e } from './runtime';",
    "import { type F, g } from './mixed';",
    "export * from './barrel';",
    "import './side-effect';",
    "const lazy = await import('./lazy');",
    "// import { h } from './commented';",
  ].join('\n');
  assert.deepEqual(runtimeSpecifiers(source).sort(), [
    './barrel',
    './lazy',
    './mixed',
    './runtime',
    './side-effect',
  ]);
});

test('finds env references in their usual shapes, and only binding names', () => {
  const names = new Set(['SESSION_STORE', 'KEY_MANAGER', 'RATE_LIMITER', 'AUDIT_QUEUE']);
  const source = [
    'c.env.SESSION_STORE.get(id);',
    'env?.KEY_MANAGER;',
    "env['RATE_LIMITER'];",
    '// env.AUDIT_QUEUE in a comment',
    'env.ISSUER_URL;',
  ].join('\n');
  assert.deepEqual([...bindingReferences(source, names)].sort(), [
    'KEY_MANAGER',
    'RATE_LIMITER',
    'SESSION_STORE',
  ]);
});

test('reports a reference nothing accounts for, and accepts a provided name or a port', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aws-binding-'));
  try {
    const entry = join(dir, 'entry.ts');
    writeFileSync(
      entry,
      "import { x } from './helper';\nexport const y = (env) => env.STATE_STORE;\n"
    );
    writeFileSync(
      join(dir, 'helper.ts'),
      'export const x = (env) => [env.SESSION_STORE, env.RATE_LIMITER, env.AUTH_RUNTIME_PORTS];\n' +
        'export const z = (env) => env.KEY_MANAGER;\n'
    );
    const rows = classify({ entries: [entry], allowed: {} });
    const status = Object.fromEntries(rows.map((row) => [row.binding, row.status]));
    assert.deepEqual(status, {
      STATE_STORE: 'provided',
      SESSION_STORE: 'port',
      RATE_LIMITER: 'port',
      KEY_MANAGER: 'finding',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
