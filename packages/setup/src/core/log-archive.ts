import { createHash, scrypt } from 'node:crypto';
import {
  assertLogArchiveTableLocations,
  inspectLogArchiveTable,
  logArchivePhysicalFingerprint,
  type IcebergLoadedTable,
} from '@authrim/ar-lib-logging/iceberg';
import {
  LOG_ARCHIVE_FIELDS,
  LOG_ARCHIVE_STREAM_SCHEMA,
} from '@authrim/ar-lib-logging/iceberg/schema';
import {
  assertLogArchiveImplemented,
  assertLogArchiveLockMatches,
  LOG_ARCHIVE_MAINTENANCE_POLICY_DIGEST,
  type LogArchiveConfig,
  type LogArchiveLock,
  type LogArchiveMaintenanceCredential,
} from './log-archive-config.js';
import { cfProfileTokenAccount, cfProfileTokenOps } from './cf-session.js';
import type {
  ProvisioningResourceCheckpoint,
  ProvisioningResourceIdentity,
} from './provisioning-intent.js';

/** Shared name contract for manual verification and automatic issuance. */
/** How often the Pipeline sink commits a file to the Iceberg table (rows are readable after it). */
export const LOG_ARCHIVE_SINK_ROLL_INTERVAL_SECONDS = 300;

export const LOG_ARCHIVE_CATALOG_PERMISSION_PATTERNS = {
  catalogRead: /catalog.*read/iu,
  sqlRead: /sql.*read/iu,
  storageRead: /r2.*storage.*read/iu,
  catalogWrite: /catalog.*(?:write|edit)/iu,
  storageWrite: /r2.*storage.*(?:write|edit)/iu,
};

export const LOG_ARCHIVE_SCHEMA_DIGEST = createHash('sha256')
  .update(JSON.stringify(LOG_ARCHIVE_FIELDS))
  .digest('hex');
const SQL_NAME = /^[a-z][a-z0-9_]{0,127}$/u;
const ACCOUNT_ID = /^[a-f0-9]{32}$/u;

export interface LogArchivePlan {
  schemaDigest: string;
  resources: ProvisioningResourceIdentity[];
  streamBody?: Record<string, unknown>;
  sinkBody?: Record<string, unknown>;
  pipelineBody?: Record<string, unknown>;
}

/** Pure plan: never requests credentials, creates resources, or changes billing. */
export function planLogArchive(environment: string, archive: LogArchiveConfig): LogArchivePlan {
  const stem = `${environment.replaceAll('-', '_')}_logs_${archive.storageGeneration.replaceAll('-', '')}`;
  if (!SQL_NAME.test(stem)) throw new Error('log_archive_resource_name_invalid');
  const resources: ProvisioningResourceIdentity[] = [
    { kind: 'r2', binding: 'LOG_ARCHIVE', name: archive.bucketName },
    { kind: 'catalog', binding: 'LOG_ARCHIVE_CATALOG', name: archive.bucketName },
  ];
  if (archive.mode === 'scheduled') return { schemaDigest: LOG_ARCHIVE_SCHEMA_DIGEST, resources };
  const stream = `${stem}_stream`;
  const sink = `${stem}_sink`;
  const pipeline = `${stem}_pipeline`;
  resources.push(
    { kind: 'stream', binding: 'LOG_ARCHIVE_STREAM', name: stream },
    { kind: 'sink', binding: 'LOG_ARCHIVE_SINK', name: sink },
    { kind: 'pipeline', binding: 'LOG_ARCHIVE_PIPELINE', name: pipeline }
  );
  return {
    schemaDigest: LOG_ARCHIVE_SCHEMA_DIGEST,
    resources,
    streamBody: {
      name: stream,
      format: { type: 'json', unstructured: false },
      http: { enabled: false, authentication: true },
      worker_binding: { enabled: true },
      schema: LOG_ARCHIVE_STREAM_SCHEMA,
    },
    // The API enum differs from Wrangler's current --type basin-catalog spelling.
    sinkBody: {
      name: sink,
      type: 'r2_data_catalog',
      schema: LOG_ARCHIVE_STREAM_SCHEMA,
      format: { type: 'parquet', compression: 'zstd' },
      config: {
        bucket: archive.bucketName,
        namespace: archive.namespace,
        table_name: archive.tableName,
        rolling_policy: {
          file_size_bytes: 100 * 1024 * 1024,
          interval_seconds: LOG_ARCHIVE_SINK_ROLL_INTERVAL_SECONDS,
        },
      },
    },
    pipelineBody: { name: pipeline, sql: `INSERT INTO ${sink} SELECT * FROM ${stream}` },
  };
}

/** A D1/R2-only lock must never finish an interrupted archive setup. */
export function hasCompleteLogArchiveState(input: {
  environment: string;
  archive?: LogArchiveConfig;
  resource?: LogArchiveLock;
  checkpoints?: Readonly<Record<string, ProvisioningResourceCheckpoint>>;
}): boolean {
  if (!input.archive) return false;
  try {
    assertLogArchiveLockMatches(input.archive, input.resource);
  } catch {
    return false;
  }
  const locked = input.resource!;
  if (locked.schemaDigest !== LOG_ARCHIVE_SCHEMA_DIGEST) return false;
  if (!input.checkpoints) return true;
  const plan = planLogArchive(input.environment, input.archive);
  for (const identity of plan.resources.filter((resource) => resource.kind !== 'r2')) {
    const checkpoint = input.checkpoints[`${identity.kind}:${identity.binding}`];
    const resource =
      identity.kind === 'catalog'
        ? locked.catalog
        : identity.kind === 'stream'
          ? locked.stream
          : identity.kind === 'sink'
            ? locked.sink
            : locked.pipeline;
    if (
      !resource ||
      checkpoint?.state !== 'created' ||
      checkpoint.name !== identity.name ||
      checkpoint.id !== resource.id
    )
      return false;
    if (identity.kind !== 'catalog' && !checkpoint.configurationDigest) return false;
  }
  return true;
}

/** What Cloudflare said about a refused request. Only fixed labels, numbers and a redacted text. */
export interface LogArchiveFailureDetail {
  /** Which call failed, as a fixed label (never a path: paths hold resource ids). */
  step: string;
  /** Cloudflare's error codes and, when safe to show, their redacted messages. */
  cloudflare: Array<{ code?: number; message?: string }>;
}

/**
 * The fixed label of the call a path belongs to, so a refusal says which step Cloudflare refused
 * (a token check, enabling the Catalog, creating the stream, ...) instead of one code for all.
 */
export function logArchiveStepLabel(path: string): string {
  const bare = path.split('?')[0];
  if (bare === 'tokens/verify') return 'token_verify';
  if (bare === 'tokens/permission_groups') return 'token_permission_groups';
  if (bare.startsWith('tokens/')) return 'token_policy_read';
  if (bare.startsWith('basin-catalog/')) {
    if (bare.endsWith('/enable')) return 'catalog_enable';
    if (bare.endsWith('/disable')) return 'catalog_disable';
    // The credential upsert carries a token in its body: codes only, never Cloudflare's text.
    if (bare.endsWith('/credential')) return 'catalog_credential';
    if (!bare.includes('/maintenance-configs')) return 'catalog_read';
    return bare.includes('/namespaces/') ? 'table_maintenance' : 'catalog_maintenance';
  }
  const pipeline = /^pipelines\/v1\/(streams|sinks|pipelines)(?:\/|$)/u.exec(bare);
  if (pipeline) return `pipeline_${pipeline[1].slice(0, -1)}`;
  return 'cloudflare_api';
}

/**
 * Everything but letters and digits is removed on both sides of the comparison, so a credential
 * that something (a space, a dash, a dot) was put inside of is still found.
 */
const TEXT_SEPARATORS = /[^A-Za-z0-9]/gu;
const TEXT_WHITESPACE = /\s+/gu;

/**
 * Whether a copy of the credential is in the text split by separators: more copies once the
 * separators are ignored than copies that are whole. A credential with no letters or digits
 * (symbols, another script) is compared with only its whitespace ignored.
 */
function hasSplitCopy(text: string, credential: string): boolean {
  const strip = credential.replace(TEXT_SEPARATORS, '') ? TEXT_SEPARATORS : TEXT_WHITESPACE;
  const bare = credential.replace(strip, '');
  if (!bare) return false;
  return text.replace(strip, '').split(bare).length > text.split(credential).length;
}

/** Longest Cloudflare message that is read at all; a longer one is dropped, the code is kept. */
const MAX_CLOUDFLARE_TEXT_TO_SCAN = 1000;

/**
 * The steps whose Cloudflare text may be shown. Anything not listed here (the Pipeline sink, which
 * carries a credential, and any step added later or not recognised) shows codes only: showing
 * text is opted into, never the default.
 */
const STEPS_WITH_CLOUDFLARE_TEXT = new Set([
  'token_verify',
  'token_permission_groups',
  'token_policy_read',
  'catalog_read',
  'catalog_enable',
  'catalog_disable',
  'catalog_maintenance',
  'table_maintenance',
  'pipeline_stream',
  'pipeline_pipeline',
]);

/**
 * The credential values a request carries: its tokens and any secret-looking field of its body.
 * Cloudflare's text is stripped of exactly these first, so a value is removed whatever its length
 * or alphabet, then pattern redaction catches what the request did not carry.
 */
function credentialValues(tokens: readonly string[], body: unknown): string[] {
  const values = new Set(tokens.filter((value) => value.length > 0));
  const visit = (value: unknown, depth: number) => {
    if (depth > 4 || typeof value !== 'object' || value === null) return;
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === 'string' && /token|secret|password|credential|key/iu.test(key)) {
        if (child.length > 0) values.add(child);
      } else visit(child, depth + 1);
    }
  };
  visit(body, 0);
  return [...values].sort((left, right) => right.length - left.length);
}

/**
 * A message Cloudflare returned, made safe to print: the request's own credentials, bearer
 * values, JWT-shaped and token-like runs removed; one line; short.
 */
function redactCloudflareText(value: unknown, credentials: readonly string[]): string | undefined {
  if (typeof value !== 'string') return undefined;
  // A text this long is not a diagnosis. It is left out whole rather than cut first (a cut could
  // leave part of a credential) or scanned (the patterns below are quadratic on long runs).
  if (value.length > MAX_CLOUDFLARE_TEXT_TO_SCAN) return undefined;
  // Whitespace is collapsed first, so every later step reads the text as it will be printed. A
  // message with control or format characters (zero-width ones included) is never a diagnosis.
  const oneLine = value.replace(/\s+/gu, ' ').trim();
  if (/[\p{Cc}\p{Cf}]/u.test(oneLine)) return undefined;
  // A credential split by whitespace or any other separator would slip past an exact match. Each
  // credential is checked on its own, before anything is replaced (a short credential replaced
  // inside a longer one would hide the longer one); a split copy drops the message whole, even
  // when another copy is whole.
  if (credentials.some((credential) => hasSplitCopy(oneLine, credential))) return undefined;
  let text = oneLine;
  for (const credential of credentials) text = text.split(credential).join('[redacted]');
  text = text
    .replace(/\bBearer\s+\S+/giu, 'Bearer [redacted]')
    .replace(/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu, '[redacted]')
    .replace(/[A-Za-z0-9+/=_-]{24,}/gu, '[redacted]');
  // What is printed is checked once more: a replacement puts `[redacted]` between its neighbours,
  // which can join them into a credential that was not in the text (`prefix` + `abc` + `suffix`
  // around a short credential). Nothing that is left may contain one, whole or split.
  if (credentials.some((credential) => text.includes(credential) || hasSplitCopy(text, credential)))
    return undefined;
  text = text.slice(0, 200).trim();
  return text || undefined;
}

function cloudflareErrorsFrom(
  step: string,
  errors: unknown,
  credentials: readonly string[]
): LogArchiveFailureDetail['cloudflare'] {
  if (!Array.isArray(errors)) return [];
  const showText = STEPS_WITH_CLOUDFLARE_TEXT.has(step);
  return errors.slice(0, 3).flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { code, message } = entry as { code?: unknown; message?: unknown };
    const text = showText ? redactCloudflareText(message, credentials) : undefined;
    const safe = {
      ...(typeof code === 'number' && Number.isFinite(code) ? { code } : {}),
      ...(text ? { message: text } : {}),
    };
    return Object.keys(safe).length ? [safe] : [];
  });
}

/** One line for logs and the CLI: which step, which HTTP status, what Cloudflare said. */
export function formatLogArchiveFailure(status: number, detail: LogArchiveFailureDetail): string {
  const said = detail.cloudflare
    .map((entry) =>
      [entry.code === undefined ? '' : `code ${entry.code}`, entry.message ?? '']
        .filter(Boolean)
        .join(': ')
    )
    .filter(Boolean)
    .join('; ');
  return `step ${detail.step}, HTTP ${status}${said ? `, Cloudflare: ${said}` : ''}`;
}

export class LogArchiveApiError extends Error {
  /** The stable code; `message` also carries the detail, so match on `code`. */
  readonly code: string;
  constructor(
    readonly status: number,
    code: string,
    readonly detail?: LogArchiveFailureDetail,
    /** Cloudflare's numeric error codes of a 404 (e.g. 40402: the catalog exists but is inactive). */
    readonly providerCodes: readonly number[] = []
  ) {
    super(detail ? `${code} (${formatLogArchiveFailure(status, detail)})` : code);
    this.code = code;
  }
}

/**
 * Does not retry mutations after an ambiguous response. The provisioning WAL owns recovery.
 * The one retry it makes is after a 401 on its own credential, which Cloudflare refused before
 * acting: a Wrangler OAuth token lasts an hour and can expire in the middle of a long run, so
 * `refreshToken` (when given) is asked for the current one and the call is sent once more.
 */
export class LogArchiveApi {
  constructor(
    readonly accountId: string,
    private token: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly refreshToken?: () => Promise<string | null | undefined>
  ) {
    if (!ACCOUNT_ID.test(accountId) || !token.trim())
      throw new Error('log_archive_cloudflare_credentials_invalid');
  }

  async request<T>(
    path: string,
    method = 'GET',
    body?: unknown,
    explicitToken?: string
  ): Promise<T> {
    const send = (bearer: string) =>
      this.fetcher(`https://api.cloudflare.com/client/v4/accounts/${this.accountId}/${path}`, {
        method,
        headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      });
    const staleToken = this.token;
    let token = explicitToken ?? this.token;
    let response = await send(token);
    if (response.status === 401 && explicitToken === undefined && this.refreshToken) {
      const fresh = (await this.refreshToken().catch(() => null))?.trim();
      if (fresh && fresh !== token) {
        this.token = fresh;
        token = fresh;
        response = await send(token);
      }
    }
    if (response.status === 404) {
      // Only numeric codes are kept: they tell an inactive catalog (40402) from a missing one.
      let providerCodes: number[] = [];
      try {
        const errors = object(await response.json()).errors;
        if (Array.isArray(errors))
          providerCodes = errors
            .map((entry) => object(entry).code)
            .filter((code): code is number => typeof code === 'number');
      } catch {
        // A 404 without a JSON body is still a plain not-found.
      }
      throw new LogArchiveApiError(404, 'log_archive_resource_not_found', undefined, providerCodes);
    }
    if (response.status === 204 && response.ok) return undefined as T;
    const step = logArchiveStepLabel(path);
    let payload: { success?: boolean; result?: T; errors?: unknown };
    try {
      // A body that is not an object (`null`, a string) is an answer that proves nothing.
      const parsed: unknown = await response.json();
      payload = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as typeof payload;
    } catch {
      throw new LogArchiveApiError(response.status, 'log_archive_cloudflare_response_invalid', {
        step,
        cloudflare: [],
      });
    }
    if (
      !response.ok ||
      payload.success !== true ||
      (payload.result === undefined &&
        method !== 'DELETE' &&
        !path.split('?')[0].endsWith('/disable') &&
        !path.split('?')[0].endsWith('/delete') &&
        !path.split('?')[0].endsWith('/credential'))
    ) {
      // The provider's text is never passed on as it is: Sink errors can contain credentials. Only
      // numeric codes and a redacted, short message of steps that carry no credential are kept.
      throw new LogArchiveApiError(
        response.status,
        response.status === 401
          ? 'log_archive_cloudflare_authentication_failed'
          : response.status === 403
            ? 'log_archive_permission_required'
            : 'log_archive_cloudflare_request_failed',
        {
          step,
          cloudflare: cloudflareErrorsFrom(
            step,
            payload.errors,
            credentialValues([staleToken, this.token, token], body)
          ),
        }
      );
    }
    return payload.result as T;
  }

  /**
   * Token policy reads: as setup's cf profile while its session is in use for this account (the
   * session token cannot read API tokens: an OAuth session cannot grant that), else over HTTP with
   * this API's own credential.
   */
  private async readTokenPolicies(): Promise<{
    groups: () => Promise<Array<{ id: string; name: string }>>;
    token: (id: string) => Promise<{
      policies: Array<{
        effect: string;
        permission_groups: Array<{ id: string; name?: string }>;
        resources: Record<string, string>;
      }>;
    }>;
  }> {
    if (cfProfileTokenAccount() !== this.accountId) {
      return {
        groups: () =>
          this.request<Array<{ id: string; name: string }>>(
            'tokens/permission_groups?scope=com.cloudflare.api.account'
          ),
        token: (id) => this.request(`tokens/${encodeURIComponent(id)}`),
      };
    }
    const ops = cfProfileTokenOps(this.accountId);
    const viaCf = async <T>(
      step: string,
      run: () => Promise<unknown>,
      valid: (value: unknown) => value is T
    ) => {
      let value: unknown;
      try {
        value = await run();
      } catch {
        throw new LogArchiveApiError(0, 'log_archive_cloudflare_request_failed', {
          step,
          cloudflare: [],
        });
      }
      if (!valid(value))
        throw new LogArchiveApiError(0, 'log_archive_cloudflare_response_invalid', {
          step,
          cloudflare: [],
        });
      return value;
    };
    return {
      groups: async () =>
        (
          await viaCf('token_permission_groups', () => ops.permissionGroups(), Array.isArray)
        ).flatMap((entry: unknown) => {
          const group = object(entry);
          return typeof group.id === 'string' &&
            typeof group.name === 'string' &&
            Array.isArray(group.scopes) &&
            group.scopes.includes('com.cloudflare.api.account')
            ? [{ id: group.id, name: group.name }]
            : [];
        }),
      token: (id) =>
        viaCf(
          'token_policy_read',
          () => ops.get(id),
          (
            value
          ): value is {
            policies: Array<{
              effect: string;
              permission_groups: Array<{ id: string; name?: string }>;
              resources: Record<string, string>;
            }>;
          } => Array.isArray(object(value).policies)
        ),
    };
  }

  /**
   * `inspectPolicies: false` only proves each token is active and distinct, using the token itself.
   * Policy inspection reads `tokens/{id}` (see `readTokenPolicies`), which a Wrangler OAuth login
   * cannot do (it lacks API Tokens Read). Callers may skip it only for tokens whose exact
   * policy was already verified when they were issued and whose values are still bound to that
   * issuance by fingerprint. If a token's policy is edited after issuance, this check will not
   * notice: re-verify with a credential that can read tokens, or reissue.
   */
  async verifyCatalogCredentials(
    readToken: string,
    writeToken: string,
    sinkToken?: string,
    options: {
      inspectPolicies?: boolean;
      /** Write credentials Setup did not issue (e.g. the cold archive's): always policy-inspected. */
      extraWriteTokens?: readonly string[];
      /** false: also skip policy inspection of the extra tokens (issued by Setup, already verified). */
      inspectExtraPolicies?: boolean;
    } = {}
  ): Promise<void> {
    const extra = options.extraWriteTokens ?? [];
    const inspectExtra = extra.length > 0 && options.inspectExtraPolicies !== false;
    const inspectPolicies = options.inspectPolicies !== false || inspectExtra;
    const policyReader = inspectPolicies ? await this.readTokenPolicies() : null;
    const groups = policyReader ? await policyReader.groups() : [];
    const groupNames = new Map(groups.map((group) => [group.id, group.name]));
    const tokenIds = new Set<string>();
    for (const [role, token] of [
      ['read', readToken],
      ['write', writeToken],
      ...(sinkToken ? [['write', sinkToken] as const] : []),
      ...extra.map((token) => ['write', token] as const),
    ] as const) {
      const verified = await this.request<{ id: string; status: string }>(
        'tokens/verify',
        'GET',
        undefined,
        token
      );
      if (verified.status !== 'active' || !verified.id)
        throw new Error('log_archive_catalog_token_inactive');
      if (tokenIds.has(verified.id))
        throw new Error('log_archive_distinct_catalog_token_ids_required');
      tokenIds.add(verified.id);
      // Tokens Setup issued itself were inspected at issuance; only the extra ones always are.
      if (options.inspectPolicies === false && (!extra.includes(token) || !inspectExtra)) continue;
      if (!policyReader) throw new Error('log_archive_catalog_token_policy_unread');
      const record = await policyReader.token(verified.id);
      const allowed = record.policies.filter((policy) => policy.effect === 'allow');
      if (
        allowed.length === 0 ||
        allowed.some(
          (policy) => !Object.keys(policy.resources).some((key) => key.includes(this.accountId))
        )
      )
        throw new Error('log_archive_catalog_token_account_mismatch');
      const permissions = allowed.flatMap((policy) =>
        policy.permission_groups.map((group) => group.name ?? groupNames.get(group.id) ?? 'unknown')
      );
      if (permissions.includes('unknown'))
        throw new Error('log_archive_catalog_token_permission_unknown');
      if (role === 'read') {
        if (
          permissions.some((name) => /write|edit|admin/iu.test(name)) ||
          !permissions.some((name) =>
            LOG_ARCHIVE_CATALOG_PERMISSION_PATTERNS.catalogRead.test(name)
          ) ||
          !permissions.some((name) => LOG_ARCHIVE_CATALOG_PERMISSION_PATTERNS.sqlRead.test(name)) ||
          !permissions.some((name) =>
            LOG_ARCHIVE_CATALOG_PERMISSION_PATTERNS.storageRead.test(name)
          )
        )
          throw new Error('log_archive_catalog_read_token_not_read_only');
      } else if (
        !permissions.some((name) =>
          LOG_ARCHIVE_CATALOG_PERMISSION_PATTERNS.catalogWrite.test(name)
        ) ||
        !permissions.some((name) => LOG_ARCHIVE_CATALOG_PERMISSION_PATTERNS.storageWrite.test(name))
      )
        throw new Error('log_archive_catalog_write_token_permission_missing');
    }
  }
}

type RemoteResource = { id: string; name: string; [key: string]: unknown };
export interface LogArchiveProvisionOptions {
  environment: string;
  archive: LogArchiveConfig;
  api: LogArchiveApi;
  catalogReadToken: string;
  catalogWriteToken: string;
  catalogSinkToken?: string;
  /** The tokens' exact policies were verified when Setup issued them; see `verifyCatalogCredentials`. */
  catalogPolicyVerified?: boolean;
  /** The Catalog maintenance credential a previous run recorded; lets a re-run skip the upsert. */
  maintenanceCredential?: LogArchiveMaintenanceCredential;
  checkpoints: Readonly<Record<string, ProvisioningResourceCheckpoint>>;
  checkpoint: (resource: ProvisioningResourceCheckpoint) => Promise<void>;
  /** R2 ownership must be verified with the existing marker + creation_date implementation. */
  assertBucketOwned: () => Promise<void>;
  /** The owned bucket's creation_date; catalog entries older than it belong to an earlier bucket. */
  bucketCreationDate?: string;
  /** The scheduled writer creates the table through the same Iceberg schema/client as runtime. */
  prepareScheduledTable: (catalog: { catalogUri: string; warehouse: string }) => Promise<void>;
  loadArchiveTable: () => Promise<IcebergLoadedTable>;
  onProgress?: (message: string) => void;
  readinessTimeoutMs?: number;
  waitForReadiness?: (milliseconds: number) => Promise<void>;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}
function assertRemoteMatches(
  kind: string,
  remote: RemoteResource,
  body: Record<string, unknown>
): void {
  if (!remote.id || remote.name !== body.name)
    throw new Error('log_archive_remote_identity_mismatch');
  if (kind === 'stream') {
    const fields = object(remote.schema).fields;
    const normalized = Array.isArray(fields)
      ? fields.map((field) => {
          const value = object(field);
          return { name: value.name, type: value.type, required: value.required === true };
        })
      : undefined;
    if (
      !sameJson(normalized, LOG_ARCHIVE_STREAM_SCHEMA.fields) ||
      object(remote.http).enabled !== false ||
      object(remote.worker_binding).enabled !== true
    )
      throw new Error('log_archive_stream_schema_or_ingress_mismatch');
  } else if (kind === 'sink') {
    const actual = object(remote.config),
      expected = object(body.config);
    if (
      remote.type !== 'r2_data_catalog' ||
      object(remote.format).type !== 'parquet' ||
      object(remote.format).compression !== 'zstd' ||
      ['bucket', 'namespace', 'table_name'].some((key) => actual[key] !== expected[key])
    )
      throw new Error('log_archive_sink_configuration_mismatch');
  } else if (kind === 'pipeline' && remote.sql !== body.sql)
    throw new Error('log_archive_pipeline_sql_mismatch');
}

async function provisionPipelineResource(
  options: LogArchiveProvisionOptions,
  identity: ProvisioningResourceIdentity,
  body: Record<string, unknown>
): Promise<{ id: string; name: string }> {
  // Sink configuration includes a credential. Keep its immutable resume fingerprint
  // memory-hard, with a stable resource-specific salt, without storing the credential.
  const configurationDigest = await new Promise<string>((resolve, reject) => {
    scrypt(
      JSON.stringify(body),
      ['authrim-log-archive-config-v1', options.api.accountId, identity.kind, identity.name].join(
        '\0'
      ),
      32,
      { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
      (error, key) => {
        if (error) reject(error);
        else resolve(key.toString('hex'));
      }
    );
  });
  identity = {
    ...identity,
    configurationDigest,
  };
  const endpoint = `pipelines/v1/${identity.kind}s`;
  const prior = options.checkpoints[`${identity.kind}:${identity.binding}`];
  if (
    prior &&
    (prior.name !== identity.name ||
      prior.kind !== identity.kind ||
      prior.configurationDigest !== identity.configurationDigest)
  )
    throw new Error('log_archive_checkpoint_identity_changed');
  if (prior?.state === 'identified' || prior?.state === 'created') {
    if (!prior.id) throw new Error('log_archive_checkpoint_id_missing');
    const remote = await options.api.request<RemoteResource>(
      `${endpoint}/${encodeURIComponent(prior.id)}`
    );
    assertRemoteMatches(identity.kind, remote, body);
    await options.checkpoint({ ...identity, id: remote.id, state: 'created' });
    return { id: remote.id, name: remote.name };
  }
  // A request-issued checkpoint without an ID cannot prove ownership, even if names match.
  if (prior?.state === 'create_issued')
    throw new Error('log_archive_ambiguous_create_requires_recovery');
  const existing = await options.api.request<RemoteResource[]>(
    `${endpoint}?name=${encodeURIComponent(identity.name)}&per_page=100`
  );
  if (!Array.isArray(existing) || existing.some((item) => item.name === identity.name))
    throw new Error('log_archive_resource_already_exists_without_ownership');
  await options.checkpoint({ ...identity, state: 'create_issued' });
  let created: RemoteResource;
  try {
    created = await options.api.request<RemoteResource>(endpoint, 'POST', body);
  } catch (error) {
    if (error instanceof LogArchiveApiError && [400, 401, 403, 404, 422].includes(error.status))
      await options.checkpoint({ ...identity, state: 'create_rejected' });
    throw error;
  }
  if (!created.id || created.name !== identity.name)
    throw new Error('log_archive_create_identity_invalid');
  await options.checkpoint({ ...identity, id: created.id, state: 'identified' });
  const remote = await options.api.request<RemoteResource>(
    `${endpoint}/${encodeURIComponent(created.id)}`
  );
  assertRemoteMatches(identity.kind, remote, body);
  await options.checkpoint({ ...identity, id: created.id, state: 'created' });
  return { id: created.id, name: created.name };
}

export async function preflightLogArchive(
  options: Pick<
    LogArchiveProvisionOptions,
    | 'archive'
    | 'api'
    | 'catalogReadToken'
    | 'catalogWriteToken'
    | 'catalogSinkToken'
    | 'catalogPolicyVerified'
    | 'onProgress'
  >
): Promise<void> {
  assertLogArchiveImplemented(options.archive);
  if (
    !options.catalogReadToken.trim() ||
    !options.catalogWriteToken.trim() ||
    options.catalogReadToken === options.catalogWriteToken
  )
    throw new Error('log_archive_distinct_catalog_credentials_required');
  if (options.archive.mode === 'pipeline') {
    if (
      !options.catalogSinkToken?.trim() ||
      options.catalogSinkToken === options.catalogReadToken ||
      options.catalogSinkToken === options.catalogWriteToken
    )
      throw new Error('log_archive_distinct_sink_credential_required');
  }
  await options.api.verifyCatalogCredentials(
    options.catalogReadToken,
    options.catalogWriteToken,
    options.archive.mode === 'pipeline' ? options.catalogSinkToken : undefined,
    options.catalogPolicyVerified ? { inspectPolicies: false } : undefined
  );
}

export interface LogArchiveCatalogCredentialOptions {
  api: LogArchiveApi;
  bucketName: string;
  /** Registered as the Catalog's maintenance service credential (Catalog Write + Storage Write). */
  catalogWriteToken: string;
  recorded?: LogArchiveMaintenanceCredential;
  onProgress?: (message: string) => void;
}

/**
 * Provider compaction is a Catalog-level service that runs with a credential the account hands
 * over; without one every table reports `next_eligible_reason: no_credential` and nothing is
 * compacted, whatever the table policy says. Wrangler sets it through
 * `POST basin-catalog/{bucket}/credential {token}` (an upsert), which is what this does.
 * Setup reuses the issued Catalog write token: it carries exactly the required permission
 * groups, it is the only write-capable token kept after bootstrap, and re-registering it after a
 * rotation keeps the provider's copy current. Only the token's ID is recorded; the value never is.
 */
export async function ensureLogArchiveCatalogCredential(
  options: LogArchiveCatalogCredentialOptions
): Promise<LogArchiveMaintenanceCredential> {
  if (!options.catalogWriteToken.trim())
    throw new Error('log_archive_distinct_catalog_credentials_required');
  const catalogPath = `basin-catalog/${encodeURIComponent(options.bucketName)}`;
  const configsPath = `${catalogPath}/maintenance-configs`;
  const status = async (): Promise<string | undefined> => {
    const current = await options.api.request<Record<string, unknown>>(configsPath);
    const value = object(current).credential_status;
    return typeof value === 'string' ? value : undefined;
  };
  const verified = await options.api.request<{ id?: string; status?: string }>(
    'tokens/verify',
    'GET',
    undefined,
    options.catalogWriteToken
  );
  if (verified.status !== 'active' || !verified.id || !/^[a-f0-9]{32}$/u.test(verified.id))
    throw new Error('log_archive_catalog_token_inactive');
  const before = await status();
  if (before === 'present' && options.recorded?.tokenId === verified.id) return options.recorded;
  options.onProgress?.(
    before === 'present'
      ? 'Re-registering the Catalog maintenance credential with the current write token...'
      : 'Registering the Catalog maintenance credential so provider compaction can run...'
  );
  await options.api.request(`${catalogPath}/credential`, 'POST', {
    token: options.catalogWriteToken,
  });
  if ((await status()) !== 'present')
    throw new Error('log_archive_catalog_maintenance_credential_absent');
  return {
    tokenId: verified.id,
    source: 'catalog_write_token',
    status: 'present',
    registeredAt: new Date().toISOString(),
  };
}

/**
 * The table's view of the Catalog credential. A table that still says `no_credential` after the
 * Catalog reported the credential present will never be compacted, so it is a failure, not a wait.
 */
export async function assertTableCompactionHasCredential(
  api: LogArchiveApi,
  table: { bucketName: string; namespace: string; tableName: string }
): Promise<void> {
  const path = `basin-catalog/${encodeURIComponent(table.bucketName)}/namespaces/${encodeURIComponent(table.namespace)}/tables/${encodeURIComponent(table.tableName)}/maintenance-configs`;
  const current = await api.request<{ maintenance_config?: Record<string, unknown> }>(path);
  const compaction = object(object(current.maintenance_config).compaction);
  if (compaction.next_eligible_reason === 'no_credential')
    throw new Error('log_archive_provider_compaction_credential_missing');
}

async function configureOwnedTableMaintenance(
  options: LogArchiveProvisionOptions
): Promise<LogArchiveLock['maintenance']> {
  const archive = options.archive;
  // Catalog-level first: the table policy below is inert until the service has a credential.
  const credential = await ensureLogArchiveCatalogCredential({
    api: options.api,
    bucketName: archive.bucketName,
    catalogWriteToken: options.catalogWriteToken,
    recorded: options.maintenanceCredential,
    onProgress: options.onProgress,
  });
  const path = `basin-catalog/${encodeURIComponent(archive.bucketName)}/namespaces/${encodeURIComponent(archive.namespace)}/tables/${encodeURIComponent(archive.tableName)}/maintenance-configs`;
  const deadline = Date.now() + (options.readinessTimeoutMs ?? 5 * 60_000);
  let lastProgressAt: number | undefined;
  let before: { maintenance_config: Record<string, unknown> };
  while (true) {
    try {
      before = await options.api.request<{ maintenance_config: Record<string, unknown> }>(path);
      break;
    } catch (error) {
      if (!(error instanceof LogArchiveApiError) || error.status !== 404) throw error;
      if (Date.now() >= deadline)
        throw new Error('log_archive_table_initialization_pending_retry_setup');
      if (lastProgressAt === undefined || Date.now() - lastProgressAt >= 30_000) {
        options.onProgress?.('Waiting for the owned Iceberg table to initialize...');
        lastProgressAt = Date.now();
      }
      await (
        options.waitForReadiness ??
        ((milliseconds) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)))
      )(Math.min(2500, deadline - Date.now()));
    }
  }
  const previous = object(before.maintenance_config.snapshot_expiration);
  const previousCompaction = object(before.maintenance_config.compaction);
  if (
    previous.state !== 'disabled' ||
    previous.next_eligible_at !== null ||
    previousCompaction.state !== 'enabled' ||
    previousCompaction.target_size_mb !== '64'
  )
    await options.api.request(path, 'POST', {
      compaction: { state: 'enabled', target_size_mb: '64' },
      snapshot_expiration: {
        state: 'disabled',
        max_snapshot_age: previous.max_snapshot_age ?? '30d',
        min_snapshots_to_keep: previous.min_snapshots_to_keep ?? 5,
      },
    });
  const after = await options.api.request<{ maintenance_config: Record<string, unknown> }>(path);
  const snapshot = object(after.maintenance_config.snapshot_expiration);
  if (snapshot.state !== 'disabled' || snapshot.next_eligible_at !== null)
    throw new Error('log_archive_provider_snapshot_expiration_not_disabled');
  const compaction = object(after.maintenance_config.compaction);
  if (compaction.state !== 'enabled' || compaction.target_size_mb !== '64')
    throw new Error('log_archive_provider_compaction_not_enabled');
  // The credential was just confirmed present at the Catalog level; the table must agree.
  if (compaction.next_eligible_reason === 'no_credential')
    throw new Error('log_archive_provider_compaction_credential_missing');
  if (
    compaction.next_eligible_at !== undefined &&
    compaction.next_eligible_at !== null &&
    (typeof compaction.next_eligible_at !== 'string' ||
      !Number.isFinite(Date.parse(compaction.next_eligible_at)))
  )
    throw new Error('log_archive_provider_compaction_eligibility_invalid');
  // Public Basin APIs expose eligibility, not a reliable running-job inventory. This evidence
  // must not be confused with an activation probe proving no previously claimed executor runs.
  return {
    policyDigest: LOG_ARCHIVE_MAINTENANCE_POLICY_DIGEST,
    snapshotExpirationState: 'disabled',
    compactionState: 'enabled',
    compactionTargetSizeMb: 64,
    ...(compaction.next_eligible_at !== undefined
      ? { compactionNextEligibleAt: compaction.next_eligible_at as string | null }
      : {}),
    nextEligibleAt: null,
    inFlightJobs: 'unverified',
    credential,
  };
}

async function probeOwnedEmptyTable(
  options: LogArchiveProvisionOptions
): Promise<LogArchiveLock['activation']> {
  const loaded = await options.loadArchiveTable();
  const profile = inspectLogArchiveTable(loaded.metadata, options.archive.mode);
  assertLogArchiveTableLocations(loaded, options.archive.bucketName);
  const metadata = profile.metadata;
  if (
    (metadata['current-snapshot-id'] !== undefined &&
      metadata['current-snapshot-id'] !== null &&
      metadata['current-snapshot-id'] !== -1n &&
      String(metadata['current-snapshot-id']) !== '-1') ||
    (metadata.snapshots?.length ?? 0) !== 0
  ) {
    throw new Error('log_archive_initial_table_not_empty');
  }
  if (!loaded.metadataLocation) throw new Error('log_archive_metadata_location_missing');
  return {
    basis: 'new_owned_empty_table',
    tableUuid: metadata['table-uuid'],
    schemaId: metadata['current-schema-id'],
    specId: metadata['default-spec-id'],
    schemaSpecFingerprint: await logArchivePhysicalFingerprint(metadata),
    metadataLocation: loaded.metadataLocation,
    checkedAt: new Date().toISOString(),
  };
}

interface CatalogEntryPage {
  namespaces?: unknown;
  identifiers?: unknown;
  details?: unknown;
  next_page_token?: unknown;
}

const STALE_CATALOG_ENTRY_LIMIT = 1000;
/** Cloudflare's 404 code for a catalog that exists but is disabled ("Warehouse inactive"). */
const CATALOG_INACTIVE_CODE = 40402;
/** Cloudflare's 404 code for a bucket that never had a catalog ("Warehouse not found"). */
const CATALOG_MISSING_CODE = 40401;
const CATALOG_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/u;

/** An RFC 3339 instant with a zone whose date and time exist on the calendar, else NaN. */
function catalogTimestamp(value: unknown): number {
  if (typeof value !== 'string') return Number.NaN;
  const match = CATALOG_TIMESTAMP.exec(value);
  if (!match) return Number.NaN;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = match
    .slice(1)
    .map((part) => (part === undefined ? 0 : Number(part)));
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  )
    return Number.NaN;
  return Date.parse(value);
}

/**
 * Classifies a catalog read: present (active), inactive or missing; anything else throws.
 * Cloudflare reports a disabled catalog either as 200 with status "inactive" or as 404 code
 * 40402, and a bucket that never had one as 404 code 40401.
 */
async function readCatalogState(
  options: Pick<CatalogEnsureOptions, 'api'>,
  path: string
): Promise<
  | { state: 'present'; catalog: RemoteResource }
  | { state: 'inactive'; catalog?: RemoteResource }
  | { state: 'missing' }
> {
  try {
    const catalog = await options.api.request<RemoteResource>(path);
    const status = object(catalog).status;
    // The 200 form still names the catalog; the 40402 form does not.
    if (status === 'inactive') return { state: 'inactive', catalog };
    if (status !== 'active') throw new Error('log_archive_catalog_state_unknown');
    return { state: 'present', catalog };
  } catch (error) {
    if (error instanceof Error && error.message === 'log_archive_catalog_state_unknown')
      throw error;
    if (!(error instanceof LogArchiveApiError) || error.status !== 404) throw error;
    const codes = error.providerCodes;
    if (codes.length === 1 && codes[0] === CATALOG_INACTIVE_CODE) return { state: 'inactive' };
    if (codes.length === 1 && codes[0] === CATALOG_MISSING_CODE) return { state: 'missing' };
    throw new Error('log_archive_catalog_state_unknown');
  }
}

/**
 * Proves every namespace and table of the (active) catalog was created, and every table last
 * updated (a table never updated carries no update time), before the owned bucket was created. Anything newer, malformed or past the inventory
 * limit is refused. An empty catalog holds no table to lose and is accepted.
 */
async function assertCatalogPredatesBucket(
  options: CatalogEnsureOptions,
  path: string,
  bucketCreatedAt: number
): Promise<void> {
  const unproven = () => new Error('log_archive_catalog_ownership_unproven');
  const predates = (value: unknown) => catalogTimestamp(value) < bucketCreatedAt;
  const isName = (value: unknown, length: number): value is string[] =>
    Array.isArray(value) &&
    value.length === length &&
    value.every((part) => typeof part === 'string' && part.length > 0);
  let entries = 0;
  const count = () => {
    if (++entries > STALE_CATALOG_ENTRY_LIMIT) throw unproven();
  };
  const list = async (base: string, query: Record<string, string>): Promise<CatalogEntryPage[]> => {
    const pages: CatalogEntryPage[] = [];
    let token: string | undefined;
    do {
      const params = new URLSearchParams({ ...query, page_size: '1000', return_details: 'true' });
      if (token) params.set('page_token', token);
      const page = object(await options.api.request<CatalogEntryPage>(`${base}?${params}`));
      pages.push(page);
      const next = page.next_page_token;
      if (next !== undefined && next !== null && typeof next !== 'string') throw unproven();
      token = next || undefined;
      if (pages.length > STALE_CATALOG_ENTRY_LIMIT) throw unproven();
    } while (token);
    return pages;
  };
  const pending: string[][] = [[]];
  while (pending.length > 0) {
    const parent = pending.pop()!;
    const query: Record<string, string> =
      parent.length > 0 ? { parent: parent.join('\u001f') } : {};
    const seen = new Set<string>();
    for (const page of await list(`${path}/namespaces`, query)) {
      const { namespaces: names, details } = page;
      if (!Array.isArray(names) || !Array.isArray(details) || names.length !== details.length)
        throw unproven();
      for (const name of names) {
        if (!isName(name, parent.length + 1) || !sameJson(name.slice(0, -1), parent))
          throw unproven();
        const key = JSON.stringify(name);
        if (seen.has(key)) throw unproven();
        seen.add(key);
        const matches = details.map(object).filter((entry) => sameJson(entry.namespace, name));
        if (matches.length !== 1 || !predates(matches[0].created_at)) throw unproven();
        count();
        pending.push(name);
        const tablesPath = `${path}/namespaces/${encodeURIComponent(name.join('\u001f'))}/tables`;
        const tableNames = new Set<string>();
        const detailed = new Set<string>();
        for (const tables of await list(tablesPath, {})) {
          const { identifiers, details: tableDetails } = tables;
          if (
            !Array.isArray(identifiers) ||
            !Array.isArray(tableDetails) ||
            identifiers.length !== tableDetails.length
          )
            throw unproven();
          const pageNames = new Set<string>();
          for (const identifier of identifiers.map(object)) {
            if (
              typeof identifier.name !== 'string' ||
              !identifier.name ||
              !sameJson(identifier.namespace, name) ||
              tableNames.has(identifier.name)
            )
              throw unproven();
            tableNames.add(identifier.name);
            pageNames.add(identifier.name);
          }
          for (const table of tableDetails.map(object)) {
            const identifier = object(table.identifier);
            if (
              typeof identifier.name !== 'string' ||
              !pageNames.has(identifier.name) ||
              detailed.has(identifier.name) ||
              !sameJson(identifier.namespace, name) ||
              !predates(table.created_at) ||
              // Cloudflare leaves `updated_at` out (documented: null if never updated) for a table
              // nothing was committed to since its creation: its creation time is then its last
              // change. This relies on Cloudflare setting it on every commit.
              (table.updated_at !== undefined &&
                table.updated_at !== null &&
                !predates(table.updated_at))
            )
              throw unproven();
            detailed.add(identifier.name);
            count();
          }
        }
      }
    }
  }
}

/**
 * Removes a catalog left by an earlier bucket of the same name: a catalog outlives its bucket,
 * so deleting a bucket and creating one with the same name brings the old catalog and its table
 * entries back, while their data went with the old bucket. Called only when Setup holds no
 * record of enabling it. An inactive catalog cannot be listed, so it is enabled for the
 * inventory and disabled again when its entries are not all older than the owned bucket.
 *
 * Known limits: Cloudflare offers no conditional delete and lists only active catalogs, so this
 * assumes nothing writes to the catalog from the start of the inventory to the disable (an entry
 * updated after it was listed is not seen), and a process killed after the inventory enable
 * leaves a formerly inactive catalog active.
 */
async function removeStaleCatalog(
  options: CatalogEnsureOptions,
  path: string,
  catalog: RemoteResource | undefined
): Promise<void> {
  const bucketCreatedAt = catalogTimestamp(options.bucketCreationDate);
  if (!Number.isFinite(bucketCreatedAt)) throw new Error('log_archive_catalog_ownership_unproven');
  const warehouse = `${options.api.accountId}_${options.archive.bucketName}`;
  const reenabled = !catalog;
  try {
    if (!catalog) catalog = await options.api.request<RemoteResource>(`${path}/enable`, 'POST');
    if (!catalog.id || catalog.name !== warehouse)
      throw new Error('log_archive_catalog_response_invalid');
    await assertCatalogPredatesBucket(options, path, bucketCreatedAt);
  } catch (error) {
    // Put an inactive catalog back as it was found, also when the enable's answer was lost;
    // an active one was never changed.
    if (reenabled) {
      try {
        await options.api.request(`${path}/disable`, 'POST');
      } catch {
        // A rerun sees an active catalog and cannot tell it was inactive: say so and stop.
        throw new Error('log_archive_catalog_restore_failed_disable_it_manually', {
          cause: error,
        });
      }
    }
    throw error;
  }
  options.onProgress?.(
    `  Removing a Catalog left by an earlier bucket named ${options.archive.bucketName}...`
  );
  // Cloudflare answers the disable either with the catalog or with 204 and no body. Without an id
  // in the answer, the catalog is read again and must be the same one, inactive. The 40402 form
  // names no catalog, so it proves nothing and stops before the force delete.
  const disabled = object(await options.api.request<RemoteResource>(`${path}/disable`, 'POST'));
  let disabledId = disabled.id;
  if (disabledId === undefined) {
    const after = await readCatalogState(options, path);
    if (after.state !== 'inactive' || after.catalog === undefined)
      throw new Error('log_archive_catalog_ownership_unproven');
    const seen = object(after.catalog);
    if (seen.name !== warehouse) throw new Error('log_archive_catalog_ownership_unproven');
    disabledId = seen.id;
  }
  if (disabledId !== catalog.id) throw new Error('log_archive_catalog_ownership_unproven');
  await options.api.request(`${path}/delete?force=true`, 'POST');
  if ((await readCatalogState(options, path)).state !== 'missing')
    throw new Error('log_archive_stale_catalog_deletion_unconfirmed');
}

/** What the catalog ownership helpers need; a full provision option set satisfies it. */
export type CatalogEnsureOptions = Pick<
  LogArchiveProvisionOptions,
  'api' | 'checkpoints' | 'checkpoint' | 'bucketCreationDate' | 'onProgress'
> & { archive: { bucketName: string } };

/**
 * Enables the bucket's Data Catalog, or proves an existing one is the recorded one, removing a
 * catalog left by an earlier bucket of the same name. Used for the hot archive and the cold one.
 */
export async function ensureOwnedCatalog(
  options: CatalogEnsureOptions,
  identity: ProvisioningResourceIdentity
): Promise<{ catalog: RemoteResource; warehouse: string; catalogUri: string }> {
  const path = `basin-catalog/${encodeURIComponent(options.archive.bucketName)}`;
  const prior = options.checkpoints[`${identity.kind}:${identity.binding}`];
  const read = await readCatalogState(options, path);
  let catalog = read.state === 'present' ? read.catalog : undefined;
  let inactive = read.state === 'inactive';
  if ((catalog || inactive) && !prior?.id && prior?.state !== 'create_issued') {
    await removeStaleCatalog(options, path, catalog);
    catalog = undefined;
    inactive = false;
  }
  // A recorded catalog that is now disabled must not be silently re-enabled with its contents.
  if (inactive && prior?.id) throw new Error('log_archive_recorded_catalog_inactive');
  if (catalog) {
    if (
      !prior?.id ||
      !['identified', 'created'].includes(prior.state) ||
      prior.name !== identity.name ||
      prior.id !== catalog.id ||
      catalog.status !== 'active'
    )
      throw new Error('log_archive_catalog_ownership_unproven');
  } else {
    if (prior?.state === 'create_issued')
      throw new Error('log_archive_ambiguous_catalog_enable_requires_recovery');
    if (prior?.id) throw new Error('log_archive_catalog_recorded_but_missing');
    await options.checkpoint({ ...identity, state: 'create_issued' });
    try {
      catalog = await options.api.request<RemoteResource>(`${path}/enable`, 'POST');
    } catch (error) {
      if (error instanceof LogArchiveApiError && [400, 401, 403, 404, 422].includes(error.status))
        await options.checkpoint({ ...identity, state: 'create_rejected' });
      throw error;
    }
    if (!catalog.id || catalog.name !== `${options.api.accountId}_${options.archive.bucketName}`)
      throw new Error('log_archive_catalog_response_invalid');
    await options.checkpoint({ ...identity, id: catalog.id, state: 'identified' });
  }
  const warehouse = `${options.api.accountId}_${options.archive.bucketName}`;
  if (catalog.name !== warehouse) throw new Error('log_archive_catalog_warehouse_mismatch');
  await options.checkpoint({ ...identity, id: catalog.id, state: 'created' });
  const catalogUri = `https://catalog.cloudflarestorage.com/${options.api.accountId}/${options.archive.bucketName}`;
  return { catalog, warehouse, catalogUri };
}

export async function provisionLogArchive(
  options: LogArchiveProvisionOptions
): Promise<LogArchiveLock> {
  await preflightLogArchive(options);
  await options.assertBucketOwned();
  const plan = planLogArchive(options.environment, options.archive);
  const identity = plan.resources.find((resource) => resource.kind === 'catalog')!;
  const { catalog, warehouse, catalogUri } = await ensureOwnedCatalog(options, identity);
  const base: Omit<LogArchiveLock, 'maintenance' | 'activation'> = {
    mode: options.archive.mode,
    storageGeneration: options.archive.storageGeneration,
    activatedAt: options.archive.activatedAt,
    schemaVersion: options.archive.schemaVersion,
    schemaDigest: plan.schemaDigest,
    accountId: options.api.accountId,
    bucketName: options.archive.bucketName,
    namespace: options.archive.namespace,
    tableName: options.archive.tableName,
    catalogUri,
    warehouse,
    catalog: { id: catalog.id, name: catalog.name },
  };
  if (options.archive.mode === 'scheduled') {
    await options.prepareScheduledTable({ catalogUri, warehouse });
    const maintenance = await configureOwnedTableMaintenance(options);
    return { ...base, maintenance, activation: await probeOwnedEmptyTable(options) };
  }
  const stream = await provisionPipelineResource(
    options,
    plan.resources.find((resource) => resource.kind === 'stream')!,
    plan.streamBody!
  );
  const sinkBody = {
    ...plan.sinkBody,
    config: {
      ...object(plan.sinkBody!.config),
      account_id: options.api.accountId,
      token: options.catalogSinkToken,
    },
  };
  const sink = await provisionPipelineResource(
    options,
    plan.resources.find((resource) => resource.kind === 'sink')!,
    sinkBody
  );
  const pipeline = await provisionPipelineResource(
    options,
    plan.resources.find((resource) => resource.kind === 'pipeline')!,
    plan.pipelineBody!
  );
  const maintenance = await configureOwnedTableMaintenance(options);
  return {
    ...base,
    maintenance,
    stream,
    sink,
    pipeline,
    activation: await probeOwnedEmptyTable(options),
  };
}

/**
 * Read-only preflight for deleting a Data Catalog Setup recorded for a bucket, with no Pipeline
 * resources of its own (the cold archive's). A Catalog outlives its bucket, so leaving it behind
 * brings it back when a bucket of the same name is created. Returns the deletion action.
 *
 * Only a Catalog Cloudflare reports as missing counts as gone. A disabled one still holds its
 * metadata: when Cloudflare names it, it must be the recorded one; when it does not (the 40402
 * form, as after a disable whose delete failed), the action enables it to read its identity and
 * puts it back disabled when that is not the recorded one.
 */
export async function prepareOwnedCatalogDeletion(
  lock: { accountId: string; bucketName: string; catalog: { id: string; name: string } },
  api: LogArchiveApi,
  options: { bucketExists: boolean }
): Promise<() => Promise<void>> {
  if (api.accountId !== lock.accountId) throw new Error('log_archive_deletion_account_mismatch');
  const catalogPath = `basin-catalog/${encodeURIComponent(lock.bucketName)}`;
  const recorded = (catalog: RemoteResource | undefined): boolean =>
    object(catalog).id === lock.catalog.id && object(catalog).name === lock.catalog.name;
  const read = async () => {
    const state = await readCatalogState({ api }, catalogPath);
    if (state.state !== 'missing' && state.catalog !== undefined && !recorded(state.catalog))
      throw new Error('log_archive_deletion_ownership_mismatch');
    // Its identity can only be read by enabling it, and Cloudflare enables a Catalog only for a
    // bucket that exists. Said here, before anything is deleted.
    if (state.state === 'inactive' && state.catalog === undefined && !options.bucketExists)
      throw new Error('log_archive_disabled_catalog_without_bucket_delete_it_manually');
    return state;
  };
  await read();
  return async () => {
    const state = await read();
    if (state.state === 'missing') return;
    if (state.state === 'inactive' && state.catalog === undefined) {
      let failure: Error | undefined;
      try {
        const enabled = await api.request<RemoteResource>(`${catalogPath}/enable`, 'POST');
        if (!recorded(enabled)) failure = new Error('log_archive_deletion_ownership_mismatch');
      } catch (error) {
        // The enable may have happened even when its answer was lost.
        failure = error instanceof Error ? error : new Error('log_archive_catalog_enable_failed');
      }
      try {
        await api.request(`${catalogPath}/disable`, 'POST');
      } catch (error) {
        // A rerun would see an active Catalog and could not tell it had been disabled.
        throw new Error('log_archive_catalog_restore_failed_disable_it_manually', {
          cause: failure ?? error,
        });
      }
      if (failure) throw failure;
    } else if (state.state === 'present') {
      await api.request(`${catalogPath}/disable`, 'POST');
    }
    await api.request(`${catalogPath}/delete?force=true`, 'POST');
    if ((await readCatalogState({ api }, catalogPath)).state !== 'missing')
      throw new Error('log_archive_catalog_deletion_visibility_unconfirmed');
  };
}

/** Read-only preflight returns an explicit-deletion action, never a settings-update cleanup. */
export async function prepareLogArchiveDeletion(
  lock: LogArchiveLock,
  api: LogArchiveApi
): Promise<() => Promise<void>> {
  if (api.accountId !== lock.accountId) throw new Error('log_archive_deletion_account_mismatch');
  const targets = [
    { kind: 'pipeline', resource: lock.pipeline },
    { kind: 'sink', resource: lock.sink },
    { kind: 'stream', resource: lock.stream },
  ];
  const lookup = async (path: string): Promise<RemoteResource | undefined> => {
    try {
      return await api.request<RemoteResource>(path);
    } catch (error) {
      if (error instanceof LogArchiveApiError && error.status === 404) return undefined;
      throw error;
    }
  };
  const assertResource = async (
    path: string,
    resource: { id: string; name: string }
  ): Promise<RemoteResource | undefined> => {
    const remote = await lookup(path);
    if (remote && (remote.id !== resource.id || remote.name !== resource.name))
      throw new Error('log_archive_deletion_ownership_mismatch');
    return remote;
  };
  for (const target of targets)
    if (target.resource)
      await assertResource(
        `pipelines/v1/${target.kind}s/${encodeURIComponent(target.resource.id)}`,
        target.resource
      );
  const catalogPath = `basin-catalog/${encodeURIComponent(lock.bucketName)}`;
  await assertResource(catalogPath, lock.catalog);
  return async () => {
    for (const target of targets) {
      if (!target.resource) continue;
      const path = `pipelines/v1/${target.kind}s/${encodeURIComponent(target.resource.id)}`;
      if (await assertResource(path, target.resource)) {
        await api.request(path, 'DELETE');
        if (await lookup(path)) throw new Error('log_archive_deletion_visibility_unconfirmed');
      }
    }
    const catalog = await assertResource(catalogPath, lock.catalog);
    if (catalog) {
      if (catalog.status === 'active') await api.request(`${catalogPath}/disable`, 'POST');
      await api.request(`${catalogPath}/delete?force=true`, 'POST');
      if (await lookup(catalogPath))
        throw new Error('log_archive_catalog_deletion_visibility_unconfirmed');
    }
  };
}
