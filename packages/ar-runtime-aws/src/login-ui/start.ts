/**
 * Lambda-side process entry for the login UI (SvelteKit adapter-node behind the Lambda Web
 * Adapter). It loads the login UI secret (pinned by version), then runs its own HTTP server in
 * front of adapter-node's request handler, so that nothing reaches the UI without passing the
 * checks below first:
 *
 *   1. the Web Adapter's readiness path, answered here (GET of that exact path only, empty body);
 *   2. provenance: `x-authrim-ui-origin-verify` equals the secret CloudFront adds (constant time)
 *      → 403 `untrusted_ingress`; the execute-api endpoint reached directly has no such header;
 *   3. `x-authrim-public-host` (a fixed CloudFront origin header) is the login host, the issuer
 *      host or the tenant wildcard → else 403;
 *   4. `cloudfront-viewer-address` parses (the API ingress's parser) → 400 `untrusted_ingress`;
 *   5. the path is a login UI path this stage serves → else 404 (see `routeLoginUiPath`);
 *   6. every inbound trust header is removed, then the verified edge context is set.
 *
 * Fail closed: any start-up failure prints one fixed code to stderr and exits 1. The proxy secret
 * goes into the process environment for the UI's server (its signed calls to the API); the
 * origin-verify secret stays in this module's memory.
 */
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { parseViewerAddress, VIEWER_ADDRESS_HEADER } from '../admin/admin-http';
import { isServedLoginUiPath, loginUiRefusedPath } from '../ingress/route-inventory';
import { AWS_RUNTIME_STAGE, type AwsRuntimeStage } from '../stage';
import {
  EDGE_CONTEXT_HEADER,
  edgeContextHeaderValue,
  markEdgeEntry,
} from '../../../ar-login-ui/src/lib/edge-context-header';

export type GetSecretString = (request: { secretId: string; versionId: string }) => Promise<string>;
type Environment = Record<string, string | undefined>;

/** The Web Adapter's readiness path (AWS_LWA_READINESS_CHECK_PATH in the workload template). */
export const LOGIN_UI_READINESS_PATH = '/__authrim_login_entry_ready';
/** CloudFront origin custom header carrying the login UI's origin-verify secret. */
export const LOGIN_UI_ORIGIN_VERIFY_HEADER = 'x-authrim-ui-origin-verify';
/** CloudFront origin custom header carrying the host it serves (the execute-api Host is not it). */
export const LOGIN_UI_PUBLIC_HOST_HEADER = 'x-authrim-public-host';
/** CloudFront viewer-request function header carrying the viewer Host on wildcard tenant domains. */
export const LOGIN_UI_TENANT_HOST_HEADER = 'x-authrim-tenant-host';
/** Gate-only verified protocol header consumed by SvelteKit adapter-node (PROTOCOL_HEADER). */
export const LOGIN_UI_VERIFIED_PROTO_HEADER = 'x-authrim-verified-proto';
/** Gate-only verified host header consumed by SvelteKit adapter-node (HOST_HEADER). */
export const LOGIN_UI_VERIFIED_HOST_HEADER = 'x-authrim-verified-host';
/** The login UI server's signed statement to the API; never accepted from outside. */
export const LOGIN_UI_ASSERTION_HEADER = 'x-authrim-login-ui-assertion';
/** The runtime value the UI's server reads its HMAC secret from. */
export const LOGIN_UI_PROXY_SECRET_ENV = 'AUTHRIM_LOGIN_UI_PROXY_SECRET';

const SECRET_SHAPE = /^[A-Za-z0-9_-]{43,128}$/u;
const HOST_SHAPE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/u;
const TENANT_LABEL_SHAPE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Headers a visitor could send to claim something only CloudFront or an entry may say. */
const TRUST_HEADERS = new Set([
  LOGIN_UI_ORIGIN_VERIFY_HEADER,
  LOGIN_UI_PUBLIC_HOST_HEADER,
  EDGE_CONTEXT_HEADER,
  LOGIN_UI_ASSERTION_HEADER,
  VIEWER_ADDRESS_HEADER,
  'cf-connecting-ip',
  'true-client-ip',
  'x-real-ip',
  'forwarded',
]);
const isTrustHeader = (name: string) =>
  TRUST_HEADERS.has(name) || name.startsWith('x-authrim-') || name.startsWith('x-forwarded-');

export interface LoginUiGateConfig {
  originVerifySecret: string;
  /** The login host, lowercase, no scheme or port. */
  publicHost: string;
  /**
   * Optional issuer host. It serves the login UI itself (`x-authrim-public-host: <base>`), and its
   * single-label tenant subdomains (`<tenant>.<tenantBaseHost>`) reach the login UI through the
   * wildcard tenant distribution (`x-authrim-public-host: *.<base>`).
   */
  tenantBaseHost?: string;
  /** Hosts (such as a separate admin console host) that must never match as a tenant subdomain. */
  excludedHosts?: readonly string[];
  stage?: AwsRuntimeStage;
}

export interface GateRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
}

export type GateResult =
  | { kind: 'answer'; status: number; body: string; contentType?: string }
  | { kind: 'forward'; headers: IncomingHttpHeaders };

const refuse = (error: string, status: number): GateResult => ({
  kind: 'answer',
  status,
  body: JSON.stringify({ error }),
  contentType: 'application/json',
});

function single(value: string | string[] | undefined): string | null {
  return typeof value === 'string' ? value : null;
}

function secretMatches(presented: string | null, expected: string): boolean {
  if (presented === null) return false;
  const encoder = new TextEncoder();
  const actual = encoder.encode(presented);
  const wanted = encoder.encode(expected);
  // Equal lengths first (timingSafeEqual needs them); the secret's length is not a secret.
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

/** The origin of an Origin value; null for `null`, a malformed or a non-HTTP one. */
function headerOrigin(value: string | null): string | null {
  if (!value || value === 'null') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * Which paths reach the UI. Only the login UI paths this stage serves (its own app directory
 * included); a login path the inventory classifies as refused answers its own code.
 *
 * Every other path is refused here as well, `/api/*`, `/auth/*`, `/authorize` and `/logout`
 * included. On a login-only host this function is CloudFront's default origin, and the UI's server
 * reaches the API through that same public host: an API path that has no behaviour of its own at
 * this stage would come back here, be sent to the public host again, and so on without end.
 *
 * `onLoginOrigin` is false on an issuer host apart from the login host: a path that only works on
 * the login origin (a passkey enrolment link) is unknown there. A path that needs a query parameter
 * (`/discover`, which only opens an invitation link) is refused without it in `query`.
 */
export function routeLoginUiPath(
  pathname: string,
  stage: AwsRuntimeStage = AWS_RUNTIME_STAGE,
  onLoginOrigin = true,
  query?: URLSearchParams
): 'serve' | 'refused' | 'unknown' {
  if (loginUiRefusedPath(pathname, query)) return 'refused';
  return isServedLoginUiPath(pathname, stage, onLoginOrigin, query) ? 'serve' : 'unknown';
}

/**
 * The checks in front of the UI as one pure function: what to answer, or the headers to hand
 * over. Nothing in it reads anything but the request and the configuration.
 */
export function createLoginUiRequestGate(config: LoginUiGateConfig) {
  if (
    !SECRET_SHAPE.test(config.originVerifySecret) ||
    !HOST_SHAPE.test(config.publicHost) ||
    (config.tenantBaseHost !== undefined && !HOST_SHAPE.test(config.tenantBaseHost))
  )
    throw new Error('aws_login_ui_gate_configuration_invalid');
  const defaultOrigin = `https://${config.publicHost}`;
  const wildcardMarker = config.tenantBaseHost ? `*.${config.tenantBaseHost}` : null;
  const wildcardSuffix = config.tenantBaseHost ? `.${config.tenantBaseHost}` : null;
  const excluded = new Set(
    (config.excludedHosts ?? []).map((host) => host.toLowerCase()).filter(Boolean)
  );
  const stage = config.stage ?? AWS_RUNTIME_STAGE;
  const resolveVerifiedHost = (headers: IncomingHttpHeaders): string | null => {
    const publicHost = single(headers[LOGIN_UI_PUBLIC_HOST_HEADER]);
    if (publicHost === config.publicHost) return config.publicHost;
    if (config.tenantBaseHost && publicHost === config.tenantBaseHost) return config.tenantBaseHost;
    if (!wildcardMarker || !wildcardSuffix || publicHost !== wildcardMarker) return null;
    const rawTenantHost = single(headers[LOGIN_UI_TENANT_HOST_HEADER]);
    if (!rawTenantHost) return null;
    const tenantHost = rawTenantHost.toLowerCase();
    if (
      !tenantHost.endsWith(wildcardSuffix) ||
      tenantHost === config.publicHost ||
      excluded.has(tenantHost)
    )
      return null;
    const label = tenantHost.slice(0, -wildcardSuffix.length);
    if (!TENANT_LABEL_SHAPE.test(label) || label === 'default') return null;
    return tenantHost;
  };
  return (request: GateRequest): GateResult => {
    const method = request.method.toUpperCase();
    // A request target is a path here; any other form (absolute, `*`) is nothing the UI serves.
    if (!request.url.startsWith('/')) return refuse('not_found', 404);
    let url: URL;
    try {
      url = new URL(request.url, defaultOrigin);
    } catch {
      return refuse('not_found', 404);
    }
    if (url.origin !== defaultOrigin) return refuse('not_found', 404);
    // The Web Adapter asks from inside the execution environment, without CloudFront's headers.
    // This exact path and method only; it says nothing but that the server runs.
    if (url.pathname === LOGIN_UI_READINESS_PATH && url.search === '')
      return method === 'GET'
        ? { kind: 'answer', status: 200, body: '' }
        : refuse('not_found', 404);
    const headers = request.headers;
    if (!secretMatches(single(headers[LOGIN_UI_ORIGIN_VERIFY_HEADER]), config.originVerifySecret))
      return refuse('untrusted_ingress', 403);
    const verifiedHost = resolveVerifiedHost(headers);
    if (!verifiedHost) return refuse('untrusted_ingress', 403);
    const publicOrigin = `https://${verifiedHost}`;
    const clientIp = parseViewerAddress(single(headers[VIEWER_ADDRESS_HEADER]));
    if (!clientIp) return refuse('untrusted_ingress', 400);
    // The UI's own statement to the API is never something a request brings in.
    if (headers[LOGIN_UI_ASSERTION_HEADER] !== undefined) return refuse('not_found', 404);
    // The login host and a tenant's own subdomain are login origins; the issuer host is one only
    // when it is the login host.
    const onLoginOrigin =
      verifiedHost === config.publicHost || verifiedHost !== config.tenantBaseHost;
    const route = routeLoginUiPath(url.pathname, stage, onLoginOrigin, url.searchParams);
    if (route === 'refused') return refuse('aws_login_ui_path_unsupported', 404);
    if (route !== 'serve') return refuse('not_found', 404);
    // The Cloudflare Router's rule for the same value: an unsafe request is verified only when its
    // Origin is the public origin (a missing Origin is not); a safe one carries no verdict.
    const originVerified = SAFE_METHODS.has(method)
      ? null
      : headerOrigin(single(headers.origin)) === publicOrigin;
    const forwarded: IncomingHttpHeaders = {};
    for (const [name, value] of Object.entries(headers))
      if (!isTrustHeader(name.toLowerCase())) forwarded[name] = value;
    forwarded[EDGE_CONTEXT_HEADER] = edgeContextHeaderValue({
      originVerified,
      clientIp,
      publicOrigin,
    });
    forwarded[LOGIN_UI_VERIFIED_PROTO_HEADER] = 'https';
    forwarded[LOGIN_UI_VERIFIED_HOST_HEADER] = verifiedHost;
    return { kind: 'forward', headers: forwarded };
  };
}

export interface LoginUiSecrets {
  proxySecret: string;
  originVerifySecret: string;
}

function parseSecret(raw: string): LoginUiSecrets {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('aws_login_ui_secret_invalid');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new Error('aws_login_ui_secret_invalid');
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const proxySecret = record.loginUiProxySecret;
  const originVerifySecret = record.loginUiOriginVerifySecret;
  if (
    keys.join() !== 'loginUiOriginVerifySecret,loginUiProxySecret' ||
    typeof proxySecret !== 'string' ||
    typeof originVerifySecret !== 'string' ||
    !SECRET_SHAPE.test(proxySecret) ||
    !SECRET_SHAPE.test(originVerifySecret) ||
    // One value for both would let whoever holds the CloudFront header also sign for the UI.
    proxySecret === originVerifySecret
  )
    throw new Error('aws_login_ui_secret_invalid');
  return { proxySecret, originVerifySecret };
}

/** The pinned secret's two values; never includes secret text in an error. */
export async function loadLoginUiSecrets(
  environment: Environment,
  getSecretString: GetSecretString
): Promise<LoginUiSecrets> {
  const secretId = environment.AUTHRIM_AWS_LOGIN_UI_SECRET_ARN ?? '';
  const versionId = environment.AUTHRIM_AWS_LOGIN_UI_SECRET_VERSION_ID ?? '';
  if (!secretId || !versionId) throw new Error('aws_login_ui_secret_configuration_invalid');
  // Supplied twice is a configuration mistake (or an attempt to bypass the pinned version).
  if (environment[LOGIN_UI_PROXY_SECRET_ENV] !== undefined)
    throw new Error('aws_login_ui_secret_configuration_invalid');
  let raw: string;
  try {
    raw = await getSecretString({ secretId, versionId });
  } catch {
    throw new Error('aws_login_ui_secret_unavailable');
  }
  if (typeof raw !== 'string') throw new Error('aws_login_ui_secret_invalid');
  return parseSecret(raw);
}

type NodeHandler = (
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
  next?: () => void
) => unknown;

/** The HTTP server: the gate first, adapter-node's handler for what it lets through. */
export function createLoginUiServer(
  gate: (request: GateRequest) => GateResult,
  handler: NodeHandler
): Server {
  return createServer((req, res) => {
    const result = gate({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
    if (result.kind === 'answer') {
      res.statusCode = result.status;
      res.setHeader('Cache-Control', 'no-store');
      if (result.contentType) res.setHeader('Content-Type', result.contentType);
      res.end(result.body);
      return;
    }
    req.headers = result.headers;
    void Promise.resolve(
      handler(req, res, () => {
        res.statusCode = 404;
        res.end();
      })
    ).catch(() => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
  });
}

export async function startLoginUi(options: {
  environment: Environment;
  getSecretString: GetSecretString;
  importHandler: () => Promise<{ handler?: unknown }>;
  listen: (server: Server, port: number) => Promise<void>;
}): Promise<Server> {
  const { environment } = options;
  const publicHost = environment.AUTHRIM_AWS_LOGIN_UI_PUBLIC_HOST ?? '';
  const port = Number(environment.PORT ?? '');
  if (!HOST_SHAPE.test(publicHost) || !Number.isInteger(port) || port < 1 || port > 65_535)
    throw new Error('aws_login_ui_configuration_invalid');
  // SvelteKit takes its origin from ORIGIN; it must be the login host's, or every form post fails.
  if (environment.ORIGIN !== `https://${publicHost}`)
    throw new Error('aws_login_ui_configuration_invalid');
  const secrets = await loadLoginUiSecrets(environment, options.getSecretString);
  let tenantBaseHost: string | undefined;
  if (typeof environment.PUBLIC_AUTHRIM_ISSUER === 'string' && environment.PUBLIC_AUTHRIM_ISSUER) {
    try {
      const issuerUrl = new URL(environment.PUBLIC_AUTHRIM_ISSUER);
      if (
        issuerUrl.protocol === 'https:' &&
        issuerUrl.port === '' &&
        HOST_SHAPE.test(issuerUrl.hostname)
      ) {
        tenantBaseHost = issuerUrl.hostname;
      }
    } catch {
      // Optional; leave unset when malformed.
    }
  }
  const gate = createLoginUiRequestGate({
    originVerifySecret: secrets.originVerifySecret,
    publicHost,
    ...(tenantBaseHost ? { tenantBaseHost } : {}),
  });
  environment[LOGIN_UI_PROXY_SECRET_ENV] = secrets.proxySecret;
  // adapter-node resolves each request's public origin from the gate's verified headers so the
  // login host, the issuer host and `<tenant>.<issuerHost>` receive matching origins for SSR and CSRF.
  delete environment.ORIGIN;
  environment.PROTOCOL_HEADER = LOGIN_UI_VERIFIED_PROTO_HEADER;
  environment.HOST_HEADER = LOGIN_UI_VERIFIED_HOST_HEADER;
  // The edge forwards `/auth/*` to the API and has no `/handoff/*` behaviour.
  environment.PUBLIC_HANDOFF_PATH_PREFIX = '/auth/external';
  // Before the UI loads: from now on it reads the edge context header, which only the gate sets.
  markEdgeEntry();
  let loaded: { handler?: unknown };
  try {
    loaded = await options.importHandler();
  } catch {
    throw new Error('aws_login_ui_handler_unavailable');
  }
  if (typeof loaded.handler !== 'function') throw new Error('aws_login_ui_handler_unavailable');
  const server = createLoginUiServer(gate, loaded.handler as NodeHandler);
  await options.listen(server, port);
  return server;
}

async function main(): Promise<void> {
  const client = new SecretsManagerClient({
    maxAttempts: 2,
    ignoreConfiguredEndpointUrls: true,
    requestHandler: { connectionTimeout: 3_000, requestTimeout: 10_000 },
  });
  await startLoginUi({
    environment: process.env,
    getSecretString: async ({ secretId, versionId }) => {
      const result = await client.send(
        new GetSecretValueCommand({ SecretId: secretId, VersionId: versionId }),
        { abortSignal: AbortSignal.timeout(15_000) }
      );
      if (result.ARN !== secretId || result.VersionId !== versionId || !result.SecretString)
        throw new Error();
      return result.SecretString;
    },
    // The path is computed at runtime so esbuild leaves the adapter-node handler out of this bundle.
    importHandler: () => import(new URL('./handler.js', import.meta.url).href),
    listen: (server, port) =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        // Only the Web Adapter in the same execution environment talks to it.
        server.listen(port, '127.0.0.1', () => resolve());
      }),
  });
}

if (process.env.AUTHRIM_AWS_LOGIN_UI_START === '1') {
  main().catch((error: unknown) => {
    // Only the fixed code; never the cause, which could carry secret material.
    const code =
      error instanceof Error && /^aws_login_ui_[a-z_]+$/u.test(error.message)
        ? error.message
        : 'aws_login_ui_start_failed';
    process.stderr.write(`${code}\n`);
    process.exit(1);
  });
}
