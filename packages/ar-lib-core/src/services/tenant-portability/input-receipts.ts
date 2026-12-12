import type { DatabaseAdapter } from '../../db/adapter';
import type { TenantBackupLease } from './operation-store';
import type { TenantBackupInputDecodeCheckpoint } from './input-decode-step';
import { decodeTenantBackupInputStep } from './input-decode-step';

type Result = Awaited<ReturnType<typeof decodeTenantBackupInputStep>>;
interface Receipt {
  sequence: number;
  checkpoint_json: string;
  event_sha256: string;
}
const LIVE = `EXISTS (SELECT 1 FROM tenant_backup_operations o WHERE o.id=r.operation_id
  AND o.tenant_id=r.tenant_id AND o.kind='import' AND o.state='running'
  AND o.lease_owner=? AND o.fencing_token=? AND o.lease_expires_at>? AND o.updated_at<=?)`;
function fail(): never {
  throw new Error('backup_input_receipt_failed');
}
function inputReceiptRowId(operationId: string, bundleId: string, sequence: number): string {
  return `input_receipt:${operationId}:${bundleId}:${sequence}`;
}
function boundaryKey(checkpoint: TenantBackupInputDecodeCheckpoint): string | null {
  const content = checkpoint.content as unknown as {
    phase?: unknown;
    chunks?: unknown;
    datasetIndex?: unknown;
  };
  if (
    content &&
    content.phase === 'datasets' &&
    content.chunks === 0 &&
    typeof content.datasetIndex === 'number' &&
    Number.isSafeInteger(content.datasetIndex)
  ) {
    return `datasets:0:${content.datasetIndex}`;
  }
  return null;
}
async function digest(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function eventHash(value: Result['event']): Promise<string> {
  const event =
    value.kind === 'chunk'
      ? {
          kind: value.kind,
          datasetId: value.datasetId,
          ordinal: value.ordinal,
          bytes: value.bytes.length,
          sha256: await digest(value.bytes),
        }
      : value;
  return digest(new TextEncoder().encode(JSON.stringify(event)));
}

export class TenantBackupInputReceipts {
  private readonly lease: TenantBackupLease;
  constructor(
    private readonly database: Pick<DatabaseAdapter, 'queryOne'>,
    lease: TenantBackupLease,
    private readonly now: () => number
  ) {
    this.lease = { ...lease };
  }
  private params(bundleId: string): unknown[] {
    const timestamp = this.now();
    if (!/^[a-f0-9]{32}$/.test(bundleId) || !Number.isSafeInteger(timestamp) || timestamp < 0)
      fail();
    return [
      this.lease.operationId,
      this.lease.tenantId,
      bundleId,
      this.lease.owner,
      this.lease.fencingToken,
      timestamp,
      timestamp,
    ];
  }
  async latest(
    bundleId: string
  ): Promise<{ sequence: number; checkpoint: TenantBackupInputDecodeCheckpoint } | null> {
    const params = this.params(bundleId);
    const live = await this.database.queryOne(
      `SELECT id FROM tenant_backup_operations WHERE id=? AND tenant_id=? AND kind='import' AND state='running' AND lease_owner=? AND fencing_token=? AND lease_expires_at>? AND updated_at<=?`,
      [params[0], params[1], ...params.slice(3)]
    );
    if (!live) fail();
    const receipt = await this.database.queryOne<Receipt>(
      `SELECT r.ordinal AS sequence,r.payload_text AS checkpoint_json,r.checksum_sha256 AS event_sha256
       FROM tenant_backup_artifacts r
       WHERE r.artifact_kind='input_receipt' AND r.operation_id=? AND r.tenant_id=? AND r.bundle_id=?
         AND ${LIVE} ORDER BY r.ordinal DESC LIMIT 1`,
      params
    );
    return receipt
      ? {
          sequence: receipt.sequence,
          checkpoint: JSON.parse(receipt.checkpoint_json) as TenantBackupInputDecodeCheckpoint,
        }
      : null;
  }
  /** Resolve and authenticate a dataset boundary from a completed input, including empty datasets. */
  async datasetStart(
    bundleId: string,
    datasetId: string,
    input: Omit<Parameters<typeof decodeTenantBackupInputStep>[0], 'checkpoint'>
  ): Promise<number> {
    const datasetIndex = input.manifest.datasets.findIndex((dataset) => dataset.id === datasetId);
    if (datasetIndex < 0 || input.expected.bundleId !== bundleId) fail();
    const latest = await this.latest(bundleId);
    if (!latest?.checkpoint.complete) fail();
    const boundary = await this.database.queryOne<{ sequence: number }>(
      `SELECT r.ordinal AS sequence FROM tenant_backup_artifacts r
       WHERE r.artifact_kind='input_receipt' AND r.operation_id=? AND r.tenant_id=? AND r.bundle_id=?
         AND ${LIVE} AND r.record_key=?
       ORDER BY r.ordinal LIMIT 1`,
      [...this.params(bundleId), `datasets:0:${datasetIndex}`]
    );
    if (!boundary || boundary.sequence >= latest.sequence) fail();
    const event = await this.replay(bundleId, boundary.sequence, input);
    if (
      datasetIndex === 0
        ? event.kind !== 'manifest'
        : event.kind !== 'dataset_end' ||
          event.datasetId !== input.manifest.datasets[datasetIndex - 1].id
    )
      fail();
    return boundary.sequence + 1;
  }

  async replay(
    bundleId: string,
    sequence: number,
    input: Omit<Parameters<typeof decodeTenantBackupInputStep>[0], 'checkpoint'>
  ): Promise<Result['event']> {
    if (
      !Number.isSafeInteger(sequence) ||
      sequence < 0 ||
      sequence > 1000001 ||
      input.expected.bundleId !== bundleId
    )
      fail();
    const latest = await this.latest(bundleId);
    if (!latest?.checkpoint.complete || sequence > latest.sequence) fail();
    const read = async (ordinal: number): Promise<Receipt> => {
      const receipt = await this.database.queryOne<Receipt>(
        `SELECT r.ordinal AS sequence,r.payload_text AS checkpoint_json,r.checksum_sha256 AS event_sha256
         FROM tenant_backup_artifacts r
         WHERE r.artifact_kind='input_receipt' AND r.operation_id=? AND r.tenant_id=? AND r.bundle_id=?
           AND ${LIVE} AND r.ordinal=?`,
        [...this.params(bundleId), ordinal]
      );
      if (!receipt) fail();
      return receipt;
    };
    const receipt = await read(sequence);
    const previous =
      sequence === 0
        ? null
        : (JSON.parse(
            (await read(sequence - 1)).checkpoint_json
          ) as TenantBackupInputDecodeCheckpoint);
    const result = await decodeTenantBackupInputStep({ ...input, checkpoint: previous });
    if (
      JSON.stringify(result.checkpoint) !== receipt.checkpoint_json ||
      (await eventHash(result.event)) !== receipt.event_sha256
    )
      fail();
    const confirmed = await read(sequence);
    if (
      confirmed.checkpoint_json !== receipt.checkpoint_json ||
      confirmed.event_sha256 !== receipt.event_sha256
    )
      fail();
    return result.event;
  }

  /** Commit exactly the next decoded event. Unknown write outcomes are retried with the same result. */
  async append(
    bundleId: string,
    sequence: number,
    previous: TenantBackupInputDecodeCheckpoint | null,
    result: Result
  ): Promise<void> {
    if (
      !Number.isSafeInteger(sequence) ||
      sequence < 0 ||
      sequence > 1000001 ||
      (sequence === 0) !== (previous === null)
    )
      fail();
    const pinned = structuredClone(result);
    if (
      pinned.checkpoint.transport.frames !== sequence + 1 - Number(pinned.checkpoint.complete) ||
      pinned.checkpoint.complete !== (pinned.event.kind === 'complete') ||
      (sequence === 0) !== (pinned.event.kind === 'header') ||
      previous?.complete ||
      (previous && JSON.stringify(previous.identity) !== JSON.stringify(pinned.checkpoint.identity))
    )
      fail();
    const checkpoint = JSON.stringify(pinned.checkpoint);
    const previousJson = previous ? JSON.stringify(previous) : null;
    if (new TextEncoder().encode(checkpoint).length > 16384 || pinned.checkpoint.version !== 1)
      fail();
    const eventDigest = await eventHash(pinned.event);
    const params = this.params(bundleId);
    const timestamp = params[5] as number;
    await this.database.queryOne(
      `INSERT INTO tenant_backup_artifacts
        (id,tenant_id,artifact_kind,operation_id,bundle_id,ordinal,record_key,payload_text,checksum_sha256,created_at,updated_at)
      SELECT ?,o.tenant_id,'input_receipt',o.id,?,?,?,?,?,?,?
      FROM tenant_backup_operations o
      WHERE o.id=? AND o.tenant_id=? AND o.kind='import' AND o.state='running'
        AND o.lease_owner=? AND o.fencing_token=? AND o.lease_expires_at>? AND o.updated_at<=?
        AND (?=0 OR EXISTS (
          SELECT 1 FROM tenant_backup_artifacts p
          WHERE p.artifact_kind='input_receipt' AND p.operation_id=o.id AND p.tenant_id=o.tenant_id
            AND p.bundle_id=? AND p.ordinal=? AND p.payload_text=?
        ))
        AND NOT EXISTS (
          SELECT 1 FROM tenant_backup_artifacts p
          WHERE p.artifact_kind='input_receipt' AND p.operation_id=o.id AND p.bundle_id=? AND p.ordinal>=?
        )
      ON CONFLICT(id) DO NOTHING RETURNING ordinal AS sequence`,
      [
        inputReceiptRowId(this.lease.operationId, bundleId, sequence),
        bundleId,
        sequence,
        boundaryKey(pinned.checkpoint),
        checkpoint,
        eventDigest,
        timestamp,
        timestamp,
        params[0],
        params[1],
        ...params.slice(3),
        sequence,
        bundleId,
        sequence - 1,
        previousJson,
        bundleId,
        sequence,
      ]
    );
    const receipt = await this.database.queryOne<Receipt>(
      `SELECT r.ordinal AS sequence,r.payload_text AS checkpoint_json,r.checksum_sha256 AS event_sha256
       FROM tenant_backup_artifacts r
       WHERE r.artifact_kind='input_receipt' AND r.operation_id=? AND r.tenant_id=? AND r.bundle_id=?
         AND ${LIVE} AND r.ordinal=?`,
      [...params, sequence]
    );
    if (!receipt || receipt.checkpoint_json !== checkpoint || receipt.event_sha256 !== eventDigest)
      fail();
  }
}
