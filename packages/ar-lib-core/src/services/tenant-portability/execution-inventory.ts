import type { DatabaseAdapter } from '../../db/adapter';
import type { TenantBackupLease } from './operation-store';

type Database = Pick<DatabaseAdapter, 'query' | 'queryOne'> &
  Partial<Pick<DatabaseAdapter, 'batch'>>;
interface InventoryHead {
  operation_id: string;
  tenant_id: string;
  request_digest: string;
  state: 'building' | 'sealed';
  item_count: number;
  chain_digest: string;
}
interface InventoryItem {
  ordinal: number;
  item_id: string;
  payload_json: string;
  payload_digest: string;
  chain_digest: string;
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

const EMPTY_DIGEST = '0'.repeat(64);
const LIVE = `EXISTS (SELECT 1 FROM tenant_backup_operations o WHERE o.id=p.operation_id
  AND o.tenant_id=p.tenant_id AND o.request_digest=p.secondary_digest_sha256 AND o.state='running'
  AND o.lease_owner=? AND o.fencing_token=? AND o.lease_expires_at>? AND o.updated_at<=?)`;

function execHeadId(operationId: string): string {
  return `exec_head:${operationId}`;
}
function execItemId(operationId: string, ordinal: number): string {
  return `exec_item:${operationId}:${ordinal}`;
}
async function sha(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function isValidationSummaryFinalizedForInventory(
  raw: string | null | undefined,
  inventoryDigest: string,
  maxFencingToken: number
): boolean {
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as StoredValidationSummary;
    const finalized = parsed?.finalized;
    if (!finalized || finalized.input_inventory_digest !== inventoryDigest) return false;
    const session = parsed?.sessions?.[finalized.session_id];
    return Boolean(
      session &&
      session.state === 'sealed' &&
      Number.isSafeInteger(session.fencing_token) &&
      session.fencing_token > 0 &&
      session.fencing_token <= maxFencingToken
    );
  } catch {
    return false;
  }
}

export class TenantBackupExecutionInventory {
  private readonly lease: TenantBackupLease;
  constructor(
    private readonly database: Database,
    lease: TenantBackupLease,
    private readonly now: () => number
  ) {
    this.lease = { ...lease };
  }
  private params(): unknown[] {
    const timestamp = this.now();
    if (!Number.isSafeInteger(timestamp) || timestamp < 0)
      throw new Error('backup_inventory_clock');
    return [
      this.lease.tenantId,
      this.lease.operationId,
      this.lease.owner,
      this.lease.fencingToken,
      timestamp,
      timestamp,
    ];
  }
  async create(): Promise<InventoryHead> {
    const [tenant, operation, owner, fence, timestamp] = this.params();
    await this.database.queryOne(
      `INSERT INTO tenant_backup_operation_datasets
        (id,tenant_id,operation_id,entry_kind,secondary_digest_sha256,state,ordinal,digest_sha256,created_at)
      SELECT ?,tenant_id,id,'execution_inventory_head',request_digest,'building',0,?,?
      FROM tenant_backup_operations
      WHERE tenant_id=? AND id=? AND state='running' AND lease_owner=? AND fencing_token=?
        AND lease_expires_at>? AND updated_at<=?
      ON CONFLICT(id) DO NOTHING RETURNING operation_id`,
      [
        execHeadId(this.lease.operationId),
        EMPTY_DIGEST,
        timestamp,
        tenant,
        operation,
        owner,
        fence,
        timestamp,
        timestamp,
      ]
    );
    return this.head();
  }
  async head(): Promise<InventoryHead> {
    const row = await this.database.queryOne<InventoryHead>(
      `SELECT p.operation_id,p.tenant_id,p.secondary_digest_sha256 AS request_digest,
              p.state,p.ordinal AS item_count,p.digest_sha256 AS chain_digest
      FROM tenant_backup_operation_datasets p
      WHERE p.entry_kind='execution_inventory_head' AND p.tenant_id=? AND p.operation_id=? AND ${LIVE}`,
      this.params()
    );
    if (!row) throw new Error('backup_inventory_fenced');
    return {
      ...row,
      item_count: Number(row.item_count),
    };
  }
  async headForLease(lease: TenantBackupLease): Promise<InventoryHead> {
    if (
      lease.tenantId !== this.lease.tenantId ||
      lease.operationId !== this.lease.operationId ||
      lease.owner !== this.lease.owner ||
      lease.fencingToken !== this.lease.fencingToken
    )
      throw new Error('backup_inventory_fenced');
    return this.head();
  }
  /** Restore consumers require completed input validation for this exact sealed inventory. */
  async assertInputValidated(lease: TenantBackupLease): Promise<void> {
    const head = await this.headForLease(lease);
    if (head.state !== 'sealed') throw new Error('backup_input_not_validated');
    const row = await this.database.queryOne<{ validation_summary_json: string | null }>(
      `SELECT o.validation_summary_json
       FROM tenant_backup_operation_datasets p
       JOIN tenant_backup_operations o ON o.id=p.operation_id AND o.tenant_id=p.tenant_id
       WHERE p.entry_kind='execution_inventory_head' AND p.tenant_id=? AND p.operation_id=?
         AND ${LIVE} AND p.state='sealed'`,
      this.params()
    );
    if (
      !row ||
      !isValidationSummaryFinalizedForInventory(
        row.validation_summary_json,
        head.chain_digest,
        lease.fencingToken
      )
    )
      throw new Error('backup_input_not_validated');
  }

  /** Caller uses the same ordinal/itemId/payload on retry. Never replace a committed item. */
  async append(ordinal: number, itemId: string, payloadJson: string): Promise<void> {
    if (
      !Number.isInteger(ordinal) ||
      ordinal < 0 ||
      ordinal >= 4096 ||
      !/^[A-Za-z0-9_.:-]{1,256}$/.test(itemId) ||
      typeof payloadJson !== 'string' ||
      new TextEncoder().encode(payloadJson).length > 262144
    )
      throw new Error('backup_inventory_invalid_item');
    try {
      JSON.parse(payloadJson);
    } catch {
      throw new Error('backup_inventory_invalid_item');
    }
    const payloadDigest = await sha(payloadJson);
    const previous = await this.head();
    if (ordinal < previous.item_count) {
      const rows = await this.items(ordinal, false);
      const existing = rows[0];
      if (
        !existing ||
        existing.ordinal !== ordinal ||
        existing.item_id !== itemId ||
        existing.payload_json !== payloadJson
      )
        throw new Error('backup_inventory_retry_conflict');
      return;
    }
    if (previous.state !== 'building' || ordinal !== previous.item_count)
      throw new Error('backup_inventory_append_conflict');
    const chainDigest = await sha(
      JSON.stringify([
        'authrim-execution-inventory-v1',
        previous.chain_digest,
        ordinal,
        itemId,
        payloadDigest,
      ])
    );
    const timestamp = this.now();
    if (this.database.batch) {
      const insertParams = [
        execItemId(this.lease.operationId, ordinal),
        ordinal,
        itemId,
        payloadJson,
        payloadDigest,
        chainDigest,
        timestamp,
        ...this.params(),
        ordinal,
        previous.chain_digest,
      ];
      const updateParams = [
        ordinal + 1,
        chainDigest,
        ...this.params(),
        ordinal,
        previous.chain_digest,
        ordinal,
        itemId,
        payloadDigest,
        chainDigest,
      ];
      const results = await this.database.batch([
        {
          sql: `INSERT INTO tenant_backup_operation_datasets
            (id,tenant_id,operation_id,entry_kind,ordinal,dataset_id,payload_json,secondary_digest_sha256,digest_sha256,created_at)
            SELECT ?,p.tenant_id,p.operation_id,'execution_inventory_item',?,?,?,?,?,?
            FROM tenant_backup_operation_datasets p
            WHERE p.entry_kind='execution_inventory_head' AND p.tenant_id=? AND p.operation_id=?
              AND ${LIVE} AND p.state='building' AND p.ordinal=? AND p.digest_sha256=?`,
          params: insertParams,
        },
        {
          sql: `UPDATE tenant_backup_operation_datasets AS p
            SET ordinal=?,digest_sha256=?
            WHERE p.entry_kind='execution_inventory_head' AND p.tenant_id=? AND p.operation_id=?
              AND ${LIVE} AND p.state='building' AND p.ordinal=? AND p.digest_sha256=?
              AND EXISTS (
                SELECT 1 FROM tenant_backup_operation_datasets i
                WHERE i.entry_kind='execution_inventory_item' AND i.operation_id=p.operation_id
                  AND i.ordinal=? AND i.dataset_id=? AND i.secondary_digest_sha256=? AND i.digest_sha256=?
              )`,
          params: updateParams,
        },
      ]);
      if (results.length !== 2 || results.some((r) => !r.success) || results[1].rowsAffected !== 1)
        throw new Error('backup_inventory_append_conflict');
      return;
    }

    await this.database.queryOne(
      `INSERT INTO tenant_backup_operation_datasets
        (id,tenant_id,operation_id,entry_kind,ordinal,dataset_id,payload_json,secondary_digest_sha256,digest_sha256,created_at)
      SELECT ?,p.tenant_id,p.operation_id,'execution_inventory_item',?,?,?,?,?,?
      FROM tenant_backup_operation_datasets p
      WHERE p.entry_kind='execution_inventory_head' AND p.tenant_id=? AND p.operation_id=?
        AND ${LIVE} AND p.state='building' AND p.ordinal=? AND p.digest_sha256=?
      ON CONFLICT(id) DO NOTHING RETURNING ordinal`,
      [
        execItemId(this.lease.operationId, ordinal),
        ordinal,
        itemId,
        payloadJson,
        payloadDigest,
        chainDigest,
        timestamp,
        ...this.params(),
        ordinal,
        previous.chain_digest,
      ]
    );
    const advanced = await this.database.queryOne<{ operation_id: string }>(
      `UPDATE tenant_backup_operation_datasets AS p
      SET ordinal=?,digest_sha256=?
      WHERE p.entry_kind='execution_inventory_head' AND p.tenant_id=? AND p.operation_id=?
        AND ${LIVE} AND p.state='building' AND p.ordinal=? AND p.digest_sha256=?
        AND EXISTS (
          SELECT 1 FROM tenant_backup_operation_datasets i
          WHERE i.entry_kind='execution_inventory_item' AND i.operation_id=p.operation_id
            AND i.ordinal=? AND i.dataset_id=? AND i.secondary_digest_sha256=? AND i.digest_sha256=?
        )
      RETURNING operation_id`,
      [
        ordinal + 1,
        chainDigest,
        ...this.params(),
        ordinal,
        previous.chain_digest,
        ordinal,
        itemId,
        payloadDigest,
        chainDigest,
      ]
    );
    if (!advanced) throw new Error('backup_inventory_append_conflict');
  }

  /** Append one durable planning batch. D1 executes the statements atomically and in order. */
  async appendBatch(
    entries: readonly { ordinal: number; itemId: string; payloadJson: string }[]
  ): Promise<void> {
    if (!entries.length || entries.length > 100) throw new Error('backup_inventory_invalid_batch');
    if (!this.database.batch) {
      for (const entry of entries)
        await this.append(entry.ordinal, entry.itemId, entry.payloadJson);
      return;
    }
    for (const [index, entry] of entries.entries()) {
      if (
        !Number.isInteger(entry.ordinal) ||
        entry.ordinal < 0 ||
        entry.ordinal >= 4096 ||
        entry.ordinal !== entries[0].ordinal + index ||
        !/^[A-Za-z0-9_.:-]{1,256}$/.test(entry.itemId) ||
        typeof entry.payloadJson !== 'string' ||
        new TextEncoder().encode(entry.payloadJson).length > 262144
      )
        throw new Error('backup_inventory_invalid_item');
      try {
        JSON.parse(entry.payloadJson);
      } catch {
        throw new Error('backup_inventory_invalid_item');
      }
    }
    const before = await this.head();
    const firstOrdinal = entries[0].ordinal;
    const endOrdinal = firstOrdinal + entries.length;
    if (firstOrdinal < before.item_count) {
      if (endOrdinal > before.item_count) throw new Error('backup_inventory_append_conflict');
      const existing = await this.database.query<InventoryItem>(
        `SELECT ordinal,dataset_id AS item_id,payload_json,
                secondary_digest_sha256 AS payload_digest,digest_sha256 AS chain_digest
         FROM tenant_backup_operation_datasets
         WHERE entry_kind='execution_inventory_item' AND operation_id=? AND tenant_id=?
           AND ordinal>=? AND ordinal<? ORDER BY ordinal`,
        [this.lease.operationId, this.lease.tenantId, firstOrdinal, endOrdinal]
      );
      if (
        existing.length !== entries.length ||
        existing.some(
          (item, index) =>
            Number(item.ordinal) !== entries[index].ordinal ||
            item.item_id !== entries[index].itemId ||
            item.payload_json !== entries[index].payloadJson
        )
      )
        throw new Error('backup_inventory_retry_conflict');
      await this.head();
      return;
    }
    if (before.state !== 'building' || firstOrdinal !== before.item_count)
      throw new Error('backup_inventory_append_conflict');
    let chainDigest = before.chain_digest;
    const statements = [];
    const timestamp = this.now();
    for (const entry of entries) {
      const payloadDigest = await sha(entry.payloadJson);
      chainDigest = await sha(
        JSON.stringify([
          'authrim-execution-inventory-v1',
          chainDigest,
          entry.ordinal,
          entry.itemId,
          payloadDigest,
        ])
      );
      statements.push({
        sql: `INSERT INTO tenant_backup_operation_datasets
          (id,tenant_id,operation_id,entry_kind,ordinal,dataset_id,payload_json,secondary_digest_sha256,digest_sha256,created_at)
          SELECT ?,p.tenant_id,p.operation_id,'execution_inventory_item',?,?,?,?,?,?
          FROM tenant_backup_operation_datasets p
          WHERE p.entry_kind='execution_inventory_head' AND p.tenant_id=? AND p.operation_id=?
            AND ${LIVE} AND p.state='building' AND p.ordinal=? AND p.digest_sha256=?`,
        params: [
          execItemId(this.lease.operationId, entry.ordinal),
          entry.ordinal,
          entry.itemId,
          entry.payloadJson,
          payloadDigest,
          chainDigest,
          timestamp,
          ...this.params(),
          firstOrdinal,
          before.chain_digest,
        ],
      });
    }
    statements.push({
      sql: `UPDATE tenant_backup_operation_datasets AS p
        SET ordinal=?,digest_sha256=?
        WHERE p.entry_kind='execution_inventory_head' AND p.tenant_id=? AND p.operation_id=?
          AND ${LIVE} AND p.state='building' AND p.ordinal=? AND p.digest_sha256=?
          AND (
            SELECT count(*) FROM tenant_backup_operation_datasets i
            WHERE i.entry_kind='execution_inventory_item' AND i.operation_id=p.operation_id
              AND i.ordinal>=? AND i.ordinal<?
          )=?`,
      params: [
        endOrdinal,
        chainDigest,
        ...this.params(),
        firstOrdinal,
        before.chain_digest,
        firstOrdinal,
        endOrdinal,
        entries.length,
      ],
    });
    const results = await this.database.batch(statements);
    if (
      results.length !== statements.length ||
      results.some((result) => !result.success) ||
      results[results.length - 1].rowsAffected !== 1
    )
      throw new Error('backup_inventory_append_conflict');
    const after = await this.head();
    if (after.item_count !== endOrdinal || after.chain_digest !== chainDigest)
      throw new Error('backup_inventory_append_conflict');
  }
  async seal(expectedCount: number, expectedDigest: string): Promise<InventoryHead> {
    if (
      !Number.isInteger(expectedCount) ||
      expectedCount < 0 ||
      expectedCount > 4096 ||
      !/^[a-f0-9]{64}$/.test(expectedDigest)
    )
      throw new Error('backup_inventory_invalid_seal');
    await this.database.queryOne(
      `UPDATE tenant_backup_operation_datasets AS p SET state='sealed'
      WHERE p.entry_kind='execution_inventory_head' AND p.tenant_id=? AND p.operation_id=?
        AND ${LIVE} AND p.state='building' AND p.ordinal=? AND p.digest_sha256=?
        AND (
          SELECT count(*) FROM tenant_backup_operation_datasets i
          WHERE i.entry_kind='execution_inventory_item' AND i.operation_id=p.operation_id
        )=p.ordinal
      RETURNING operation_id`,
      [...this.params(), expectedCount, expectedDigest]
    );
    const head = await this.head();
    if (
      head.state !== 'sealed' ||
      head.item_count !== expectedCount ||
      head.chain_digest !== expectedDigest
    )
      throw new Error('backup_inventory_seal_conflict');
    return head;
  }
  /** Bounded reads; a lost lease cannot be mistaken for the end of an inventory. */
  private async items(from: number, sealed: boolean): Promise<InventoryItem[]> {
    const before = await this.head();
    if (from > before.item_count) throw new Error('backup_inventory_invalid_cursor');
    if (sealed && before.state !== 'sealed') throw new Error('backup_inventory_not_sealed');
    const rows = await this.database.query<InventoryItem>(
      `SELECT i.ordinal,i.dataset_id AS item_id,i.payload_json,
              i.secondary_digest_sha256 AS payload_digest,i.digest_sha256 AS chain_digest
      FROM tenant_backup_operation_datasets i
      JOIN tenant_backup_operation_datasets p
        ON p.entry_kind='execution_inventory_head' AND p.operation_id=i.operation_id AND p.tenant_id=i.tenant_id
      WHERE i.entry_kind='execution_inventory_item' AND p.tenant_id=? AND p.operation_id=?
        AND ${LIVE} AND i.ordinal>=?
      ORDER BY i.ordinal LIMIT 256`,
      [...this.params(), from]
    );
    if (rows.length !== Math.min(256, Math.max(0, before.item_count - from)))
      throw new Error('backup_inventory_items_missing');
    let chain = EMPTY_DIGEST;
    if (rows.length && from > 0) {
      const previous = await this.database.queryOne<{ chain_digest: string }>(
        `SELECT i.digest_sha256 AS chain_digest
        FROM tenant_backup_operation_datasets i
        JOIN tenant_backup_operation_datasets p
          ON p.entry_kind='execution_inventory_head' AND p.operation_id=i.operation_id AND p.tenant_id=i.tenant_id
        WHERE i.entry_kind='execution_inventory_item' AND p.tenant_id=? AND p.operation_id=?
          AND ${LIVE} AND i.ordinal=?`,
        [...this.params(), from - 1]
      );
      if (!previous) throw new Error('backup_inventory_items_missing');
      chain = previous.chain_digest;
    }
    const normalized: InventoryItem[] = [];
    for (const [index, item] of rows.entries()) {
      const ord = Number(item.ordinal);
      if (ord !== from + index || (await sha(item.payload_json)) !== item.payload_digest)
        throw new Error('backup_inventory_integrity');
      chain = await sha(
        JSON.stringify([
          'authrim-execution-inventory-v1',
          chain,
          ord,
          item.item_id,
          item.payload_digest,
        ])
      );
      if (chain !== item.chain_digest) throw new Error('backup_inventory_integrity');
      normalized.push({ ...item, ordinal: ord });
    }
    if (
      normalized.length &&
      from + normalized.length === before.item_count &&
      chain !== before.chain_digest
    )
      throw new Error('backup_inventory_integrity');
    await this.head();
    return normalized;
  }
  /** Compare the complete physical DB set without scanning thousands of table-plan entries. */
  async assertDatabaseResources(
    expected: readonly { id: string; payload: string }[]
  ): Promise<void> {
    if (
      !expected.length ||
      expected.length > 70 ||
      new Set(expected.map((entry) => entry.id)).size !== expected.length ||
      expected.some((entry) => !/^(database|fixed-database):[A-Za-z0-9_-]{1,128}$/.test(entry.id))
    )
      throw new Error('backup_resource_invalid_inventory');
    const before = await this.head();
    if (before.state !== 'sealed') throw new Error('backup_inventory_not_sealed');
    const rows = await this.database.query<InventoryItem>(
      `SELECT ordinal,dataset_id AS item_id,payload_json,
              secondary_digest_sha256 AS payload_digest,digest_sha256 AS chain_digest
       FROM tenant_backup_operation_datasets
       WHERE entry_kind='execution_inventory_item' AND operation_id=? AND tenant_id=?
         AND (dataset_id LIKE 'database:%' OR dataset_id LIKE 'fixed-database:%')
       ORDER BY ordinal LIMIT 71`,
      [this.lease.operationId, this.lease.tenantId]
    );
    const descriptions = new Map(expected.map((entry) => [entry.id, entry.payload]));
    if (rows.length !== expected.length) throw new Error('backup_resource_inventory_changed');
    for (const row of rows) {
      if (
        descriptions.get(row.item_id) !== row.payload_json ||
        (await sha(row.payload_json)) !== row.payload_digest
      )
        throw new Error('backup_resource_inventory_changed');
      descriptions.delete(row.item_id);
    }
    if (descriptions.size) throw new Error('backup_resource_inventory_changed');
    await this.head();
  }

  async readPage(from = 0): Promise<InventoryItem[]> {
    if (!Number.isInteger(from) || from < 0 || from > 4096)
      throw new Error('backup_inventory_invalid_cursor');
    return this.items(from, true);
  }
}
