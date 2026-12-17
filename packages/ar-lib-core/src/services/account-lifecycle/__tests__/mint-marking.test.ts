import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * The mint-marking check (§4.5, proof for §4.1 (a)): every `createAccessToken` call in the shipped
 * sources is classified, and
 * - an account-subject site passes its bound decision through `...mintBoundOptions(...)` in its
 *   options (the one way to mint unmarked is an explicit Tier-2 `unmarked` decision);
 * - a non-account site does not (it never carries a bound);
 * - every site, and every other own JWT signer of `jwt.ts` called outside it, passes the
 *   deployment token family (`tokenFamily`), so its protected header carries `authrim_own`.
 * A call site missing from the inventory, or a reference to a signer other than a direct call by
 * its own name, fails: a renamed import, a call through a namespace / default import or any other
 * object, an element access by name, and a re-export (other than the package barrel) all make the
 * file unclassified.
 */
type MintClass = 'account' | 'non_account';

/** Per file: the classes of its `createAccessToken` calls, in source order. */
const MINT_SITES: Record<string, { classes: MintClass[]; note: string }> = {
  'ar-auth/src/authorize.ts': { classes: ['account'], note: 'implicit / hybrid (#1)' },
  'ar-token/src/token.ts': {
    classes: [
      'account', // authorization code (#4)
      'account', // refresh (#8)
      'account', // JWT bearer, Tier 2 (#9)
      'account', // device, Tier 2 (#10)
      'account', // CIBA, Tier 2 (#11)
      'account', // token exchange / ID-JAG output (#12)
      'account', // Native SSO, Tier 2 (#14)
      'non_account', // client credentials (#15)
      'non_account', // admin machine client credentials (#16)
    ],
    note: '§4.5 rows 4-16',
  },
  'ar-token/src/wallet-credential-grant.ts': {
    classes: ['account'],
    note: 'end-user purpose bounded; admin purpose through none_non_account (#7)',
  },
  'ar-token/src/admin-agent-token.ts': {
    classes: ['non_account', 'non_account', 'non_account'],
    note: 'admin agent (#17)',
  },
  'ar-token/src/entrypoints/AgentDownscopeEntrypoint.ts': {
    classes: ['non_account'],
    note: 'downscope (#18)',
  },
  'ar-lib-core/src/services/downstream-elevation-grant.ts': {
    classes: ['non_account'],
    note: 'elevation subject token (#19); the exchange admits user targets',
  },
};

/** Other own JWT signers of jwt.ts, and the index of their signing-options argument. */
const OWN_SIGNERS: Record<string, number> = {
  createIDToken: 5,
  createSDJWTIDTokenFromClaims: 6,
  createRefreshToken: 6,
};
/** Where those signers are defined (their own bodies are not call sites). */
const SIGNER_DEFINITIONS = new Set(['ar-lib-core/src/utils/jwt.ts']);
/** The package barrel that re-exports them (`export * from './utils/jwt'`). */
const SIGNER_BARRELS = new Set(['ar-lib-core/src/index.ts']);
/** Module specifiers through which the signers are reachable. */
const SIGNER_MODULE =
  /^(@authrim\/ar-lib-core(\/.*)?|(\.{1,2}\/)+(.*\/)?(utils\/)?jwt(\.(ts|js))?)$/;

const PACKAGES_ROOT = resolve(__dirname, '../../../../..');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.svelte-kit', '.wrangler']);
const SKIP_FILES = /(__tests__|__mocks__|__golden__|\.test\.|\.spec\.|\.stories\.|\.d\.ts$)/;
const SOURCE = /\.(ts|mts)$/;
const CANDIDATE = /createAccessToken|createIDToken|createSDJWTIDTokenFromClaims|createRefreshToken/;

interface Site {
  name: string;
  options: ts.Expression | undefined;
}

interface Scan {
  sites: Site[];
  /** References that escape the inventory (see the header); each makes the file unclassified. */
  aliases: string[];
}

/** The name a direct call uses (`createAccessToken(...)`), else null. */
function directCalleeName(expression: ts.Expression): string | null {
  return ts.isIdentifier(expression) ? expression.text : null;
}

function calleeName(expression: ts.Expression): string | null {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return null;
}

const TRACKED = new Set(['createAccessToken', ...Object.keys(OWN_SIGNERS)]);

function scanSource(path: string, text: string): Scan {
  const scan: Scan = { sites: [], aliases: [] };
  if (!CANDIDATE.test(text) && !/\bexport\s*\*/.test(text)) return scan;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const escape = (node: ts.Node, form: string) =>
    scan.aliases.push(`${path} (${form}): ${node.getText().slice(0, 80)}`);
  const visit = (node: ts.Node) => {
    if (ts.isImportSpecifier(node) && node.propertyName) {
      if (TRACKED.has(node.propertyName.getText()) || TRACKED.has(node.name.text)) {
        escape(node, 'renamed import');
      }
    } else if (ts.isExportSpecifier(node)) {
      if (TRACKED.has((node.propertyName ?? node.name).getText()) || TRACKED.has(node.name.text)) {
        escape(node, 're-export');
      }
    } else if (
      ts.isExportDeclaration(node) &&
      !node.exportClause &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      SIGNER_MODULE.test(node.moduleSpecifier.text) &&
      !SIGNER_BARRELS.has(path)
    ) {
      escape(node, 're-export');
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      TRACKED.has(node.argumentExpression.text)
    ) {
      escape(node, 'element access');
    }
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (name && TRACKED.has(name) && directCalleeName(node.expression) === null) {
        // `ns.createAccessToken(...)`: a namespace / default import or another object.
        escape(node, 'call through an object');
      } else if (name && TRACKED.has(name)) {
        const index = name === 'createAccessToken' ? 5 : OWN_SIGNERS[name];
        scan.sites.push({ name, options: node.arguments[index] });
      }
    } else if (ts.isIdentifier(node) && TRACKED.has(node.text)) {
      const parent = node.parent;
      const isCallee =
        (ts.isCallExpression(parent) && parent.expression === node) ||
        (ts.isPropertyAccessExpression(parent) &&
          parent.name === node &&
          ts.isCallExpression(parent.parent) &&
          parent.parent.expression === parent);
      // Specifiers are judged above (a plain import by the same name is the one allowed form).
      const isSpecifier = ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent);
      const isDeclaration =
        (ts.isFunctionDeclaration(parent) && parent.name === node) ||
        ts.isTypeQueryNode(parent) ||
        ts.isQualifiedName(parent);
      if (!isCallee && !isSpecifier && !isDeclaration) {
        scan.aliases.push(`${path}: ${parent.getText().slice(0, 80)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return scan;
}

function walkSources(): Record<string, Scan> {
  const found: Record<string, Scan> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && entry.name !== 'test' && entry.name !== 'tests') {
          walk(path);
        }
      } else if (SOURCE.test(entry.name) && !SKIP_FILES.test(path)) {
        const rel = relative(PACKAGES_ROOT, path);
        if (SIGNER_DEFINITIONS.has(rel)) continue;
        const scan = scanSource(rel, readFileSync(path, 'utf8'));
        if (scan.sites.length || scan.aliases.length) found[rel] = scan;
      }
    }
  };
  for (const pkg of readdirSync(PACKAGES_ROOT)) {
    const src = join(PACKAGES_ROOT, pkg, 'src');
    try {
      if (statSync(src).isDirectory()) walk(src);
    } catch {
      // A package without src has no call sites.
    }
  }
  return found;
}

/** The object-literal members of an options argument (spreads by their callee name). */
function optionMembers(options: ts.Expression | undefined): {
  spreads: string[];
  keys: string[];
} {
  const members = { spreads: [] as string[], keys: [] as string[] };
  if (!options || !ts.isObjectLiteralExpression(options)) return members;
  for (const property of options.properties) {
    if (ts.isSpreadAssignment(property)) {
      const target = property.expression;
      members.spreads.push(
        ts.isCallExpression(target) ? (calleeName(target.expression) ?? '?') : '?'
      );
    } else if (property.name) {
      members.keys.push(property.name.getText());
    }
  }
  return members;
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/** `undefined`, `null` or `void …`: no family at all. */
function isAbsentValue(expression: ts.Expression): boolean {
  const value = unwrapExpression(expression);
  return (
    (ts.isIdentifier(value) && value.text === 'undefined') ||
    value.kind === ts.SyntaxKind.NullKeyword ||
    ts.isVoidExpression(value)
  );
}

/** An object literal decision whose `kind` is the literal `none_non_account`. */
function isLiteralNonAccountDecision(expression: ts.Expression | undefined): boolean {
  if (!expression) return false;
  const value = unwrapExpression(expression);
  if (!ts.isObjectLiteralExpression(value)) return false;
  return value.properties.some(
    (property) =>
      ts.isPropertyAssignment(property) &&
      property.name.getText().replace(/['"]/g, '') === 'kind' &&
      ts.isStringLiteralLike(unwrapExpression(property.initializer)) &&
      (unwrapExpression(property.initializer) as ts.StringLiteralLike).text === 'none_non_account'
  );
}

/**
 * The options rules of a signer call (§4.5). Every site: one `tokenFamily` member whose value is
 * not `undefined` / `null` / `void`, with nothing after it (no spread, no second `tokenFamily`)
 * that could overwrite it. An account site (`account`): exactly one `...mintBoundOptions(<d>)`,
 * `<d>` not a literal `none_non_account` decision, and after it no `grantBoundMs` member and no
 * spread (an unknown spread before it is overridden by it). A non-account site: neither
 * `mintBoundOptions` nor `grantBoundMs`.
 */
function optionProblems(site: Site, siteClass: MintClass | null): string[] {
  const problems: string[] = [];
  const options = site.options ? unwrapExpression(site.options) : undefined;
  if (!options || !ts.isObjectLiteralExpression(options))
    return ['options are not an object literal'];
  const members = options.properties;
  const nameOf = (member: ts.ObjectLiteralElementLike) =>
    member.name ? member.name.getText().replace(/['"]/g, '') : null;
  const familyAt = members.findIndex((member) => nameOf(member) === 'tokenFamily');
  if (familyAt < 0) problems.push('no tokenFamily');
  else {
    const family = members[familyAt];
    if (ts.isPropertyAssignment(family) && isAbsentValue(family.initializer)) {
      problems.push('tokenFamily is undefined/null');
    }
    if (
      members
        .slice(familyAt + 1)
        .some((member) => ts.isSpreadAssignment(member) || nameOf(member) === 'tokenFamily')
    ) {
      problems.push('tokenFamily overwritable after it');
    }
  }
  const boundAt = members
    .map((member, index) => ({ member, index }))
    .filter(
      ({ member }) =>
        ts.isSpreadAssignment(member) &&
        ts.isCallExpression(unwrapExpression(member.expression)) &&
        calleeName((unwrapExpression(member.expression) as ts.CallExpression).expression) ===
          'mintBoundOptions'
    );
  if (siteClass === 'account') {
    if (boundAt.length !== 1) problems.push(`mintBoundOptions spreads: ${boundAt.length}`);
    else {
      const call = unwrapExpression(
        (boundAt[0].member as ts.SpreadAssignment).expression
      ) as ts.CallExpression;
      if (isLiteralNonAccountDecision(call.arguments[0])) {
        problems.push('literal none_non_account decision');
      }
      for (const member of members.slice(boundAt[0].index + 1)) {
        if (ts.isSpreadAssignment(member)) problems.push('spread after mintBoundOptions');
        else if (nameOf(member) === 'grantBoundMs')
          problems.push('grantBoundMs after mintBoundOptions');
      }
    }
  } else if (siteClass === 'non_account' && boundAt.length > 0) {
    problems.push('mintBoundOptions at a non-account site');
  }
  if (siteClass !== null || site.name === 'createAccessToken') {
    if (members.some((member) => nameOf(member) === 'grantBoundMs')) {
      problems.push('passes grantBoundMs directly');
    }
  }
  return problems;
}

describe('mint-marking check (§4.5)', () => {
  const found = walkSources();

  it('takes no tracked signer as a value', () => {
    expect(Object.values(found).flatMap((scan) => scan.aliases)).toEqual([]);
  });

  it('classifies every createAccessToken call site with its exact count', () => {
    const counted: Record<string, number> = {};
    for (const [path, scan] of Object.entries(found)) {
      const count = scan.sites.filter((site) => site.name === 'createAccessToken').length;
      if (count > 0) counted[path] = count;
    }
    const expected = Object.fromEntries(
      Object.entries(MINT_SITES).map(([path, entry]) => [path, entry.classes.length])
    );
    expect(counted).toEqual(expected);
  });

  it('passes the bound decision through mintBoundOptions on every account site, never elsewhere', () => {
    const verdicts: string[] = [];
    for (const [path, entry] of Object.entries(MINT_SITES)) {
      const sites = (found[path]?.sites ?? []).filter((site) => site.name === 'createAccessToken');
      sites.forEach((site, index) => {
        for (const problem of optionProblems(site, entry.classes[index])) {
          verdicts.push(`${path} #${index + 1} (${entry.classes[index]}): ${problem}`);
        }
      });
    }
    expect(verdicts).toEqual([]);
  });

  it('passes a usable token family, not overwritten, on every own JWT signer call', () => {
    const problems: string[] = [];
    for (const [path, scan] of Object.entries(found)) {
      scan.sites.forEach((site, index) => {
        if (site.name === 'createAccessToken') return;
        for (const problem of optionProblems(site, null)) {
          problems.push(`${path} ${site.name} #${index + 1}: ${problem}`);
        }
      });
    }
    expect(problems).toEqual([]);
  });

  describe('fails closed (fixtures)', () => {
    it('sees an unbounded account mint, a bounded non-account mint and an alias', () => {
      const scan = scanSource(
        'x.ts',
        [
          'const a = await createAccessToken(c, k, kid, 60, jti, { tokenFamily: env });',
          'const b = await createAccessToken(c, k, kid, 60, jti, {',
          '  ...mintBoundOptions(d), tokenFamily: env });',
          'const sign = createAccessToken;',
          'await createRefreshToken(c, k, kid, 60, jti, 1);',
        ].join('\n')
      );
      expect(scan.sites.map((site) => optionMembers(site.options).spreads)).toEqual([
        [],
        ['mintBoundOptions'],
        [],
      ]);
      expect(scan.sites.map((site) => optionMembers(site.options).keys)).toEqual([
        ['tokenFamily'],
        ['tokenFamily'],
        [],
      ]);
      expect(scan.aliases).toHaveLength(1);
    });

    it.each([
      ['a renamed import', "import { createAccessToken as mint } from '@authrim/ar-lib-core';"],
      ['a renamed ID token import', "import { createIDToken as sign } from '../utils/jwt';"],
      [
        'another function imported under a tracked name',
        "import { x as createRefreshToken } from './y';",
      ],
      [
        'a namespace import call',
        "import * as lib from '@authrim/ar-lib-core';\nawait lib.createAccessToken(c, k, kid, 60, jti, { tokenFamily: env });",
      ],
      [
        'a default import call',
        "import core from '@authrim/ar-lib-core';\nawait core.createIDToken(c, k, kid, 60, 'RS256', { tokenFamily: env });",
      ],
      [
        'an element access',
        "import * as lib from '@authrim/ar-lib-core';\nawait lib['createAccessToken'](c, k, kid, 60, jti, {});",
      ],
      ['a named local re-export', "export { createAccessToken } from '@authrim/ar-lib-core';"],
      ['a renamed local re-export', "export { createRefreshToken as refresh } from './jwt';"],
      ['a local barrel', "export * from '../utils/jwt';"],
      ['a barrel of the package', "export * from '@authrim/ar-lib-core';"],
      ['a value', 'const f = createAccessToken;\nawait f(c, k, kid, 60, jti, {});'],
      ['a destructured value', "const { createIDToken: g } = await import('./jwt');"],
    ])('makes the file unclassified for %s', (_label, text) => {
      const scan = scanSource('x.ts', text);
      expect(scan.aliases.length).toBeGreaterThan(0);
      expect(scan.sites).toEqual([]);
    });

    const accessSite = (options: string): Site => {
      const scan = scanSource('x.ts', `await createAccessToken(c, k, kid, 60, jti, ${options});`);
      return scan.sites[0];
    };

    it.each([
      ['tokenFamily: undefined', '{ ...mintBoundOptions(d), tokenFamily: undefined }', 'account'],
      ['tokenFamily: null', '{ ...mintBoundOptions(d), tokenFamily: null }', 'account'],
      ['tokenFamily: void 0', '{ ...mintBoundOptions(d), tokenFamily: void 0 }', 'account'],
      ['no tokenFamily', '{ ...mintBoundOptions(d) }', 'account'],
      [
        'a spread after tokenFamily',
        '{ ...mintBoundOptions(d), tokenFamily: env, ...extra }',
        'account',
      ],
      [
        'a second tokenFamily',
        '{ tokenFamily: env, ...mintBoundOptions(d), tokenFamily: other }',
        'account',
      ],
      [
        'a literal non-account decision at an account site',
        "{ ...mintBoundOptions({ kind: 'none_non_account' }), tokenFamily: env }",
        'account',
      ],
      [
        'a cast literal non-account decision',
        "{ ...mintBoundOptions({ kind: 'none_non_account' } as MintBoundDecision), tokenFamily: env }",
        'account',
      ],
      [
        'grantBoundMs after mintBoundOptions',
        '{ ...mintBoundOptions(d), grantBoundMs: 1, tokenFamily: env }',
        'account',
      ],
      [
        'a spread after mintBoundOptions',
        '{ ...mintBoundOptions(d), ...other, tokenFamily: env }',
        'account',
      ],
      [
        'two mintBoundOptions spreads',
        '{ ...mintBoundOptions(a), ...mintBoundOptions(b), tokenFamily: env }',
        'account',
      ],
      ['no mintBoundOptions at an account site', '{ tokenFamily: env }', 'account'],
      [
        'mintBoundOptions at a non-account site',
        '{ ...mintBoundOptions(d), tokenFamily: env }',
        'non_account',
      ],
      [
        'grantBoundMs at a non-account site',
        '{ grantBoundMs: 1, tokenFamily: env }',
        'non_account',
      ],
      ['options that are not an object literal', 'options', 'account'],
    ] as const)('refuses %s', (_label, options, siteClass) => {
      expect(optionProblems(accessSite(options), siteClass)).not.toEqual([]);
    });

    it.each([
      [
        'the live account shape',
        '{ ...mintBoundOptions(decision), tokenFamily: c.env }',
        'account',
      ],
      [
        'an unknown spread before mintBoundOptions',
        '{ ...base, ...mintBoundOptions(d), tokenFamily: env }',
        'account',
      ],
      ['the live non-account shape', '{ tokenFamily: env }', 'non_account'],
    ] as const)('accepts %s', (_label, options, siteClass) => {
      expect(optionProblems(accessSite(options), siteClass)).toEqual([]);
    });

    it('allows a plain import by the same name and a direct call', () => {
      const scan = scanSource(
        'x.ts',
        [
          "import { createAccessToken, type AccessTokenOptions } from '@authrim/ar-lib-core';",
          'await createAccessToken(c, k, kid, 60, jti, { tokenFamily: env });',
        ].join('\n')
      );
      expect(scan.aliases).toEqual([]);
      expect(scan.sites).toHaveLength(1);
    });

    it('allows the package barrel only', () => {
      expect(
        scanSource('ar-lib-core/src/index.ts', "export * from './utils/jwt';").aliases
      ).toEqual([]);
      expect(
        scanSource('ar-lib-core/src/other.ts', "export * from './utils/jwt';").aliases
      ).toHaveLength(1);
    });
  });
});
