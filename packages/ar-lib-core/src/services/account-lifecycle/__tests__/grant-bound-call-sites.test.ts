import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Every session-creation and code-store call site in the shipped sources is classified (§4.7,
 * §4.9), so a new one fails here until it is.
 *
 * Sessions:
 *   derived      Tier 1: through createDerivedSession (exact mode, response verified).
 *   unchanged    Tier 2: `createSessionRpc(..., { kind: 'unchanged', path })`, registered as today.
 *   http         Tier 2 over HTTP `POST /session`: `bound: { kind: 'unchanged' }`, never derived.
 *   helper       createDerivedSession itself (passes its derived input through).
 * Code stores:
 *   supplied     Tier 1: the producer supplies its bound (session, proof, or the Flow's).
 *   tier2        Tier 2: the read-only decision through tier2CodeBound.
 *   non_account  admin user / admin agent codes: no bound, no epoch read.
 *   store        generic adapter: no bound; the store assigns the Tier-2 bound.
 */
type SessionClass = 'derived' | 'unchanged' | 'http' | 'helper';
type CodeClass = 'supplied' | 'tier2' | 'non_account' | 'store';

interface SessionEntry {
  /** `.createSessionRpc(` calls. */
  rpc?: number;
  /** `createDerivedSession(` calls. */
  derived?: number;
  /** HTTP `POST /session` calls to the SessionStore. */
  http?: number;
  classes: SessionClass[];
}

interface CodeEntry {
  /** `.storeCodeRpc(` calls. */
  rpc?: number;
  /** runtime-port `.store(` calls of an authorization code request. */
  port?: number;
  classes: CodeClass[];
}

const SESSION_SITES: Record<string, SessionEntry> = {
  'ar-auth/src/direct-auth.ts': { rpc: 1, derived: 1, classes: ['derived', 'unchanged'] },
  'ar-auth/src/session-management.ts': { derived: 1, classes: ['derived'] },
  'ar-auth/src/passkey.ts': { rpc: 2, classes: ['unchanged'] },
  'ar-auth/src/email-code.ts': { rpc: 1, classes: ['unchanged'] },
  'ar-auth/src/totp.ts': { rpc: 2, classes: ['unchanged'] },
  'ar-auth/src/directory-password-login.ts': { rpc: 2, classes: ['unchanged'] },
  'ar-auth/src/did-auth.ts': { rpc: 1, classes: ['unchanged'] },
  'ar-auth/src/guest-login.ts': { rpc: 1, classes: ['unchanged'] },
  'ar-bridge/src/handlers/callback.ts': { rpc: 1, classes: ['unchanged'] },
  'ar-bridge/src/handlers/handoff.ts': { rpc: 1, classes: ['unchanged'] },
  'ar-saml/src/sp/acs.ts': { http: 1, classes: ['http'] },
  'ar-management/src/admin.ts': { rpc: 1, classes: ['unchanged'] },
  'ar-lib-core/src/storage/adapters/cloudflare-adapter.ts': { rpc: 2, classes: ['unchanged'] },
  'ar-lib-core/src/services/account-lifecycle/derived-session.ts': {
    rpc: 1,
    classes: ['helper'],
  },
};

const CODE_SITES: Record<string, CodeEntry> = {
  'ar-auth/src/authorize.ts': { rpc: 1, classes: ['supplied'] },
  'ar-auth/src/direct-auth.ts': { rpc: 1, port: 1, classes: ['supplied', 'tier2'] },
  'ar-auth/src/flow-authentication.ts': { rpc: 1, port: 1, classes: ['supplied'] },
  // End-user identity credential: the session's bound only (no Tier-2 path for this purpose).
  'ar-auth/src/end-user-credential-authorize.ts': { rpc: 1, classes: ['supplied'] },
  'ar-bridge/src/utils/direct-auth-code.ts': { rpc: 1, port: 1, classes: ['tier2'] },
  'ar-auth/src/admin-agent-oauth.ts': { rpc: 1, classes: ['non_account'] },
  'ar-auth/src/admin-credential-authorize.ts': { rpc: 1, classes: ['non_account'] },
  'ar-lib-core/src/storage/adapters/cloudflare-adapter.ts': { rpc: 1, classes: ['store'] },
};

const PACKAGES_ROOT = resolve(__dirname, '../../../../..');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.svelte-kit', '.wrangler']);
const SKIP_FILES = /(__tests__|__mocks__|__golden__|\.test\.|\.spec\.|\.stories\.|\.d\.ts$)/;
const SOURCE = /\.(ts|mts|js|mjs)$/;
/** A file that names none of these cannot hold a tracked call (a superset filter only). */
const CANDIDATE = /createSessionRpc|createDerivedSession|storeCodeRpc|\bstore\b|\bfetch\b/;

/**
 * `.store(` receivers that are not authorization-code ports (Iceberg table writers), by file.
 * Any other `.store(` call counts as a code-port call, so an unknown receiver fails closed.
 */
const UNRELATED_STORE_RECEIVERS: { file: RegExp; receivers: string[] }[] = [
  { file: /^ar-lib-core\/src\/services\/log-iceberg-[a-z-]+\.ts$/, receivers: ['ports'] },
  {
    file: /^ar-management\/src\/tenant-backup-iceberg-log-snapshot-port\.ts$/,
    receivers: ['input'],
  },
];

/**
 * `.fetch` calls to a store stub whose URL is not decided by literals, classified by hand: each
 * reaches a store other than the SessionStore / AuthorizationCodeStore.
 */
const UNDECIDED_FETCH_SITES: Record<string, number> = {
  // pollStore: the device code / CIBA request store's `/poll` (path typed as the literal '/poll').
  'ar-token/src/token.ts': 1,
};

/** The SessionStore / AuthorizationCodeStore HTTP creation routes (`POST /session`, `/code`). */
const HTTP_CREATE_PATH = /^(?:[a-z][a-z0-9+.-]*:\/\/[^/]+)?\/(?:session|code)$/i;

interface Found {
  rpc: number;
  derived: number;
  http: number;
  codeRpc: number;
  codePort: number;
  /**
   * Tracked methods taken as values (destructured, read without a call, `.bind`), an aliased or
   * non-call reference to createDerivedSession, or an HTTP store call whose URL is not decided by
   * literals: the counts above cannot see through these, so each is unclassified (fail closed).
   */
  alias: number;
  /** `.fetch` to a store stub whose URL literals do not decide the route. */
  httpUndecided: number;
}

interface Detected {
  found: Found;
  /** Argument texts of each `createSessionRpc` call. */
  sessionRpcArgs: ts.NodeArray<ts.Expression>[];
  /** Argument texts of each `createDerivedSession` call. */
  derivedArgs: ts.NodeArray<ts.Expression>[];
  /** The source text of each alias site, for the failure message. */
  aliases: string[];
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/** The called member: `a.name(`, `a?.name(`, `a['name'](`, `name(`, and `a.name.call(`/`.apply(`. */
function callee(
  call: ts.CallExpression
): { name: string; receiver: ts.Expression | null; args: ts.NodeArray<ts.Expression> } | null {
  const member = (
    expression: ts.Expression
  ): { name: string; receiver: ts.Expression | null } | null => {
    const target = unwrap(expression);
    if (ts.isPropertyAccessExpression(target)) {
      return { name: target.name.text, receiver: target.expression };
    }
    if (ts.isElementAccessExpression(target) && ts.isStringLiteralLike(target.argumentExpression)) {
      return { name: target.argumentExpression.text, receiver: target.expression };
    }
    if (ts.isIdentifier(target)) return { name: target.text, receiver: null };
    return null;
  };
  const direct = member(call.expression);
  if (!direct) return null;
  if ((direct.name === 'call' || direct.name === 'apply') && direct.receiver) {
    const inner = member(direct.receiver);
    if (inner) {
      // `.call(thisArg, ...args)`: the tracked arguments follow the receiver.
      const rest = ts.factory.createNodeArray(call.arguments.slice(1));
      return { ...inner, args: rest };
    }
  }
  return { ...direct, args: call.arguments };
}

/** A literal URL's text (template placeholders kept as `${}`); null when not a literal. */
function literalUrl(node: ts.Expression | undefined): string | null {
  if (!node) return null;
  const target = unwrap(node);
  if (ts.isStringLiteralLike(target)) return target.text;
  if (ts.isTemplateExpression(target)) {
    return target.head.text + target.templateSpans.map((s) => '${}' + s.literal.text).join('');
  }
  return null;
}

/** Whether a fetch init may POST: a literal non-POST method or no method does not. */
function mayPost(init: ts.Expression | undefined): boolean {
  if (!init) return false;
  const target = unwrap(init);
  if (!ts.isObjectLiteralExpression(target)) return true;
  for (const property of target.properties) {
    if (ts.isSpreadAssignment(property)) return true;
    if (!property.name || property.name.getText() !== 'method') continue;
    if (!ts.isPropertyAssignment(property)) return true;
    const value = unwrap(property.initializer);
    return !ts.isStringLiteralLike(value) || value.text.toUpperCase() === 'POST';
  }
  return false;
}

function isUnrelatedStore(path: string, receiver: ts.Expression | null): boolean {
  if (!receiver) return false;
  const text = unwrap(receiver).getText();
  return UNRELATED_STORE_RECEIVERS.some(
    (entry) => entry.file.test(path) && entry.receivers.includes(text)
  );
}

const TRACKED_METHODS = new Set(['createSessionRpc', 'storeCodeRpc', 'store']);
/**
 * `.store` is also a common data field (`dataset.store`), so a `store` taken as a value counts
 * only where an authorization-code port can be in reach: the file names the runtime ports or the
 * code request, or the receiver's own text names a code / port / auth object.
 */
const CODE_PORT_REFERENCE =
  /\b(?:AUTH_RUNTIME_PORTS|authorizationCodes|AuthRuntimePorts|AuthorizationCodeStore|StoreCodeRequest)\b/;
/** A receiver word that names a code / port / auth object (`codes`, `codePort`, `runtimePorts`). */
function namesCodePort(receiver: string): boolean {
  return receiver
    .split(/[^A-Za-z0-9_$]+/)
    .some(
      (word) => /^(?:codes?|ports?|auth)/i.test(word) || /[a-z0-9](?:Codes?|Ports?|Auth)/.test(word)
    );
}
/** A `.fetch` receiver that may be a store stub. */
const STUB_RECEIVER = /store|stub|session|code/i;
const DERIVED_HELPER = 'createDerivedSession';
/** A file that reaches a SessionStore / AuthorizationCodeStore binding or stub. */
const STORE_REFERENCE =
  /\b(?:SESSION_STORE|AUTH_CODE_STORE|getSessionStore\w*|getAuthCodeStore\w*|SessionStore|AuthorizationCodeStore|sessionStore\w*|authCodeStore\w*|codeStore\w*)\b/;

const WRAPPERS = (node: ts.Node): boolean =>
  ts.isParenthesizedExpression(node) ||
  ts.isNonNullExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isTypeAssertionExpression(node);

/** Whether `node` (a callee expression) is called: `x(`, `x?.(`, `x.call(`, `x.apply(`. */
function isCalled(node: ts.Expression): boolean {
  let current: ts.Node = node;
  while (current.parent && WRAPPERS(current.parent)) current = current.parent;
  const parent = current.parent;
  if (parent && ts.isCallExpression(parent) && parent.expression === current) return true;
  if (
    parent &&
    ts.isPropertyAccessExpression(parent) &&
    parent.expression === current &&
    (parent.name.text === 'call' || parent.name.text === 'apply')
  ) {
    return isCalled(parent);
  }
  return false;
}

function inTypePosition(node: ts.Node): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isTypeNode(current)) return true;
    if (ts.isStatement(current) || ts.isSourceFile(current)) return false;
  }
  return false;
}

function propertyNameText(name: ts.PropertyName | ts.BindingName | undefined): string | null {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
  return null;
}

/** Whether a fetch URL is decided by literals: its scheme, host and whole path are fixed. */
function urlDecided(node: ts.Expression | undefined): { decided: boolean; creates: boolean } {
  const literal = literalUrl(node);
  if (literal === null) return { decided: false, creates: false };
  if (!literal.includes('${}')) return { decided: true, creates: HTTP_CREATE_PATH.test(literal) };
  // A template ending in `/session` or `/code` may create, whatever precedes it.
  if (/\/(?:session|code)$/i.test(literal)) return { decided: true, creates: true };
  // A literal origin and first path segment: a sub-route of a store (`/session/${id}`).
  return {
    decided: /^[a-z][a-z0-9+.-]*:\/\/[^/$]+\/[^/$]+\//i.test(literal),
    creates: false,
  };
}

/** Every tracked call in one source, from its syntax tree (names, not formatting). */
function detectCallSites(path: string, text: string): Detected {
  const found: Found = {
    rpc: 0,
    derived: 0,
    http: 0,
    codeRpc: 0,
    codePort: 0,
    alias: 0,
    httpUndecided: 0,
  };
  const detected: Detected = { found, sessionRpcArgs: [], derivedArgs: [], aliases: [] };
  if (!CANDIDATE.test(text)) return detected;
  const source = ts.createSourceFile(
    path,
    text,
    ts.ScriptTarget.Latest,
    true,
    /\.(m?js)$/.test(path) ? ts.ScriptKind.JS : ts.ScriptKind.TS
  );
  // An undecided `.fetch` counts only in a file that reaches a session / code store.
  const referencesStore = STORE_REFERENCE.test(text);
  const mayBeStoreStub = (receiver: string): boolean =>
    referencesStore && STUB_RECEIVER.test(receiver);
  const alias = (node: ts.Node): void => {
    found.alias++;
    detected.aliases.push(node.getText(source).slice(0, 120));
  };
  const codePortInReach = CODE_PORT_REFERENCE.test(text);
  const trackedValue = (name: string, receiver: ts.Node | undefined | null): boolean => {
    if (name === DERIVED_HELPER) return true;
    if (!TRACKED_METHODS.has(name)) return false;
    if (name !== 'store') return true;
    if (receiver && ts.isExpression(receiver) && isUnrelatedStore(path, receiver)) return false;
    return codePortInReach || (!!receiver && namesCodePort(receiver.getText(source)));
  };
  /** The object a destructuring pattern reads (`const { x } = <this>`), if any. */
  const destructured = (element: ts.BindingElement): ts.Node | undefined => {
    const holder = element.parent.parent;
    return ts.isVariableDeclaration(holder) || ts.isParameter(holder) || ts.isBindingElement(holder)
      ? holder.initializer
      : undefined;
  };
  /** A tracked method or the derived helper used other than as a callee or its declaration. */
  const trackAlias = (node: ts.Node): void => {
    if (inTypePosition(node)) return;
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const name = ts.isPropertyAccessExpression(node)
        ? node.name.text
        : ts.isStringLiteralLike(node.argumentExpression)
          ? node.argumentExpression.text
          : null;
      if (name !== null && trackedValue(name, node.expression) && !isCalled(node)) alias(node);
      return;
    }
    if (ts.isBindingElement(node)) {
      const name = propertyNameText(node.propertyName) ?? propertyNameText(node.name);
      if (name !== null && trackedValue(name, destructured(node))) alias(node);
      return;
    }
    if (
      (ts.isShorthandPropertyAssignment(node) || ts.isPropertyAssignment(node)) &&
      ts.isObjectLiteralExpression(node.parent) &&
      ts.isBinaryExpression(node.parent.parent) &&
      node.parent.parent.left === node.parent &&
      node.parent.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      // `({ store } = port)`: destructuring assignment.
      const name = propertyNameText(node.name);
      if (name !== null && trackedValue(name, node.parent.parent.right)) alias(node);
      return;
    }
    if (ts.isShorthandPropertyAssignment(node) && node.name.text === DERIVED_HELPER) {
      alias(node);
      return;
    }
    if (ts.isIdentifier(node) && node.text === DERIVED_HELPER) {
      const parent = node.parent;
      if (ts.isPropertyAccessExpression(parent) && parent.name === node) return;
      if (ts.isShorthandPropertyAssignment(parent) || ts.isBindingElement(parent)) return;
      if (ts.isFunctionDeclaration(parent) && parent.name === node) return;
      if (ts.isPropertyAssignment(parent) && parent.name === node) return;
      if ((ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) && !parent.propertyName) {
        return;
      }
      if (isCalled(node)) return;
      alias(node);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const call = callee(node);
      if (call) {
        switch (call.name) {
          case 'createSessionRpc':
            found.rpc++;
            detected.sessionRpcArgs.push(call.args);
            break;
          case 'createDerivedSession':
            found.derived++;
            detected.derivedArgs.push(call.args);
            break;
          case 'storeCodeRpc':
            found.codeRpc++;
            break;
          case 'store':
            if (call.receiver && !isUnrelatedStore(path, call.receiver)) found.codePort++;
            break;
          case 'fetch': {
            let url = call.args[0] ? unwrap(call.args[0]) : undefined;
            let init = call.args[1];
            if (url && ts.isNewExpression(url) && unwrap(url.expression).getText() === 'Request') {
              init = url.arguments?.[1];
              url = url.arguments?.[0];
            }
            const decision = urlDecided(url);
            if (decision.decided) {
              if (decision.creates && mayPost(init)) found.http++;
            } else if (
              call.receiver &&
              mayBeStoreStub(call.receiver.getText(source)) &&
              // A Request (or anything else) without an init carries its own method.
              (init ? mayPost(init) : true)
            ) {
              found.httpUndecided++;
            }
            break;
          }
        }
      }
    }
    trackAlias(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return detected;
}

function scan(): Record<string, { text: string; detected: Detected }> {
  const result: Record<string, { text: string; detected: Detected }> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && entry.name !== 'test' && entry.name !== 'tests') {
          walk(path);
        }
      } else if (SOURCE.test(entry.name) && !SKIP_FILES.test(path)) {
        const text = readFileSync(path, 'utf8');
        const relativePath = relative(PACKAGES_ROOT, path);
        const detected = detectCallSites(relativePath, text);
        if (Object.values(detected.found).some((count) => count > 0)) {
          result[relativePath] = { text, detected };
        }
      }
    }
  };
  for (const pkg of readdirSync(PACKAGES_ROOT)) {
    // The AWS runtime implements the store contract; its sites belong to stage C.
    if (pkg === 'ar-runtime-aws') continue;
    const src = join(PACKAGES_ROOT, pkg, 'src');
    try {
      if (statSync(src).isDirectory()) walk(src);
    } catch {
      // A package without src has no call sites.
    }
  }
  return result;
}

/** Paths whose detected counts differ from the inventory (new files included). */
function unclassifiedSites(found: Record<string, Found>): string[] {
  const out = new Set<string>();
  const paths = new Set([
    ...Object.keys(found),
    ...Object.keys(SESSION_SITES),
    ...Object.keys(CODE_SITES),
    ...Object.keys(UNDECIDED_FETCH_SITES),
  ]);
  for (const path of paths) {
    const f = found[path] ?? {
      rpc: 0,
      derived: 0,
      http: 0,
      codeRpc: 0,
      codePort: 0,
      alias: 0,
      httpUndecided: 0,
    };
    const s = SESSION_SITES[path];
    const c = CODE_SITES[path];
    if (
      f.rpc !== (s?.rpc ?? 0) ||
      f.derived !== (s?.derived ?? 0) ||
      f.http !== (s?.http ?? 0) ||
      f.codeRpc !== (c?.rpc ?? 0) ||
      f.codePort !== (c?.port ?? 0) ||
      f.alias > 0 ||
      f.httpUndecided !== (UNDECIDED_FETCH_SITES[path] ?? 0)
    ) {
      out.add(path);
    }
  }
  return [...out].sort();
}

/** A `{ kind: 'unchanged', path: '<diagnostic path>' }` object literal. */
function isUnchangedBound(node: ts.Expression | undefined): boolean {
  if (!node) return false;
  const target = unwrap(node);
  if (!ts.isObjectLiteralExpression(target) || target.properties.length !== 2) return false;
  const values = new Map<string, ts.Expression>();
  for (const property of target.properties) {
    if (!ts.isPropertyAssignment(property)) return false;
    values.set(property.name.getText(), unwrap(property.initializer));
  }
  const kind = values.get('kind');
  const path = values.get('path');
  return (
    !!kind &&
    ts.isStringLiteral(kind) &&
    kind.text === 'unchanged' &&
    !!path &&
    ts.isStringLiteral(path) &&
    /^[a-z0-9][a-z0-9._:/-]*$/.test(path.text)
  );
}

describe('grant-bound call sites (session creation and code stores)', () => {
  const sites = scan();

  it('classifies every session-creation call site with its exact count', () => {
    const found = Object.fromEntries(
      Object.entries(sites)
        .filter(
          ([, site]) =>
            site.detected.found.rpc + site.detected.found.derived + site.detected.found.http > 0
        )
        .map(([path, site]) => [
          path,
          {
            rpc: site.detected.found.rpc,
            derived: site.detected.found.derived,
            http: site.detected.found.http,
          },
        ])
    );
    const expected = Object.fromEntries(
      Object.entries(SESSION_SITES).map(([path, entry]) => [
        path,
        { rpc: entry.rpc ?? 0, derived: entry.derived ?? 0, http: entry.http ?? 0 },
      ])
    );
    expect(found).toEqual(expected);
  });

  it('passes a bound input on every session creation: unchanged on Tier 2, never derived over HTTP', () => {
    for (const [path, entry] of Object.entries(SESSION_SITES)) {
      const text = sites[path]?.text ?? '';
      for (const args of sites[path]?.detected.sessionRpcArgs ?? []) {
        const last = args[args.length - 1];
        if (entry.classes.includes('helper')) {
          expect(args.length, path).toBe(6);
          expect(last && ts.isIdentifier(last) ? last.text : null, path).toBe('bound');
        } else {
          expect(args.length, path).toBe(6);
          expect(isUnchangedBound(last), path).toBe(true);
        }
      }
      if (entry.classes.includes('http')) {
        expect(text, path).toMatch(/bound:\s*\{\s*kind:\s*'unchanged',\s*path:\s*'[^']+'\s*\}/);
        expect(text, path).not.toMatch(/kind:\s*'derived'/);
      }
      for (const args of sites[path]?.detected.derivedArgs ?? []) {
        const argsText = args.map((arg) => arg.getText()).join(', ');
        expect(argsText, path).toMatch(/source:\s*'(artifact|session)'/);
        expect(argsText, path).toMatch(/boundAtMs:/);
      }
    }
  });

  it('classifies every code-store call site with its exact count', () => {
    const found = Object.fromEntries(
      Object.entries(sites)
        .filter(([, site]) => site.detected.found.codeRpc + site.detected.found.codePort > 0)
        .map(([path, site]) => [
          path,
          { rpc: site.detected.found.codeRpc, port: site.detected.found.codePort },
        ])
    );
    const expected = Object.fromEntries(
      Object.entries(CODE_SITES).map(([path, entry]) => [
        path,
        { rpc: entry.rpc ?? 0, port: entry.port ?? 0 },
      ])
    );
    expect(found).toEqual(expected);
  });

  it('supplies the bound each code-store class requires', () => {
    for (const [path, entry] of Object.entries(CODE_SITES)) {
      const text = sites[path]?.text ?? '';
      if (entry.classes.includes('supplied')) {
        expect(text, path).toMatch(/\{\s*kind:\s*'bound',\s*ms:/);
      }
      if (entry.classes.includes('tier2')) {
        expect(text, path).toMatch(/tier2CodeBound\(/);
      }
      if (entry.classes.includes('non_account') || entry.classes.includes('store')) {
        expect(text, path).not.toMatch(/\bbound:\s*\{/);
        expect(text, path).not.toMatch(/tier2CodeBound\(/);
      }
    }
  });

  it('detects every call site of the live tree as classified', () => {
    const found = Object.fromEntries(
      Object.entries(sites).map(([path, site]) => [path, site.detected.found])
    );
    expect(unclassifiedSites(found)).toEqual([]);
  });

  describe('fails closed on call sites the inventory does not list (fixtures)', () => {
    const live = (): Record<string, Found> =>
      Object.fromEntries(Object.entries(sites).map(([path, site]) => [path, site.detected.found]));
    /** The inventory verdict after adding one in-memory source (or appending to a live one). */
    const verdict = (path: string, source: string): string[] => {
      const base = sites[path]?.text ?? '';
      const found = live();
      found[path] = detectCallSites(path, `${base}\n${source}`).found;
      return unclassifiedSites(found);
    };
    const NEW_FILE = 'ar-auth/src/new-producer.ts';
    const LIVE_FILE = 'ar-auth/src/direct-auth.ts';

    it.each([
      ['a code port under another receiver name', 'await authorizationCodes.store(request);'],
      ['a code port with another argument name', 'await codeStore.store(storeInput);'],
      [
        'direct runtime-port access',
        'await env.AUTH_RUNTIME_PORTS.authorizationCodes.store(request);',
      ],
      [
        'optional chaining on the port',
        'await env.AUTH_RUNTIME_PORTS?.authorizationCodes?.store(req);',
      ],
      ['an optional call', 'await ports.authorizationCodes.store?.(req);'],
      ['element access', "await codeAuthority['store'](req);"],
      ['whitespace before the code port call', 'await codes.store (pending);'],
      ['a newline before the code port call', 'await codes\n  .store\n  (pending);'],
      ['a code RPC with a newline before the call', 'await stub.storeCodeRpc\n(req, bound);'],
      [
        'a session RPC with whitespace before the call',
        "await stub.createSessionRpc (id, user, 60, data, tenant, { kind: 'unchanged', path: 'x' });",
      ],
      [
        'a session RPC with a newline before the call',
        "await stub\n  .createSessionRpc\n  (id, user, 60, data, tenant, { kind: 'unchanged', path: 'x' });",
      ],
      [
        'a session RPC through optional chaining',
        'await sessionStore?.createSessionRpc(id, u, 1, d, t);',
      ],
      ['a session RPC through .call', 'await stub.createSessionRpc.call(stub, id, u, 1, d, t);'],
      [
        'a derived session',
        "await createDerivedSession(store, { boundAtMs: 1, source: 'artifact' });",
      ],
      [
        'an HTTP session creation',
        "await stub.fetch('https://session-store/session', { method: 'POST', body });",
      ],
      [
        'an HTTP session creation through a Request',
        "await stub.fetch(new Request(`https://session-store/session`, { method: 'POST' }));",
      ],
      ['an HTTP code store', "await stub.fetch('https://code-store/code', { method: 'POST' });"],
      [
        'an HTTP creation with a computed method',
        "await stub.fetch('https://s/session', { method });",
      ],
      // Aliasing (fail closed: a tracked method taken as a value, or a renamed helper).
      [
        'a destructured code port method',
        'const { store } = env.AUTH_RUNTIME_PORTS.authorizationCodes;\nawait store(req);',
      ],
      ['a code port method read into a variable', 'const s = codes.store;\nawait s(req);'],
      ['a bound code port method', 'const s = codes.store.bind(codes);\nawait s(req);'],
      [
        'a renamed destructured code port method',
        'const { store: put } = codePort;\nawait put(req);',
      ],
      [
        'a destructuring assignment of the code port',
        '({ store } = authorizationCodes);\nawait store(req);',
      ],
      [
        'a destructured session RPC',
        'const { createSessionRpc } = stub;\nawait createSessionRpc(a, b, c, d, e);',
      ],
      [
        'a session RPC read into a variable',
        'const create = stub.createSessionRpc;\nawait create(a);',
      ],
      ['a code RPC passed as a value', 'await run(stub.storeCodeRpc.bind(stub), req);'],
      [
        'an aliased import of the derived helper',
        "import { createDerivedSession as derive } from '@authrim/ar-lib-core';\nawait derive(store, input);",
      ],
      [
        'a namespace read of the derived helper',
        "import * as lib from '@authrim/ar-lib-core';\nconst derive = lib.createDerivedSession;\nawait derive(store, input);",
      ],
      [
        'a re-assigned derived helper',
        'const derive = createDerivedSession;\nawait derive(store, input);',
      ],
      ['the derived helper passed as a value', 'await run(createDerivedSession, store, input);'],
      ['the derived helper in an object', 'const helpers = { createDerivedSession };'],
      [
        'an HTTP session creation through a URL variable',
        "const url = 'https://session-store/session';\nawait sessionStore.fetch(url, { method: 'POST' });",
      ],
      [
        'an HTTP creation through a computed template URL',
        "const { stub } = getSessionStoreBySessionId(env, id);\nawait stub.fetch(`https://session-store${route}`, { method: 'POST', body });",
      ],
      [
        'an HTTP creation through a Request variable',
        "const request = new Request('https://s/session', { method: 'POST' });\nawait env.AUTH_CODE_STORE.get(id).fetch(request);",
      ],
      [
        'an HTTP creation through a template origin variable',
        "await env.SESSION_STORE.get(id).fetch(`${origin}/x`, { method: 'POST' });",
      ],
    ])('%s, in a brand-new file and in a listed file', (_name, source) => {
      expect(verdict(NEW_FILE, source)).toEqual([NEW_FILE]);
      expect(verdict(LIVE_FILE, source)).toEqual([LIVE_FILE]);
    });

    it.each([
      [
        'an unrelated Iceberg table writer where listed',
        'ar-lib-core/src/services/log-iceberg-read.ts',
        'await ports.store(table);',
      ],
      [
        'a non-creating session read',
        'ar-saml/src/idp/sso.ts',
        "await stub.fetch(`https://session-store/session/${id}`, { method: 'GET' });",
      ],
      [
        'a declaration, not a call',
        NEW_FILE,
        'interface P { store(request: unknown): Promise<void>; createSessionRpc(): void }',
      ],
      [
        'a data field named store',
        NEW_FILE,
        'const kind = dataset.store;\nconst { store } = options;',
      ],
      [
        'an app fetch with a Request variable',
        NEW_FILE,
        'export default { fetch: (request: Request) => app.fetch(request, env) }; // SessionStore',
      ],
    ])('does not count %s', (_name, path, source) => {
      expect(verdict(path, source)).toEqual([]);
    });

    it('counts an allow-listed receiver name outside its file', () => {
      expect(verdict(NEW_FILE, 'await ports.store(table);')).toEqual([NEW_FILE]);
    });
  });
});
