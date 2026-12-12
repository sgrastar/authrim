import type { DatabaseAdapter } from '../../db/adapter';
import type { TenantBackupLease } from './operation-store';
import { isValidationSummaryFinalizedForInventory } from './execution-inventory';

type Database = Pick<DatabaseAdapter, 'query' | 'queryOne'> &
  Partial<Pick<DatabaseAdapter, 'batch'>>;
export interface TenantBackupRestorePlanHead {
  operation_id: string;
  tenant_id: string;
  input_inventory_digest: string;
  state: 'building' | 'sealed';
  item_count: number;
  chain_digest: string;
}
export interface TenantBackupRestorePlanItem {
  ordinal: number;
  item_id: string;
  payload_json: string;
  payload_digest: string;
  chain_digest: string;
}
export interface TenantBackupRestorePlanInventoryPort {
  headForLease(lease: TenantBackupLease): Promise<TenantBackupRestorePlanHead>;
  append(ordinal: number, itemId: string, payloadJson: string): Promise<void>;
  seal(expectedCount: number, expectedDigest: string): Promise<TenantBackupRestorePlanHead>;
  readPage(from: number): Promise<TenantBackupRestorePlanItem[]>;
  assertInputValidated(lease: TenantBackupLease): Promise<void>;
}

const EMPTY_DIGEST = '0'.repeat(64);
const LIVE_SQL = `EXISTS (SELECT 1 FROM tenant_backup_operations o
  JOIN tenant_backup_operation_datasets e
    ON e.entry_kind='execution_inventory_head' AND e.operation_id=o.id AND e.tenant_id=o.tenant_id
  WHERE o.id=p.operation_id AND o.tenant_id=p.tenant_id AND o.kind='import' AND o.state='running'
    AND o.lease_owner=? AND o.fencing_token=? AND o.lease_expires_at>? AND o.updated_at<=?
    AND e.state='sealed' AND e.digest_sha256=p.secondary_digest_sha256)`;

function planHeadId(operationId: string): string {
  return `plan_head:${operationId}`;
}
function planItemId(operationId: string, ordinal: number): string {
  return `plan_item:${operationId}:${ordinal}`;
}
function fail(code: string): never {
  throw new Error(code);
}
async function sha(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Immutable restore plan metadata, separated from the already sealed input inventory. */
export class DatabaseTenantBackupRestorePlanInventory implements TenantBackupRestorePlanInventoryPort {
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
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) fail('backup_restore_plan_clock');
    return [
      this.lease.operationId,
      this.lease.tenantId,
      this.lease.owner,
      this.lease.fencingToken,
      timestamp,
      timestamp,
    ];
  }
  async create(inputInventoryDigest: string): Promise<TenantBackupRestorePlanHead> {
    if (!/^[a-f0-9]{64}$/.test(inputInventoryDigest)) fail('backup_restore_plan_invalid_input');
    const timestamp = this.now();
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) fail('backup_restore_plan_clock');
    const [operationId, tenantId, owner, fence] = this.params();
    const op = await this.database.queryOne<{
      validation_summary_json: string | null;
      fencing_token: number;
    }>(
      `SELECT o.validation_summary_json,o.fencing_token
       FROM tenant_backup_operations o
       JOIN tenant_backup_operation_datasets e
         ON e.entry_kind='execution_inventory_head' AND e.operation_id=o.id AND e.tenant_id=o.tenant_id
       WHERE o.id=? AND o.tenant_id=? AND o.kind='import' AND o.state='running'
         AND o.phase='prepare_restore_plan' AND o.lease_owner=? AND o.fencing_token=?
         AND o.lease_expires_at>? AND o.updated_at<=? AND e.state='sealed' AND e.digest_sha256=?`,
      [operationId, tenantId, owner, fence, timestamp, timestamp, inputInventoryDigest]
    );
    if (
      op &&
      isValidationSummaryFinalizedForInventory(
        op.validation_summary_json,
        inputInventoryDigest,
        Number(op.fencing_token)
      )
    ) {
      await this.database.queryOne(
        `INSERT INTO tenant_backup_operation_datasets
          (id,tenant_id,operation_id,entry_kind,secondary_digest_sha256,state,ordinal,digest_sha256,created_at)
        SELECT ?,o.tenant_id,o.id,'restore_plan_head',?,'building',0,?,?
        FROM tenant_backup_operations o
        JOIN tenant_backup_operation_datasets e
          ON e.entry_kind='execution_inventory_head' AND e.operation_id=o.id AND e.tenant_id=o.tenant_id
        WHERE o.id=? AND o.tenant_id=? AND o.kind='import' AND o.state='running'
          AND o.phase='prepare_restore_plan' AND o.lease_owner=? AND o.fencing_token=?
          AND o.lease_expires_at>? AND o.updated_at<=? AND e.state='sealed' AND e.digest_sha256=?
        ON CONFLICT(id) DO NOTHING RETURNING operation_id`,
        [
          planHeadId(this.lease.operationId),
          inputInventoryDigest,
          EMPTY_DIGEST,
          timestamp,
          operationId,
          tenantId,
          owner,
          fence,
          timestamp,
          timestamp,
          inputInventoryDigest,
        ]
      );
    }
    const head = await this.head();
    if (head.input_inventory_digest !== inputInventoryDigest)
      fail('backup_restore_plan_retry_conflict');
    return head;
  }
  private async head(): Promise<TenantBackupRestorePlanHead> {
    const [, , owner, fence, timestamp] = this.params();
    const row = await this.database.queryOne<
      TenantBackupRestorePlanHead & {
        validation_summary_json: string | null;
        op_fencing_token: number;
      }
    >(
      `SELECT p.operation_id,p.tenant_id,p.secondary_digest_sha256 AS input_inventory_digest,
              p.state,p.ordinal AS item_count,p.digest_sha256 AS chain_digest,
              o.validation_summary_json,o.fencing_token AS op_fencing_token
      FROM tenant_backup_operation_datasets p
      JOIN tenant_backup_operations o ON o.id=p.operation_id AND o.tenant_id=p.tenant_id
      WHERE p.entry_kind='restore_plan_head' AND p.operation_id=? AND p.tenant_id=? AND ${LIVE_SQL}`,
      [this.lease.operationId, this.lease.tenantId, owner, fence, timestamp, timestamp]
    );
    if (
      !row ||
      !isValidationSummaryFinalizedForInventory(
        row.validation_summary_json,
        row.input_inventory_digest,
        Number(row.op_fencing_token)
      )
    )
      fail('backup_restore_plan_fenced');
    return {
      operation_id: row.operation_id,
      tenant_id: row.tenant_id,
      input_inventory_digest: row.input_inventory_digest,
      state: row.state,
      item_count: Number(row.item_count),
      chain_digest: row.chain_digest,
    };
  }
  async headForLease(lease: TenantBackupLease): Promise<TenantBackupRestorePlanHead> {
    if (
      lease.operationId !== this.lease.operationId ||
      lease.tenantId !== this.lease.tenantId ||
      lease.owner !== this.lease.owner ||
      lease.fencingToken !== this.lease.fencingToken
    )
      fail('backup_restore_plan_fenced');
    return this.head();
  }
  async assertInputValidated(lease: TenantBackupLease): Promise<void> {
    await this.headForLease(lease);
  }
  async append(ordinal: number, itemId: string, payloadJson: string): Promise<void> {
    if (
      !Number.isSafeInteger(ordinal) ||
      ordinal < 0 ||
      ordinal >= 4096 ||
      !/^[A-Za-z0-9_.:-]{1,256}$/.test(itemId) ||
      new TextEncoder().encode(payloadJson).length > 262144
    )
      fail('backup_restore_plan_invalid_item');
    try {
      JSON.parse(payloadJson);
    } catch {
      fail('backup_restore_plan_invalid_item');
    }
    const payloadDigest = await sha(payloadJson);
    const previous = await this.head();
    if (ordinal < previous.item_count) {
      const existing = (await this.readPage(ordinal))[0];
      if (
        !existing ||
        existing.ordinal !== ordinal ||
        existing.item_id !== itemId ||
        existing.payload_json !== payloadJson
      )
        fail('backup_restore_plan_retry_conflict');
      return;
    }
    if (previous.state !== 'building' || ordinal !== previous.item_count)
      fail('backup_restore_plan_append_conflict');
    const chainDigest = await sha(
      JSON.stringify([
        'authrim-restore-plan-inventory-v1',
        previous.chain_digest,
        ordinal,
        itemId,
        payloadDigest,
      ])
    );
    const [, , owner, fence, timestamp] = this.params();
    if (this.database.batch) {
      const results = await this.database.batch([
        {
          sql: `INSERT INTO tenant_backup_operation_datasets
            (id,tenant_id,operation_id,entry_kind,ordinal,dataset_id,payload_json,secondary_digest_sha256,digest_sha256,created_at)
            SELECT ?,p.tenant_id,p.operation_id,'restore_plan_item',?,?,?,?,?,?
            FROM tenant_backup_operation_datasets p
            WHERE p.entry_kind='restore_plan_head' AND p.operation_id=? AND p.tenant_id=?
              AND ${LIVE_SQL} AND p.state='building' AND p.ordinal=? AND p.digest_sha256=?`,
          params: [
            planItemId(this.lease.operationId, ordinal),
            ordinal,
            itemId,
            payloadJson,
            payloadDigest,
            chainDigest,
            timestamp,
            this.lease.operationId,
            this.lease.tenantId,
            owner,
            fence,
            timestamp,
            timestamp,
            ordinal,
            previous.chain_digest,
          ],
        },
        {
          sql: `UPDATE tenant_backup_operation_datasets AS p
            SET ordinal=?,digest_sha256=?
            WHERE p.entry_kind='restore_plan_head' AND p.operation_id=? AND p.tenant_id=?
              AND ${LIVE_SQL} AND p.state='building' AND p.ordinal=? AND p.digest_sha256=?
              AND EXISTS (
                SELECT 1 FROM tenant_backup_operation_datasets i
                WHERE i.entry_kind='restore_plan_item' AND i.operation_id=p.operation_id
                  AND i.ordinal=? AND i.dataset_id=? AND i.secondary_digest_sha256=? AND i.digest_sha256=?
              )`,
          params: [
            ordinal + 1,
            chainDigest,
            this.lease.operationId,
            this.lease.tenantId,
            owner,
            fence,
            timestamp,
            timestamp,
            ordinal,
            previous.chain_digest,
            ordinal,
            itemId,
            payloadDigest,
            chainDigest,
          ],
        },
      ]);
      if (results.length !== 2 || results.some((r) => !r.success) || results[1].rowsAffected !== 1)
        fail('backup_restore_plan_append_conflict');
      return;
    }

    await this.database.queryOne(
      `INSERT INTO tenant_backup_operation_datasets
        (id,tenant_id,operation_id,entry_kind,ordinal,dataset_id,payload_json,secondary_digest_sha256,digest_sha256,created_at)
      SELECT ?,p.tenant_id,p.operation_id,'restore_plan_item',?,?,?,?,?,?
      FROM tenant_backup_operation_datasets p
      WHERE p.entry_kind='restore_plan_head' AND p.operation_id=? AND p.tenant_id=?
        AND ${LIVE_SQL} AND p.state='building' AND p.ordinal=? AND p.digest_sha256=?
      ON CONFLICT(id) DO NOTHING RETURNING ordinal`,
      [
        planItemId(this.lease.operationId, ordinal),
        ordinal,
        itemId,
        payloadJson,
        payloadDigest,
        chainDigest,
        timestamp,
        this.lease.operationId,
        this.lease.tenantId,
        owner,
        fence,
        timestamp,
        timestamp,
        ordinal,
        previous.chain_digest,
      ]
    );
    const advanced = await this.database.queryOne<{ operation_id: string }>(
      `UPDATE tenant_backup_operation_datasets AS p
      SET ordinal=?,digest_sha256=?
      WHERE p.entry_kind='restore_plan_head' AND p.operation_id=? AND p.tenant_id=?
        AND ${LIVE_SQL} AND p.state='building' AND p.ordinal=? AND p.digest_sha256=?
        AND EXISTS (
          SELECT 1 FROM tenant_backup_operation_datasets i
          WHERE i.entry_kind='restore_plan_item' AND i.operation_id=p.operation_id
            AND i.ordinal=? AND i.dataset_id=? AND i.secondary_digest_sha256=? AND i.digest_sha256=?
        )
      RETURNING operation_id`,
      [
        ordinal + 1,
        chainDigest,
        this.lease.operationId,
        this.lease.tenantId,
        owner,
        fence,
        timestamp,
        timestamp,
        ordinal,
        previous.chain_digest,
        ordinal,
        itemId,
        payloadDigest,
        chainDigest,
      ]
    );
    if (!advanced) fail('backup_restore_plan_append_conflict');
  }
  async seal(expectedCount: number, expectedDigest: string): Promise<TenantBackupRestorePlanHead> {
    if (
      !Number.isSafeInteger(expectedCount) ||
      expectedCount < 0 ||
      expectedCount > 4096 ||
      !/^[a-f0-9]{64}$/.test(expectedDigest)
    )
      fail('backup_restore_plan_invalid_seal');
    const [, , owner, fence, timestamp] = this.params();
    await this.database.queryOne(
      `UPDATE tenant_backup_operation_datasets AS p SET state='sealed'
      WHERE p.entry_kind='restore_plan_head' AND p.operation_id=? AND p.tenant_id=?
        AND ${LIVE_SQL} AND p.state='building' AND p.ordinal=? AND p.digest_sha256=?
        AND (
          SELECT count(*) FROM tenant_backup_operation_datasets i
          WHERE i.entry_kind='restore_plan_item' AND i.operation_id=p.operation_id
        )=p.ordinal
      RETURNING operation_id`,
      [
        this.lease.operationId,
        this.lease.tenantId,
        owner,
        fence,
        timestamp,
        timestamp,
        expectedCount,
        expectedDigest,
      ]
    );
    const head = await this.head();
    if (
      head.state !== 'sealed' ||
      head.item_count !== expectedCount ||
      head.chain_digest !== expectedDigest
    )
      fail('backup_restore_plan_seal_conflict');
    return head;
  }
  async readPage(from: number): Promise<TenantBackupRestorePlanItem[]> {
    const before = await this.head();
    if (!Number.isSafeInteger(from) || from < 0 || from > before.item_count)
      fail('backup_restore_plan_invalid_cursor');
    const [, , owner, fence, timestamp] = this.params();
    const rows = await this.database.query<TenantBackupRestorePlanItem>(
      `SELECT i.ordinal,i.dataset_id AS item_id,i.payload_json,
              i.secondary_digest_sha256 AS payload_digest,i.digest_sha256 AS chain_digest
      FROM tenant_backup_operation_datasets i
      JOIN tenant_backup_operation_datasets p
        ON p.entry_kind='restore_plan_head' AND p.operation_id=i.operation_id AND p.tenant_id=i.tenant_id
      WHERE i.entry_kind='restore_plan_item' AND p.operation_id=? AND p.tenant_id=?
        AND ${LIVE_SQL} AND i.ordinal>=?
      ORDER BY i.ordinal LIMIT 16`,
      [this.lease.operationId, this.lease.tenantId, owner, fence, timestamp, timestamp, from]
    );
    if (rows.length !== Math.min(16, before.item_count - from))
      fail('backup_restore_plan_items_missing');
    let chain = EMPTY_DIGEST;
    if (from > 0 && rows.length) {
      const previous = await this.database.queryOne<{ chain_digest: string }>(
        `SELECT digest_sha256 AS chain_digest FROM tenant_backup_operation_datasets
        WHERE entry_kind='restore_plan_item' AND operation_id=? AND tenant_id=? AND ordinal=?`,
        [this.lease.operationId, this.lease.tenantId, from - 1]
      );
      if (!previous) fail('backup_restore_plan_items_missing');
      chain = previous.chain_digest;
    }
    const normalized: TenantBackupRestorePlanItem[] = [];
    for (const [offset, row] of rows.entries()) {
      const ord = Number(row.ordinal);
      if (ord !== from + offset || (await sha(row.payload_json)) !== row.payload_digest)
        fail('backup_restore_plan_integrity');
      chain = await sha(
        JSON.stringify([
          'authrim-restore-plan-inventory-v1',
          chain,
          ord,
          row.item_id,
          row.payload_digest,
        ])
      );
      if (chain !== row.chain_digest) fail('backup_restore_plan_integrity');
      normalized.push({ ...row, ordinal: ord });
    }
    if (
      normalized.length &&
      from + normalized.length === before.item_count &&
      chain !== before.chain_digest
    )
      fail('backup_restore_plan_integrity');
    await this.head();
    return normalized;
  }
}
