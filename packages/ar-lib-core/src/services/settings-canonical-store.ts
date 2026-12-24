import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';
import type {
  CanonicalSettingsDocument,
  SettingScope,
  SettingsCanonicalStore,
  SettingsCoCommit,
} from '../utils/settings-manager';
import { generateVersion, settingsStorageKey } from '../utils/settings-manager';
import { sanitizeObject } from '../utils/security';
import {
  identityMappingLevelHistoryChoicesEqual,
  identityMappingLevelHistoryInsertStatement,
  prepareIdentityMappingLevelHistoryLog,
  readIdentityMappingLevelHistory,
  type IdentityMappingLevelHistoryInput,
} from './identity-mapping-level-history';
import type { LogIcebergRuntimeEnv } from './log-iceberg-runtime';
import { batchWasRolledBack, type SettingsWriteFence } from './settings-write-fence';

type Database = Pick<DatabaseAdapter, 'query' | 'queryOne' | 'execute'> &
  Partial<Pick<DatabaseAdapter, 'batch'>>;

const VERSION_HASH_PATTERN = /^sha256:[0-9a-f]{16}$/;

export interface PendingSettingsProjection {
  /** Null for a platform document. */
  tenantId: string | null;
  scope: SettingScope;
  category: string;
  version: string;
  documentJson: string;
  storageKey: string;
}

interface StoredRow {
  scope_kind: 'tenant' | 'client' | 'platform';
  tenant_id: string;
  scope_id: string;
  category_or_key: string;
  document_json: string;
  version_hash: string | null;
}

function invalid(): never {
  throw new Error('settings_canonical_store_invalid');
}

/**
 * Where a canonical settings document is kept in `settings_documents`
 * (`doc_kind = 'settings_document'`). `where`/`params` select the exact single row.
 */
function identity(category: string, scope: SettingScope) {
  const storageKey = settingsStorageKey(category, scope);
  if (scope.type === 'platform') {
    return {
      id: `settings:platform:${category}`,
      publicTenantId: null as string | null,
      dbTenantId: 'platform',
      scopeKind: 'platform' as const,
      dbScopeId: 'platform',
      category,
      storageKey,
      where:
        "doc_kind='settings_document' AND scope_kind=? AND tenant_id=? AND scope_id=? AND category_or_key=?",
      params: ['platform', 'platform', 'platform', category] as string[],
    };
  }
  const tenantId = scope.type === 'tenant' ? scope.id : scope.tenantId;
  return {
    id: `settings:${scope.type}:${tenantId}:${scope.id}:${category}`,
    publicTenantId: tenantId,
    dbTenantId: tenantId,
    scopeKind: scope.type,
    dbScopeId: scope.id,
    category,
    storageKey,
    where:
      "doc_kind='settings_document' AND scope_kind=? AND tenant_id=? AND scope_id=? AND category_or_key=?",
    params: [scope.type, tenantId, scope.id, category] as string[],
  };
}

function document(value: CanonicalSettingsDocument): { json: string; version: string } {
  if (!VERSION_HASH_PATTERN.test(value.version)) invalid();
  if (!value.data || typeof value.data !== 'object' || Array.isArray(value.data)) invalid();
  const data = sanitizeObject(value.data);
  const json = JSON.stringify(data);
  if (
    new TextEncoder().encode(json).byteLength > 1048576 ||
    generateVersion(data) !== value.version
  )
    invalid();
  return { json, version: value.version };
}

function decode(row: StoredRow): CanonicalSettingsDocument {
  if (!row.version_hash || !VERSION_HASH_PATTERN.test(row.version_hash)) invalid();
  if (new TextEncoder().encode(row.document_json).byteLength > 1048576) invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.document_json);
  } catch {
    return invalid();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) invalid();
  const data = sanitizeObject(parsed);
  if (generateVersion(data) !== row.version_hash) invalid();
  return { data, version: row.version_hash };
}

function toProjection(row: StoredRow): PendingSettingsProjection {
  const scope: SettingScope =
    row.scope_kind === 'platform'
      ? { type: 'platform' }
      : row.scope_kind === 'tenant'
        ? { type: 'tenant', id: row.scope_id }
        : row.scope_kind === 'client'
          ? { type: 'client', tenantId: row.tenant_id, id: row.scope_id }
          : invalid();
  const key = identity(row.category_or_key, scope);
  if (
    key.dbTenantId !== row.tenant_id ||
    key.dbScopeId !== row.scope_id ||
    key.scopeKind !== row.scope_kind
  )
    invalid();
  const decoded = decode(row);
  return {
    tenantId: key.publicTenantId,
    scope,
    category: row.category_or_key,
    version: decoded.version,
    documentJson: row.document_json,
    storageKey: key.storageKey,
  };
}

/**
 * The batch was refused by a constraint of the table on its only try (SQLite / D1 message,
 * PostgreSQL SQLSTATE class 23): the database rolled it back, nothing of it was saved. A refusal
 * on a later try of a retried batch proves nothing: an earlier try may have committed before its
 * answer was lost.
 */
function refusedOnItsOnlyTry(error: unknown): boolean {
  const chain: unknown[] = [];
  for (let current: unknown = error; current && chain.length < 5; ) {
    chain.push(current);
    current = current instanceof Error ? current.cause : undefined;
  }
  const field = (value: unknown, key: string): unknown =>
    value && typeof value === 'object' && key in value
      ? (value as Record<string, unknown>)[key]
      : undefined;
  if (chain.some((item) => Number(field(item, 'attempts')) > 1)) return false;
  return chain.some((item) => {
    const code = field(item, 'code');
    if (typeof code === 'string' && /^23\d{3}$/.test(code)) return true;
    const message = item instanceof Error ? item.message : '';
    return /constraint failed|SQLITE_CONSTRAINT|violates not-null constraint|null value in column/i.test(
      message
    );
  });
}

/**
 * Whether the batch was refused, on its only try, by a unique key of the settings document itself:
 * its primary key or the canonical document key (`ux_settings_docs_canonical`). That is what a
 * concurrent first save of the same document causes; any other constraint (an audit row's, say) is
 * not. PostgreSQL names the constraint (`code` 23505 with `table`/`constraint`); SQLite and D1
 * name the columns in the message ("UNIQUE constraint failed: settings_documents.id").
 */
function refusedByDocumentKey(error: unknown): boolean {
  const chain: unknown[] = [];
  for (let current: unknown = error; current && chain.length < 5; ) {
    chain.push(current);
    current = current instanceof Error ? current.cause : undefined;
  }
  const field = (value: unknown, key: string): unknown =>
    value && typeof value === 'object' && key in value
      ? (value as Record<string, unknown>)[key]
      : undefined;
  if (chain.some((item) => Number(field(item, 'attempts')) > 1)) return false;
  return chain.some((item) => {
    if (field(item, 'code') === '23505')
      return (
        field(item, 'table') === 'settings_documents' &&
        ['settings_documents_pkey', 'ux_settings_docs_canonical'].includes(
          String(field(item, 'constraint'))
        )
      );
    const message = item instanceof Error ? item.message : '';
    return /UNIQUE constraint failed: settings_documents\.(?:id|scope_kind, settings_documents\.tenant_id, settings_documents\.scope_id, settings_documents\.category_or_key)(?![\w.,])/u.test(
      message
    );
  });
}

/** Whether the batch was rolled back because another writer moved the fence it carried. */
async function lostFence(fence: SettingsWriteFence | undefined, error: unknown): Promise<boolean> {
  return fence !== undefined && batchWasRolledBack(error) && (await fence.moved());
}

export class DatabaseSettingsCanonicalStore implements SettingsCanonicalStore {
  constructor(
    private readonly database: Database,
    private readonly now: () => number = Date.now,
    private readonly historyLogging?: { env: LogIcebergRuntimeEnv; adapter: DatabaseAdapter }
  ) {}

  private timestamp(): number {
    const value = this.now();
    if (!Number.isSafeInteger(value) || value < 0) invalid();
    return value;
  }

  private async loadByIdentity(
    key: ReturnType<typeof identity>
  ): Promise<CanonicalSettingsDocument | null> {
    const row = await this.database.queryOne<StoredRow>(
      `SELECT scope_kind,tenant_id,scope_id,category_or_key,document_json,version_hash
         FROM settings_documents WHERE ${key.where}`,
      key.params
    );
    if (!row) return null;
    if (
      row.scope_kind !== key.scopeKind ||
      row.tenant_id !== key.dbTenantId ||
      row.scope_id !== key.dbScopeId ||
      row.category_or_key !== key.category
    )
      invalid();
    return decode(row);
  }

  async load(category: string, scope: SettingScope): Promise<CanonicalSettingsDocument | null> {
    return this.loadByIdentity(identity(category, scope));
  }

  /**
   * Several documents of one tenant or client, and whether the platform's documents of the same
   * categories (what they inherit) are copied to KV, read in one query so they are one snapshot:
   * by category, the saved version and whether its copy to KV is still pending (null where none
   * is saved), and the platform documents whose copy is pending.
   */
  async snapshot(
    categories: readonly string[],
    scope: Exclude<SettingScope, { type: 'platform' }>
  ): Promise<{
    documents: Map<string, { version: string; pending: boolean } | null>;
    platformPending: string[];
  }> {
    const keys = categories.map((category) => identity(category, scope));
    const documents = new Map<string, { version: string; pending: boolean } | null>(
      categories.map((category) => [category, null])
    );
    if (keys.length === 0) return { documents, platformPending: [] };
    const { dbTenantId, scopeKind, dbScopeId } = keys[0];
    const list = keys.map(() => '?').join(',');
    const names = keys.map((key) => key.category);
    const rows = await this.database.query<{
      layer: 'own' | 'platform';
      category: string;
      version: string | null;
      projection_state: 'pending' | 'applied' | null;
    }>(
      `SELECT CASE WHEN scope_kind='platform' THEN 'platform' ELSE 'own' END AS layer,
              category_or_key AS category,
              version_hash AS version,
              projection_state
         FROM settings_documents
        WHERE doc_kind='settings_document'
          AND (
            (scope_kind=? AND tenant_id=? AND scope_id=? AND category_or_key IN (${list}))
            OR (scope_kind='platform' AND tenant_id='platform' AND scope_id='platform' AND category_or_key IN (${list}))
          )`,
      [scopeKind, dbTenantId, dbScopeId, ...names, ...names]
    );
    const platformPending: string[] = [];
    for (const row of rows) {
      if (!documents.has(row.category)) invalid();
      if (!row.version || !VERSION_HASH_PATTERN.test(row.version)) invalid();
      if (row.projection_state !== 'pending' && row.projection_state !== 'applied') invalid();
      const pending = row.projection_state === 'pending';
      if (row.layer === 'platform') {
        if (pending) platformPending.push(row.category);
      } else {
        documents.set(row.category, { version: row.version, pending });
      }
    }
    return { documents, platformPending };
  }

  async create(
    category: string,
    scope: SettingScope,
    value: CanonicalSettingsDocument
  ): Promise<CanonicalSettingsDocument> {
    const key = identity(category, scope);
    const saved = document(value);
    const now = this.timestamp();
    // New documents queue behind existing ones for reconciliation (reconciled_at = now).
    await this.database.execute(
      `INSERT INTO settings_documents (
         id, doc_kind, scope_kind, tenant_id, scope_id, category_or_key,
         document_json, version_hash, revision, projection_state,
         projected_at, reconciled_at, created_at, updated_at
       )
       VALUES (?, 'settings_document', ?, ?, ?, ?, ?, ?, 1, 'pending', NULL, ?, ?, ?)
       ON CONFLICT (scope_kind, tenant_id, scope_id, category_or_key)
         WHERE doc_kind = 'settings_document'
         DO NOTHING`,
      [
        key.id,
        key.scopeKind,
        key.dbTenantId,
        key.dbScopeId,
        key.category,
        saved.json,
        saved.version,
        now,
        now,
        now,
      ]
    );
    const current = await this.loadByIdentity(key);
    if (!current) invalid();
    return current;
  }

  async compareAndSet(
    category: string,
    scope: SettingScope,
    expectedVersion: string,
    value: CanonicalSettingsDocument,
    history?: IdentityMappingLevelHistoryInput,
    coCommit?: SettingsCoCommit
  ): Promise<boolean> {
    if (!VERSION_HASH_PATTERN.test(expectedVersion)) invalid();
    const key = identity(category, scope);
    const saved = document(value);
    if (coCommit) {
      if (history) invalid();
      return this.compareAndSetWith(key, expectedVersion, saved, coCommit);
    }
    if (history) {
      if (
        !this.database.batch ||
        category !== 'identity-mapping' ||
        scope.type !== 'tenant' ||
        history.tier !== 'tenant_default' ||
        history.tenantId !== scope.id ||
        history.sourceVersion !== saved.version ||
        !identityMappingLevelHistoryChoicesEqual(
          'tenant_default',
          history.after,
          value.data['identity_mapping.oidc_default_set_id']
        )
      )
        invalid();
      if (!this.historyLogging)
        throw new Error('identity_mapping_history_log_environment_required');
      const confirmed = async () => {
        const row = await readIdentityMappingLevelHistory(
          this.database,
          history.tenantId,
          history.id
        );
        return (
          row?.status === 'committed' &&
          row.source_version === saved.version &&
          row.tier === history.tier &&
          row.client_id === null &&
          row.actor_id === history.actorId &&
          row.actor_type === history.actorType &&
          row.via === history.via &&
          row.bulk_id === (history.bulkId ?? null) &&
          identityMappingLevelHistoryChoicesEqual(
            'tenant_default',
            JSON.parse(row.before_json) as unknown,
            history.before
          ) &&
          identityMappingLevelHistoryChoicesEqual(
            'tenant_default',
            JSON.parse(row.after_json) as unknown,
            history.after
          )
        );
      };
      if (await confirmed()) return true;
      const existing = await this.loadByIdentity(key);
      if (
        !existing ||
        existing.version !== expectedVersion ||
        !identityMappingLevelHistoryChoicesEqual(
          'tenant_default',
          history.before,
          existing.data['identity_mapping.oidc_default_set_id']
        )
      ) {
        return false;
      }
      const clientId = history.clientId ?? null;
      const clientClause = clientId === null ? 'client_id IS NULL' : 'client_id=?';
      const clientParams = clientId === null ? [] : [clientId];
      const previous = await this.database.queryOne<{ stamp: number | null }>(
        `SELECT MAX(created_at) AS stamp
           FROM admin_config_history
          WHERE tenant_id=? AND resource_type='identity_mapping_level' AND tier_or_scope=? AND ${clientClause}`,
        [history.tenantId, history.tier, ...clientParams],
        { consistencyClass: 'primary_required' }
      );
      const previousStamp = Number(previous?.stamp ?? -1);
      if (!Number.isSafeInteger(previousStamp) || previousStamp < -1) invalid();
      const now = Math.max(this.timestamp(), previousStamp + 1);
      const guardParams = [
        ...key.params,
        expectedVersion,
        ...(history.expectedLatestHistoryId === undefined
          ? []
          : [history.tenantId, history.expectedLatestHistoryId]),
      ];
      const insert = identityMappingLevelHistoryInsertStatement({ ...history, now }, 'committed', {
        sql: `EXISTS (SELECT 1 FROM settings_documents WHERE ${key.where} AND version_hash=?)${
          history.expectedLatestHistoryId === undefined
            ? ''
            : ` AND (SELECT id FROM admin_config_history
                 WHERE tenant_id=? AND resource_type='identity_mapping_level'
                   AND tier_or_scope='tenant_default' AND status='committed'
                 ORDER BY created_at DESC,id DESC LIMIT 1)=?`
        } AND NOT EXISTS(SELECT 1 FROM admin_config_history WHERE tenant_id=? AND resource_type='identity_mapping_level' AND tier_or_scope=? AND ${clientClause} AND created_at>=?)`,
        params: [...guardParams, history.tenantId, history.tier, ...clientParams, now],
      });
      const prepared = await prepareIdentityMappingLevelHistoryLog(
        this.historyLogging.env,
        this.historyLogging.adapter,
        {
          id: history.id,
          tenant_id: history.tenantId,
          tier: history.tier,
          client_id: clientId,
          before_json: JSON.stringify(history.before),
          after_json: JSON.stringify(history.after),
          actor_id: history.actorId,
          actor_type: history.actorType,
          via: history.via,
          bulk_id: history.bulkId ?? null,
          source_version: saved.version,
          status: 'committed',
          created_at: now,
          updated_at: now,
          committed_at: now,
          last_reconciled_at: 0,
          receipt_acknowledged_at: null,
        }
      );
      try {
        const results = await this.database.batch([
          insert,
          {
            sql: `UPDATE settings_documents
              SET document_json=?,version_hash=?,revision=revision+1,projection_state='pending',updated_at=?,projected_at=NULL
              WHERE ${key.where} AND version_hash=? AND EXISTS
                (SELECT 1 FROM admin_config_history WHERE id=? AND tenant_id=? AND resource_type='identity_mapping_level' AND status='committed')`,
            params: [
              saved.json,
              saved.version,
              now,
              ...key.params,
              expectedVersion,
              history.id,
              history.tenantId,
            ],
          },
          ...prepared.statements,
        ]);
        if (results[1]?.success && results[1].rowsAffected === 1) {
          await prepared.dispatch();
          return true;
        }
      } catch (error) {
        // An atomic batch may have committed before its response was lost. Confirm the same
        // immutable history instead of repeating a later source mutation or claiming rollback.
        if (await confirmed()) {
          await prepared.dispatch();
          return true;
        }
        throw error;
      }
      const committed = await confirmed();
      if (committed) await prepared.dispatch();
      return committed;
    }
    const result = await this.database.execute(
      `UPDATE settings_documents
      SET document_json=?,version_hash=?,revision=revision+1,projection_state='pending',updated_at=?,projected_at=NULL
      WHERE ${key.where} AND version_hash=?`,
      [saved.json, saved.version, this.timestamp(), ...key.params, expectedVersion]
    );
    return result.success && result.rowsAffected === 1;
  }

  /**
   * One save and the caller's statements (its audit record) in one atomic batch: the update from
   * the expected version, the statements, and a last statement that breaks a constraint of the
   * table on purpose unless the document now holds this save's version, so a lost race rolls the
   * statements back with it. True when the batch committed; the document then holds this save's
   * version (the same document saved by another request at the same moment also commits, with
   * this request's record). False only for a refused race: the document moved, or the fence did
   * (moved first in the batch, so a lost one stops it before the document is touched). Any other
   * failure is thrown, nothing of it saved, and an outcome that cannot be told is thrown too, never reported as saved.
   */
  private async compareAndSetWith(
    key: ReturnType<typeof identity>,
    expectedVersion: string,
    saved: { json: string; version: string },
    coCommit: SettingsCoCommit
  ): Promise<boolean> {
    if (!this.database.batch) throw new Error('settings_canonical_batch_required');
    if (coCommit.statements.length === 0) invalid();
    const now = this.timestamp();
    if (coCommit.createsDocument === true) return this.createWith(key, saved, coCommit, now);
    try {
      await this.database.batch(
        [
          ...(coCommit.fence?.statements ?? []),
          {
            sql: `UPDATE settings_documents
            SET document_json=?,version_hash=?,revision=revision+1,projection_state='pending',updated_at=?,projected_at=NULL
            WHERE ${key.where} AND version_hash=?`,
            params: [saved.json, saved.version, now, ...key.params, expectedVersion],
          },
          ...coCommit.statements.map((statement) => ({ ...statement })),
          {
            sql: `INSERT INTO settings_documents (id, doc_kind, scope_kind, category_or_key, created_at, updated_at) SELECT NULL, 'settings_document', 'tenant', '', 0, 0 WHERE NOT EXISTS (SELECT 1 FROM settings_documents WHERE ${key.where} AND version_hash=?)`,
            params: [...key.params, saved.version],
          },
        ],
        // Never replayed: a try whose answer was lost may have committed.
        { retry: false }
      );
      return true;
    } catch (error) {
      if (await lostFence(coCommit.fence, error)) return false;
      const current = await this.database.queryOne<{ version_hash: string | null }>(
        `SELECT version_hash FROM settings_documents WHERE ${key.where}`,
        key.params,
        { consistencyClass: 'primary_required' }
      );
      // Moved to another version: a race, refused only when the check refused it on its only try.
      if (
        current?.version_hash !== expectedVersion &&
        current?.version_hash !== saved.version &&
        refusedOnItsOnlyTry(error)
      )
        return false;
      // Still at the expected version (a statement of the batch failed: nothing saved), or at this
      // save's version without proof that this batch put it there.
      throw error;
    }
  }

  /**
   * The first save of a document with its caller's statements, in one atomic batch: a plain
   * INSERT of the document (no upsert, no ignore), then the statements. The row's key is unique
   * (the deterministic id and the document key), so when another save created the document
   * first, committed or not, the INSERT breaks that constraint and the whole batch rolls back:
   * of two first saves exactly one commits. True when the batch committed. False only for a lost
   * fence and for that refusal: the document's own key refused the batch on its only try and a document now exists
   * (refusedByDocumentKey). A caller statement's constraint (the audit record's) is thrown even
   * when another save has since created the document.
   * Anything else is thrown with nothing of it saved (no document is left behind by a failing
   * statement), and an outcome that cannot be told is thrown too.
   */
  private async createWith(
    key: ReturnType<typeof identity>,
    saved: { json: string; version: string },
    coCommit: SettingsCoCommit,
    now: number
  ): Promise<boolean> {
    if (!this.database.batch) throw new Error('settings_canonical_batch_required');
    try {
      await this.database.batch(
        [
          ...(coCommit.fence?.statements ?? []),
          this.insertStatement(key, saved, now),
          ...coCommit.statements.map((statement) => ({ ...statement })),
        ],
        // Never replayed: a try whose answer was lost may have committed.
        { retry: false }
      );
      return true;
    } catch (error) {
      if (await lostFence(coCommit.fence, error)) return false;
      const current = await this.database.queryOne<{ version_hash: string | null }>(
        `SELECT version_hash FROM settings_documents WHERE ${key.where}`,
        key.params,
        { consistencyClass: 'primary_required' }
      );
      // The document's key refused the batch on its only try: rolled back, nothing of it saved.
      // With a document there now, another save created it first.
      if (current && refusedByDocumentKey(error)) return false;
      throw error;
    }
  }

  /**
   * Saves several documents at once: all of them, each only if it is still at the version given,
   * or none (false). The statements run in one batch (a transaction): each document is set only
   * from the version given, and a last statement checks that every document now holds what this
   * save writes. When one does not (another save changed it first), that statement breaks a
   * constraint of the table on purpose, and the whole batch is rolled back.
   *
   * Success means every document holds this save's version, however it got there: a retried batch
   * whose first try committed, or another save that wrote the very same document, is a success.
   *
   * With `coCommit`, see compareAndSetManyWith.
   */
  async compareAndSetMany(
    writes: ReadonlyArray<{
      category: string;
      scope: SettingScope;
      expectedVersion: string;
      document: CanonicalSettingsDocument;
      createsDocument?: boolean;
    }>,
    coCommit?: Pick<SettingsCoCommit, 'statements' | 'fence'>
  ): Promise<boolean> {
    if (!this.database.batch) throw new Error('settings_canonical_batch_required');
    if (writes.length === 0) return true;
    // Only a save that carries statements creates documents (as compareAndSet).
    if (!coCommit && writes.some((write) => write.createsDocument)) invalid();
    const items = writes.map((write) => {
      if (!VERSION_HASH_PATTERN.test(write.expectedVersion)) invalid();
      return {
        key: identity(write.category, write.scope),
        expected: write.expectedVersion,
        saved: document(write.document),
        creates: write.createsDocument === true,
      };
    });
    const names = items.map((item) => item.key.storageKey);
    if (new Set(names).size !== names.length) invalid();
    const now = this.timestamp();
    const updates = items.map((item) =>
      item.creates
        ? this.insertStatement(item.key, item.saved, now)
        : {
            sql: `UPDATE settings_documents
        SET document_json=?,version_hash=?,revision=revision+1,projection_state='pending',updated_at=?,projected_at=NULL
        WHERE ${item.key.where} AND version_hash=?`,
            params: [item.saved.json, item.saved.version, now, ...item.key.params, item.expected],
          }
    );
    const allSaved = items.map((item) => ({
      sql: `EXISTS (SELECT 1 FROM settings_documents WHERE ${item.key.where} AND version_hash=?)`,
      params: [...item.key.params, item.saved.version],
    }));
    const saved = allSaved.map((part) => part.sql).join(' AND ');
    const savedParams = allSaved.flatMap((part) => part.params);
    // A row with NULL primary key breaks the table's NOT NULL constraint, whatever rows exist:
    // when not every document holds this save's version, this fails the batch and rolls all back.
    const check = {
      sql: `INSERT INTO settings_documents (id, doc_kind, scope_kind, category_or_key, created_at, updated_at) SELECT NULL, 'settings_document', 'tenant', '', 0, 0 WHERE NOT (${saved})`,
      params: savedParams,
    };
    if (coCommit) return this.compareAndSetManyWith(items, updates, coCommit, check);
    try {
      await this.database.batch([...updates, check]);
    } catch (error) {
      // What the documents hold decides first: every one at this save's version is saved,
      // however the batch failed (an answer lost after it committed).
      const state = await this.database.queryOne<{ saved: number }>(
        `SELECT CASE WHEN ${saved} THEN 1 ELSE 0 END AS saved`,
        savedParams,
        { consistencyClass: 'primary_required' }
      );
      if (Number(state?.saved) === 1) return true;
      // Not all of them: refused (nothing saved) only when a table constraint refused the batch
      // on its only try. Anything else cannot be told apart from a commit that another save has
      // changed since, so the failure is passed on, not read as nothing saved.
      if (refusedOnItsOnlyTry(error)) return false;
      throw error;
    }
    // The check passed inside the batch: every document holds this save's version.
    return true;
  }

  /**
   * compareAndSetMany with the caller's statements (the audit records) in the same batch, as
   * compareAndSetWith does for one document: the documents (updated from the expected version, or
   * inserted where none was stored), the statements, then the check that fails the batch unless
   * every document holds this save's version. True when the batch committed. False only for a
   * refused race: another save moved one of the documents or the fence, or created one first. Any other
   * failure is thrown, nothing of it saved, and so is an outcome that cannot be told.
   */
  private async compareAndSetManyWith(
    items: ReadonlyArray<{
      key: ReturnType<typeof identity>;
      expected: string;
      saved: { version: string };
      creates: boolean;
    }>,
    documents: readonly PreparedStatement[],
    { statements, fence }: Pick<SettingsCoCommit, 'statements' | 'fence'>,
    check: PreparedStatement
  ): Promise<boolean> {
    if (!this.database.batch) throw new Error('settings_canonical_batch_required');
    if (statements.length === 0) invalid();
    try {
      await this.database.batch(
        [
          ...(fence?.statements ?? []),
          ...documents,
          ...statements.map((statement) => ({ ...statement })),
          check,
        ],
        // Never replayed: a try whose answer was lost may have committed.
        { retry: false }
      );
      return true;
    } catch (error) {
      if (await lostFence(fence, error)) return false;
      const createdFirst = refusedByDocumentKey(error);
      const lostRace = refusedOnItsOnlyTry(error);
      for (const item of items) {
        const current = await this.database.queryOne<{ version_hash: string | null }>(
          `SELECT version_hash FROM settings_documents WHERE ${item.key.where}`,
          item.key.params,
          { consistencyClass: 'primary_required' }
        );
        if (item.creates) {
          if (current && createdFirst) return false;
        } else if (
          current?.version_hash !== item.expected &&
          current?.version_hash !== item.saved.version &&
          lostRace
        )
          return false;
      }
      throw error;
    }
  }

  /** The plain INSERT of a document's first save (no upsert, no ignore). */
  private insertStatement(
    key: ReturnType<typeof identity>,
    saved: { json: string; version: string },
    now: number
  ): PreparedStatement {
    return {
      // New documents queue behind existing ones for reconciliation (reconciled_at = now),
      // as create() does.
      sql: `INSERT INTO settings_documents (
               id, doc_kind, scope_kind, tenant_id, scope_id, category_or_key,
               document_json, version_hash, revision, projection_state,
               projected_at, reconciled_at, created_at, updated_at
             )
             VALUES (?, 'settings_document', ?, ?, ?, ?, ?, ?, 1, 'pending', NULL, ?, ?, ?)`,
      params: [
        key.id,
        key.scopeKind,
        key.dbTenantId,
        key.dbScopeId,
        key.category,
        saved.json,
        saved.version,
        now,
        now,
        now,
      ],
      expectedRowsAffected: 1,
    };
  }

  /** Replace a document for a fenced/bootstrap workflow that has no concurrent editor. */
  async replace(
    category: string,
    scope: Exclude<SettingScope, { type: 'platform' }>,
    value: CanonicalSettingsDocument
  ): Promise<CanonicalSettingsDocument> {
    const key = identity(category, scope);
    const saved = document(value);
    const now = this.timestamp();
    await this.database.execute(
      `INSERT INTO settings_documents (
         id, doc_kind, scope_kind, tenant_id, scope_id, category_or_key,
         document_json, version_hash, revision, projection_state,
         projected_at, reconciled_at, created_at, updated_at
       )
       VALUES (?, 'settings_document', ?, ?, ?, ?, ?, ?, 1, 'pending', NULL, ?, ?, ?)
       ON CONFLICT (scope_kind, tenant_id, scope_id, category_or_key)
         WHERE doc_kind = 'settings_document'
         DO UPDATE SET
           document_json = excluded.document_json,
           version_hash = excluded.version_hash,
           revision = settings_documents.revision + 1,
           projection_state = 'pending',
           updated_at = excluded.updated_at,
           projected_at = NULL`,
      [
        key.id,
        key.scopeKind,
        key.dbTenantId,
        key.dbScopeId,
        key.category,
        saved.json,
        saved.version,
        now,
        now,
        now,
      ]
    );
    return { data: sanitizeObject(value.data), version: saved.version };
  }

  async markProjected(category: string, scope: SettingScope, version: string): Promise<void> {
    if (!VERSION_HASH_PATTERN.test(version)) invalid();
    const key = identity(category, scope);
    const projectedAt = this.timestamp();
    const result = await this.database.execute(
      `UPDATE settings_documents SET projection_state='applied',
        projected_at=CASE WHEN ?>=updated_at THEN ? ELSE updated_at END
      WHERE ${key.where} AND version_hash=?`,
      [projectedAt, projectedAt, ...key.params, version]
    );
    if (!result.success || result.rowsAffected !== 1) invalid();
  }

  async markPending(category: string, scope: SettingScope, version: string): Promise<void> {
    if (!VERSION_HASH_PATTERN.test(version)) invalid();
    const key = identity(category, scope);
    // Only the given version: a newer save projects itself and must not be reset here.
    const result = await this.database.execute(
      `UPDATE settings_documents SET projection_state='pending', projected_at=NULL
      WHERE ${key.where} AND version_hash=?`,
      [...key.params, version]
    );
    if (!result.success) invalid();
  }

  async pending(limit = 25): Promise<PendingSettingsProjection[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) invalid();
    const rows = await this.database.query<StoredRow>(
      `SELECT scope_kind,tenant_id,scope_id,category_or_key,document_json,version_hash,updated_at
         FROM settings_documents
        WHERE doc_kind='settings_document' AND projection_state='pending'
        ORDER BY updated_at,tenant_id,scope_kind,scope_id,category_or_key LIMIT ?`,
      [limit]
    );
    return rows.map(toProjection);
  }

  /**
   * Documents marked projected that changed since `since` (newest first). KV has no
   * conditional write, so a slow projection of an older version can land after a newer one
   * was projected and marked; the scheduled retry compares these with KV to repair that.
   */
  async recentlyProjected(since: number, limit = 25): Promise<PendingSettingsProjection[]> {
    if (!Number.isSafeInteger(since) || since < 0) invalid();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) invalid();
    const rows = await this.database.query<StoredRow>(
      `SELECT scope_kind,tenant_id,scope_id,category_or_key,document_json,version_hash,updated_at
         FROM settings_documents
        WHERE doc_kind='settings_document' AND projection_state='applied' AND updated_at>=?
        ORDER BY updated_at DESC,tenant_id,scope_kind,scope_id,category_or_key LIMIT ?`,
      [since, limit]
    );
    return rows.map(toProjection);
  }

  /**
   * The documents compared with KV least recently, pending or projected (oldest first). The
   * scheduled retry takes these and marks each one reconciled, so every document gets its turn
   * whatever is added, removed or failing meanwhile: new documents queue behind existing ones,
   * and one that keeps failing does not hold back the others.
   */
  async leastRecentlyReconciled(
    limit = 25
  ): Promise<Array<PendingSettingsProjection & { projectionState: 'pending' | 'applied' }>> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) invalid();
    const rows = await this.database.query<
      StoredRow & { projection_state: 'pending' | 'applied' | null }
    >(
      `SELECT scope_kind,tenant_id,scope_id,category_or_key,document_json,version_hash,projection_state,reconciled_at
         FROM settings_documents
        WHERE doc_kind='settings_document'
        ORDER BY reconciled_at,tenant_id,scope_kind,scope_id,category_or_key LIMIT ?`,
      [limit]
    );
    return rows.map((row) => {
      if (row.projection_state !== 'pending' && row.projection_state !== 'applied') invalid();
      return { ...toProjection(row), projectionState: row.projection_state };
    });
  }

  /** Record that a document was compared with KV (or handed to the pending retry) now. */
  async markReconciled(category: string, scope: SettingScope): Promise<void> {
    const key = identity(category, scope);
    const now = this.timestamp();
    const result = await this.database.execute(
      `UPDATE settings_documents
          SET reconciled_at=CASE WHEN ?>=reconciled_at THEN ? ELSE reconciled_at END
        WHERE ${key.where}`,
      [now, now, ...key.params]
    );
    if (!result.success) invalid();
  }
}
