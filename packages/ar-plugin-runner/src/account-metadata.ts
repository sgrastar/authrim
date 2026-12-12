import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types';
import { readBoundedRequestBody } from './bounded-response';
import { parsePluginExecutionContext } from './execution-context';
import type {
  PluginEgressContext,
  PluginRunnerEnv,
  WritePluginAccountMetadataInput,
  WritePluginAccountMetadataResult,
} from './types';
import { EXTERNAL_GATE_OPEN } from './external-gate';
import { parseApprovedMutationScopes, parseEnabledMutationScopes } from './schema-json';

export const PLUGIN_ACCOUNT_METADATA_URL =
  'https://authrim.invalid/internal/authrim-data/account-metadata';

const MAX_REQUEST_BYTES = 20 * 1024;
const MAX_VALUE_BYTES = 16 * 1024;
const MAX_JSON_DEPTH = 8;
const MAX_JSON_NODES = 256;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;
const SAFE_METADATA_KEY = /^[a-z][a-z0-9._-]{0,63}$/u;
const SAFE_OBJECT_KEY = /^[\x20-\x7e]{1,128}$/u;
const SAFE_BINDING = /^[A-Z][A-Z0-9_]*_TDB_[A-Z0-9_]{1,120}$/u;
const HEX_FINGERPRINT = /^[0-9a-f]{64}$/u;
const FINGERPRINT_KEY_ID = 'mutation-v1';

interface AuthorizedInstallationRow {
  plugin_id: string;
  mutation_scopes_json: string;
  installation_approved_scopes_json: string;
  plugin_approved_scopes_json: string | null;
}

interface ExistingMutationRow {
  plugin_id: string;
  account_id: string;
  metadata_key: string;
  request_fingerprint: string;
  fingerprint_key_id: string;
  result_version: number | string;
}

export interface PluginAccountMetadataMutationRecord {
  tenant_id: string;
  plugin_installation_id: string;
  operation_id: string;
  plugin_id: string;
  account_id: string;
  metadata_key: string;
  request_fingerprint: string;
  fingerprint_key_id: string;
  result_version: number | string;
  request_id: string;
  capability: string;
  data_role: 'tenant_core/users';
  residency_partition: string;
  applied_at: number;
}

interface StoredMutationMetadataRow {
  plugin_id: string;
  account_id: string;
  metadata_key: string;
  plugin_installation_id: string;
  version: number | string;
  last_operation_id: string | null;
  last_request_fingerprint: string | null;
  last_fingerprint_key_id: string | null;
  mutations_json: string;
  request_fingerprint?: string;
  fingerprint_key_id?: string;
  result_version?: number | string;
}

interface AccountRow {
  id: string;
}

interface MetadataRow {
  version: number | string;
  mutations_json?: string;
}

function primary(db: D1Database): D1DatabaseSession {
  if (typeof db.withSession !== 'function') {
    throw new Error('plugin_data_d1_session_required');
  }
  return db.withSession('first-primary');
}

function exactRecord(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('plugin_data_input_invalid');
  }
  const value = input as Record<string, unknown>;
  if (Object.keys(value).sort().join(',') !== [...keys].sort().join(',')) {
    throw new Error('plugin_data_input_invalid');
  }
  return value;
}

function safeId(value: unknown): string {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) {
    throw new Error('plugin_data_input_invalid');
  }
  return value;
}

function canonicalJson(
  value: unknown,
  state: { nodes: number; ancestors: Set<object> },
  depth = 0
): string {
  state.nodes += 1;
  if (state.nodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) {
    throw new Error('plugin_data_input_invalid');
  }
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('plugin_data_input_invalid');
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value !== 'object' || value === undefined) {
    throw new Error('plugin_data_input_invalid');
  }
  if (state.ancestors.has(value)) throw new Error('plugin_data_input_invalid');
  state.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length > 64) throw new Error('plugin_data_input_invalid');
      return `[${value.map((entry) => canonicalJson(entry, state, depth + 1)).join(',')}]`;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    if (keys.length > 64 || keys.some((key) => !SAFE_OBJECT_KEY.test(key))) {
      throw new Error('plugin_data_input_invalid');
    }
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key], state, depth + 1)}`)
      .join(',')}}`;
  } finally {
    state.ancestors.delete(value);
  }
}

function inputValue(input: unknown): {
  parsed: WritePluginAccountMetadataInput;
  valueJson: string;
} {
  const value = exactRecord(input, [
    'operationId',
    'accountId',
    'metadataKey',
    'value',
    'expectedVersion',
  ]);
  if (
    typeof value.metadataKey !== 'string' ||
    !SAFE_METADATA_KEY.test(value.metadataKey) ||
    (value.expectedVersion !== null &&
      (!Number.isSafeInteger(value.expectedVersion) || (value.expectedVersion as number) < 1))
  ) {
    throw new Error('plugin_data_input_invalid');
  }
  const valueJson = canonicalJson(value.value, { nodes: 0, ancestors: new Set() });
  if (new TextEncoder().encode(valueJson).byteLength > MAX_VALUE_BYTES) {
    throw new Error('plugin_data_input_invalid');
  }
  return {
    parsed: {
      operationId: safeId(value.operationId),
      accountId: safeId(value.accountId),
      metadataKey: value.metadataKey,
      value: value.value,
      expectedVersion: value.expectedVersion as number | null,
    },
    valueJson,
  };
}

function integer(value: number | string, code: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(code);
  return parsed;
}

async function hmacHex(secret: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value));
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function equalFingerprint(left: string, right: string): boolean {
  if (!HEX_FINGERPRINT.test(left) || !HEX_FINGERPRINT.test(right)) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function parseMutationsJson(raw: string | undefined): PluginAccountMetadataMutationRecord[] {
  if (raw === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('plugin_data_state_invalid');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('plugin_data_state_invalid');
  }
  return parsed as PluginAccountMetadataMutationRecord[];
}

function tenantDatabase(env: PluginRunnerEnv, context: PluginEgressContext): D1Database {
  const scope = context.executionScope;
  if (!scope || scope.dataRole !== 'tenant_core/users' || !SAFE_BINDING.test(scope.bindingRef)) {
    throw new Error('plugin_data_scope_denied');
  }
  const candidate = env[scope.bindingRef] as Partial<D1Database> | undefined;
  if (
    !candidate ||
    typeof candidate.prepare !== 'function' ||
    typeof candidate.withSession !== 'function'
  ) {
    throw new Error('plugin_data_binding_unavailable');
  }
  return candidate as D1Database;
}

async function readBoundedJson(request: Request): Promise<unknown> {
  if (request.method !== 'PUT') throw new Error('plugin_data_method_denied');
  if (request.headers.get('Content-Type')?.split(';', 1)[0].trim() !== 'application/json') {
    throw new Error('plugin_data_input_invalid');
  }
  const body = await readBoundedRequestBody(
    request,
    MAX_REQUEST_BYTES,
    'plugin_data_input_invalid'
  );
  try {
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body)
    ) as unknown;
  } catch {
    throw new Error('plugin_data_input_invalid');
  }
}

export function isPluginAccountMetadataRequest(request: Request): boolean {
  const url = new URL(request.url);
  return url.href === PLUGIN_ACCOUNT_METADATA_URL;
}

export class PluginAccountMetadataService {
  private readonly fingerprintSecret: string;

  constructor(
    private readonly env: PluginRunnerEnv,
    fingerprintSecret: string = env.PLUGIN_MUTATION_HMAC_KEY,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
    private readonly executionContext?: PluginEgressContext
  ) {
    if (typeof fingerprintSecret !== 'string' || fingerprintSecret.length < 32) {
      throw new Error('plugin_data_hmac_key_invalid');
    }
    this.fingerprintSecret = fingerprintSecret;
  }

  async handle(request: Request): Promise<Response> {
    const context = parsePluginExecutionContext(
      this.executionContext ?? this.env.AUTHRIM_PLUGIN_EGRESS_CONTEXT
    );
    const result = await this.write(context, await readBoundedJson(request));
    return Response.json(result, {
      status: 200,
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  async write(
    contextInput: PluginEgressContext,
    input: unknown
  ): Promise<WritePluginAccountMetadataResult> {
    const context = parsePluginExecutionContext(contextInput);
    const scope = context.executionScope;
    if (!scope || scope.dataRole !== 'tenant_core/users') {
      throw new Error('plugin_data_scope_denied');
    }
    const { parsed, valueJson } = inputValue(input);
    if (parsed.accountId !== scope.accountId) {
      throw new Error('plugin_data_scope_denied');
    }
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 1) throw new Error('plugin_data_internal_error');

    const runnerSession = primary(this.env.PLUGIN_RUNNER_DB);
    const installation = await runnerSession
      .prepare(
        `SELECT installation.plugin_id,
                installation.mutation_scopes_json,
                installation.approved_scopes_json AS installation_approved_scopes_json,
                plugin_policy.approved_scopes_json AS plugin_approved_scopes_json
           FROM plugin_installations AS installation
           LEFT JOIN plugin_installations AS plugin_policy
             ON plugin_policy.installation_id = 'plugin-policy:' || installation.plugin_id
            AND plugin_policy.record_kind = 'plugin_policy'
          WHERE installation.installation_id = ? AND installation.tenant_id = ?
            AND installation.record_kind = 'installation'
            AND installation.state = 'enabled'
            AND ${EXTERNAL_GATE_OPEN}`
      )
      .bind(context.pluginInstallationId, context.tenantId)
      .first<AuthorizedInstallationRow>();
    if (!installation || !SAFE_ID.test(installation.plugin_id)) {
      throw new Error('plugin_data_scope_denied');
    }
    const approvedScopes =
      installation.plugin_approved_scopes_json !== null
        ? parseApprovedMutationScopes(
            installation.plugin_approved_scopes_json,
            'plugin_data_scope_denied'
          )
        : parseApprovedMutationScopes(
            installation.installation_approved_scopes_json,
            'plugin_data_scope_denied'
          );
    const enabledScopes = parseEnabledMutationScopes(
      installation.mutation_scopes_json,
      'plugin_data_scope_denied'
    );
    if (
      !approvedScopes.has('account.metadata.write') ||
      !enabledScopes.includes('account.metadata.write')
    ) {
      throw new Error('plugin_data_scope_denied');
    }

    const tenantSession = primary(tenantDatabase(this.env, context));
    const envelope = canonicalJson(
      {
        tenantId: context.tenantId,
        installationId: context.pluginInstallationId,
        pluginId: installation.plugin_id,
        operationId: parsed.operationId,
        accountId: parsed.accountId,
        metadataKey: parsed.metadataKey,
        expectedVersion: parsed.expectedVersion,
      },
      { nodes: 0, ancestors: new Set() }
    );
    const fingerprintPayload = `${envelope.slice(0, -1)},"value":${valueJson}}`;
    const existing = await this.findMutation(tenantSession, context, parsed.operationId);
    if (existing) {
      return this.adoptExisting(
        existing,
        context,
        parsed,
        installation.plugin_id,
        fingerprintPayload
      );
    }

    const account = await tenantSession
      .prepare(
        `SELECT id FROM identity_accounts
          WHERE id = ? AND tenant_id = ? AND lifecycle_state = 'active'`
      )
      .bind(parsed.accountId, context.tenantId)
      .first<AccountRow>();
    if (!account) throw new Error('plugin_data_account_unavailable');

    const current = await tenantSession
      .prepare(
        `SELECT version, mutations_json FROM plugin_account_metadata
          WHERE tenant_id = ? AND account_id = ? AND plugin_id = ? AND metadata_key = ?`
      )
      .bind(context.tenantId, parsed.accountId, installation.plugin_id, parsed.metadataKey)
      .first<MetadataRow>();
    const currentVersion = current ? integer(current.version, 'plugin_data_state_invalid') : null;
    const currentMutations = current ? parseMutationsJson(current.mutations_json) : [];
    const currentMutationsJson = current?.mutations_json ?? '[]';
    if (
      (parsed.expectedVersion === null && currentVersion !== null) ||
      (parsed.expectedVersion !== null && currentVersion !== parsed.expectedVersion)
    ) {
      throw new Error('plugin_data_version_conflict');
    }
    const resultVersion = parsed.expectedVersion === null ? 1 : parsed.expectedVersion + 1;
    const fingerprint = await hmacHex(
      this.fingerprintSecret,
      `authrim-plugin-account-metadata-v1\0${fingerprintPayload}`
    );
    const mutationRecord: PluginAccountMetadataMutationRecord = {
      tenant_id: context.tenantId,
      plugin_installation_id: context.pluginInstallationId,
      operation_id: parsed.operationId,
      plugin_id: installation.plugin_id,
      account_id: parsed.accountId,
      metadata_key: parsed.metadataKey,
      request_fingerprint: fingerprint,
      fingerprint_key_id: FINGERPRINT_KEY_ID,
      result_version: resultVersion,
      request_id: context.requestId,
      capability: context.capability,
      data_role: 'tenant_core/users',
      residency_partition: scope.residencyPartition,
      applied_at: now,
    };
    const nextMutationsJson = JSON.stringify([...currentMutations, mutationRecord]);
    const auditId = `plugin_metadata:${await sha256Hex(
      `${context.tenantId}\0${context.pluginInstallationId}\0${parsed.operationId}`
    )}`;
    const auditPayloadJson = JSON.stringify({
      plugin_installation_id: context.pluginInstallationId,
      operation_id: parsed.operationId,
      plugin_id: installation.plugin_id,
      metadata_key: parsed.metadataKey,
      result_version: resultVersion,
      capability: context.capability,
      mutation_scope: 'account.metadata.write',
      data_role: 'tenant_core/users',
      residency_partition: scope.residencyPartition,
    });
    const mutation =
      parsed.expectedVersion === null
        ? tenantSession
            .prepare(
              `INSERT INTO plugin_account_metadata (
                 tenant_id, account_id, plugin_id, plugin_installation_id,
                 metadata_key, value_json, version,
                 last_operation_id, last_request_fingerprint, last_fingerprint_key_id,
                 last_request_id, last_capability, residency_partition, mutations_json,
                 created_at, updated_at
               )
               SELECT ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?
                WHERE EXISTS (
                  SELECT 1 FROM identity_accounts
                   WHERE id = ? AND tenant_id = ? AND lifecycle_state = 'active'
                )
               ON CONFLICT(tenant_id, account_id, plugin_id, metadata_key) DO NOTHING`
            )
            .bind(
              context.tenantId,
              parsed.accountId,
              installation.plugin_id,
              context.pluginInstallationId,
              parsed.metadataKey,
              valueJson,
              parsed.operationId,
              fingerprint,
              FINGERPRINT_KEY_ID,
              context.requestId,
              context.capability,
              scope.residencyPartition,
              nextMutationsJson,
              now,
              now,
              parsed.accountId,
              context.tenantId
            )
        : tenantSession
            .prepare(
              `UPDATE plugin_account_metadata
                  SET plugin_installation_id = ?, value_json = ?, version = version + 1,
                      last_operation_id = ?, last_request_fingerprint = ?,
                      last_fingerprint_key_id = ?, last_request_id = ?, last_capability = ?,
                      residency_partition = ?, mutations_json = ?, updated_at = ?
                WHERE tenant_id = ? AND account_id = ? AND plugin_id = ? AND metadata_key = ?
                  AND version = ? AND mutations_json = ?
                  AND EXISTS (
                    SELECT 1 FROM identity_accounts
                     WHERE id = ? AND tenant_id = ? AND lifecycle_state = 'active'
                  )`
            )
            .bind(
              context.pluginInstallationId,
              valueJson,
              parsed.operationId,
              fingerprint,
              FINGERPRINT_KEY_ID,
              context.requestId,
              context.capability,
              scope.residencyPartition,
              nextMutationsJson,
              now,
              context.tenantId,
              parsed.accountId,
              installation.plugin_id,
              parsed.metadataKey,
              parsed.expectedVersion,
              currentMutationsJson,
              parsed.accountId,
              context.tenantId
            );
    const statements = [
      mutation,
      tenantSession
        .prepare(
          `INSERT INTO core_audit_events (
             id, tenant_id, event_category, event_type, actor_type, actor_id,
             account_id, request_id, resource_type, resource_id, payload_json,
             event_at, created_at
           )
           SELECT ?, ?, 'plugin_metadata', 'account.metadata.write', 'plugin', ?,
                  ?, ?, 'plugin_account_metadata', ?, ?, ?, ?
            WHERE EXISTS (
              SELECT 1 FROM plugin_account_metadata
               WHERE tenant_id = ? AND account_id = ? AND plugin_id = ?
                 AND metadata_key = ? AND version = ? AND value_json = ?
                 AND last_operation_id = ?
            )
           ON CONFLICT (id) DO NOTHING`
        )
        .bind(
          auditId,
          context.tenantId,
          context.pluginInstallationId,
          parsed.accountId,
          context.requestId,
          `${installation.plugin_id}:${parsed.metadataKey}`,
          auditPayloadJson,
          now,
          now,
          context.tenantId,
          parsed.accountId,
          installation.plugin_id,
          parsed.metadataKey,
          resultVersion,
          valueJson,
          parsed.operationId
        ),
    ];
    try {
      await tenantSession.batch(statements);
    } catch {
      const adopted = await this.findMutation(tenantSession, context, parsed.operationId);
      if (adopted) {
        return this.adoptExisting(
          adopted,
          context,
          parsed,
          installation.plugin_id,
          fingerprintPayload
        );
      }
      throw new Error('plugin_data_write_failed');
    }
    const applied = await this.findMutation(tenantSession, context, parsed.operationId);
    if (!applied) throw new Error('plugin_data_version_conflict');
    return this.adoptExisting(applied, context, parsed, installation.plugin_id, fingerprintPayload);
  }

  private async findMutation(
    session: D1DatabaseSession,
    context: PluginEgressContext,
    operationId: string
  ): Promise<ExistingMutationRow | null> {
    const operationMarker = `"operation_id":${JSON.stringify(operationId)}`;
    const response = await session
      .prepare(
        `SELECT plugin_id, account_id, metadata_key, plugin_installation_id,
                version, last_operation_id, last_request_fingerprint,
                last_fingerprint_key_id, mutations_json
           FROM plugin_account_metadata
          WHERE tenant_id = ?
            AND (
              (plugin_installation_id = ? AND last_operation_id = ?)
              OR LENGTH(mutations_json) <> LENGTH(REPLACE(mutations_json, ?, ''))
            )`
      )
      .bind(context.tenantId, context.pluginInstallationId, operationId, operationMarker)
      .all<StoredMutationMetadataRow>();
    for (const row of response.results ?? []) {
      if (
        row.request_fingerprint !== undefined &&
        row.fingerprint_key_id !== undefined &&
        row.result_version !== undefined
      ) {
        return {
          plugin_id: row.plugin_id,
          account_id: row.account_id,
          metadata_key: row.metadata_key,
          request_fingerprint: row.request_fingerprint,
          fingerprint_key_id: row.fingerprint_key_id,
          result_version: row.result_version,
        };
      }
      const entries = parseMutationsJson(row.mutations_json);
      for (const entry of entries) {
        if (
          entry &&
          typeof entry === 'object' &&
          entry.plugin_installation_id === context.pluginInstallationId &&
          entry.operation_id === operationId
        ) {
          return {
            plugin_id: String(entry.plugin_id ?? row.plugin_id),
            account_id: String(entry.account_id ?? row.account_id),
            metadata_key: String(entry.metadata_key ?? row.metadata_key),
            request_fingerprint: String(entry.request_fingerprint),
            fingerprint_key_id: String(entry.fingerprint_key_id),
            result_version: entry.result_version,
          };
        }
      }
      if (
        row.plugin_installation_id === context.pluginInstallationId &&
        row.last_operation_id === operationId &&
        typeof row.last_request_fingerprint === 'string' &&
        typeof row.last_fingerprint_key_id === 'string'
      ) {
        return {
          plugin_id: row.plugin_id,
          account_id: row.account_id,
          metadata_key: row.metadata_key,
          request_fingerprint: row.last_request_fingerprint,
          fingerprint_key_id: row.last_fingerprint_key_id,
          result_version: row.version,
        };
      }
    }
    return null;
  }

  private async adoptExisting(
    existing: ExistingMutationRow,
    _context: PluginEgressContext,
    input: WritePluginAccountMetadataInput,
    pluginId: string,
    fingerprintPayload: string
  ): Promise<WritePluginAccountMetadataResult> {
    if (existing.fingerprint_key_id !== FINGERPRINT_KEY_ID) {
      throw new Error('plugin_data_idempotency_key_unavailable');
    }
    const expectedFingerprint = await hmacHex(
      this.fingerprintSecret,
      `authrim-plugin-account-metadata-v1\0${fingerprintPayload}`
    );
    if (
      existing.plugin_id !== pluginId ||
      existing.account_id !== input.accountId ||
      existing.metadata_key !== input.metadataKey ||
      !equalFingerprint(existing.request_fingerprint, expectedFingerprint)
    ) {
      throw new Error('plugin_data_idempotency_conflict');
    }
    return {
      operationId: input.operationId,
      accountId: input.accountId,
      metadataKey: input.metadataKey,
      version: integer(existing.result_version, 'plugin_data_state_invalid'),
    };
  }
}
