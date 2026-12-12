import type { DatabaseAdapter } from '../../db/adapter';
import type { TenantBackupOperation } from './operation-store';

type Database = Pick<DatabaseAdapter, 'query' | 'queryOne' | 'execute'>;
const PAGE_SIZE = 100;
const CAS_ATTEMPTS = 12;

export interface StoredAdminMappingEntry {
  target_admin_id: string;
  updated_by: string;
  updated_at: number;
}

export interface StoredAdminMappingDocument {
  revision: number;
  state: 'open' | 'frozen';
  sealed_digest: string | null;
  created_by: string;
  created_at: number;
  updated_by: string;
  updated_at: number;
  approved_by: string | null;
  approved_at: number | null;
  approval_operation_revision: number | null;
  mappings: Record<string, StoredAdminMappingEntry>;
}

interface StoredValidationSummary {
  sessions?: Record<
    string,
    { fencing_token: number; state: 'open' | 'sealed' | 'deleting'; created_at: number }
  >;
  finalized?: {
    session_id: string;
    input_inventory_digest: string;
    examined_references: number;
    unresolved_provenance: number;
  } | null;
}

interface OperationMappingRow {
  kind: string;
  state: string;
  phase: string;
  revision: number;
  lease_owner: string | null;
  lease_expires_at: number | null;
  request_json: string | null;
  admin_mapping_json: string | null;
  validation_summary_json: string | null;
}

export interface TenantBackupAdminMappingStatus {
  revision: number;
  state: 'open' | 'frozen';
  sourceCount: number;
  mappedCount: number;
  complete: boolean;
  digest: string | null;
}

export interface TenantBackupAdminMappingSource {
  sourceAdminId: string;
  targetAdminId: string | null;
  targetEmail: string | null;
  targetName: string | null;
}

export interface TenantBackupAdminMappingTarget {
  id: string;
  email: string;
  name: string | null;
}

function identifier(value: string): void {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(value))
    throw new Error('backup_admin_mapping_invalid');
}

function timestamp(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('backup_admin_mapping_invalid');
}

async function sha256(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function parseMappingDoc(raw: string | null): StoredAdminMappingDocument | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as StoredAdminMappingDocument;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      !Number.isSafeInteger(parsed.revision) ||
      parsed.revision < 0 ||
      !['open', 'frozen'].includes(parsed.state) ||
      (parsed.sealed_digest !== null && !/^[a-f0-9]{64}$/.test(parsed.sealed_digest)) ||
      !parsed.mappings ||
      typeof parsed.mappings !== 'object' ||
      Array.isArray(parsed.mappings)
    )
      throw new Error('backup_admin_mapping_invalid');
    return parsed;
  } catch {
    throw new Error('backup_admin_mapping_invalid');
  }
}

function parseFinalizedSessionId(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredValidationSummary;
    return typeof parsed?.finalized?.session_id === 'string' && parsed.finalized.session_id
      ? parsed.finalized.session_id
      : null;
  } catch {
    return null;
  }
}

function extractTextRecordId(recordKey: string): string {
  try {
    const parsed = JSON.parse(recordKey) as unknown;
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 1 ||
      !Array.isArray(parsed[0]) ||
      parsed[0][0] !== 'text' ||
      typeof parsed[0][1] !== 'string' ||
      !/^[A-Za-z0-9_.:-]{1,256}$/.test(parsed[0][1])
    )
      throw new Error('backup_admin_mapping_invalid');
    return parsed[0][1];
  } catch {
    throw new Error('backup_admin_mapping_invalid');
  }
}

/** Durable one-to-one mapping from validated source Admin IDs to active target Admin accounts. */
export class TenantBackupAdminMappingStore {
  constructor(private readonly database: Database) {}

  private async loadOperationRow(
    tenantId: string,
    operationId: string
  ): Promise<OperationMappingRow | null> {
    return this.database.queryOne<OperationMappingRow>(
      `SELECT kind,state,phase,revision,lease_owner,lease_expires_at,request_json,
              admin_mapping_json,validation_summary_json
       FROM tenant_backup_operations WHERE id=? AND tenant_id=?`,
      [operationId, tenantId]
    );
  }

  private async validatedSourceIds(tenantId: string, operationId: string): Promise<string[]> {
    const op = await this.loadOperationRow(tenantId, operationId);
    const sessionId = parseFinalizedSessionId(op?.validation_summary_json ?? null);
    if (!sessionId) return [];
    const rows = await this.database.query<{ record_key: string }>(
      `SELECT record_key FROM tenant_backup_operation_datasets
       WHERE entry_kind='validation_record' AND operation_id=? AND tenant_id=?
         AND session_or_attempt_id=? AND dataset_id='admin.admin_users'`,
      [operationId, tenantId, sessionId]
    );
    return rows.map((row) => extractTextRecordId(row.record_key)).sort();
  }

  private async ensureOpen(
    tenantId: string,
    operationId: string,
    actorId: string,
    now: number
  ): Promise<{ doc: StoredAdminMappingDocument; rawJson: string }> {
    for (const value of [tenantId, operationId, actorId]) identifier(value);
    timestamp(now);
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const op = await this.loadOperationRow(tenantId, operationId);
      if (!op) throw new Error('backup_admin_mapping_not_waiting');
      const existing = parseMappingDoc(op.admin_mapping_json);
      if (existing) {
        if (existing.state !== 'open' || existing.sealed_digest !== null)
          throw new Error('backup_admin_mapping_not_open');
        if (
          op.kind !== 'import' ||
          op.state !== 'waiting' ||
          op.phase !== 'await_restore_approval' ||
          op.lease_owner !== null ||
          op.lease_expires_at !== null
        )
          throw new Error('backup_admin_mapping_invalid');
        return { doc: existing, rawJson: op.admin_mapping_json! };
      }
      if (
        op.kind !== 'import' ||
        op.state !== 'waiting' ||
        op.phase !== 'await_restore_approval' ||
        op.lease_owner !== null ||
        op.lease_expires_at !== null
      )
        throw new Error('backup_admin_mapping_not_waiting');
      const created: StoredAdminMappingDocument = {
        revision: 0,
        state: 'open',
        sealed_digest: null,
        created_by: actorId,
        created_at: now,
        updated_by: actorId,
        updated_at: now,
        approved_by: null,
        approved_at: null,
        approval_operation_revision: null,
        mappings: {},
      };
      const rawJson = JSON.stringify(created);
      const updated = await this.database.execute(
        `UPDATE tenant_backup_operations SET admin_mapping_json=?
         WHERE id=? AND tenant_id=? AND kind='import' AND state='waiting'
           AND phase='await_restore_approval' AND lease_owner IS NULL AND lease_expires_at IS NULL
           AND admin_mapping_json IS NULL`,
        [rawJson, operationId, tenantId]
      );
      if (updated.rowsAffected === 1) return { doc: created, rawJson };
    }
    throw new Error('backup_admin_mapping_not_open');
  }

  async status(tenantId: string, operationId: string): Promise<TenantBackupAdminMappingStatus> {
    identifier(tenantId);
    identifier(operationId);
    const [op, sources] = await Promise.all([
      this.loadOperationRow(tenantId, operationId),
      this.validatedSourceIds(tenantId, operationId),
    ]);
    const doc = parseMappingDoc(op?.admin_mapping_json ?? null);
    const mappedCount = doc ? Object.keys(doc.mappings).length : 0;
    const sourceCount = sources.length;
    if (mappedCount > sourceCount) throw new Error('backup_admin_mapping_invalid');
    return {
      revision: doc?.revision ?? 0,
      state: doc?.state ?? 'open',
      sourceCount,
      mappedCount,
      complete: sourceCount === mappedCount,
      digest: doc?.sealed_digest ?? null,
    };
  }

  async listSources(
    tenantId: string,
    operationId: string,
    after = ''
  ): Promise<{ entries: TenantBackupAdminMappingSource[]; nextCursor: string; done: boolean }> {
    identifier(tenantId);
    identifier(operationId);
    if (typeof after !== 'string' || after.length > 256)
      throw new Error('backup_admin_mapping_cursor');
    const [op, allSources] = await Promise.all([
      this.loadOperationRow(tenantId, operationId),
      this.validatedSourceIds(tenantId, operationId),
    ]);
    const doc = parseMappingDoc(op?.admin_mapping_json ?? null);
    const pageSources = allSources.filter((id) => id > after).slice(0, PAGE_SIZE);
    const targetIds = [
      ...new Set(
        pageSources
          .map((id) =>
            doc && Object.hasOwn(doc.mappings, id) ? doc.mappings[id].target_admin_id : null
          )
          .filter((id): id is string => typeof id === 'string')
      ),
    ];
    const targetMap = new Map<string, { email: string | null; name: string | null }>();
    if (targetIds.length > 0) {
      const placeholders = targetIds.map(() => '?').join(',');
      const targetRows = await this.database.query<{
        id: string;
        email: string | null;
        name: string | null;
      }>(`SELECT id,email,name FROM admin_users WHERE tenant_id=? AND id IN (${placeholders})`, [
        tenantId,
        ...targetIds,
      ]);
      for (const row of targetRows) targetMap.set(row.id, { email: row.email, name: row.name });
    }
    const entries: TenantBackupAdminMappingSource[] = pageSources.map((sourceAdminId) => {
      const mapped =
        doc && Object.hasOwn(doc.mappings, sourceAdminId)
          ? doc.mappings[sourceAdminId].target_admin_id
          : null;
      if (mapped !== null) identifier(mapped);
      const user = mapped ? targetMap.get(mapped) : undefined;
      return {
        sourceAdminId,
        targetAdminId: mapped,
        targetEmail: user?.email ?? null,
        targetName: user?.name ?? null,
      };
    });
    return {
      entries,
      nextCursor: entries.at(-1)?.sourceAdminId ?? after,
      done: entries.length < PAGE_SIZE,
    };
  }

  async listTargets(
    tenantId: string,
    after = ''
  ): Promise<{ entries: TenantBackupAdminMappingTarget[]; nextCursor: string; done: boolean }> {
    identifier(tenantId);
    if (typeof after !== 'string' || after.length > 256)
      throw new Error('backup_admin_mapping_cursor');
    const rows = await this.database.query<{ id: string; email: string; name: string | null }>(
      `SELECT id,email,name FROM admin_users
       WHERE tenant_id=? AND is_active=1 AND status='active' AND id>?
       ORDER BY id LIMIT ?`,
      [tenantId, after, PAGE_SIZE]
    );
    if (
      rows.some(
        (row) =>
          !/^[A-Za-z0-9_.:-]{1,256}$/.test(row.id) ||
          typeof row.email !== 'string' ||
          !row.email ||
          (row.name !== null && typeof row.name !== 'string')
      )
    )
      throw new Error('backup_admin_mapping_invalid');
    return {
      entries: rows.map((row) => ({ ...row })),
      nextCursor: rows.at(-1)?.id ?? after,
      done: rows.length < PAGE_SIZE,
    };
  }

  async map(input: {
    tenantId: string;
    operationId: string;
    sourceAdminId: string;
    targetAdminId: string;
    actorId: string;
    now: number;
  }): Promise<TenantBackupAdminMappingStatus> {
    for (const value of [
      input.tenantId,
      input.operationId,
      input.sourceAdminId,
      input.targetAdminId,
      input.actorId,
    ])
      identifier(value);
    timestamp(input.now);

    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const { doc, rawJson } = await this.ensureOpen(
        input.tenantId,
        input.operationId,
        input.actorId,
        input.now
      );
      const sources = await this.validatedSourceIds(input.tenantId, input.operationId);
      if (!sources.includes(input.sourceAdminId)) throw new Error('backup_admin_mapping_invalid');
      const activeTarget = await this.database.queryOne<{ id: string }>(
        `SELECT id FROM admin_users
         WHERE id=? AND tenant_id=? AND is_active=1 AND status='active'`,
        [input.targetAdminId, input.tenantId]
      );
      if (!activeTarget) throw new Error('backup_admin_mapping_invalid');

      for (const [otherSource, entry] of Object.entries(doc.mappings)) {
        if (otherSource !== input.sourceAdminId && entry.target_admin_id === input.targetAdminId)
          throw new Error('backup_admin_mapping_conflict');
      }
      const currentEntry = Object.hasOwn(doc.mappings, input.sourceAdminId)
        ? doc.mappings[input.sourceAdminId]
        : undefined;
      if (currentEntry && currentEntry.target_admin_id === input.targetAdminId) {
        return this.status(input.tenantId, input.operationId);
      }

      const nextDoc: StoredAdminMappingDocument = {
        ...doc,
        revision: doc.revision + 1,
        updated_by: input.actorId,
        updated_at: input.now,
        mappings: {
          ...doc.mappings,
          [input.sourceAdminId]: {
            target_admin_id: input.targetAdminId,
            updated_by: input.actorId,
            updated_at: input.now,
          },
        },
      };
      const result = await this.database.execute(
        `UPDATE tenant_backup_operations SET admin_mapping_json=?
         WHERE id=? AND tenant_id=? AND kind='import' AND state='waiting'
           AND phase='await_restore_approval' AND lease_owner IS NULL AND lease_expires_at IS NULL
           AND admin_mapping_json=?`,
        [JSON.stringify(nextDoc), input.operationId, input.tenantId, rawJson]
      );
      if (result.success && result.rowsAffected === 1) {
        return this.status(input.tenantId, input.operationId);
      }
    }
    throw new Error('backup_admin_mapping_conflict');
  }

  private async computeDigest(
    tenantId: string,
    operationId: string,
    mappings: Record<string, StoredAdminMappingEntry>
  ): Promise<string> {
    let digest = await sha256(JSON.stringify({ version: 1, operationId, tenantId }));
    const sortedSources = Object.keys(mappings).sort();
    for (const sourceId of sortedSources) {
      const targetId = mappings[sourceId].target_admin_id;
      identifier(sourceId);
      identifier(targetId);
      digest = await sha256(JSON.stringify([digest, sourceId, targetId]));
    }
    return digest;
  }

  private async countInvalidTargets(
    tenantId: string,
    mappings: Record<string, StoredAdminMappingEntry>
  ): Promise<number> {
    const targetIds = Object.values(mappings).map((m) => m.target_admin_id);
    if (targetIds.length === 0) return 0;
    const uniqueTargets = [...new Set(targetIds)];
    if (uniqueTargets.length !== targetIds.length) return targetIds.length - uniqueTargets.length;
    const placeholders = uniqueTargets.map(() => '?').join(',');
    const valid = await this.database.query<{ id: string }>(
      `SELECT id FROM admin_users
       WHERE tenant_id=? AND is_active=1 AND status='active' AND id IN (${placeholders})`,
      [tenantId, ...uniqueTargets]
    );
    return uniqueTargets.length - valid.length;
  }

  /** Verify that an Admin-selected import has a complete immutable mapping before target writes. */
  async assertApproved(tenantId: string, operationId: string): Promise<void> {
    identifier(tenantId);
    identifier(operationId);
    const operation = await this.loadOperationRow(tenantId, operationId);
    if (!operation || operation.kind !== 'import' || typeof operation.request_json !== 'string')
      throw new Error('backup_admin_mapping_invalid');
    let selected = false;
    try {
      const request = JSON.parse(operation.request_json) as Record<string, unknown>;
      const selection = request.selection as Record<string, unknown> | undefined;
      selected = selection?.admin === true;
    } catch {
      throw new Error('backup_admin_mapping_invalid');
    }
    if (!selected) return;
    const doc = parseMappingDoc(operation.admin_mapping_json);
    const sources = await this.validatedSourceIds(tenantId, operationId);
    if (
      !doc ||
      doc.state !== 'frozen' ||
      !doc.sealed_digest ||
      !/^[a-f0-9]{64}$/.test(doc.sealed_digest)
    )
      throw new Error('backup_admin_mapping_not_approved');
    const mappedSources = Object.keys(doc.mappings).sort();
    if (
      mappedSources.length !== sources.length ||
      mappedSources.some((id, index) => id !== sources[index]) ||
      (await this.countInvalidTargets(tenantId, doc.mappings)) !== 0
    )
      throw new Error('backup_admin_mapping_not_approved');
    const digest = await this.computeDigest(tenantId, operationId, doc.mappings);
    if (digest !== doc.sealed_digest) throw new Error('backup_admin_mapping_stale');
  }

  /** Resolve one source principal through the frozen map and recheck target eligibility. */
  async resolveFrozen(
    tenantId: string,
    operationId: string,
    sourceAdminId: string
  ): Promise<string> {
    for (const value of [tenantId, operationId, sourceAdminId]) identifier(value);
    const op = await this.loadOperationRow(tenantId, operationId);
    const doc = parseMappingDoc(op?.admin_mapping_json ?? null);
    if (
      !doc ||
      doc.state !== 'frozen' ||
      !doc.sealed_digest ||
      !Object.hasOwn(doc.mappings, sourceAdminId)
    )
      throw new Error('backup_admin_mapping_unresolved');
    const targetAdminId = doc.mappings[sourceAdminId].target_admin_id;
    identifier(targetAdminId);
    const active = await this.database.queryOne<{ id: string }>(
      `SELECT id FROM admin_users WHERE id=? AND tenant_id=? AND is_active=1 AND status='active'`,
      [targetAdminId, tenantId]
    );
    if (!active) throw new Error('backup_admin_mapping_unresolved');
    return targetAdminId;
  }

  async approve(input: {
    tenantId: string;
    operationId: string;
    actorId: string;
    operationRevision: number;
    mappingRevision: number;
    now: number;
  }): Promise<{ operation: TenantBackupOperation; mappingDigest: string }> {
    for (const value of [input.tenantId, input.operationId, input.actorId]) identifier(value);
    timestamp(input.now);
    if (
      !Number.isSafeInteger(input.operationRevision) ||
      input.operationRevision < 0 ||
      !Number.isSafeInteger(input.mappingRevision) ||
      input.mappingRevision < 0
    )
      throw new Error('backup_admin_mapping_invalid');
    const { doc, rawJson } = await this.ensureOpen(
      input.tenantId,
      input.operationId,
      input.actorId,
      input.now
    );
    const sources = await this.validatedSourceIds(input.tenantId, input.operationId);
    const mappedSources = Object.keys(doc.mappings).sort();
    if (
      doc.revision !== input.mappingRevision ||
      mappedSources.length !== sources.length ||
      mappedSources.some((id, index) => id !== sources[index]) ||
      (await this.countInvalidTargets(input.tenantId, doc.mappings)) !== 0
    )
      throw new Error('backup_admin_mapping_incomplete');

    const mappingDigest = await this.computeDigest(input.tenantId, input.operationId, doc.mappings);
    const frozenDoc: StoredAdminMappingDocument = {
      ...doc,
      state: 'frozen',
      sealed_digest: mappingDigest,
      updated_by: input.actorId,
      updated_at: input.now,
      approved_by: input.actorId,
      approved_at: input.now,
      approval_operation_revision: input.operationRevision,
    };
    try {
      const result = await this.database.execute(
        `UPDATE tenant_backup_operations SET
          admin_mapping_json=?,
          state='queued',
          revision=revision+1,
          fencing_token=fencing_token+1,
          updated_at=?,
          next_attempt_at=0,
          failure_count=0,
          last_error_code=NULL
         WHERE id=? AND tenant_id=? AND kind='import'
           AND state='waiting' AND phase='await_restore_approval'
           AND revision=? AND lease_owner IS NULL AND lease_expires_at IS NULL
           AND updated_at<=? AND admin_mapping_json=?`,
        [
          JSON.stringify(frozenDoc),
          input.now,
          input.operationId,
          input.tenantId,
          input.operationRevision,
          input.now,
          rawJson,
        ]
      );
      if (!result.success || result.rowsAffected !== 1)
        throw new Error('backup_admin_mapping_stale');
    } catch {
      // D1 can commit a mutation while its response is lost. Read back the complete exact
      // approval below; never retry this side effect or infer success from a partial state.
    }
    const operation = await this.database.queryOne<
      TenantBackupOperation & { admin_mapping_json?: string | null }
    >(`SELECT * FROM tenant_backup_operations WHERE id=? AND tenant_id=?`, [
      input.operationId,
      input.tenantId,
    ]);
    const approvedDoc = parseMappingDoc(operation?.admin_mapping_json ?? null);
    if (
      !approvedDoc ||
      approvedDoc.state !== 'frozen' ||
      approvedDoc.revision !== input.mappingRevision ||
      approvedDoc.sealed_digest !== mappingDigest ||
      approvedDoc.approved_by !== input.actorId ||
      approvedDoc.approved_at !== input.now ||
      approvedDoc.approval_operation_revision !== input.operationRevision ||
      !operation ||
      operation.state !== 'queued' ||
      operation.revision !== input.operationRevision + 1
    )
      throw new Error('backup_admin_mapping_stale');
    return { operation, mappingDigest };
  }
}
