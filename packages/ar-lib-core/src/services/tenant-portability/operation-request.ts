import type { TenantBackupStepContext } from './operation-executor';
import type { DatabaseAdapter } from '../../db/adapter';
import type { TenantBackupOperation } from './operation-store';
import {
  parseTenantBackupSelection,
  type TenantBackupSelection,
  type TenantPortableSourceIdentity,
} from './selection-contract';

export interface TenantBackupRequestIntent {
  version: 1;
  kind: 'export' | 'import';
  source: TenantPortableSourceIdentity;
  selection: TenantBackupSelection;
  /** Authorized, immutable upload handles and exact artifact digests; never object paths. */
  inputs: { id: string; digestSha256: string }[];
  /**
   * Import only: who asked for it and what that person could grant when they did. A restore writes
   * what the bundle holds, so rows the normal Admin API would refuse the person (settings only the
   * platform may change for a tenant, global Admin role assignments) are refused by this record.
   * Left out (an import requested before it existed), it grants nothing.
   */
  authority?: TenantBackupImportAuthority;
}

export interface TenantBackupImportAuthority {
  actorId: string;
  /** Settings categories only the platform may change for a tenant that the actor may change. */
  platformSettingsCategories: string[];
  /** Whether the actor may make global Admin role assignments, and the global level they hold. */
  globalAdmin: { permitted: boolean; hierarchyLevel: number };
}

/** The authority of a request that does not record any. */
export const TENANT_BACKUP_NO_IMPORT_AUTHORITY: Readonly<TenantBackupImportAuthority> =
  Object.freeze({
    actorId: '',
    platformSettingsCategories: [],
    globalAdmin: { permitted: false, hierarchyLevel: 0 },
  });
function invalid(): never {
  throw new Error('invalid_backup_request_intent');
}
function record(value: unknown, keys: string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key))
  )
    invalid();
  return value as Record<string, unknown>;
}
function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(value)) invalid();
  return value;
}
/** Canonical field order, detached values and strict v1 scope. */
function parseAuthority(value: unknown): TenantBackupImportAuthority {
  const authority = record(value, ['actorId', 'platformSettingsCategories', 'globalAdmin']);
  const categories = authority.platformSettingsCategories;
  if (
    !Array.isArray(categories) ||
    categories.length > 64 ||
    categories.some(
      (entry, index) =>
        typeof entry !== 'string' ||
        !/^[a-z][a-z0-9-]{0,63}$/.test(entry) ||
        (index > 0 && entry <= (categories[index - 1] as string))
    )
  )
    invalid();
  const globalAdmin = record(authority.globalAdmin, ['permitted', 'hierarchyLevel']);
  if (
    typeof globalAdmin.permitted !== 'boolean' ||
    typeof globalAdmin.hierarchyLevel !== 'number' ||
    !Number.isFinite(globalAdmin.hierarchyLevel) ||
    globalAdmin.hierarchyLevel < 0 ||
    globalAdmin.hierarchyLevel > 1_000_000
  )
    invalid();
  return {
    actorId: identifier(authority.actorId),
    platformSettingsCategories: [...(categories as string[])],
    globalAdmin: {
      permitted: globalAdmin.permitted,
      hierarchyLevel: globalAdmin.hierarchyLevel,
    },
  };
}

export function parseTenantBackupRequestIntent(value: unknown): TenantBackupRequestIntent {
  const withAuthority = !!value && typeof value === 'object' && Object.hasOwn(value, 'authority');
  const root = record(value, [
    'version',
    'kind',
    'source',
    'selection',
    'inputs',
    ...(withAuthority ? ['authority'] : []),
  ]);
  if (root.version !== 1 || (root.kind !== 'export' && root.kind !== 'import')) invalid();
  if (withAuthority && root.kind !== 'import') invalid();
  const source = record(root.source, ['tenantId', 'issuer', 'productVersion']);
  if (
    typeof source.issuer !== 'string' ||
    source.issuer.length > 2048 ||
    typeof source.productVersion !== 'string' ||
    !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/.test(source.productVersion)
  )
    invalid();
  try {
    const url = new URL(source.issuer);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      invalid();
  } catch {
    invalid();
  }
  if (
    !Array.isArray(root.inputs) ||
    root.inputs.length > 32 ||
    (root.kind === 'export' ? root.inputs.length !== 0 : root.inputs.length === 0)
  )
    invalid();
  const inputs = root.inputs.map((value) => {
    const input = record(value, ['id', 'digestSha256']);
    if (typeof input.digestSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.digestSha256))
      invalid();
    return { id: identifier(input.id), digestSha256: input.digestSha256 };
  });
  if (new Set(inputs.map((input) => input.id)).size !== inputs.length) invalid();
  return {
    version: 1,
    kind: root.kind,
    source: {
      tenantId: identifier(source.tenantId),
      issuer: source.issuer,
      productVersion: source.productVersion,
    },
    selection: parseTenantBackupSelection(root.selection),
    inputs,
    ...(withAuthority ? { authority: parseAuthority(root.authority) } : {}),
  };
}
async function digest(json: string): Promise<string> {
  const hash = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new Uint8Array(new TextEncoder().encode(json)))
  );
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Canonical request bytes and digest shared by atomic import request creation. */
export async function encodeTenantBackupRequestIntent(value: unknown): Promise<{
  intent: TenantBackupRequestIntent;
  json: string;
  digest: string;
}> {
  const intent = parseTenantBackupRequestIntent(value);
  const json = JSON.stringify(intent);
  if (json.length > 32768) invalid();
  return { intent, json, digest: await digest(json) };
}

interface StoredBoundInput {
  ordinal: number;
  upload_id: string;
}

interface StoredKeyHandoff {
  id: string;
  input_upload_id: string | null;
  request_digest: string;
  created_at: number;
  key_expires_at: number;
  state: 'pending' | 'accepted';
  accepted_at: number | null;
}

type RequestOperation = TenantBackupOperation & {
  request_json: string | null;
  inputs_json?: string | null;
  key_handoffs_json?: string | null;
  active_input_key_challenges_json?: string | null;
};

function parseJsonArray<T>(raw: string | null | undefined): T[] | null {
  try {
    const parsed = JSON.parse(raw ?? '[]') as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : null;
  } catch {
    return null;
  }
}

export class TenantBackupRequestStore {
  constructor(private readonly db: Pick<DatabaseAdapter, 'queryOne' | 'execute'>) {}
  /** Caller authenticates source and upload handles before invoking this method. */
  async create(input: {
    id: string;
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    intent: unknown;
    now: number;
  }): Promise<TenantBackupOperation> {
    const encoded = await encodeTenantBackupRequestIntent(input.intent);
    const { intent } = encoded;
    for (const id of [input.id, input.tenantId, input.actorId, input.idempotencyKey])
      identifier(id);
    if (
      intent.source.tenantId !== input.tenantId ||
      !Number.isSafeInteger(input.now) ||
      input.now < 0
    )
      invalid();
    const { json, digest: requestDigest } = encoded;
    await this.db.execute(
      `INSERT INTO tenant_backup_operations
      (id,tenant_id,kind,idempotency_key,request_digest,created_by,created_at,updated_at,request_json,state,phase)
      VALUES (?,?,?,?,?,?,?,?,?,'waiting','unlock') ON CONFLICT(tenant_id,idempotency_key) DO NOTHING`,
      [
        input.id,
        input.tenantId,
        intent.kind,
        input.idempotencyKey,
        requestDigest,
        input.actorId,
        input.now,
        input.now,
        json,
      ]
    );
    const row = await this.db.queryOne<RequestOperation>(
      'SELECT * FROM tenant_backup_operations WHERE tenant_id=? AND idempotency_key=?',
      [input.tenantId, input.idempotencyKey]
    );
    if (
      !row ||
      row.request_json !== json ||
      row.request_digest !== requestDigest ||
      row.created_by !== input.actorId ||
      row.kind !== intent.kind
    )
      throw new Error('backup_operation_idempotency_conflict');
    return row;
  }
  /** Bind one accepted key and queue preparation in the same database statement. */
  async start(input: {
    tenantId: string;
    operationId: string;
    actorId: string;
    challengeId: string;
    revision: number;
    now: number;
  }): Promise<TenantBackupOperation | null> {
    for (const id of [input.tenantId, input.operationId, input.actorId, input.challengeId])
      identifier(id);
    if (
      !Number.isSafeInteger(input.now) ||
      input.now < 0 ||
      !Number.isSafeInteger(input.revision) ||
      input.revision < 0
    )
      invalid();
    const current = await this.db.queryOne<RequestOperation>(
      `SELECT request_digest,key_handoffs_json FROM tenant_backup_operations
       WHERE id=? AND tenant_id=? AND created_by=? AND revision=? AND state='waiting'
         AND phase='unlock' AND kind='export' AND request_json IS NOT NULL AND updated_at<=?`,
      [input.operationId, input.tenantId, input.actorId, input.revision, input.now]
    );
    if (!current) return null;
    const handoffs = parseJsonArray<StoredKeyHandoff>(current.key_handoffs_json);
    const accepted = handoffs?.find(
      (k) =>
        k.id === input.challengeId &&
        k.input_upload_id === null &&
        k.request_digest === current.request_digest &&
        k.state === 'accepted' &&
        typeof k.accepted_at === 'number' &&
        k.accepted_at <= input.now &&
        k.key_expires_at > input.now
    );
    if (!accepted) return null;
    return this.db.queryOne<TenantBackupOperation>(
      `UPDATE tenant_backup_operations
      SET state='queued',phase='prepare',active_key_challenge_id=?,revision=revision+1,fencing_token=fencing_token+1,updated_at=?
      WHERE id=? AND tenant_id=? AND created_by=? AND revision=? AND state='waiting' AND phase='unlock'
      AND kind='export' AND request_json IS NOT NULL AND updated_at<=?
      AND key_handoffs_json=? RETURNING *`,
      [
        input.challengeId,
        input.now,
        input.operationId,
        input.tenantId,
        input.actorId,
        input.revision,
        input.now,
        current.key_handoffs_json ?? '[]',
      ]
    );
  }

  private async verifyImportStartCandidate(input: {
    tenantId: string;
    operationId: string;
    actorId: string;
    challenges: { inputId: string; challengeId: string }[];
    revision: number;
    now: number;
  }): Promise<{ handoffsJson: string; challengesJson: string } | null> {
    const challenges = input.challenges.map((item) => ({
      inputId: identifier(item.inputId),
      challengeId: identifier(item.challengeId),
    }));
    if (
      !challenges.length ||
      challenges.length > 32 ||
      new Set(challenges.map((item) => item.inputId)).size !== challenges.length ||
      new Set(challenges.map((item) => item.challengeId)).size !== challenges.length
    )
      return null;
    const current = await this.db.queryOne<RequestOperation>(
      `SELECT request_digest,inputs_json,key_handoffs_json,active_input_key_challenges_json
       FROM tenant_backup_operations
       WHERE id=? AND tenant_id=? AND created_by=? AND revision=? AND kind='import'
         AND state='waiting' AND phase='unlock' AND request_json IS NOT NULL
         AND active_input_key_challenges_json IS NULL AND updated_at<=?`,
      [
        identifier(input.operationId),
        identifier(input.tenantId),
        identifier(input.actorId),
        input.revision,
        input.now,
      ]
    );
    if (!current) return null;
    const inputs = parseJsonArray<StoredBoundInput>(current.inputs_json);
    const handoffs = parseJsonArray<StoredKeyHandoff>(current.key_handoffs_json);
    if (!inputs || !handoffs || inputs.length !== challenges.length) return null;
    const orderedInputs = [...inputs].sort((a, b) => a.ordinal - b.ordinal);
    for (let ordinal = 0; ordinal < challenges.length; ordinal++) {
      const bound = orderedInputs[ordinal];
      const challenge = challenges[ordinal];
      if (!bound || bound.ordinal !== ordinal || bound.upload_id !== challenge.inputId) return null;
      const handoff = handoffs.find(
        (k) =>
          k.id === challenge.challengeId &&
          k.input_upload_id === bound.upload_id &&
          k.request_digest === current.request_digest &&
          k.state === 'accepted' &&
          k.created_at <= input.now &&
          k.key_expires_at > input.now
      );
      if (!handoff) return null;
    }
    return {
      handoffsJson: current.key_handoffs_json ?? '[]',
      challengesJson: JSON.stringify(challenges),
    };
  }

  /** Atomically bind all accepted input keys and queue import preparation. */
  async importStartable(input: {
    tenantId: string;
    operationId: string;
    actorId: string;
    challenges: { inputId: string; challengeId: string }[];
    revision: number;
    now: number;
  }): Promise<boolean> {
    return (await this.verifyImportStartCandidate(input)) !== null;
  }

  async startImport(input: {
    tenantId: string;
    operationId: string;
    actorId: string;
    challenges: { inputId: string; challengeId: string }[];
    revision: number;
    now: number;
  }): Promise<TenantBackupOperation | null> {
    for (const id of [input.tenantId, input.operationId, input.actorId]) identifier(id);
    if (
      !Number.isSafeInteger(input.now) ||
      input.now < 0 ||
      !Number.isSafeInteger(input.revision) ||
      input.revision < 0 ||
      !Array.isArray(input.challenges) ||
      input.challenges.length < 1 ||
      input.challenges.length > 32
    )
      invalid();
    const challenges = input.challenges.map((item) => ({
      inputId: identifier(item.inputId),
      challengeId: identifier(item.challengeId),
    }));
    if (
      new Set(challenges.map((item) => item.inputId)).size !== challenges.length ||
      new Set(challenges.map((item) => item.challengeId)).size !== challenges.length
    )
      invalid();
    const verified = await this.verifyImportStartCandidate(input);
    if (!verified) return null;
    return this.db.queryOne<TenantBackupOperation>(
      `UPDATE tenant_backup_operations
       SET state='queued',phase='prepare',active_input_key_challenges_json=?,revision=revision+1,
         fencing_token=fencing_token+1,updated_at=?
       WHERE id=? AND tenant_id=? AND created_by=? AND revision=? AND kind='import'
         AND state='waiting' AND phase='unlock' AND request_json IS NOT NULL
         AND active_input_key_challenges_json IS NULL AND updated_at<=?
         AND key_handoffs_json=? RETURNING *`,
      [
        verified.challengesJson,
        input.now,
        input.operationId,
        input.tenantId,
        input.actorId,
        input.revision,
        input.now,
        verified.handoffsJson,
      ]
    );
  }

  /** Read the authenticated request only for the exact live slice, including phase and cursor. */
  async loadForExecution(
    context: TenantBackupStepContext,
    now: () => number
  ): Promise<TenantBackupRequestIntent> {
    const { operation, lease, signal } = context;
    if (
      operation.id !== lease.operationId ||
      operation.tenant_id !== lease.tenantId ||
      operation.state !== 'running'
    )
      throw new Error('backup_request_execution_fenced');
    const assertCurrent = async () => {
      signal.throwIfAborted();
      const timestamp = now();
      if (!Number.isSafeInteger(timestamp) || timestamp < 0) invalid();
      const current = await this.db.queryOne(
        `SELECT id FROM tenant_backup_operations WHERE id=? AND tenant_id=? AND state='running'
         AND lease_owner=? AND fencing_token=? AND revision=? AND phase=?
         AND (cursor_json=? OR (cursor_json IS NULL AND ? IS NULL))
         AND lease_expires_at>? AND updated_at<=?`,
        [
          lease.operationId,
          lease.tenantId,
          lease.owner,
          lease.fencingToken,
          operation.revision,
          operation.phase,
          operation.cursor_json,
          operation.cursor_json,
          timestamp,
          timestamp,
        ]
      );
      signal.throwIfAborted();
      if (!current) throw new Error('backup_request_execution_fenced');
    };
    await assertCurrent();
    const intent = await this.load(lease.tenantId, lease.operationId);
    await assertCurrent();
    return intent;
  }

  async load(tenantId: string, operationId: string): Promise<TenantBackupRequestIntent> {
    const row = await this.db.queryOne<RequestOperation>(
      'SELECT * FROM tenant_backup_operations WHERE tenant_id=? AND id=?',
      [identifier(tenantId), identifier(operationId)]
    );
    if (!row?.request_json || row.request_json.length > 32768) invalid();
    let intent: TenantBackupRequestIntent;
    try {
      intent = parseTenantBackupRequestIntent(JSON.parse(row.request_json));
    } catch {
      return invalid();
    }
    if (
      intent.source.tenantId !== tenantId ||
      intent.kind !== row.kind ||
      (intent.authority !== undefined && intent.authority.actorId !== row.created_by) ||
      JSON.stringify(intent) !== row.request_json ||
      (await digest(row.request_json)) !== row.request_digest
    )
      invalid();
    return intent;
  }
}
