import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { icebergFixture } from './log-iceberg-test-fixture';
import { logIcebergDigest } from '../log-iceberg-store';
import {
  runLogIcebergPhysicalErasureStep,
  type LogIcebergPhysicalErasurePorts,
} from '../log-iceberg-physical-erasure';

/**
 * The GC receipt is parsed back from the database on every step, so every field must be
 * validated strictly. The `backup_capturing` early return hands the parsed state straight back,
 * which lets these tests observe exactly what the parser accepted.
 */
const erasureId = 'e'.repeat(64);
const tenantKey = 'key-a';
const subjectId = 'd0a48aee-cfee-47f4-b28f-d1891473f2bd';
const hex = (c: string) => c.repeat(64);

describe('physical erasure receipt parsing', () => {
  let f: Awaited<ReturnType<typeof icebergFixture>>;
  let gc: LogIcebergPhysicalErasurePorts;
  let scope: string;
  let tableUuid: string;
  beforeEach(async () => {
    f = await icebergFixture();
    tableUuid = f.config.tableUuid;
    f.db
      .prepare(
        `INSERT INTO log_iceberg_governance(id,governance_kind,tenant_id,tenant_key,source_dataset,subject_id,state,created_at,updated_at) VALUES(?,'subject_erasure',?,?,?,?,?,?,?)`
      )
      .run(erasureId, 'tenant-a', tenantKey, 'pii.pii_log', subjectId, 'pending', 1, 1);
    gc = {
      ...f.ports,
      capturingTenantKeys: async () => new Set([tenantKey]),
      objects: {
        head: async () => null,
        delete: async () => undefined,
        markErased: async () => undefined,
        list: async () => ({ paths: [] }),
      },
    };
    scope = await logIcebergDigest(
      JSON.stringify([
        erasureId,
        tableUuid,
        f.config.physicalFingerprint,
        tenantKey,
        subjectId,
        true,
        null,
      ])
    );
  });
  afterEach(() => f.db.close());

  const base = (): Record<string, unknown> => ({
    version: 1,
    tableUuid,
    scope,
    phase: 'discover',
    snapshots: ['1', '2'],
    snapshotIndex: 1,
  });
  const scanCursor = (): Record<string, unknown> => ({
    version: 1,
    tableUuid,
    snapshotId: '7',
    physicalFingerprint: hex('a'),
    scopeDigest: hex('b'),
    position: { manifest: 1, entry: 2, row: 3 },
    columns: [{ fieldId: 5, groupIndex: 1, byteOffset: 2, firstRow: 3 }],
  });
  const refCursor = (): Record<string, unknown> => ({
    version: 1,
    tableUuid,
    snapshotId: '8',
    physicalFingerprint: hex('c'),
    artifactsDigest: hex('d'),
    manifest: 4,
    entry: 5,
  });
  const inventoryCursor = (): Record<string, unknown> => ({
    version: 1,
    tableUuid,
    snapshotId: '9',
    physicalFingerprint: hex('f'),
    manifest: 6,
    entry: -1,
    listed: true,
  });
  async function step(text: string | undefined, logicalVerified = true) {
    return runLogIcebergPhysicalErasureStep(
      f.config,
      gc,
      {
        config: f.config,
        leaseToken: '0'.repeat(36),
        erasureId,
        tenantKey,
        subjectId,
        deleteIntent: null,
        logicalVerified,
        retiredDeleteIntents: [],
        receiptJson: text,
      },
      async () => undefined
    );
  }
  async function parsed(patch: Record<string, unknown> = {}) {
    const result = await step(JSON.stringify({ ...base(), ...patch }));
    return JSON.parse(result.proofJson as string) as Record<string, unknown>;
  }
  async function rejects(patch: Record<string, unknown>) {
    await expect(step(JSON.stringify({ ...base(), ...patch }))).rejects.toThrow(
      'log_iceberg_gc_state_invalid'
    );
  }

  it('echoes a minimal state and marks the backup-capture reason', async () => {
    expect(await parsed()).toEqual({ ...base(), reason: 'backup_capturing' });
    expect((await step(JSON.stringify(base()))).complete).toBe(false);
  });

  it('accepts and round-trips every optional field', async () => {
    const full = {
      discoveredSnapshots: ['3', '4'],
      artifactDigests: [hex('1'), hex('2')],
      scanCursor: scanCursor(),
      refCursor: refCursor(),
      inventoryCursor: inventoryCursor(),
      prefixIndex: 2,
      refIndex: 4096,
      pathIndex: 32,
      batchAfter: '',
      batchId: 'batch-1',
      listCursor: 'cursor',
      artifactAfter: hex('3'),
      refSignature: hex('4'),
      catalogSignature: hex('5'),
      fenceOperationId: hex('6'),
      fenceSnapshotId: '12',
    };
    const out = await parsed({
      ...full,
      snapshots: Array.from({ length: 4096 }, (_, i) => String(i + 1)),
      snapshotIndex: 4096,
    });
    expect(out).toEqual({
      ...base(),
      ...full,
      snapshots: Array.from({ length: 4096 }, (_, i) => String(i + 1)),
      snapshotIndex: 4096,
      reason: 'backup_capturing',
    });
  });

  it('drops unknown fields rather than echoing them', async () => {
    expect(await parsed({ injected: 'x' })).not.toHaveProperty('injected');
  });

  it('accepts every known phase and rejects anything else', async () => {
    for (const phase of [
      'discover',
      'owned',
      'pins',
      'logical',
      'rewrite',
      'barrier',
      'expire',
      'references',
      'remove',
      'complete',
    ])
      expect((await parsed({ phase })).phase).toBe(phase);
    await rejects({ phase: 'bogus' });
    await rejects({ phase: 1 });
    await rejects({ phase: undefined });
  });

  it('rejects receipts that are not for this scope or table, or not objects', async () => {
    await rejects({ version: 2 });
    await rejects({ version: undefined });
    await rejects({ scope: hex('0') });
    await rejects({ tableUuid: 'other' });
    for (const text of ['', 'null', '[]', '1', '"x"'])
      await expect(step(text)).rejects.toThrow('log_iceberg_gc_state_invalid');
  });

  it('bounds the receipt size independently of the field limits', async () => {
    // Only an unknown field carries the padding, so no per-field check can reject it.
    const pad = (target: number) => {
      const empty = JSON.stringify({ ...base(), pad: '' }).length;
      return JSON.stringify({ ...base(), pad: 'x'.repeat(target - empty) });
    };
    expect(pad(128 * 1024)).toHaveLength(128 * 1024);
    await expect(step(pad(128 * 1024))).resolves.toBeTruthy();
    await expect(step(pad(128 * 1024 + 1))).rejects.toThrow('log_iceberg_gc_state_invalid');
  });

  it('validates the snapshot list', async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1));
    expect((await parsed({ snapshots: many(4096), snapshotIndex: 0 })).snapshots).toHaveLength(
      4096
    );
    await rejects({ snapshots: many(4097), snapshotIndex: 0 });
    await rejects({ snapshots: 'x' });
    await rejects({ snapshots: ['1', '1'], snapshotIndex: 0 });
    await rejects({ snapshots: ['1', 'a'] });
    await rejects({ snapshots: ['1', '2a'] });
    await rejects({ snapshots: ['1', 'a2'] });
    await rejects({ snapshots: ['1', '2\n'] });
    await rejects({ snapshots: ['1', 5] });
    await rejects({ snapshots: [`1${'0'.repeat(256)}`], snapshotIndex: 0 });
    expect(
      (await parsed({ snapshots: [`1${'0'.repeat(255)}`], snapshotIndex: 0 })).snapshots
    ).toEqual([`1${'0'.repeat(255)}`]);
    expect((await parsed({ snapshotIndex: 2 })).snapshotIndex).toBe(2);
    expect((await parsed({ snapshotIndex: 0 })).snapshotIndex).toBe(0);
    await rejects({ snapshotIndex: 3 });
    await rejects({ snapshotIndex: -1 });
    await rejects({ snapshotIndex: 1.5 });
    await rejects({ snapshotIndex: '1' });
    await rejects({ snapshotIndex: undefined });
    await rejects({ snapshotIndex: Number.MAX_SAFE_INTEGER });
  });

  it('bounds the optional string lists', async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1));
    expect((await parsed({ discoveredSnapshots: many(4096) })).discoveredSnapshots).toHaveLength(
      4096
    );
    await rejects({ discoveredSnapshots: many(4097) });
    await rejects({ discoveredSnapshots: ['x'] });
    await rejects({ discoveredSnapshots: 'x' });
    const digests = (n: number) => Array.from({ length: n }, (_, i) => hex(i.toString(16)[0]));
    expect((await parsed({ artifactDigests: digests(32) })).artifactDigests).toHaveLength(32);
    await rejects({ artifactDigests: digests(33) });
    await rejects({ artifactDigests: [hex('a').slice(1)] });
    await rejects({ artifactDigests: [`${hex('a')}a`] });
    await rejects({ artifactDigests: [`g${hex('a').slice(1)}`] });
    await rejects({ artifactDigests: [`${hex('a')}\n`] });
    await rejects({ artifactDigests: ['A'.repeat(64)] });
    await rejects({ artifactDigests: 'x' });
  });

  it('bounds the numeric indexes', async () => {
    for (const [key, max] of [
      ['prefixIndex', 2],
      ['refIndex', 4096],
      ['pathIndex', 32],
    ] as const) {
      expect((await parsed({ [key]: 0 }))[key]).toBe(0);
      expect((await parsed({ [key]: max }))[key]).toBe(max);
      await rejects({ [key]: max + 1 });
      await rejects({ [key]: -1 });
      await rejects({ [key]: 0.5 });
      await rejects({ [key]: String(max) });
    }
  });

  it('validates optional string fields', async () => {
    expect((await parsed({ batchAfter: 'a b' })).batchAfter).toBe('a b');
    await rejects({ batchAfter: 'a\u0001' });
    await rejects({ batchAfter: 1 });
    await rejects({ batchAfter: 'x'.repeat(257) });
    expect((await parsed({ batchAfter: 'x'.repeat(256) })).batchAfter).toBe('x'.repeat(256));
    expect((await parsed({ batchId: 'x' })).batchId).toBe('x');
    await rejects({ batchId: '' });
    await rejects({ batchId: 'x'.repeat(257) });
    await rejects({ batchId: 'a\u001f' });
    expect((await parsed({ listCursor: 'x'.repeat(8192) })).listCursor).toBe('x'.repeat(8192));
    await rejects({ listCursor: 'x'.repeat(8193) });
    await rejects({ listCursor: '' });
    expect((await parsed({ artifactAfter: '' })).artifactAfter).toBe('');
    await rejects({ artifactAfter: hex('a').slice(1) });
    await rejects({ artifactAfter: `${hex('a')}a` });
    await rejects({ artifactAfter: `g${hex('a').slice(1)}` });
    for (const key of ['refSignature', 'catalogSignature', 'fenceOperationId']) {
      expect((await parsed({ [key]: hex('a') }))[key]).toBe(hex('a'));
      await rejects({ [key]: '' });
      await rejects({ [key]: hex('a').slice(1) });
      await rejects({ [key]: `${hex('a')}a` });
      await rejects({ [key]: `g${hex('a').slice(1)}` });
      await rejects({ [key]: `${hex('a')}\n` });
    }
    expect((await parsed({ fenceSnapshotId: '0' })).fenceSnapshotId).toBe('0');
    await rejects({ fenceSnapshotId: 'x' });
    await rejects({ fenceSnapshotId: '1x' });
    await rejects({ fenceSnapshotId: 'x1' });
    await rejects({ fenceSnapshotId: '' });
  });

  it('only accepts well-formed machine reasons', async () => {
    await parsed({ reason: 'a' });
    await parsed({ reason: `a${'b'.repeat(95)}` });
    await rejects({ reason: `a${'b'.repeat(96)}` });
    await rejects({ reason: '' });
    await rejects({ reason: 'Backup' });
    await rejects({ reason: '1abc' });
    await rejects({ reason: 'a-b' });
    await rejects({ reason: 'ab c' });
    await rejects({ reason: 'ab\n' });
    await rejects({ reason: 'x\nab' });
  });

  it('validates the scan cursor', async () => {
    expect((await parsed({ scanCursor: scanCursor() })).scanCursor).toEqual(scanCursor());
    const noColumns = scanCursor();
    delete noColumns.columns;
    const out = await parsed({ scanCursor: noColumns });
    expect(out.scanCursor).toEqual(noColumns);
    expect(out.scanCursor).not.toHaveProperty('columns');
    const bad = async (patch: Record<string, unknown>) =>
      rejects({ scanCursor: { ...scanCursor(), ...patch } });
    await bad({ version: 2 });
    await bad({ tableUuid: 'other' });
    await bad({ snapshotId: 'x' });
    await bad({ snapshotId: '7x' });
    await bad({ snapshotId: 'x7' });
    await bad({ physicalFingerprint: hex('a').slice(1) });
    await bad({ physicalFingerprint: `${hex('a')}a` });
    await bad({ physicalFingerprint: `g${hex('a').slice(1)}` });
    await bad({ scopeDigest: hex('b').slice(1) });
    await bad({ scopeDigest: `${hex('b')}b` });
    await bad({ scopeDigest: `g${hex('b').slice(1)}` });
    await bad({ position: null });
    await bad({ position: [] });
    await bad({ position: { manifest: -1, entry: 0, row: 0 } });
    await bad({ position: { manifest: 0, entry: -1, row: 0 } });
    await bad({ position: { manifest: 0, entry: 0, row: -1 } });
    await bad({ position: { manifest: 0, entry: 0 } });
    await bad({ position: { manifest: 0, row: 0 } });
    await bad({ position: { entry: 0, row: 0 } });
    await bad({ columns: 'x' });
    await bad({ columns: [null] });
    await bad({ columns: [{ fieldId: 0, groupIndex: 0, byteOffset: 0, firstRow: 0 }] });
    await bad({ columns: [{ fieldId: 2147483648, groupIndex: 0, byteOffset: 0, firstRow: 0 }] });
    await bad({ columns: [{ fieldId: 1, groupIndex: -1, byteOffset: 0, firstRow: 0 }] });
    await bad({ columns: [{ fieldId: 1, groupIndex: 0, byteOffset: -1, firstRow: 0 }] });
    await bad({ columns: [{ fieldId: 1, groupIndex: 0, byteOffset: 0, firstRow: -1 }] });
    await bad({ columns: [{ fieldId: 1, groupIndex: 0, byteOffset: 0 }] });
    await bad({ columns: [{ fieldId: 1, groupIndex: 0, firstRow: 0 }] });
    await bad({ columns: [{ fieldId: 1, byteOffset: 0, firstRow: 0 }] });
    await bad({ columns: [{ groupIndex: 0, byteOffset: 0, firstRow: 0 }] });
    const column = { fieldId: 1, groupIndex: 0, byteOffset: 0, firstRow: 0 };
    expect(
      (
        (await parsed({ scanCursor: { ...scanCursor(), columns: Array(21).fill(column) } }))
          .scanCursor as { columns: unknown[] }
      ).columns
    ).toHaveLength(21);
    await bad({ columns: Array(22).fill(column) });
    expect(
      (
        (
          await parsed({
            scanCursor: { ...scanCursor(), columns: [{ ...column, fieldId: 2147483647 }] },
          })
        ).scanCursor as { columns: Array<{ fieldId: number }> }
      ).columns[0].fieldId
    ).toBe(2147483647);
    await rejects({ scanCursor: null });
    await rejects({ scanCursor: [] });
    await rejects({ scanCursor: 'x' });
  });

  it('validates the reference cursor', async () => {
    expect((await parsed({ refCursor: refCursor() })).refCursor).toEqual(refCursor());
    const bad = async (patch: Record<string, unknown>) =>
      rejects({ refCursor: { ...refCursor(), ...patch } });
    await bad({ version: 2 });
    await bad({ tableUuid: 'other' });
    await bad({ snapshotId: 'x' });
    await bad({ snapshotId: '8x' });
    await bad({ snapshotId: 'x8' });
    await bad({ physicalFingerprint: hex('c').slice(1) });
    await bad({ physicalFingerprint: `${hex('c')}c` });
    await bad({ physicalFingerprint: `g${hex('c').slice(1)}` });
    await bad({ artifactsDigest: hex('d').slice(1) });
    await bad({ artifactsDigest: `${hex('d')}d` });
    await bad({ artifactsDigest: `g${hex('d').slice(1)}` });
    await bad({ manifest: -1 });
    await bad({ entry: -1 });
    await bad({ manifest: undefined });
    await bad({ entry: undefined });
    await rejects({ refCursor: null });
    await rejects({ refCursor: [] });
  });

  it('validates the inventory cursor', async () => {
    expect((await parsed({ inventoryCursor: inventoryCursor() })).inventoryCursor).toEqual(
      inventoryCursor()
    );
    expect(
      (await parsed({ inventoryCursor: { ...inventoryCursor(), entry: 0, listed: false } }))
        .inventoryCursor
    ).toEqual({ ...inventoryCursor(), entry: 0, listed: false });
    const bad = async (patch: Record<string, unknown>) =>
      rejects({ inventoryCursor: { ...inventoryCursor(), ...patch } });
    await bad({ version: 2 });
    await bad({ tableUuid: 'other' });
    await bad({ listed: 'true' });
    await bad({ listed: undefined });
    await bad({ snapshotId: 'x' });
    await bad({ snapshotId: '9x' });
    await bad({ snapshotId: 'x9' });
    await bad({ physicalFingerprint: hex('f').slice(1) });
    await bad({ physicalFingerprint: `${hex('f')}f` });
    await bad({ physicalFingerprint: `g${hex('f').slice(1)}` });
    await bad({ manifest: -1 });
    await bad({ entry: -2 });
    await bad({ entry: 0.5 });
    await rejects({ inventoryCursor: null });
    await rejects({ inventoryCursor: [] });
  });
});
