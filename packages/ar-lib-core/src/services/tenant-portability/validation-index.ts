import type { DatabaseAdapter } from '../../db/adapter';
import type { TenantBundleReferenceIndex } from './bundle-validation';
import type { TenantBackupLease } from './operation-store';
import type { TenantPortableDependency, TenantPortableRecordIdentity } from './reference-contract';

type Database = Pick<DatabaseAdapter, 'query' | 'queryOne' | 'execute'> &
  Partial<Pick<DatabaseAdapter, 'batch'>>;
const PAGE_SIZE = 100;
const RESOLVED_PAGE_SIZE = 1000;
const WRITE_BATCH_SIZE = 50;
const WRITE_PAGES_IN_FLIGHT = 4;
const CAS_ATTEMPTS = 12;

export interface ValidationSessionState {
  fencing_token: number;
  state: 'open' | 'sealed' | 'deleting';
  created_at: number;
}

export interface ValidationSummaryDocument {
  sessions: Record<string, ValidationSessionState>;
  finalized: {
    session_id: string;
    input_inventory_digest: string;
    examined_references: number;
    unresolved_provenance: number;
  } | null;
}

export function parseValidationSummaryDocument(
  raw: string | null | undefined
): ValidationSummaryDocument {
  if (!raw) return { sessions: {}, finalized: null };
  try {
    const parsed = JSON.parse(raw) as Partial<ValidationSummaryDocument>;
    const sessions =
      parsed &&
      typeof parsed.sessions === 'object' &&
      parsed.sessions &&
      !Array.isArray(parsed.sessions)
        ? parsed.sessions
        : {};
    const finalized = parsed?.finalized ?? null;
    return { sessions, finalized };
  } catch {
    return { sessions: {}, finalized: null };
  }
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function validationRecordRowId(
  sessionId: string,
  moduleName: string,
  collection: string,
  recordId: string
): Promise<string> {
  const keyHash = await sha256Hex(`${moduleName}\0${collection}\0${recordId}`);
  return `val_rec:${sessionId}:${keyHash}`;
}

function validationReferenceRowId(sessionId: string, refId: string): string {
  return `val_ref:${sessionId}:${refId}`;
}

/** Write pages of one bundle each, so read-backs can use the (session, bundle, source) index. */
async function eachPage<T extends { bundleId: string }>(
  items: readonly T[],
  write: (page: T[]) => Promise<void>
) {
  const byBundle = new Map<string, T[]>();
  for (const item of items) {
    const group = byBundle.get(item.bundleId) ?? [];
    group.push(item);
    byBundle.set(item.bundleId, group);
  }
  const pages: T[][] = [];
  for (const group of byBundle.values())
    for (let offset = 0; offset < group.length; offset += WRITE_BATCH_SIZE)
      pages.push(group.slice(offset, offset + WRITE_BATCH_SIZE));
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(WRITE_PAGES_IN_FLIGHT, pages.length) }, async () => {
      while (next < pages.length) await write(pages[next++]);
    })
  );
}

const LIVE_OP = `EXISTS (SELECT 1 FROM tenant_backup_operations o
  WHERE o.id=? AND o.tenant_id=? AND o.state='running'
    AND o.lease_owner=? AND o.fencing_token=? AND o.lease_expires_at>? AND o.updated_at<=?)`;

/** DB-backed scratch identities/edges. Every normal operation checks the live lease. */
export class DatabaseTenantBundleReferenceIndex implements TenantBundleReferenceIndex {
  private disposed = false;
  private constructor(
    private readonly database: Database,
    readonly sessionId: string,
    private readonly lease: TenantBackupLease,
    private readonly now: () => number
  ) {}

  static async create(
    database: Database,
    lease: TenantBackupLease,
    now: () => number
  ): Promise<DatabaseTenantBundleReferenceIndex> {
    const id = crypto.randomUUID();
    const timestamp = now();
    if (!Number.isSafeInteger(timestamp) || timestamp < 0)
      throw new Error('backup_validation_index_clock');
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const op = await database.queryOne<{ validation_summary_json: string | null }>(
        `SELECT validation_summary_json FROM tenant_backup_operations
         WHERE tenant_id=? AND id=? AND state='running' AND lease_owner=? AND fencing_token=?
           AND lease_expires_at>? AND updated_at<=?`,
        [lease.tenantId, lease.operationId, lease.owner, lease.fencingToken, timestamp, timestamp]
      );
      if (!op) throw new Error('backup_validation_index_fenced');
      const summary = parseValidationSummaryDocument(op.validation_summary_json);
      const next: ValidationSummaryDocument = {
        ...summary,
        sessions: {
          ...summary.sessions,
          [id]: {
            fencing_token: lease.fencingToken,
            state: 'open',
            created_at: timestamp,
          },
        },
      };
      const updated = await database.queryOne<{ id: string }>(
        `UPDATE tenant_backup_operations SET validation_summary_json=?
         WHERE tenant_id=? AND id=? AND state='running' AND lease_owner=? AND fencing_token=?
           AND lease_expires_at>? AND updated_at<=?
           AND (validation_summary_json=? OR (validation_summary_json IS NULL AND ? IS NULL))
         RETURNING id`,
        [
          JSON.stringify(next),
          lease.tenantId,
          lease.operationId,
          lease.owner,
          lease.fencingToken,
          timestamp,
          timestamp,
          op.validation_summary_json,
          op.validation_summary_json,
        ]
      );
      if (updated) return new DatabaseTenantBundleReferenceIndex(database, id, { ...lease }, now);
    }
    throw new Error('backup_validation_index_fenced');
  }

  static async createOrResume(
    database: Database,
    sessionId: string,
    lease: TenantBackupLease,
    now: () => number
  ): Promise<DatabaseTenantBundleReferenceIndex> {
    const timestamp = now();
    if (
      !/^[A-Za-z0-9_.:-]{1,256}$/.test(sessionId) ||
      !Number.isSafeInteger(timestamp) ||
      timestamp < 0
    )
      throw new Error('backup_validation_index_invalid_resume');
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const op = await database.queryOne<{ validation_summary_json: string | null }>(
        `SELECT validation_summary_json FROM tenant_backup_operations
         WHERE tenant_id=? AND id=? AND state='running' AND lease_owner=? AND fencing_token=?
           AND lease_expires_at>? AND updated_at<=?`,
        [lease.tenantId, lease.operationId, lease.owner, lease.fencingToken, timestamp, timestamp]
      );
      if (!op) throw new Error('backup_validation_index_fenced');
      const summary = parseValidationSummaryDocument(op.validation_summary_json);
      if (Object.hasOwn(summary.sessions, sessionId)) break;
      const next: ValidationSummaryDocument = {
        ...summary,
        sessions: {
          ...summary.sessions,
          [sessionId]: {
            fencing_token: lease.fencingToken,
            state: 'open',
            created_at: timestamp,
          },
        },
      };
      const updated = await database.queryOne<{ id: string }>(
        `UPDATE tenant_backup_operations SET validation_summary_json=?
         WHERE tenant_id=? AND id=? AND state='running' AND lease_owner=? AND fencing_token=?
           AND lease_expires_at>? AND updated_at<=?
           AND (validation_summary_json=? OR (validation_summary_json IS NULL AND ? IS NULL))
         RETURNING id`,
        [
          JSON.stringify(next),
          lease.tenantId,
          lease.operationId,
          lease.owner,
          lease.fencingToken,
          timestamp,
          timestamp,
          op.validation_summary_json,
          op.validation_summary_json,
        ]
      );
      if (updated) break;
    }
    return this.resume(database, sessionId, lease, now);
  }

  /** Resume only the session pinned in the operation's durable validation checkpoint. */
  static async resume(
    database: Database,
    sessionId: string,
    lease: TenantBackupLease,
    now: () => number
  ): Promise<DatabaseTenantBundleReferenceIndex> {
    const timestamp = now();
    if (!sessionId || !Number.isSafeInteger(timestamp) || timestamp < 0)
      throw new Error('backup_validation_index_invalid_resume');
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const op = await database.queryOne<{ validation_summary_json: string | null }>(
        `SELECT validation_summary_json FROM tenant_backup_operations
         WHERE id=? AND tenant_id=? AND state='running' AND lease_owner=? AND fencing_token=?
           AND lease_expires_at>? AND updated_at<=?`,
        [lease.operationId, lease.tenantId, lease.owner, lease.fencingToken, timestamp, timestamp]
      );
      if (!op) throw new Error('backup_validation_index_fenced');
      const summary = parseValidationSummaryDocument(op.validation_summary_json);
      const session = Object.hasOwn(summary.sessions, sessionId)
        ? summary.sessions[sessionId]
        : undefined;
      if (
        !session ||
        session.fencing_token > lease.fencingToken ||
        !['open', 'sealed'].includes(session.state)
      )
        throw new Error('backup_validation_index_fenced');
      if (session.fencing_token === lease.fencingToken) {
        return new DatabaseTenantBundleReferenceIndex(database, sessionId, { ...lease }, now);
      }
      const next: ValidationSummaryDocument = {
        ...summary,
        sessions: {
          ...summary.sessions,
          [sessionId]: { ...session, fencing_token: lease.fencingToken },
        },
      };
      const updated = await database.queryOne<{ id: string }>(
        `UPDATE tenant_backup_operations SET validation_summary_json=?
         WHERE id=? AND tenant_id=? AND state='running' AND lease_owner=? AND fencing_token=?
           AND lease_expires_at>? AND updated_at<=?
           AND validation_summary_json=? RETURNING id`,
        [
          JSON.stringify(next),
          lease.operationId,
          lease.tenantId,
          lease.owner,
          lease.fencingToken,
          timestamp,
          timestamp,
          op.validation_summary_json,
        ]
      );
      if (updated)
        return new DatabaseTenantBundleReferenceIndex(database, sessionId, { ...lease }, now);
    }
    throw new Error('backup_validation_index_fenced');
  }

  private liveParams(timestamp: number): unknown[] {
    return [
      this.lease.operationId,
      this.lease.tenantId,
      this.lease.owner,
      this.lease.fencingToken,
      timestamp,
      timestamp,
    ];
  }

  private async assertSessionActive(requireOpen: boolean): Promise<{
    timestamp: number;
    rawSummary: string | null;
    summary: ValidationSummaryDocument;
    session: ValidationSessionState;
  }> {
    if (this.disposed) throw new Error('backup_validation_index_closed');
    const timestamp = this.now();
    if (!Number.isSafeInteger(timestamp) || timestamp < 0)
      throw new Error('backup_validation_index_clock');
    const op = await this.database.queryOne<{ validation_summary_json: string | null }>(
      `SELECT validation_summary_json FROM tenant_backup_operations
       WHERE id=? AND tenant_id=? AND state='running' AND lease_owner=? AND fencing_token=?
         AND lease_expires_at>? AND updated_at<=?`,
      this.liveParams(timestamp)
    );
    if (!op) throw new Error('backup_validation_index_fenced');
    const summary = parseValidationSummaryDocument(op.validation_summary_json);
    const session = Object.hasOwn(summary.sessions, this.sessionId)
      ? summary.sessions[this.sessionId]
      : undefined;
    if (
      !session ||
      session.fencing_token !== this.lease.fencingToken ||
      (requireOpen ? session.state !== 'open' : !['open', 'sealed'].includes(session.state))
    )
      throw new Error('backup_validation_index_fenced');
    return { timestamp, rawSummary: op.validation_summary_json, summary, session };
  }

  private async sealSession(): Promise<void> {
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const { timestamp, rawSummary, summary, session } = await this.assertSessionActive(false);
      if (session.state === 'sealed') return;
      const next: ValidationSummaryDocument = {
        ...summary,
        sessions: {
          ...summary.sessions,
          [this.sessionId]: { ...session, state: 'sealed' },
        },
      };
      const updated = await this.database.queryOne<{ id: string }>(
        `UPDATE tenant_backup_operations SET validation_summary_json=?
         WHERE id=? AND tenant_id=? AND state='running' AND lease_owner=? AND fencing_token=?
           AND lease_expires_at>? AND updated_at<=? AND validation_summary_json=? RETURNING id`,
        [JSON.stringify(next), ...this.liveParams(timestamp), rawSummary]
      );
      if (updated) return;
    }
    throw new Error('backup_validation_index_fenced');
  }

  /** One bounded cleanup slice, recoverable using only the operation's current lease. */
  static async cleanupAbandonedPage(
    database: Database,
    lease: TenantBackupLease,
    now: () => number
  ): Promise<{ found: boolean; done: boolean }> {
    const timestamp = now();
    if (!Number.isSafeInteger(timestamp) || timestamp < 0)
      throw new Error('backup_validation_index_clock');
    let selected: { id: string; fencing_token: number } | null = null;
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const op = await database.queryOne<{
        state: string;
        fencing_token: number;
        validation_summary_json: string | null;
      }>(
        `SELECT state,fencing_token,validation_summary_json FROM tenant_backup_operations
         WHERE id=? AND tenant_id=? AND state IN ('running','cancelling')
           AND lease_owner=? AND fencing_token=? AND lease_expires_at>? AND updated_at<=?`,
        [lease.operationId, lease.tenantId, lease.owner, lease.fencingToken, timestamp, timestamp]
      );
      if (!op) throw new Error('backup_validation_index_fenced');
      const summary = parseValidationSummaryDocument(op.validation_summary_json);
      const candidates = Object.entries(summary.sessions)
        .filter(([id, s]) => {
          const olderOrDeleting =
            s.state === 'deleting' || s.fencing_token < Number(op.fencing_token);
          const notFinalized = op.state === 'cancelling' || summary.finalized?.session_id !== id;
          return olderOrDeleting && notFinalized;
        })
        .sort((a, b) => a[1].created_at - b[1].created_at || a[0].localeCompare(b[0]));
      if (candidates.length === 0) return { found: false, done: true };
      const [candidateId, candidateState] = candidates[0];
      if (candidateState.state === 'deleting') {
        selected = { id: candidateId, fencing_token: candidateState.fencing_token };
        break;
      }
      const next: ValidationSummaryDocument = {
        ...summary,
        sessions: {
          ...summary.sessions,
          [candidateId]: { ...candidateState, state: 'deleting' },
        },
      };
      const updated = await database.queryOne<{ id: string }>(
        `UPDATE tenant_backup_operations SET validation_summary_json=?
         WHERE id=? AND tenant_id=? AND state IN ('running','cancelling')
           AND lease_owner=? AND fencing_token=? AND lease_expires_at>? AND updated_at<=?
           AND validation_summary_json=? RETURNING id`,
        [
          JSON.stringify(next),
          lease.operationId,
          lease.tenantId,
          lease.owner,
          lease.fencingToken,
          timestamp,
          timestamp,
          op.validation_summary_json,
        ]
      );
      if (updated) {
        selected = { id: candidateId, fencing_token: candidateState.fencing_token };
        break;
      }
    }
    if (!selected) throw new Error('backup_validation_index_fenced');
    const cleanup = new DatabaseTenantBundleReferenceIndex(
      database,
      selected.id,
      { ...lease, fencingToken: selected.fencing_token },
      now
    );
    cleanup.disposed = true;
    return { found: true, done: await cleanup.cleanupPage() };
  }

  private identity(record: TenantPortableRecordIdentity): void {
    if (
      !record ||
      record.tenantId !== this.lease.tenantId ||
      typeof record.module !== 'string' ||
      !record.module.length ||
      record.module.length > 256 ||
      typeof record.collection !== 'string' ||
      !record.collection.length ||
      record.collection.length > 256 ||
      typeof record.id !== 'string' ||
      !record.id.length ||
      record.id.length > 4096
    )
      throw new Error('backup_validation_index_identity');
  }

  async record(bundleId: string, record: TenantPortableRecordIdentity): Promise<boolean> {
    this.identity(record);
    let activeState: Awaited<ReturnType<typeof this.assertSessionActive>>;
    try {
      activeState = await this.assertSessionActive(true);
    } catch (error) {
      if ((error as Error).message === 'backup_validation_index_fenced') return false;
      throw error;
    }
    const rowId = await validationRecordRowId(
      this.sessionId,
      record.module,
      record.collection,
      record.id
    );
    const result = await this.database.queryOne<{ record_key: string }>(
      `INSERT INTO tenant_backup_operation_datasets
        (id,tenant_id,operation_id,entry_kind,session_or_attempt_id,bundle_id,module_name,dataset_id,record_key,created_at)
      SELECT ?,?,?,'validation_record',?,?,?,?,?,?
      WHERE ${LIVE_OP} AND EXISTS (
        SELECT 1 FROM tenant_backup_operations o2
        WHERE o2.id=? AND o2.tenant_id=? AND o2.validation_summary_json=?
      )
      ON CONFLICT DO NOTHING RETURNING record_key`,
      [
        rowId,
        this.lease.tenantId,
        this.lease.operationId,
        this.sessionId,
        bundleId,
        record.module,
        record.collection,
        record.id,
        activeState.timestamp,
        ...this.liveParams(activeState.timestamp),
        this.lease.operationId,
        this.lease.tenantId,
        activeState.rawSummary,
      ]
    );
    return result !== null;
  }

  /** Stable source positions are internal bundle/dataset/row identities, never arbitrary user IDs. */
  async recordOnce(
    bundleId: string,
    sourceId: string,
    record: TenantPortableRecordIdentity
  ): Promise<boolean> {
    this.identity(record);
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(sourceId))
      throw new Error('backup_validation_index_source');
    let activeState: Awaited<ReturnType<typeof this.assertSessionActive>>;
    try {
      activeState = await this.assertSessionActive(true);
    } catch (error) {
      if ((error as Error).message === 'backup_validation_index_fenced') return false;
      throw error;
    }
    const rowId = await validationRecordRowId(
      this.sessionId,
      record.module,
      record.collection,
      record.id
    );
    await this.database.queryOne(
      `INSERT INTO tenant_backup_operation_datasets
        (id,tenant_id,operation_id,entry_kind,session_or_attempt_id,bundle_id,module_name,dataset_id,record_key,source_id,created_at)
      SELECT ?,?,?,'validation_record',?,?,?,?,?,?,?
      WHERE ${LIVE_OP}
      ON CONFLICT DO NOTHING RETURNING record_key`,
      [
        rowId,
        this.lease.tenantId,
        this.lease.operationId,
        this.sessionId,
        bundleId,
        record.module,
        record.collection,
        record.id,
        sourceId,
        activeState.timestamp,
        ...this.liveParams(activeState.timestamp),
      ]
    );
    try {
      await this.assertSessionActive(true);
    } catch (error) {
      if ((error as Error).message === 'backup_validation_index_fenced') return false;
      throw error;
    }
    const saved = await this.database.queryOne<{ source_id: string | null; bundle_id: string }>(
      `SELECT source_id,bundle_id FROM tenant_backup_operation_datasets
       WHERE entry_kind='validation_record' AND session_or_attempt_id=? AND tenant_id=?
         AND module_name=? AND dataset_id=? AND record_key=?`,
      [this.sessionId, this.lease.tenantId, record.module, record.collection, record.id]
    );
    return saved?.source_id === sourceId && saved.bundle_id === bundleId;
  }

  /** A deterministic source-edge ID makes partial inspection retries idempotent. */
  async referenceOnce(
    bundleId: string,
    sourceEdgeId: string,
    dependency: TenantPortableDependency
  ): Promise<void> {
    this.identity(dependency.from);
    this.identity(dependency.to);
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(sourceEdgeId))
      throw new Error('backup_validation_index_source');
    const json = JSON.stringify(dependency);
    if (json.length > 20000) throw new Error('backup_validation_index_reference_size');
    const refId = `source:${bundleId}:${sourceEdgeId}`;
    let activeState: Awaited<ReturnType<typeof this.assertSessionActive>>;
    try {
      activeState = await this.assertSessionActive(true);
    } catch (error) {
      if ((error as Error).message === 'backup_validation_index_fenced')
        throw new Error('backup_validation_index_retry_conflict');
      throw error;
    }
    await this.database.queryOne(
      `INSERT INTO tenant_backup_operation_datasets
        (id,tenant_id,operation_id,entry_kind,session_or_attempt_id,bundle_id,record_key,
         module_name,source_id,digest_sha256,dataset_id,secondary_digest_sha256,state,payload_json,created_at)
      SELECT ?,?,?,'validation_reference',?,?,?,?,?,?,?,?,?,?,?
      WHERE ${LIVE_OP}
      ON CONFLICT DO NOTHING RETURNING record_key`,
      [
        validationReferenceRowId(this.sessionId, refId),
        this.lease.tenantId,
        this.lease.operationId,
        this.sessionId,
        bundleId,
        refId,
        dependency.from.module,
        dependency.from.collection,
        dependency.from.id,
        dependency.to.module,
        dependency.to.collection,
        dependency.to.id,
        json,
        activeState.timestamp,
        ...this.liveParams(activeState.timestamp),
      ]
    );
    try {
      await this.assertSessionActive(true);
    } catch (error) {
      if ((error as Error).message === 'backup_validation_index_fenced')
        throw new Error('backup_validation_index_retry_conflict');
      throw error;
    }
    const saved = await this.database.queryOne<{ payload_json: string; bundle_id: string }>(
      `SELECT payload_json,bundle_id FROM tenant_backup_operation_datasets
       WHERE entry_kind='validation_reference' AND session_or_attempt_id=? AND tenant_id=? AND record_key=?`,
      [this.sessionId, this.lease.tenantId, refId]
    );
    if (!saved || saved.payload_json !== json || saved.bundle_id !== bundleId)
      throw new Error('backup_validation_index_retry_conflict');
  }

  async recordInspectionBatch(input: {
    records: readonly {
      bundleId: string;
      sourceId: string;
      record: TenantPortableRecordIdentity;
    }[];
    references: readonly {
      bundleId: string;
      sourceEdgeId: string;
      dependency: TenantPortableDependency;
    }[];
  }): Promise<void> {
    const batchWrite = this.database.batch?.bind(this.database);
    if (!batchWrite) throw new Error('backup_validation_index_batch_unavailable');
    if (
      input.records.length > 8192 ||
      input.references.length > 8192 ||
      (!input.records.length && !input.references.length)
    )
      throw new Error('backup_validation_index_batch_invalid');

    const records = await Promise.all(
      input.records.map(async (entry) => {
        this.identity(entry.record);
        if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(entry.sourceId))
          throw new Error('backup_validation_index_source');
        return {
          ...entry,
          rowId: await validationRecordRowId(
            this.sessionId,
            entry.record.module,
            entry.record.collection,
            entry.record.id
          ),
        };
      })
    );
    const references = input.references.map((entry) => {
      this.identity(entry.dependency.from);
      this.identity(entry.dependency.to);
      if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(entry.sourceEdgeId))
        throw new Error('backup_validation_index_source');
      const dependencyJson = JSON.stringify(entry.dependency);
      if (dependencyJson.length > 20000) throw new Error('backup_validation_index_reference_size');
      const id = `source:${entry.bundleId}:${entry.sourceEdgeId}`;
      return {
        ...entry,
        id,
        rowId: validationReferenceRowId(this.sessionId, id),
        dependencyJson,
      };
    });

    await eachPage(records, async (page) => {
      let activeState: Awaited<ReturnType<typeof this.assertSessionActive>>;
      try {
        activeState = await this.assertSessionActive(true);
      } catch (error) {
        if ((error as Error).message === 'backup_validation_index_fenced')
          throw new Error('backup_validation_index_retry_conflict');
        throw error;
      }
      const statements = page.map((entry) => ({
        sql: `INSERT INTO tenant_backup_operation_datasets
          (id,tenant_id,operation_id,entry_kind,session_or_attempt_id,bundle_id,module_name,dataset_id,record_key,source_id,created_at)
          SELECT ?,?,?,'validation_record',?,?,?,?,?,?,?
          WHERE ${LIVE_OP}
          ON CONFLICT DO NOTHING`,
        params: [
          entry.rowId,
          this.lease.tenantId,
          this.lease.operationId,
          this.sessionId,
          entry.bundleId,
          entry.record.module,
          entry.record.collection,
          entry.record.id,
          entry.sourceId,
          activeState.timestamp,
          ...this.liveParams(activeState.timestamp),
        ],
      }));
      await batchWrite(statements);
      try {
        await this.assertSessionActive(true);
      } catch (error) {
        if ((error as Error).message === 'backup_validation_index_fenced')
          throw new Error('backup_validation_index_retry_conflict');
        throw error;
      }
      const saved = await this.database.query<{
        module: string;
        collection: string;
        record_id: string;
        bundle_id: string;
        source_id: string;
      }>(
        `SELECT module_name AS module,dataset_id AS collection,record_key AS record_id,bundle_id,source_id
         FROM tenant_backup_operation_datasets
         WHERE entry_kind='validation_record' AND session_or_attempt_id=? AND tenant_id=?
           AND bundle_id=? AND source_id IN (${page.map(() => '?').join(',')})`,
        [
          this.sessionId,
          this.lease.tenantId,
          page[0].bundleId,
          ...page.map(({ sourceId }) => sourceId),
        ]
      );
      const expected = new Set(
        page.map((entry) =>
          JSON.stringify([
            entry.record.module,
            entry.record.collection,
            entry.record.id,
            entry.bundleId,
            entry.sourceId,
          ])
        )
      );
      if (
        saved.length !== page.length ||
        saved.some(
          (entry) =>
            !expected.delete(
              JSON.stringify([
                entry.module,
                entry.collection,
                entry.record_id,
                entry.bundle_id,
                entry.source_id,
              ])
            )
        ) ||
        expected.size
      )
        throw new Error('backup_validation_index_retry_conflict');
    });

    await eachPage(references, async (page) => {
      let activeState: Awaited<ReturnType<typeof this.assertSessionActive>>;
      try {
        activeState = await this.assertSessionActive(true);
      } catch (error) {
        if ((error as Error).message === 'backup_validation_index_fenced')
          throw new Error('backup_validation_index_retry_conflict');
        throw error;
      }
      const statements = page.map((entry) => ({
        sql: `INSERT INTO tenant_backup_operation_datasets
          (id,tenant_id,operation_id,entry_kind,session_or_attempt_id,bundle_id,record_key,
           module_name,source_id,digest_sha256,dataset_id,secondary_digest_sha256,state,payload_json,created_at)
          SELECT ?,?,?,'validation_reference',?,?,?,?,?,?,?,?,?,?,?
          WHERE ${LIVE_OP}
          ON CONFLICT DO NOTHING`,
        params: [
          entry.rowId,
          this.lease.tenantId,
          this.lease.operationId,
          this.sessionId,
          entry.bundleId,
          entry.id,
          entry.dependency.from.module,
          entry.dependency.from.collection,
          entry.dependency.from.id,
          entry.dependency.to.module,
          entry.dependency.to.collection,
          entry.dependency.to.id,
          entry.dependencyJson,
          activeState.timestamp,
          ...this.liveParams(activeState.timestamp),
        ],
      }));
      await batchWrite(statements);
      try {
        await this.assertSessionActive(true);
      } catch (error) {
        if ((error as Error).message === 'backup_validation_index_fenced')
          throw new Error('backup_validation_index_retry_conflict');
        throw error;
      }
      const saved = await this.database.query<{
        id: string;
        bundle_id: string;
        dependency_json: string;
      }>(
        `SELECT record_key AS id,bundle_id,payload_json AS dependency_json
         FROM tenant_backup_operation_datasets
         WHERE entry_kind='validation_reference' AND session_or_attempt_id=? AND tenant_id=?
           AND record_key IN (${page.map(() => '?').join(',')})`,
        [this.sessionId, this.lease.tenantId, ...page.map(({ id }) => id)]
      );
      const expected = new Set(
        page.map((entry) => JSON.stringify([entry.id, entry.bundleId, entry.dependencyJson]))
      );
      if (
        saved.length !== page.length ||
        saved.some(
          (entry) =>
            !expected.delete(JSON.stringify([entry.id, entry.bundle_id, entry.dependency_json]))
        ) ||
        expected.size
      )
        throw new Error('backup_validation_index_retry_conflict');
    });
  }

  async hasRecord(record: TenantPortableRecordIdentity, bundleId?: string): Promise<boolean> {
    this.identity(record);
    await this.assertSessionActive(false);
    const row = await this.database.queryOne<{ found: number }>(
      `SELECT EXISTS (
        SELECT 1 FROM tenant_backup_operation_datasets
        WHERE entry_kind='validation_record' AND session_or_attempt_id=? AND tenant_id=?
          AND module_name=? AND dataset_id=? AND record_key=? AND (? IS NULL OR bundle_id=?)
      ) AS found`,
      [
        this.sessionId,
        this.lease.tenantId,
        record.module,
        record.collection,
        record.id,
        bundleId ?? null,
        bundleId ?? null,
      ]
    );
    await this.assertSessionActive(false);
    return Boolean(row?.found);
  }

  async reference(bundleId: string, dependency: TenantPortableDependency): Promise<void> {
    this.identity(dependency.from);
    this.identity(dependency.to);
    const json = JSON.stringify(dependency);
    if (json.length > 20000) throw new Error('backup_validation_index_reference_size');
    const activeState = await this.assertSessionActive(true);
    const refId = crypto.randomUUID();
    const row = await this.database.queryOne<{ record_key: string }>(
      `INSERT INTO tenant_backup_operation_datasets
        (id,tenant_id,operation_id,entry_kind,session_or_attempt_id,bundle_id,record_key,
         module_name,source_id,digest_sha256,dataset_id,secondary_digest_sha256,state,payload_json,created_at)
      SELECT ?,?,?,'validation_reference',?,?,?,?,?,?,?,?,?,?,?
      WHERE ${LIVE_OP} AND EXISTS (
        SELECT 1 FROM tenant_backup_operations o2
        WHERE o2.id=? AND o2.tenant_id=? AND o2.validation_summary_json=?
      )
      RETURNING record_key`,
      [
        validationReferenceRowId(this.sessionId, refId),
        this.lease.tenantId,
        this.lease.operationId,
        this.sessionId,
        bundleId,
        refId,
        dependency.from.module,
        dependency.from.collection,
        dependency.from.id,
        dependency.to.module,
        dependency.to.collection,
        dependency.to.id,
        json,
        activeState.timestamp,
        ...this.liveParams(activeState.timestamp),
        this.lease.operationId,
        this.lease.tenantId,
        activeState.rawSummary,
      ]
    );
    if (!row) throw new Error('backup_validation_index_fenced');
  }

  /** Seal before scanning; only a persisted session-owned cursor may select a later page. */
  async referencesPage(after = ''): Promise<{
    entries: { id: string; bundleId: string; dependency: TenantPortableDependency }[];
    nextCursor: string;
    done: boolean;
  }> {
    if (typeof after !== 'string' || after.length > 4096)
      throw new Error('backup_validation_index_cursor');
    await this.sealSession();
    const rows = await this.database.query<{
      id: string;
      bundle_id: string;
      dependency_json: string;
    }>(
      `SELECT record_key AS id,bundle_id,payload_json AS dependency_json
       FROM tenant_backup_operation_datasets
       WHERE entry_kind='validation_reference' AND session_or_attempt_id=? AND tenant_id=?
         AND record_key>?
       ORDER BY record_key LIMIT ?`,
      [this.sessionId, this.lease.tenantId, after, PAGE_SIZE]
    );
    await this.assertSessionActive(false);
    return {
      entries: rows.map((row) => ({
        id: row.id,
        bundleId: row.bundle_id,
        dependency: JSON.parse(row.dependency_json) as TenantPortableDependency,
      })),
      nextCursor: rows.length ? rows[rows.length - 1].id : after,
      done: rows.length < PAGE_SIZE,
    };
  }

  async resolvedReferencesPage(after = ''): Promise<{
    entries: {
      id: string;
      bundleId: string;
      dependency: TenantPortableDependency;
      sourceFound: boolean;
      targetFound: boolean;
    }[];
    nextCursor: string;
    done: boolean;
  }> {
    if (typeof after !== 'string' || after.length > 4096)
      throw new Error('backup_validation_index_cursor');
    await this.sealSession();
    const rows = await this.database.query<{
      id: string;
      bundle_id: string;
      dependency_json: string;
      source_found: number;
      target_found: number;
    }>(
      `SELECT r.record_key AS id,r.bundle_id,r.payload_json AS dependency_json,
        EXISTS (
          SELECT 1 FROM tenant_backup_operation_datasets f
          WHERE f.entry_kind='validation_record'
            AND f.session_or_attempt_id=r.session_or_attempt_id
            AND f.tenant_id=r.tenant_id
            AND f.module_name=r.module_name
            AND f.dataset_id=r.source_id
            AND f.record_key=r.digest_sha256
            AND f.bundle_id=r.bundle_id
        ) AS source_found,
        EXISTS (
          SELECT 1 FROM tenant_backup_operation_datasets t
          WHERE t.entry_kind='validation_record'
            AND t.session_or_attempt_id=r.session_or_attempt_id
            AND t.tenant_id=r.tenant_id
            AND t.module_name=r.dataset_id
            AND t.dataset_id=r.secondary_digest_sha256
            AND t.record_key=r.state
        ) AS target_found
      FROM tenant_backup_operation_datasets r
      WHERE r.entry_kind='validation_reference' AND r.session_or_attempt_id=? AND r.tenant_id=?
        AND r.record_key>?
      ORDER BY r.record_key LIMIT ?`,
      [this.sessionId, this.lease.tenantId, after, RESOLVED_PAGE_SIZE]
    );
    await this.assertSessionActive(false);
    const entries = rows.map((row) => {
      const dependency = JSON.parse(row.dependency_json) as TenantPortableDependency;
      this.identity(dependency.from);
      this.identity(dependency.to);
      return {
        id: row.id,
        bundleId: row.bundle_id,
        dependency,
        sourceFound: Boolean(row.source_found),
        targetFound: Boolean(row.target_found),
      };
    });
    return {
      entries,
      nextCursor: rows.length ? rows[rows.length - 1].id : after,
      done: rows.length < RESOLVED_PAGE_SIZE,
    };
  }

  async *references(): AsyncGenerator<{ bundleId: string; dependency: TenantPortableDependency }> {
    let after = '';
    while (true) {
      const page = await this.referencesPage(after);
      for (const { bundleId, dependency } of page.entries) yield { bundleId, dependency };
      if (page.done) return;
      after = page.nextCursor;
    }
  }

  /** Logical disposal is immediate. Bounded physical cleanup leaves a durable deleting marker. */
  async dispose(): Promise<void> {
    this.disposed = true;
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const op = await this.database.queryOne<{ validation_summary_json: string | null }>(
        `SELECT validation_summary_json FROM tenant_backup_operations WHERE id=? AND tenant_id=?`,
        [this.lease.operationId, this.lease.tenantId]
      );
      if (!op) break;
      const summary = parseValidationSummaryDocument(op.validation_summary_json);
      const session = Object.hasOwn(summary.sessions, this.sessionId)
        ? summary.sessions[this.sessionId]
        : undefined;
      if (!session || session.fencing_token !== this.lease.fencingToken) break;
      if (session.state === 'deleting') break;
      const next: ValidationSummaryDocument = {
        ...summary,
        sessions: {
          ...summary.sessions,
          [this.sessionId]: { ...session, state: 'deleting' },
        },
      };
      const updated = await this.database.execute(
        `UPDATE tenant_backup_operations SET validation_summary_json=?
         WHERE id=? AND tenant_id=? AND validation_summary_json=?`,
        [
          JSON.stringify(next),
          this.lease.operationId,
          this.lease.tenantId,
          op.validation_summary_json,
        ]
      );
      if (updated.rowsAffected === 1) break;
    }
    await this.cleanupPage();
  }

  /** Caller-owned session only; stale workers may clean their own isolated scratch generation. */
  async cleanupPage(): Promise<boolean> {
    const checkDeleting = async (): Promise<{
      raw: string | null;
      summary: ValidationSummaryDocument;
      deleting: boolean;
      exists: boolean;
    }> => {
      const op = await this.database.queryOne<{ validation_summary_json: string | null }>(
        `SELECT validation_summary_json FROM tenant_backup_operations WHERE id=? AND tenant_id=?`,
        [this.lease.operationId, this.lease.tenantId]
      );
      const summary = parseValidationSummaryDocument(op?.validation_summary_json);
      const session = Object.hasOwn(summary.sessions, this.sessionId)
        ? summary.sessions[this.sessionId]
        : undefined;
      return {
        raw: op?.validation_summary_json ?? null,
        summary,
        exists: Boolean(session && session.fencing_token === this.lease.fencingToken),
        deleting: Boolean(
          session &&
          session.fencing_token === this.lease.fencingToken &&
          session.state === 'deleting'
        ),
      };
    };

    const current = await checkDeleting();
    if (!current.exists) return true;
    if (!current.deleting) return false;

    for (const kind of ['validation_reference', 'validation_record'] as const) {
      await this.database.execute(
        `DELETE FROM tenant_backup_operation_datasets
         WHERE id IN (
           SELECT id FROM tenant_backup_operation_datasets
           WHERE entry_kind=? AND session_or_attempt_id=? AND tenant_id=?
           ORDER BY id LIMIT ?
         )`,
        [kind, this.sessionId, this.lease.tenantId, PAGE_SIZE]
      );
    }

    const remainingRows = await this.database.queryOne<{ found: number }>(
      `SELECT EXISTS (
        SELECT 1 FROM tenant_backup_operation_datasets
        WHERE entry_kind IN ('validation_record','validation_reference')
          AND session_or_attempt_id=? AND tenant_id=?
      ) AS found`,
      [this.sessionId, this.lease.tenantId]
    );
    if (remainingRows?.found) return false;

    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const state = await checkDeleting();
      if (!state.exists) return true;
      if (!state.deleting) return false;
      const stillHasRows = await this.database.queryOne<{ found: number }>(
        `SELECT EXISTS (
          SELECT 1 FROM tenant_backup_operation_datasets
          WHERE entry_kind IN ('validation_record','validation_reference')
            AND session_or_attempt_id=? AND tenant_id=?
        ) AS found`,
        [this.sessionId, this.lease.tenantId]
      );
      if (stillHasRows?.found) return false;
      const nextSessions = { ...state.summary.sessions };
      delete nextSessions[this.sessionId];
      const next: ValidationSummaryDocument = {
        ...state.summary,
        sessions: nextSessions,
      };
      const updated = await this.database.execute(
        `UPDATE tenant_backup_operations SET validation_summary_json=?
         WHERE id=? AND tenant_id=? AND validation_summary_json=?`,
        [JSON.stringify(next), this.lease.operationId, this.lease.tenantId, state.raw]
      );
      if (updated.rowsAffected === 1) return true;
    }
    return false;
  }
}
