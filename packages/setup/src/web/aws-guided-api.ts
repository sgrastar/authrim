/**
 * Local API of the web wizard's AWS path (mounted at /api/aws). Every route, status reads
 * included, needs the setup session token, a same-origin loopback request and POST with an exact
 * JSON body. The browser sends names, a Region, hosts, a database engine, an e-mail address and
 * the write set to finish with: never a secret. Every response is `Cache-Control: no-store`; the one-time setup URL appears only
 * in the single response of /issue-admin. A refusal is written to the server's own output as its
 * route and code only (never a value), so a later error does not erase the trace of an earlier one.
 */
import { timingSafeEqual } from 'node:crypto';
import { Hono, type Context } from 'hono';
import {
  AWS_GUIDED_DATABASES,
  DEFAULT_GUIDED_DATABASE_CLASS,
  isGuidedDatabaseClass,
  type AwsGuidedDatabaseClass,
  AWS_WEB_GUIDED_WRITES,
  GUIDED_EMAIL,
  GUIDED_ENVIRONMENT_NAME,
  GUIDED_HOST,
  GUIDED_PROFILE,
  GUIDED_REGION,
  guidedHostLayoutError,
  resolveGuidedHosts,
  type AwsGuidedDatabase,
  type AwsGuidedWrites,
} from '../core/aws-guided-steps.js';
import {
  AwsGuidedWebError,
  AwsGuidedWebRunner,
  type AwsGuidedRunnerOptions,
  type NewEnvironmentInput,
} from './aws-guided-runner.js';

type Runner = Pick<
  AwsGuidedWebRunner,
  | 'snapshot'
  | 'derive'
  | 'status'
  | 'review'
  | 'startNew'
  | 'continueExisting'
  | 'issueAdmin'
  | 'waitAdmin'
  | 'cancel'
> & {
  listProfiles?: AwsGuidedWebRunner['listProfiles'];
};

export interface AwsGuidedApiOptions extends Partial<AwsGuidedRunnerOptions> {
  getToken: () => string | undefined;
  runner?: Runner;
  /** Where a refused or failed request is noted (route and code only); the server's console. */
  logFailure?: (line: string) => void;
}

const SAFE_CODE = /^[a-z0-9_]{1,100}$/u;

const LIMIT = 16 * 1024;

function fail(code: string, field?: string): never {
  throw new AwsGuidedWebError(code, field);
}

function sameOrigin(url: string, origin?: string): boolean {
  if (!origin) return false;
  try {
    const request = new URL(url);
    const source = new URL(origin);
    return (
      request.origin === source.origin &&
      ['localhost', '127.0.0.1', '[::1]'].includes(source.hostname)
    );
  } catch {
    return false;
  }
}

async function body(
  c: Context,
  allowed: string[],
  required = allowed
): Promise<Record<string, unknown>> {
  const contentLength = c.req.header('Content-Length');
  if (contentLength && (!/^\d+$/u.test(contentLength) || Number(contentLength) > LIMIT))
    fail('aws_web_body_too_large');
  if (!c.req.header('Content-Type')?.toLowerCase().startsWith('application/json'))
    fail('aws_web_content_type_invalid');
  const reader = c.req.raw.body?.getReader();
  if (!reader) fail('aws_web_body_invalid');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      length += result.value.byteLength;
      if (length > LIMIT) {
        await reader.cancel();
        fail('aws_web_body_too_large');
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    fail('aws_web_body_invalid');
  }
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key)) ||
    required.some((key) => !(key in value))
  )
    fail('aws_web_body_invalid');
  return value as Record<string, unknown>;
}

function matching(value: unknown, rule: RegExp, field: string): string {
  if (typeof value !== 'string' || !rule.test(value)) fail('aws_web_input_invalid', field);
  return value;
}

const name = (input: Record<string, unknown>) =>
  matching(input.name, GUIDED_ENVIRONMENT_NAME, 'name');
const profile = (input: Record<string, unknown>) =>
  matching(input.profile, GUIDED_PROFILE, 'profile');
const region = (input: Record<string, unknown>) => matching(input.region, GUIDED_REGION, 'region');
const host = (input: Record<string, unknown>) => matching(input.host, GUIDED_HOST, 'host');
const email = (input: Record<string, unknown>) => {
  const value = matching(input.email, GUIDED_EMAIL, 'email');
  if (value.length > 254) fail('aws_web_input_invalid', 'email');
  return value;
};
function database(input: Record<string, unknown>): AwsGuidedDatabase {
  if (!AWS_GUIDED_DATABASES.includes(input.database as AwsGuidedDatabase))
    fail('aws_web_input_invalid', 'database');
  return input.database as AwsGuidedDatabase;
}

/** The RDS class (absent: the default); Aurora has none. */
function databaseClass(input: Record<string, unknown>): {
  databaseClass?: AwsGuidedDatabaseClass;
} {
  if (database(input) !== 'postgresql') {
    if (input.databaseClass !== undefined) fail('aws_web_input_invalid', 'databaseClass');
    return {};
  }
  const value = input.databaseClass ?? DEFAULT_GUIDED_DATABASE_CLASS;
  if (!isGuidedDatabaseClass(value)) fail('aws_web_input_invalid', 'databaseClass');
  return { databaseClass: value as AwsGuidedDatabaseClass };
}

/** The write set finalize enables (absent: the default); the wizard offers only these. */
function writes(input: Record<string, unknown>): { writes?: AwsGuidedWrites } {
  if (input.writes === undefined) return {};
  if (!AWS_WEB_GUIDED_WRITES.includes(input.writes as AwsGuidedWrites))
    fail('aws_web_input_invalid', 'writes');
  return { writes: input.writes as AwsGuidedWrites };
}

/**
 * The issuer and login screen hosts beside the console host (each absent: its default). A layout
 * the engine refuses (the login screen on the console host without the issuer) is refused here.
 */
function hosts(
  input: Record<string, unknown>,
  consoleHost: string | undefined
): { issuerHost?: string; loginHost?: string } {
  const value: { issuerHost?: string; loginHost?: string } = {};
  if (input.issuerHost !== undefined)
    value.issuerHost = matching(input.issuerHost, GUIDED_HOST, 'issuerHost');
  if (input.loginHost !== undefined)
    value.loginHost = matching(input.loginHost, GUIDED_HOST, 'loginHost');
  if (consoleHost === undefined) {
    if (value.issuerHost !== undefined || value.loginHost !== undefined)
      fail('aws_web_input_invalid', 'host');
    return value;
  }
  if (guidedHostLayoutError(resolveGuidedHosts({ host: consoleHost, ...value })))
    fail('aws_web_input_invalid', 'loginHost');
  return value;
}

const NEW_ENVIRONMENT_FIELDS = ['name', 'profile', 'region', 'host', 'database', 'email'];
const NEW_ENVIRONMENT_OPTIONAL = [
  'databaseClass',
  'writes',
  'issuerHost',
  'loginHost',
  'sesFromAddress',
  'sesFromName',
];
function sesEmail(input: Record<string, unknown>): {
  sesFromAddress?: string;
  sesFromName?: string;
} {
  if (input.sesFromAddress === undefined) {
    if (input.sesFromName !== undefined) fail('aws_web_input_invalid', 'sesFromName');
    return {};
  }
  const fromAddress = matching(input.sesFromAddress, GUIDED_EMAIL, 'sesFromAddress');
  if (fromAddress.length > 254 || /[<>]/u.test(fromAddress))
    fail('aws_web_input_invalid', 'sesFromAddress');
  if (input.sesFromName === undefined) return { sesFromAddress: fromAddress };
  if (
    typeof input.sesFromName !== 'string' ||
    input.sesFromName.trim().length === 0 ||
    input.sesFromName.length > 128 ||
    /[<>\r\n]/u.test(input.sesFromName)
  ) {
    fail('aws_web_input_invalid', 'sesFromName');
  }
  return { sesFromAddress: fromAddress, sesFromName: input.sesFromName.trim() };
}
const newEnvironment = (input: Record<string, unknown>): NewEnvironmentInput => {
  const consoleHost = host(input);
  return {
    name: name(input),
    profile: profile(input),
    region: region(input),
    host: consoleHost,
    ...hosts(input, consoleHost),
    database: database(input),
    ...databaseClass(input),
    email: email(input),
    ...writes(input),
    ...sesEmail(input),
  };
};

/** The AWS setup routes never reach Cloudflare, so they need no Cloudflare session. */
export function isAwsSetupPath(path: string): boolean {
  return path === '/api/aws' || path.startsWith('/api/aws/');
}

export function createAwsGuidedApi(options: AwsGuidedApiOptions): Hono {
  const api = new Hono();
  const runner: Runner =
    options.runner ?? new AwsGuidedWebRunner({ ...options, root: options.root ?? process.cwd() });
  const logFailure = options.logFailure ?? ((line: string) => console.warn(line));
  /** Notes a refusal: the route and a code of the fixed shape, nothing else. */
  const note = (path: string, code: unknown, detail?: string) => {
    const route = /^\/[a-z-]{1,32}$/u.test(path) ? path : '/?';
    const shown = typeof code === 'string' && SAFE_CODE.test(code) ? code : 'unknown';
    logFailure(`AWS setup: ${route} ${detail ?? 'refused'}: ${shown}`);
  };
  /** The route below /api/aws, for the notes. */
  const routeOf = (c: Context) => c.req.path.replace(/^.*\/aws(?=\/|$)/u, '') || '/';
  api.use('*', async (c, next) => {
    await next();
    // A refusal in a 200 answer (a blocked result, a wait that did not start); an error status
    // was noted where it was answered. The snapshot (polled every second) never holds either.
    if (c.res.status >= 400 || routeOf(c) === '/snapshot') return;
    if (c.res.headers.get('Content-Type')?.includes('application/json')) {
      const value = (await c.res.clone().json()) as Record<string, unknown> | null;
      if (value?.status === 'blocked') note(routeOf(c), value.code);
      if (value?.waitStarted === false)
        note(routeOf(c), value.waitCode, 'link issued, wait not started');
    }
  });
  api.use('*', async (c, next) => {
    const expected = options.getToken();
    const supplied = c.req.header('X-Session-Token');
    const expectedBytes = Buffer.from(expected ?? '');
    const suppliedBytes = Buffer.from(supplied ?? '');
    if (
      !expected ||
      !supplied ||
      suppliedBytes.length !== expectedBytes.length ||
      !timingSafeEqual(suppliedBytes, expectedBytes)
    ) {
      note(routeOf(c), 'aws_web_unauthorized');
      return c.json({ success: false, code: 'aws_web_unauthorized' }, 401);
    }
    if (!sameOrigin(c.req.url, c.req.header('Origin'))) {
      note(routeOf(c), 'aws_web_origin_invalid');
      return c.json({ success: false, code: 'aws_web_origin_invalid' }, 403);
    }
    if (c.req.method !== 'POST') {
      note(routeOf(c), 'aws_web_method_invalid');
      return c.json({ success: false, code: 'aws_web_method_invalid' }, 405);
    }
    c.header('Cache-Control', 'no-store');
    await next();
  });
  api.onError((error, c) => {
    const known = error instanceof AwsGuidedWebError;
    const code = known ? error.code : 'aws_web_operation_failed';
    const status =
      code === 'aws_web_operation_running' ||
      code === 'aws_web_no_operation' ||
      code === 'aws_web_review_required'
        ? 409
        : code === 'aws_web_shutting_down'
          ? 503
          : code === 'aws_web_body_too_large'
            ? 413
            : known
              ? 400
              : 500;
    note(routeOf(c), code, known ? 'refused' : 'failed');
    c.header('Cache-Control', 'no-store');
    return c.json(
      { success: false, code, ...(known && error.field ? { field: error.field } : {}) },
      status
    );
  });

  api.post('/snapshot', async (c) => {
    await body(c, []);
    return c.json(runner.snapshot());
  });
  api.post('/profiles', async (c) => {
    await body(c, []);
    return c.json(runner.listProfiles ? await runner.listProfiles() : { profiles: [] });
  });
  api.post('/derive', async (c) => {
    const input = await body(
      c,
      ['profile', 'region', 'host', 'issuerHost', 'loginHost'],
      ['profile']
    );
    const consoleHost = input.host !== undefined ? host(input) : undefined;
    return c.json(
      await runner.derive({
        profile: profile(input),
        ...(input.region !== undefined ? { region: region(input) } : {}),
        ...(consoleHost !== undefined ? { host: consoleHost } : {}),
        ...hosts(input, consoleHost),
      })
    );
  });
  api.post('/status', async (c) => {
    const input = await body(c, ['name']);
    return c.json(await runner.status(name(input)));
  });
  api.post('/review', async (c) => {
    const input = await body(
      c,
      [...NEW_ENVIRONMENT_FIELDS, ...NEW_ENVIRONMENT_OPTIONAL],
      NEW_ENVIRONMENT_FIELDS
    );
    return c.json(await runner.review(newEnvironment(input)));
  });
  api.post('/start', async (c) => {
    const input = await body(
      c,
      [...NEW_ENVIRONMENT_FIELDS, ...NEW_ENVIRONMENT_OPTIONAL],
      NEW_ENVIRONMENT_FIELDS
    );
    return c.json(runner.startNew(newEnvironment(input)), 202);
  });
  api.post('/continue', async (c) => {
    const input = await body(c, ['name', 'confirmed'], ['name']);
    if (input.confirmed !== undefined && typeof input.confirmed !== 'boolean')
      fail('aws_web_body_invalid');
    return c.json(runner.continueExisting(name(input), input.confirmed === true), 202);
  });
  api.post('/issue-admin', async (c) => {
    const input = await body(c, ['name', 'email', 'skipDnsCheck'], ['name', 'email']);
    if (input.skipDnsCheck !== undefined && typeof input.skipDnsCheck !== 'boolean')
      fail('aws_web_body_invalid');
    // The setup URL is in this one response body and nowhere else (no-store is set above).
    return c.json(
      await runner.issueAdmin(name(input), email(input), {
        skipDnsCheck: input.skipDnsCheck === true,
      })
    );
  });
  api.post('/wait-admin', async (c) => {
    const input = await body(c, ['name']);
    return c.json(runner.waitAdmin(name(input)), 202);
  });
  api.post('/cancel', async (c) => {
    await body(c, []);
    return c.json(runner.cancel());
  });
  return api;
}
