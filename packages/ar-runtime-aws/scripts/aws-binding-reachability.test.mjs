import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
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

test('reads the five mounts and the shared library behind them', () => {
  const files = reachableFiles();
  for (const entry of [
    'packages/ar-auth/src/aws-oidc-end-user.ts',
    'packages/ar-token/src/aws-token.ts',
    'packages/ar-userinfo/src/aws-userinfo.ts',
    'packages/ar-management/src/aws-token-management.ts',
    'packages/ar-management/src/aws-account-self-service.ts',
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

function verifyNarrowedRouteRegistrations(source, narrowing) {
  const sf = ts.createSourceFile('narrowed.ts', source, ts.ScriptTarget.Latest, true);
  const relativeImported = new Map();
  const externalImported = new Set();
  const recordImport = (localName, specifier) => {
    if (specifier.startsWith('.')) relativeImported.set(localName, specifier);
    else externalImported.add(localName);
  };

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;
    const specifier = stmt.moduleSpecifier.text;
    if (clause.name) recordImport(clause.name.text, specifier);
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        recordImport(clause.namedBindings.name.text, specifier);
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (!el.isTypeOnly) recordImport(el.name.text, specifier);
        }
      }
    }
  }

  const routePathsInArg = (arg) => {
    if (!arg) return [];
    if (ts.isStringLiteralLike(arg)) return [arg.text];
    if (ts.isArrayLiteralExpression(arg)) {
      return arg.elements.filter(ts.isStringLiteralLike).map((el) => el.text);
    }
    return [];
  };

  const postRegistrations = new Map();
  const otherRegistrations = new Map();
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'app' &&
      node.arguments.length >= 1
    ) {
      const method = node.expression.name.text;
      const candidateRoutes =
        method === 'on' ? routePathsInArg(node.arguments[1]) : routePathsInArg(node.arguments[0]);
      for (const route of candidateRoutes) {
        if (!narrowing.routes.includes(route)) continue;
        const isTopLevel = ts.isExpressionStatement(node.parent) && node.parent.parent === sf;
        if (method === 'post' && isTopLevel) {
          const list = postRegistrations.get(route) ?? [];
          list.push(node.arguments.slice(1));
          postRegistrations.set(route, list);
        } else if (
          method === 'post' ||
          ['get', 'put', 'patch', 'delete', 'options', 'head', 'all', 'on'].includes(method)
        ) {
          otherRegistrations.set(route, (otherRegistrations.get(route) ?? 0) + 1);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  const assertTrackedIdentifier = (name, route) => {
    if (relativeImported.has(name)) {
      assert.ok(narrowing.follow.includes(relativeImported.get(name)), `${route}: ${name}`);
    } else {
      assert.ok(externalImported.has(name), `${route}: unresolved ${name}`);
    }
  };

  const assertSafeCallArg = (expr, route) => {
    if (
      ts.isNumericLiteral(expr) ||
      ts.isStringLiteralLike(expr) ||
      expr.kind === ts.SyntaxKind.TrueKeyword ||
      expr.kind === ts.SyntaxKind.FalseKeyword
    ) {
      return;
    }
    if (ts.isBinaryExpression(expr)) {
      assertSafeCallArg(expr.left, route);
      assertSafeCallArg(expr.right, route);
      return;
    }
    assert.fail(`${route}: unsupported middleware argument ${expr.getText(sf)}`);
  };

  for (const route of narrowing.routes) {
    const registrations = postRegistrations.get(route) ?? [];
    assert.equal(registrations.length, 1, route);
    const handlerArgs = registrations[0];
    assert.ok(handlerArgs.length >= 1, route);
    const names = [];
    for (const arg of handlerArgs) {
      if (ts.isIdentifier(arg)) {
        assertTrackedIdentifier(arg.text, route);
        names.push(arg.text);
      } else if (ts.isCallExpression(arg) && ts.isIdentifier(arg.expression)) {
        assertTrackedIdentifier(arg.expression.text, route);
        for (const callArg of arg.arguments) assertSafeCallArg(callArg, route);
        names.push(arg.expression.text);
      } else {
        assert.fail(`${route}: unsupported route handler expression ${arg.getText(sf)}`);
      }
    }
    const finalHandler = names[names.length - 1];
    assert.ok(narrowing.follow.includes(relativeImported.get(finalHandler)), route);
    assert.equal(otherRegistrations.get(route) ?? 0, 0, route);
  }
}

test('narrows a module only where its mount reaches it, for the routes it serves there', () => {
  for (const [file, narrowing] of Object.entries(NARROWED)) {
    assert.ok(narrowing.reason.length > 10, file);
    assert.ok(ENTRIES.includes(narrowing.mount), file);
    // Without its mount, nothing reaches the narrowed module.
    const others = reachableFiles(ENTRIES.filter((entry) => entry !== narrowing.mount));
    assert.ok(!others.some((reached) => reached.endsWith(file)), file);
    // The mount's routes are registered in it with handlers imported from the modules followed.
    const source = readFileSync(join(REPO, file), 'utf8');
    verifyNarrowedRouteRegistrations(source, narrowing);
  }
});

test('refuses unfollowed default, aliased or unresolved middleware on a narrowed route', () => {
  const narrowing = { routes: ['/revoke'], follow: ['./revoke'] };
  assert.throws(() =>
    verifyNarrowedRouteRegistrations(
      "import limit from './unfollowed';\nimport { revokeHandler } from './revoke';\napp.post('/revoke', limit(), revokeHandler);\n",
      narrowing
    )
  );
  assert.throws(() =>
    verifyNarrowedRouteRegistrations(
      "import { mw as aliased } from './unfollowed';\nimport { revokeHandler } from './revoke';\napp.post('/revoke', aliased(), revokeHandler);\n",
      narrowing
    )
  );
  assert.throws(() =>
    verifyNarrowedRouteRegistrations(
      "import { revokeHandler } from './revoke';\napp.post('/revoke', mysteryMiddleware(), revokeHandler);\n",
      narrowing
    )
  );
  assert.throws(() =>
    verifyNarrowedRouteRegistrations(
      "import limit from './unfollowed';\nimport { revokeHandler } from './revoke';\nconst localLimit = limit();\napp.post('/revoke', localLimit, revokeHandler);\n",
      narrowing
    )
  );
  assert.throws(() =>
    verifyNarrowedRouteRegistrations(
      "import limit from './unfollowed';\nimport { revokeHandler } from './revoke';\nconst localLimit = limit();\napp.post('/revoke', (localLimit), revokeHandler);\n",
      narrowing
    )
  );
  assert.throws(() =>
    verifyNarrowedRouteRegistrations(
      "import { revokeHandler } from './revoke';\n{ const revokeHandler = () => {}; app.post('/revoke', revokeHandler); }\n",
      narrowing
    )
  );
  assert.throws(() =>
    verifyNarrowedRouteRegistrations(
      "import { revokeHandler } from './revoke';\napp.post('/revoke', revokeHandler);\napp.options('/revoke', revokeHandler);\n",
      narrowing
    )
  );
  assert.throws(() =>
    verifyNarrowedRouteRegistrations(
      "import { revokeHandler } from './revoke';\napp.post('/revoke', revokeHandler);\napp.on('OPTIONS', '/revoke', revokeHandler);\n",
      narrowing
    )
  );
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
