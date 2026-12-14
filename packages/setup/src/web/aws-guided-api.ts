/**
 * Local API of the web wizard's AWS path (mounted at /api/aws). Every route, status reads
 * included, needs the setup session token, a same-origin loopback request and POST with an exact
 * JSON body. The browser sends names, a Region, a host, a database engine and an e-mail address:
 * never a secret. Every response is `Cache-Control: no-store`; the one-time setup URL appears only
 * in the single response of /issue-admin.
 */
import { timingSafeEqual } from 'node:crypto';
import { Hono, type Context } from 'hono';
import {
  AWS_GUIDED_DATABASES,
  GUIDED_EMAIL,
  GUIDED_ENVIRONMENT_NAME,
  GUIDED_HOST,
  GUIDED_PROFILE,
  GUIDED_REGION,
  type AwsGuidedDatabase,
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
>;

export interface AwsGuidedApiOptions extends Partial<AwsGuidedRunnerOptions> {
  getToken: () => string | undefined;
  runner?: Runner;
}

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

const NEW_ENVIRONMENT_FIELDS = ['name', 'profile', 'region', 'host', 'database', 'email'];
const newEnvironment = (input: Record<string, unknown>): NewEnvironmentInput => ({
  name: name(input),
  profile: profile(input),
  region: region(input),
  host: host(input),
  database: database(input),
  email: email(input),
});

/** The AWS setup routes never reach Cloudflare, so they need no Cloudflare session. */
export function isAwsSetupPath(path: string): boolean {
  return path === '/api/aws' || path.startsWith('/api/aws/');
}

export function createAwsGuidedApi(options: AwsGuidedApiOptions): Hono {
  const api = new Hono();
  const runner: Runner =
    options.runner ?? new AwsGuidedWebRunner({ ...options, root: options.root ?? process.cwd() });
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
    )
      return c.json({ success: false, code: 'aws_web_unauthorized' }, 401);
    if (!sameOrigin(c.req.url, c.req.header('Origin')))
      return c.json({ success: false, code: 'aws_web_origin_invalid' }, 403);
    if (c.req.method !== 'POST')
      return c.json({ success: false, code: 'aws_web_method_invalid' }, 405);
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
  api.post('/derive', async (c) => {
    const input = await body(c, ['profile', 'region', 'host'], ['profile']);
    return c.json(
      await runner.derive({
        profile: profile(input),
        ...(input.region !== undefined ? { region: region(input) } : {}),
        ...(input.host !== undefined ? { host: host(input) } : {}),
      })
    );
  });
  api.post('/status', async (c) => {
    const input = await body(c, ['name']);
    return c.json(await runner.status(name(input)));
  });
  api.post('/review', async (c) => {
    const input = await body(c, NEW_ENVIRONMENT_FIELDS);
    return c.json(await runner.review(newEnvironment(input)));
  });
  api.post('/start', async (c) => {
    const input = await body(c, NEW_ENVIRONMENT_FIELDS);
    return c.json(runner.startNew(newEnvironment(input)), 202);
  });
  api.post('/continue', async (c) => {
    const input = await body(c, ['name', 'confirmed'], ['name']);
    if (input.confirmed !== undefined && typeof input.confirmed !== 'boolean')
      fail('aws_web_body_invalid');
    return c.json(runner.continueExisting(name(input), input.confirmed === true), 202);
  });
  api.post('/issue-admin', async (c) => {
    const input = await body(c, ['name', 'email']);
    // The setup URL is in this one response body and nowhere else (no-store is set above).
    return c.json(await runner.issueAdmin(name(input), email(input)));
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
