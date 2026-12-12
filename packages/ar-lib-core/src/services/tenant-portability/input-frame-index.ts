import type { DatabaseAdapter } from '../../db/adapter';
import { TENANT_BACKUP_CONTAINER_V2_LIMITS } from './backup-container-v2';
import type { TenantBackupLease } from './operation-store';

/** One data frame of a v2 input: where its ciphertext lies and which plaintext bytes it carries. */
export interface TenantBackupInputFrame {
  sequence: number;
  objectOffset: number;
  frameBytes: number;
  plainOffset: number;
  plainBytes: number;
}

interface Row {
  sequence: number;
  frame_bytes: number;
  plain_bytes: number;
  metadata_json: string;
}

const { headerBytes: HEADER_BYTES, frameOverheadBytes: OVERHEAD } =
  TENANT_BACKUP_CONTAINER_V2_LIMITS;
const WRITE_BATCH = 50;
const READ_PAGE = 1000;

function fail(): never {
  throw new Error('backup_input_frame_index_invalid');
}

function inputFrameRowId(operationId: string, bundleId: string, sequence: number): string {
  return `input_frame:${operationId}:${bundleId}:${sequence}`;
}

/** The index is a pure function of the frame lengths, so every consumer re-derives and checks it. */
export function assertTenantBackupInputFrameChain(
  frames: readonly TenantBackupInputFrame[],
  first?: TenantBackupInputFrame
): void {
  let expected = first ?? {
    sequence: 0,
    objectOffset: HEADER_BYTES,
    frameBytes: 0,
    plainOffset: 0,
    plainBytes: 0,
  };
  for (const frame of frames) {
    if (
      !Number.isSafeInteger(frame.sequence) ||
      !Number.isSafeInteger(frame.objectOffset) ||
      !Number.isSafeInteger(frame.frameBytes) ||
      !Number.isSafeInteger(frame.plainOffset) ||
      !Number.isSafeInteger(frame.plainBytes) ||
      frame.sequence !== expected.sequence ||
      frame.objectOffset !== expected.objectOffset ||
      frame.plainOffset !== expected.plainOffset ||
      frame.frameBytes < OVERHEAD ||
      frame.plainBytes !== frame.frameBytes - OVERHEAD
    )
      fail();
    expected = {
      sequence: frame.sequence + 1,
      objectOffset: frame.objectOffset + frame.frameBytes,
      frameBytes: 0,
      plainOffset: frame.plainOffset + frame.plainBytes,
      plainBytes: 0,
    };
  }
}

export class TenantBackupInputFrameStore {
  constructor(
    private readonly database: Pick<DatabaseAdapter, 'query' | 'execute'> &
      Partial<Pick<DatabaseAdapter, 'batch'>>,
    private readonly lease: TenantBackupLease,
    private readonly now: () => number
  ) {}

  private guard(timestamp: number) {
    return {
      sql: `EXISTS (SELECT 1 FROM tenant_backup_operations o WHERE o.id=? AND o.tenant_id=?
        AND o.kind='import' AND o.state='running' AND o.lease_owner=? AND o.fencing_token=?
        AND o.lease_expires_at>? AND o.updated_at<=?)`,
      params: [
        this.lease.operationId,
        this.lease.tenantId,
        this.lease.owner,
        this.lease.fencingToken,
        timestamp,
        timestamp,
      ],
    };
  }

  private timestamp(): number {
    const timestamp = this.now();
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) fail();
    return timestamp;
  }

  async save(bundleId: string, frames: readonly TenantBackupInputFrame[]): Promise<void> {
    if (!/^[a-f0-9]{32}$/.test(bundleId)) fail();
    if (!frames.length) return;
    assertTenantBackupInputFrameChain(frames, frames[0]);
    for (let start = 0; start < frames.length; start += WRITE_BATCH) {
      const page = frames.slice(start, start + WRITE_BATCH);
      const timestamp = this.timestamp();
      const guard = this.guard(timestamp);
      const statements = page.map((frame) => ({
        sql: `INSERT INTO tenant_backup_artifacts
            (id,tenant_id,artifact_kind,operation_id,bundle_id,ordinal,byte_count,secondary_ordinal,metadata_json,created_at,updated_at)
            SELECT ?,?,'input_frame',?,?,?,?,?,?,?,? WHERE ${guard.sql}
            ON CONFLICT(id) DO NOTHING`,
        params: [
          inputFrameRowId(this.lease.operationId, bundleId, frame.sequence),
          this.lease.tenantId,
          this.lease.operationId,
          bundleId,
          frame.sequence,
          frame.frameBytes,
          frame.plainBytes,
          JSON.stringify({
            objectOffset: frame.objectOffset,
            plainOffset: frame.plainOffset,
          }),
          timestamp,
          timestamp,
          ...guard.params,
        ],
      }));
      if (this.database.batch) await this.database.batch(statements);
      else for (const { sql, params } of statements) await this.database.execute(sql, params);
      const saved = await this.page(bundleId, page[0].sequence, page.length);
      if (
        saved.length !== page.length ||
        saved.some(
          (frame, index) =>
            frame.sequence !== page[index].sequence ||
            frame.objectOffset !== page[index].objectOffset ||
            frame.frameBytes !== page[index].frameBytes ||
            frame.plainOffset !== page[index].plainOffset ||
            frame.plainBytes !== page[index].plainBytes
        )
      )
        fail();
    }
  }

  /** Frames `from`..`from + count - 1` in order (fewer at the end); callers check the chain. */
  async range(bundleId: string, from: number, count: number): Promise<TenantBackupInputFrame[]> {
    if (
      !/^[a-f0-9]{32}$/.test(bundleId) ||
      !Number.isSafeInteger(from) ||
      from < 0 ||
      !Number.isSafeInteger(count) ||
      count < 0 ||
      count > READ_PAGE
    )
      fail();
    return count ? this.page(bundleId, from, count) : [];
  }

  /** Every frame of one input in sequence order, chain-checked from the container header. */
  async load(bundleId: string): Promise<TenantBackupInputFrame[]> {
    if (!/^[a-f0-9]{32}$/.test(bundleId)) fail();
    const frames: TenantBackupInputFrame[] = [];
    for (;;) {
      const page = await this.page(bundleId, frames.length, READ_PAGE);
      frames.push(...page);
      if (page.length < READ_PAGE) break;
    }
    assertTenantBackupInputFrameChain(frames);
    return frames;
  }

  private async page(
    bundleId: string,
    from: number,
    limit: number
  ): Promise<TenantBackupInputFrame[]> {
    const timestamp = this.timestamp();
    const guard = this.guard(timestamp);
    const rows = await this.database.query<Row>(
      `SELECT ordinal AS sequence,byte_count AS frame_bytes,secondary_ordinal AS plain_bytes,metadata_json
       FROM tenant_backup_artifacts
       WHERE artifact_kind='input_frame' AND operation_id=? AND tenant_id=? AND bundle_id=?
         AND ordinal>=? AND ${guard.sql}
       ORDER BY ordinal LIMIT ?`,
      [this.lease.operationId, this.lease.tenantId, bundleId, from, ...guard.params, limit]
    );
    const frames = rows.map((row) => {
      let meta: { objectOffset?: unknown; plainOffset?: unknown };
      try {
        meta = JSON.parse(row.metadata_json) as typeof meta;
      } catch {
        return fail();
      }
      if (typeof meta?.objectOffset !== 'number' || typeof meta?.plainOffset !== 'number') fail();
      return {
        sequence: Number(row.sequence),
        objectOffset: Number(meta.objectOffset),
        frameBytes: Number(row.frame_bytes),
        plainOffset: Number(meta.plainOffset),
        plainBytes: Number(row.plain_bytes),
      };
    });
    if (frames.length && frames[0].sequence !== from) fail();
    return frames;
  }
}
