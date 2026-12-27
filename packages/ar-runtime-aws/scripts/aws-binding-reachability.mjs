#!/usr/bin/env node
/**
 * Which Cloudflare-only bindings can the AWS sign-in mounts reach?
 *
 * Starting from the AWS mount entries, follows every runtime import (relative files and
 * `@authrim/*` workspace packages, resolved to their sources; `import type` / `export type` are not
 * followed; a module mounted for a few of its routes only is followed as NARROWED says) and lists each `env.<NAME>` / `env?.<NAME>` / `c.env.<NAME>` reference to a binding the
 * Cloudflare Env declares as a Durable Object namespace, KV namespace, queue or service binding.
 *
 * A reference is accounted for when:
 *  - the AWS tenant Env provides that name itself (an adapter or a named refusal), or
 *  - the binding has a port that replaces it on AWS and the referencing file reads that port too
 *    (the port is checked first on the same code path), or
 *  - the file and binding are in the allow-list below, each with its reason.
 *
 * Anything else is reported, and `--check` exits 1. This is a static reading: it finds a reference
 * that could run, not proof that it runs. A finding is a question to answer, not a bug by itself.
 */
import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(HERE, '../../..');
const PACKAGES = join(REPO, 'packages');

/** The AWS mount entries whose reachable sources are read. */
export const ENTRIES = Object.freeze([
  'packages/ar-auth/src/aws-oidc-end-user.ts',
  'packages/ar-token/src/aws-token.ts',
  'packages/ar-userinfo/src/aws-userinfo.ts',
  'packages/ar-management/src/aws-token-management.ts',
  'packages/ar-management/src/aws-account-self-service.ts',
  'packages/ar-bridge/src/aws-external-idp.ts',
]);

/**
 * Modules a mount reaches for a few of their routes only: of their relative imports only `follow`
 * is followed (their `@authrim/*` package imports always are), each with why. The module's own
 * references are still read. The script's test checks that each such module is reached only
 * through the mount named, and that the routes it serves there are registered from the modules
 * followed.
 */
export const NARROWED = Object.freeze({
  'packages/ar-management/src/index.ts': {
    mount: 'packages/ar-management/src/aws-token-management.ts',
    routes: ['/revoke', '/revoke/batch', '/introspect'],
    follow: ['./revoke', './introspect', './admin-body-limit'],
    reason:
      'aws-token-management.ts hands only POST and OPTIONS of /revoke, /revoke/batch and /introspect to the Management app; their handlers and body-limit middleware come from revoke.ts, introspect.ts and admin-body-limit.ts, and the remaining middleware those paths pass through is defined in index.ts itself or comes from @authrim/ar-lib-core',
  },
});

const ENV_FILE = 'packages/ar-lib-core/src/types/env.ts';
const AWS_ENV_FILE = 'packages/ar-runtime-aws/src/tenant/fresh-tenant-env.ts';
const BINDING_TYPES = ['DurableObjectNamespace', 'KVNamespace', 'Queue', 'Fetcher', 'Service'];

/**
 * The port that replaces a binding on AWS. A file that references the binding is covered when it
 * also reads the port (the runtime takes the port when present and never reaches the binding).
 */
export const PORT_FOR_BINDING = Object.freeze({
  SESSION_STORE: 'AUTH_RUNTIME_PORTS',
  CHALLENGE_STORE: 'AUTH_RUNTIME_PORTS',
  AUTH_CODE_STORE: 'AUTH_RUNTIME_PORTS',
  SESSION_CLIENT_STORE: 'AUTH_RUNTIME_PORTS',
  SESSION_REVOCATION_STORE: 'AUTH_RUNTIME_PORTS',
  TOKEN_REVOCATION_STORE: 'AUTH_RUNTIME_PORTS',
  REFRESH_TOKEN_ROTATOR: 'AUTH_RUNTIME_PORTS',
  PAR_REQUEST_STORE: 'AUTH_RUNTIME_PORTS',
  DPOP_JTI_STORE: 'AUTH_RUNTIME_PORTS',
  RATE_LIMITER: 'AUTH_RUNTIME_PORTS',
  KEY_MANAGER: 'KEY_RUNTIME_PORTS',
  AUDIT_QUEUE: 'AUDIT_RUNTIME_PORTS',
  EVENT_QUEUE: 'EVENT_RUNTIME_PORTS',
  PLUGIN_RUNNER: 'NOTIFICATION_DELIVERY_PORT',
});

/**
 * References known not to run on AWS, by file (repo-relative) and binding, each with why. Keep
 * each reason to the code's own guard; add nothing here without reading the path.
 */
export const ALLOWED = Object.freeze({
  'packages/ar-auth/src/admin-agent-oauth.ts': {
    AUTH_CODE_STORE:
      'admin agent OAuth; its routes are not in the AWS end-user allow-set (aws-oidc-end-user.ts)',
    PAR_REQUEST_STORE:
      'admin agent OAuth; its routes are not in the AWS end-user allow-set (aws-oidc-end-user.ts)',
  },
  'packages/ar-auth/src/admin-credential-authorize.ts': {
    AUTH_CODE_STORE:
      'admin wallet credential; its routes are not in the AWS end-user allow-set (aws-oidc-end-user.ts)',
    PAR_REQUEST_STORE:
      'admin wallet credential; its routes are not in the AWS end-user allow-set (aws-oidc-end-user.ts)',
  },
  'packages/ar-auth/src/authorize-rbac-claims.ts': {
    REBAC_CACHE:
      'an optional cache argument: absent, the claims are computed from the database each time',
  },
  'packages/ar-auth/src/direct-auth.ts': {
    REBAC_CACHE:
      'an optional cache argument: absent, the claims are computed from the database each time',
  },
  'packages/ar-auth/src/directory-password-login.ts': {
    DIRECTORY_CONNECTOR_RELAY:
      'directory password sign-in; its routes are not in the AWS end-user allow-set (aws-oidc-end-user.ts), and the relay is checked for presence first',
    RATE_LIMITER:
      'directory password sign-in; its routes are not in the AWS end-user allow-set (aws-oidc-end-user.ts)',
  },
  'packages/ar-auth/src/directory-relay-route.ts': {
    DIRECTORY_CONNECTOR_RELAY:
      'the directory relay route; its routes are not in the AWS end-user allow-set (aws-oidc-end-user.ts)',
  },
  'packages/ar-auth/src/end-user-credential-authorize.ts': {
    AUTH_CODE_STORE:
      'only for a wallet identity credential request, which arrives by PAR; the AWS surface does not mount PAR (refuseUnmounted)',
    PAR_REQUEST_STORE:
      'only for a wallet identity credential request, which arrives by PAR; the AWS surface does not mount PAR (refuseUnmounted)',
  },
  'packages/ar-auth/src/lite-mode.ts': {
    LITE_POLICY_STORE:
      'lite mode routes; its routes are not in the AWS end-user allow-set (aws-oidc-end-user.ts), and absent means 404',
  },
  'packages/ar-auth/src/lite-txn-entrypoint.ts': {
    LITE_TXN_STORE: 'a Workers entrypoint class; the AWS runtime never instantiates it',
  },
  'packages/ar-auth/src/login-runtime-flow.ts': {
    EXTERNAL_IDP:
      'an in-process listing where a relay is configured; checked for presence first: absent lists no external providers',
  },
  'packages/ar-auth/src/logout.ts': {
    KEY_MANAGER:
      'only in backChannelLogoutHandler (/logout/backchannel); its routes are not in the AWS end-user allow-set (aws-oidc-end-user.ts)',
  },
  'packages/ar-auth/src/par.ts': {
    PAR_REQUEST_STORE:
      'the PAR endpoint; its routes are not in the AWS end-user allow-set (aws-oidc-end-user.ts)',
  },
  'packages/ar-auth/src/totp.ts': {
    RATE_LIMITER:
      'TOTP sign-in; its routes are not in the AWS end-user allow-set (aws-oidc-end-user.ts)',
    REBAC_CACHE:
      'TOTP sign-in; its routes are not in the AWS end-user allow-set (aws-oidc-end-user.ts)',
  },
  'packages/ar-bridge/src/services/identity-stitching.ts': {
    REBAC_CACHE: 'an optional cache argument to clear: absent, there is no cached decision',
  },
  'packages/ar-bridge/src/services/signup-invitation.ts': {
    REBAC_CACHE: 'an optional cache argument to clear: absent, there is no cached decision',
  },
  'packages/ar-management/src/account-directory-service.ts': {
    TENANT_RUNTIME_REGISTRY:
      'requireLookupRegistry returns early when ACCOUNT_STORES is present (`if (env.ACCOUNT_STORES) return;`), and aws-account-self-service.ts refuses without ACCOUNT_STORES',
  },
  'packages/ar-management/src/authentication-methods.ts': {
    EXTERNAL_IDP:
      'an in-process listing where a relay is configured; checked for presence first: absent lists no external providers',
  },
  'packages/ar-management/src/index.ts': {
    VERSION_MANAGER:
      'only in the /api/internal/version-manager routes; aws-token-management.ts hands the Management app /revoke, /revoke/batch and /introspect only',
  },
  'packages/ar-management/src/lookup-bucket-write-route.ts': {
    TENANT_RUNTIME_REGISTRY:
      'lookupWriteRouteFromEnv and accountStoreResolverFromEnv take ACCOUNT_STORES first, so createLookupBucketWriteResolver is never called on AWS',
  },
  'packages/ar-management/src/lookup-hmac-reindex.ts': {
    TENANT_RUNTIME_REGISTRY:
      'a scheduled HMAC rotation processor imported by directory-scheduled.ts for Cloudflare scheduled sweeps; never invoked on HTTP request paths',
  },
  'packages/ar-management/src/lookup-hmac-runtime.ts': {
    TENANT_RUNTIME_REGISTRY:
      'loadLookupHmacRuntimeKeys returns early via LOOKUP_HMAC_KEYS when present (`if (env.LOOKUP_HMAC_KEYS)`), and aws-account-self-service.ts refuses without LOOKUP_HMAC_KEYS',
  },
  'packages/ar-lib-plugin/src/infra/policy/builtin/index.ts': {
    REBAC_CACHE:
      'an optional cache (`env.REBAC_CACHE ?? null`): absent skips KV caching and evaluates directly against the database',
  },
  'packages/ar-lib-core/src/entrypoints/RuntimeSmokeEntrypoint.ts': {
    TENANT_RUNTIME_REGISTRY: 'a Workers entrypoint class; the AWS runtime never instantiates it',
  },
  'packages/ar-lib-core/src/middleware/admin-auth.ts': {
    KEY_MANAGER:
      'admin authentication; checked for presence first, and no admin route is mounted here',
  },
  'packages/ar-lib-core/src/middleware/initial-access-token.ts': {
    INITIAL_ACCESS_TOKENS:
      'dynamic client registration middleware; its routes are not in the AWS end-user allow-set (aws-oidc-end-user.ts)',
    RATE_LIMITER:
      'dynamic client registration middleware; its routes are not in the AWS end-user allow-set (aws-oidc-end-user.ts)',
  },
  'packages/ar-lib-core/src/services/audit/audit-service.ts': {
    AUDIT_QUEUE:
      'only for an external audit sink, refused by name (audit_external_sink_queue_unavailable) when absent',
  },
  'packages/ar-lib-core/src/services/audit/queue-consumer.ts': {
    AUDIT_QUEUE: 'the Cloudflare queue consumer; checked for presence first',
  },
  'packages/ar-lib-core/src/services/device-secret-route.ts': {
    DEVICE_SECRET_ROUTE_STORE:
      'Native SSO device secrets, unmounted on the AWS surface; revoke.ts and introspect.ts reach it only on their binding paths (with AUTH_RUNTIME_PORTS a device_secret hint is answered unsupported_token_type first), and absent throws by name',
  },
  'packages/ar-lib-core/src/services/disclosed-server-claims.ts': {
    REBAC_CACHE:
      'an optional cache argument: absent, the claims are computed from the database each time',
  },
  'packages/ar-lib-core/src/services/environment-tenant-directory.ts': {
    TENANT_RUNTIME_REGISTRY: 'checked for presence first: absent is the single-tenant path',
  },
  'packages/ar-lib-core/src/services/external-provider-session-store.ts': {
    SESSION_REVOCATION_STORE:
      'the sessions an upstream logout ends; that logout is not mounted, and callback.ts records none where AUTH_RUNTIME_PORTS.sessionRevocation is present',
  },
  'packages/ar-lib-core/src/services/human-verification-runner.ts': {
    LITE_POLICY_STORE: 'checked for presence first: absent means lite mode off',
  },
  'packages/ar-lib-core/src/services/lite-policy.ts': {
    LITE_POLICY_STORE:
      'called only behind a presence check of the binding (human-verification-runner, lite-mode, lite-txn-access)',
  },
  'packages/ar-lib-core/src/services/lite-txn-access.ts': {
    LITE_POLICY_STORE: 'checked for presence first: absent answers unavailable',
    LITE_TXN_STORE: 'checked for presence first: absent answers unavailable',
  },
  'packages/ar-lib-core/src/services/log-iceberg-runtime.ts': {
    LOGGING_DELIVERY_QUEUE:
      'absent throws by name (log_iceberg_delivery_queue_unavailable); the AWS log store does not deliver through it',
  },
  'packages/ar-lib-core/src/services/logout-fanout.ts': {
    KEY_MANAGER:
      'back-channel logout fan-out; logout.ts refuses it where the surface does not mount logout_propagation, as on AWS',
  },
  'packages/ar-lib-core/src/services/runtime-data-context.ts': {
    TENANT_RUNTIME_REGISTRY: 'checked for presence first: absent is the single-tenant path',
  },
  'packages/ar-lib-core/src/services/tenant-database-resolver.ts': {
    TENANT_RUNTIME_REGISTRY: 'checked for presence first: absent is the single-tenant path',
  },
  'packages/ar-lib-core/src/services/tenant-portability/saml-dr-runtime-settings.ts': {
    KEY_MANAGER: 'checked for presence first: absent refuses by name',
  },
  'packages/ar-lib-core/src/services/tenant-vanity-domain-resolver.ts': {
    TENANT_RUNTIME_REGISTRY: 'checked for presence first: absent is the single-tenant path',
  },
  'packages/ar-lib-core/src/utils/authcode-helper.ts': {
    AUTH_CODE_STORE: 'no caller outside this file; reached only through the package index',
  },
  'packages/ar-lib-core/src/utils/ciba-sharding.ts': {
    CIBA_REQUEST_STORE:
      'CIBA; only for a grant other than authorization_code and refresh_token, which aws-token.ts refuses before the app, and its endpoints are unmounted',
  },
  'packages/ar-lib-core/src/utils/device-code-sharding.ts': {
    DEVICE_CODE_STORE:
      'the device flow; only for a grant other than authorization_code and refresh_token, which aws-token.ts refuses before the app, and its endpoints are unmounted',
  },
  'packages/ar-lib-core/src/utils/dpop-jti-sharding.ts': {
    DPOP_JTI_STORE: 'dpop.ts takes AUTH_RUNTIME_PORTS first and reaches this only without the port',
  },
  'packages/ar-lib-core/src/utils/flow-state-sharding.ts': {
    FLOW_STATE_STORE: 'the older Flow engine; checked for presence first and refused by name',
  },
  'packages/ar-lib-core/src/utils/health-check.ts': {
    KEY_MANAGER: 'checked for presence first: absent reports the check as unavailable',
  },
  'packages/ar-lib-core/src/utils/kv.ts': {
    CLIENTS_CACHE: 'deleteClientFromKV, a client write path not mounted here; errors are caught',
    CONSENT_CACHE: 'checked for presence first: absent reads the database',
    NONCE_STORE: 'storeNonce/getNonce/deleteNonce have no caller on the mounted paths',
    USER_CACHE: 'checked for presence first: absent reads the database',
  },
  'packages/ar-lib-core/src/utils/par-sharding.ts': {
    PAR_REQUEST_STORE: 'PAR; the AWS surface does not mount it (refuseUnmounted)',
  },
  'packages/ar-lib-core/src/utils/refresh-token-sharding.ts': {
    REFRESH_TOKEN_ROTATOR:
      'routeRefreshToken, routeRefreshTokenWithRegion and getRefreshTokenRotatorId have no caller outside this file; reached only through the package index (AWS refresh families go through AUTH_RUNTIME_PORTS)',
  },
  'packages/ar-lib-core/src/utils/request-cache.ts': {
    CLIENTS_CACHE: 'optional chaining: absent skips the cache delete',
  },
  'packages/ar-lib-core/src/utils/request-object-encryption.ts': {
    KEY_MANAGER: 'request object encryption; the AWS surface excludes the feature and its keys',
  },
  'packages/ar-lib-core/src/utils/token-revocation-sharding.ts': {
    TOKEN_REVOCATION_STORE:
      'reached through kv.ts, which checks the binding for presence first; the AWS revocation goes through AUTH_RUNTIME_PORTS',
  },
  'packages/ar-lib-core/src/utils/web-origin-registry.ts': {
    CLIENTS_CACHE: 'checked for presence first: absent reads the database',
  },
  'packages/ar-token/src/admin-agent-token.ts': {
    AUTH_CODE_STORE:
      'the admin agent routes (/oauth/admin-agent/token and /delegation); aws-token.ts hands the Token app /token only',
    KEY_MANAGER:
      'the admin agent routes (/oauth/admin-agent/token and /delegation); aws-token.ts hands the Token app /token only',
  },
  'packages/ar-token/src/entrypoints/AgentDownscopeEntrypoint.ts': {
    KEY_MANAGER: 'a Workers entrypoint class; the AWS runtime never instantiates it',
  },
  'packages/ar-token/src/token.ts': {
    CIBA_REQUEST_STORE:
      'the CIBA grant; only for a grant other than authorization_code and refresh_token, which aws-token.ts refuses before the app',
    DEVICE_CODE_STORE:
      'the device grant; only for a grant other than authorization_code and refresh_token, which aws-token.ts refuses before the app',
    REBAC_CACHE:
      'an optional cache argument: absent, the claims are computed from the database each time',
  },
});

function bindingNames() {
  const source = readFileSync(join(REPO, ENV_FILE), 'utf8');
  const pattern = new RegExp(
    String.raw`^\s+([A-Z][A-Z0-9_]*)\??:\s*(?:${BINDING_TYPES.join('|')})\b`,
    'gmu'
  );
  return new Set([...source.matchAll(pattern)].map((match) => match[1]));
}

/** The keys the AWS tenant Env object sets (four-space indented `NAME:` lines of its literal). */
function awsEnvKeys() {
  const source = readFileSync(join(REPO, AWS_ENV_FILE), 'utf8');
  return new Set([...source.matchAll(/^ {4}([A-Z][A-Z0-9_]*):/gmu)].map((match) => match[1]));
}

let workspaceIndex;
function workspacePackages() {
  if (workspaceIndex) return workspaceIndex;
  workspaceIndex = new Map();
  for (const name of readdirSync(PACKAGES)) {
    const manifest = join(PACKAGES, name, 'package.json');
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    if (typeof pkg.name === 'string') workspaceIndex.set(pkg.name, join(PACKAGES, name));
  }
  return workspaceIndex;
}

function asFile(base) {
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.mts`,
    join(base, 'index.ts'),
    base.replace(/\.js$/u, '.ts'),
    base.replace(/\.mjs$/u, '.mts'),
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

/** The source file a specifier names, or undefined for an outside package. */
export function resolveSpecifier(from, specifier) {
  if (specifier.startsWith('.')) return asFile(resolve(dirname(from), specifier));
  const match = /^(@authrim\/[^/]+)(?:\/(.+))?$/u.exec(specifier);
  if (!match) return undefined;
  const root = workspacePackages().get(match[1]);
  if (!root) return undefined;
  return asFile(join(root, 'src', match[2] ?? 'index'));
}

/** Runtime import specifiers of a source (type-only imports and re-exports left out). */
export function runtimeSpecifiers(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '');
  const specifiers = [];
  const statement = /\b(import|export)\s+(type\s+)?([^'";]*?)\s*from\s*['"]([^'"]+)['"]/gu;
  for (const match of code.matchAll(statement)) {
    if (match[2]) continue;
    // `import { type A, type B } from` brings nothing at run time either.
    const clause = match[3].trim();
    const braces = /^\{([^}]*)\}$/u.exec(clause);
    if (
      braces &&
      braces[1].trim() !== '' &&
      braces[1].split(',').every((part) => part.trim() === '' || /^type\s/u.test(part.trim()))
    )
      continue;
    specifiers.push(match[4]);
  }
  for (const match of code.matchAll(/\bimport\s*['"]([^'"]+)['"]/gu)) specifiers.push(match[1]);
  for (const match of code.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/gu))
    specifiers.push(match[1]);
  return specifiers;
}

/** Every source file reachable from the entries. */
export function reachableFiles(entries = ENTRIES, narrowed = NARROWED) {
  const seen = new Set();
  const queue = entries.map((entry) => (isAbsolute(entry) ? entry : join(REPO, entry)));
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    const narrowing = narrowed[relative(REPO, file)];
    for (const specifier of runtimeSpecifiers(source)) {
      if (narrowing && specifier.startsWith('.') && !narrowing.follow.includes(specifier)) continue;
      const target = resolveSpecifier(file, specifier);
      if (target && !seen.has(target) && !/\.test\.ts$/u.test(target)) queue.push(target);
    }
  }
  return [...seen].sort();
}

/** `env.NAME`, `env?.NAME`, `env['NAME']` references of a source, by name. */
export function bindingReferences(source, names) {
  const code = source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '');
  const found = new Set();
  for (const match of code.matchAll(/\benv\??\.(?:\s*)([A-Z][A-Z0-9_]*)\b/gu))
    if (names.has(match[1])) found.add(match[1]);
  for (const match of code.matchAll(/\benv\??\.?\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\]/gu))
    if (names.has(match[1])) found.add(match[1]);
  return found;
}

/** Each reference with how it is accounted for (`provided`, `port`, `allowed`) or `finding`. */
export function classify({
  entries = ENTRIES,
  allowed = ALLOWED,
  ports = PORT_FOR_BINDING,
  narrowed = NARROWED,
} = {}) {
  const names = bindingNames();
  const provided = awsEnvKeys();
  const rows = [];
  for (const file of reachableFiles(entries, narrowed)) {
    const source = readFileSync(file, 'utf8');
    const relativePath = relative(REPO, file);
    for (const binding of [...bindingReferences(source, names)].sort()) {
      let status = 'finding';
      let reason = '';
      if (provided.has(binding)) {
        status = 'provided';
        reason = 'the AWS tenant Env provides it';
      } else if (
        ports[binding] &&
        provided.has(ports[binding]) &&
        source.includes(ports[binding])
      ) {
        status = 'port';
        reason = `${ports[binding]} read in the same file`;
      } else if (allowed[relativePath]?.[binding]) {
        status = 'allowed';
        reason = allowed[relativePath][binding];
      }
      rows.push({ file: relativePath, binding, status, reason });
    }
  }
  return rows;
}

/** Allow-list entries no reference uses any more (each must be removed when its code goes). */
export function staleAllowances(rows, allowed = ALLOWED) {
  const used = new Set(
    rows.filter((row) => row.status === 'allowed').map((row) => `${row.file} ${row.binding}`)
  );
  return Object.entries(allowed).flatMap(([file, bindings]) =>
    Object.keys(bindings)
      .filter((binding) => !used.has(`${file} ${binding}`))
      .map((binding) => `${file} ${binding}`)
  );
}

function main(argv) {
  const rows = classify();
  const findings = rows.filter((row) => row.status === 'finding');
  const stale = staleAllowances(rows);
  for (const entry of stale) process.stdout.write(`stale allowance: ${entry}\n`);
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
  } else {
    for (const row of rows)
      process.stdout.write(
        `${row.status.padEnd(8)} ${row.binding.padEnd(28)} ${row.file}${row.reason ? `  (${row.reason})` : ''}\n`
      );
    process.stdout.write(`${rows.length} references, ${findings.length} not accounted for\n`);
  }
  if (argv.includes('--check') && (findings.length > 0 || stale.length > 0)) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
