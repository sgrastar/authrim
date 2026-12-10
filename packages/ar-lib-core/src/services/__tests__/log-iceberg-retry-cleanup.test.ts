import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ByteWriter } from 'hyparquet-writer/src/bytewriter.js';
import { prepareAppend, stageSnapshotForAppend } from 'icebird/src/write/stage.js';
import { logArchivePhysicalFingerprint } from '@authrim/ar-lib-logging/iceberg';
import type { LogArchiveRecord } from '@authrim/ar-lib-logging/iceberg/schema';
import { pipelineMetadata } from '../../../../ar-lib-logging/src/iceberg/__tests__/fixtures';
import { icebergFixture } from './log-iceberg-test-fixture';
import {
  cleanupLogIcebergRetryPage,
  type LogIcebergRetryCleanupPorts,
} from '../log-iceberg-retry-cleanup';
import { readLogIcebergRetryPayload } from '../log-iceberg-runtime';
import { decryptLogIcebergRecord } from '../log-iceberg-record';
import { logIcebergDigest, logIcebergRecordId } from '../log-iceberg-store';
import { isLogIcebergRetryErasureMarker } from '../log-iceberg-retry-marker';
import { TenantBackupMutationDeferredError } from '../tenant-portability/covered-mutation';

describe('bounded retry body cleanup', () => {
  let f: Awaited<ReturnType<typeof icebergFixture>>;
  let ports: LogIcebergRetryCleanupPorts;
  let objects: Map<string, { bytes: Uint8Array; metadata: Record<string, string>; etag: string }>;
  let bucket: R2Bucket;
  let capturing: Set<string>;
  beforeEach(async () => {
    f = await icebergFixture();
    f.catalog.metadata = pipelineMetadata();
    f.config = {
      ...f.config,
      mode: 'pipeline',
      dbRetentionDays: null,
      exportIntervalMinutes: null,
      physicalFingerprint: await logArchivePhysicalFingerprint(f.catalog.metadata),
    };
    objects = new Map();
    capturing = new Set();
    let etag = 0;
    bucket = {
      async head(key: string) {
        const o = objects.get(key);
        return o ? { size: o.bytes.length, etag: o.etag, customMetadata: o.metadata } : null;
      },
      async get(key: string) {
        const o = objects.get(key);
        return o
          ? {
              size: o.bytes.length,
              etag: o.etag,
              customMetadata: o.metadata,
              body: new ReadableStream({
                start(c) {
                  c.enqueue(o.bytes);
                  c.close();
                },
              }),
            }
          : null;
      },
      async put(
        key: string,
        body: Uint8Array,
        options: {
          onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
          customMetadata?: Record<string, string>;
        }
      ) {
        const previous = objects.get(key);
        if (
          options.onlyIf?.etagMatches !== undefined &&
          previous?.etag !== options.onlyIf.etagMatches
        )
          return null;
        if (options.onlyIf?.etagDoesNotMatch === '*' && previous) return null;
        objects.set(key, {
          bytes: body,
          metadata: options.customMetadata ?? {},
          etag: String(++etag),
        });
        return { key };
      },
    } as unknown as R2Bucket;
    ports = {
      ...f.ports,
      objects: bucket,
      resolveTenantKey: async () => 'key-a',
      readPayload: (ref) => readLogIcebergRetryPayload({ LOG_ARCHIVE: bucket }, ref),
      authenticate: async (record, tenantKey) => {
        await decryptLogIcebergRecord(
          record,
          { tenantKey, sourceDataset: record.source_dataset },
          async () => f.keys
        );
      },
      capturingTenantKeys: async () => capturing,
      coverTenant: async (_id, run) => run(),
    };
  });
  afterEach(() => {
    f.db.close();
    vi.restoreAllMocks();
  });
  async function append(record: LogArchiveRecord) {
    const resolver = {
      async reader(path: string) {
        const data = await f.store.read(path, 8 * 1024 * 1024);
        return {
          byteLength: data.length,
          slice: (start: number, end?: number) => Uint8Array.from(data.subarray(start, end)).buffer,
        };
      },
      writer(path: string) {
        const w = new ByteWriter();
        return Object.assign(w, { finish: () => f.store.putImmutable(path, w.getBytes(), path) });
      },
    };
    const prepared = await prepareAppend({
      tableUrl: f.catalog.metadata.location,
      metadata: f.catalog.metadata,
      resolver,
      records: [
        {
          ...record,
          event_at: BigInt(record.event_at),
          ingested_at: BigInt(record.ingested_at),
          expires_at: record.expires_at === null ? null : BigInt(record.expires_at),
          __ingest_ts: new Date(record.ingested_at),
        },
      ],
    });
    await f.catalog.commit(
      await stageSnapshotForAppend({
        tableUrl: f.catalog.metadata.location,
        metadata: f.catalog.metadata,
        resolver,
        prepared,
      })
    );
  }
  async function stage(
    record: LogArchiveRecord,
    state = 'ingested',
    publicationId: string | null = null
  ) {
    const id = await logIcebergRecordId(record),
      key = `_authrim_retry/iceberg/v1/${f.config.generation}/${id}.json`;
    const body = new TextEncoder().encode(JSON.stringify(record)),
      digest = await logIcebergDigest(JSON.stringify(record));
    objects.set(key, {
      bytes: body,
      etag: 'original',
      metadata: {
        authrim_record_id: id,
        authrim_storage_generation: f.config.generation,
        authrim_payload_hmac: record.payload_hmac,
        authrim_payload_sha256: digest,
      },
    });
    f.db
      .prepare(
        `INSERT INTO log_iceberg_outbox(id,publication_id,tenant_id,storage_generation,source_dataset,subject_id,payload_hmac,payload_key,payload_digest,payload_bytes,expires_at,state,created_at,updated_at) VALUES(?,?,'tenant-a',?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        id,
        publicationId,
        f.config.generation,
        record.source_dataset,
        null,
        record.payload_hmac,
        key,
        digest,
        body.length,
        record.expires_at,
        state,
        // The outbox row is written when the record is, before the provider ingests it.
        record.ingested_at,
        record.ingested_at
      );
    return { id, key };
  }
  const run = () => cleanupLogIcebergRetryPage(f.config, ports);
  it('requires exact fixed-snapshot visibility before retiring an unexpired ingested envelope', async () => {
    const record = await f.record();
    const { id, key } = await stage(record);
    await append(record);
    expect(await run()).toEqual({ leased: true, retired: 1, retained: 0, failed: 0 });
    expect(isLogIcebergRetryErasureMarker(await bucket.head(key), id)).toBe(true);
    const saved = f.db
      .prepare('SELECT state,payload_erased_at FROM log_iceberg_outbox WHERE id=?')
      .get(id);
    expect(saved?.state).toBe('erased');
    expect(typeof saved?.payload_erased_at).toBe('number');
    expect((await run()).retired).toBe(0);
  });
  describe('where the proof looks', () => {
    const DAY = 86400000;
    const code = (id: string) =>
      f.db.prepare('SELECT last_error_code FROM log_iceberg_outbox WHERE id=?').get(id)
        ?.last_error_code;
    const opened = () => {
      const paths: string[] = [];
      const store = ports.store;
      ports.store = (table) => {
        const inner = store(table);
        return new Proxy(inner, {
          get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver) as unknown;
            if (typeof value !== 'function') return value;
            return (...args: unknown[]) => {
              if (typeof args[0] === 'string') paths.push(args[0]);
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          },
        });
      };
      return paths;
    };
    it('does not open data the provider ingested before the outbox row existed', async () => {
      // An older commit of the same tenant and dataset, as a long-lived table has thousands of.
      await append(await f.record('older', { ingestedAt: f.now - 20 * DAY }));
      const olderFiles = new Set(
        [...f.store.objects.keys()].filter((path) => path.endsWith('.parquet'))
      );
      expect(olderFiles.size).toBe(1);
      const record = await f.record();
      const { id } = await stage(record);
      await append(record);
      const paths = opened();
      expect(await run()).toEqual({ leased: true, retired: 1, retained: 0, failed: 0 });
      expect(code(id)).toBeNull();
      expect(paths.some((path) => olderFiles.has(path))).toBe(false);
      expect(paths.some((path) => path.endsWith('.parquet'))).toBe(true);
    });
    it('loads the table once for a page of rows', async () => {
      const first = await f.record('first');
      const second = await f.record('second');
      await stage(first);
      await stage(second);
      await append(first);
      await append(second);
      const load = vi.spyOn(ports.catalog, 'loadTable');
      expect((await run()).retired).toBe(2);
      expect(load).toHaveBeenCalledTimes(1);
    });
    it('looks without the bounds when a record is not where its outbox row says', async () => {
      // Ingested by the provider long before this outbox row was created (a restored record).
      const record = await f.record();
      const { id } = await stage(record);
      f.db.prepare('UPDATE log_iceberg_outbox SET created_at=? WHERE id=?').run(f.now - DAY, id);
      await append(record);
      expect(await run()).toEqual({ leased: true, retired: 1, retained: 0, failed: 0 });
    });
    it('looks without the bounds when the provider stamped the record long after the stream took it', async () => {
      const record = await f.record('late', { ingestedAt: f.now - DAY });
      const { id } = await stage(record);
      f.db
        .prepare(
          'UPDATE log_iceberg_outbox SET created_at=?,stream_acknowledged_at=?,stream_attempt_count=1,stream_obligation_at=? WHERE id=?'
        )
        .run(f.now - 8 * DAY, f.now - 8 * DAY, f.now - 8 * DAY, id);
      await append(record);
      expect(await run()).toEqual({ leased: true, retired: 1, retained: 0, failed: 0 });
    });
    it('waits, without the wide look, for a record the stream took minutes ago', async () => {
      await append(await f.record('older', { ingestedAt: f.now - 20 * DAY }));
      const record = await f.record('young', { ingestedAt: f.now });
      const { id, key } = await stage(record);
      const paths = opened();
      expect((await run()).failed).toBe(1);
      expect(code(id)).toBe('log_iceberg_retry_cleanup_not_committed_yet');
      expect(objects.get(key)?.bytes.length).toBeGreaterThan(0);
      expect(paths.some((path) => path.endsWith('.parquet'))).toBe(false);
    });
    it('names a missing record, and takes the wide look for one row of a page only', async () => {
      const older = await f.record('other', { ingestedAt: f.now - 20 * DAY });
      await append(older);
      const first = await stage(await f.record('first'));
      const second = await stage(await f.record('second'));
      const paths = opened();
      expect((await run()).failed).toBe(2);
      // Which row a page reaches first follows the record ids.
      expect([code(first.id), code(second.id)].sort()).toEqual([
        'log_iceberg_retry_cleanup_record_missing',
        'log_iceberg_retry_cleanup_wide_look_waiting',
      ]);
      // The old data file is outside both rows' bounds: only the one wide look reads it.
      expect(paths.filter((path) => path.endsWith('.parquet')).length).toBe(1);
    });
    it('gives the wide look to the row that was refused it, on the next page', async () => {
      // `gone` is never in the table; `restored` is, but outside its bounds.
      const gone = await stage(await f.record('a-gone'));
      const restoredRecord = await f.record('b-restored');
      const restored = await stage(restoredRecord);
      f.db
        .prepare('UPDATE log_iceberg_outbox SET created_at=? WHERE id=?')
        .run(f.now - DAY, restored.id);
      await append(restoredRecord);
      const order = f.db
        .prepare('SELECT id FROM log_iceberg_outbox ORDER BY next_attempt_at,updated_at,id')
        .all()
        .map((row) => row.id);
      const [first, second] = order[0] === gone.id ? [gone, restored] : [restored, gone];
      if (first === restored) {
        // Make the missing row the one a page reaches first.
        f.db
          .prepare('UPDATE log_iceberg_outbox SET updated_at=updated_at-1 WHERE id=?')
          .run(gone.id);
      }
      expect(first.id === gone.id || second.id === gone.id).toBe(true);
      expect(await run()).toEqual({ leased: true, retired: 0, retained: 0, failed: 2 });
      expect(code(gone.id)).toBe('log_iceberg_retry_cleanup_record_missing');
      expect(code(restored.id)).toBe('log_iceberg_retry_cleanup_wide_look_waiting');
      const due = (id: string) =>
        Number(
          f.db.prepare('SELECT next_attempt_at FROM log_iceberg_outbox WHERE id=?').get(id)
            ?.next_attempt_at
        );
      expect(due(restored.id)).toBeLessThan(due(gone.id));
      // The next page that reaches both: the refused row is first and is proven.
      f.db.exec('UPDATE log_iceberg_outbox SET next_attempt_at=next_attempt_at-300000');
      expect(await run()).toEqual({ leased: true, retired: 1, retained: 0, failed: 1 });
      expect(
        f.db.prepare('SELECT state FROM log_iceberg_outbox WHERE id=?').get(restored.id)?.state
      ).toBe('erased');
    });
    it('ends every proof read with the page, and starts no wide look in its last seconds', async () => {
      const record = await f.record();
      const { id } = await stage(record);
      f.db.prepare('UPDATE log_iceberg_outbox SET created_at=? WHERE id=?').run(f.now - DAY, id);
      await append(record);
      let started = Date.now();
      let reads = 0;
      const store = ports.store;
      ports.store = (table) => {
        const inner = store(table);
        return new Proxy(inner, {
          get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver) as unknown;
            if (typeof value !== 'function') return value;
            return (...args: unknown[]) => {
              // The bounded read takes six of the page's ten seconds.
              if (reads++ === 0) vi.spyOn(Date, 'now').mockReturnValue(started + 6000);
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          },
        });
      };
      expect((await run()).failed).toBe(1);
      expect(code(id)).toBe('log_iceberg_retry_cleanup_wide_look_waiting');
      // Its next page starts with the wide look, so the same slow bounded read cannot use up
      // the page again: the record is proven although the first read takes six seconds.
      vi.restoreAllMocks();
      reads = 0;
      f.db.exec('UPDATE log_iceberg_outbox SET next_attempt_at=0');
      const later = Date.now();
      const slow = ports.store;
      ports.store = (table) => {
        const inner = slow(table);
        return new Proxy(inner, {
          get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver) as unknown;
            if (typeof value !== 'function') return value;
            return (...args: unknown[]) => {
              if (reads++ === 0) vi.spyOn(Date, 'now').mockReturnValue(later + 6000);
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          },
        });
      };
      started = later;
      expect(await run()).toEqual({ leased: true, retired: 1, retained: 0, failed: 0 });
    });
  });
  it('retains unexpired bodies when the Stream row is not visible or has a different envelope', async () => {
    const record = await f.record();
    const { id, key } = await stage(record);
    expect((await run()).failed).toBe(1);
    expect(objects.get(key)?.bytes.length).toBeGreaterThan(0);
    expect(f.db.prepare('SELECT state FROM log_iceberg_outbox WHERE id=?').get(id)?.state).toBe(
      'ingested'
    );
    const different = await f.record('event-1', { row: { metadata_json: '{"changed":true}' } });
    await append(different);
    f.db.exec('UPDATE log_iceberg_outbox SET next_attempt_at=0');
    expect((await run()).failed).toBe(1);
    expect(objects.get(key)?.bytes.length).toBeGreaterThan(0);
  });
  it('uses the authenticated original expiry and database clock, including expiry zero, without requiring a never-sent row', async () => {
    const cutoff = Number(
      f.db.prepare("SELECT CAST(strftime('%s','now') AS INTEGER)*1000 AS n").get()?.n
    );
    for (const [id, expiry] of [
      ['zero', 0],
      ['boundary', cutoff],
    ] as const) {
      const record = await f.record(id, { expiresAt: expiry });
      await stage(record);
    }
    ports.catalog = {
      loadTable: async () => {
        throw Error('must not load absent stream');
      },
      commit: async () => {
        throw Error('unused');
      },
    };
    expect(await run()).toEqual({ leased: true, retired: 2, retained: 0, failed: 0 });
    const future = await f.record('future', { expiresAt: cutoff + 86400000 });
    const { key } = await stage(future);
    vi.spyOn(Date, 'now').mockReturnValue(cutoff + 365 * 86400000);
    expect((await run()).failed).toBe(1);
    expect(objects.get(key)?.bytes.length).toBeGreaterThan(0);
  });
  it('rejects a forged changed expiry before deleting the source ciphertext', async () => {
    const record = await f.record();
    const { key } = await stage(record);
    const forged = { ...record, expires_at: 0 };
    const body = new TextEncoder().encode(JSON.stringify(forged)),
      digest = await logIcebergDigest(JSON.stringify(forged));
    const o = objects.get(key);
    if (!o) throw Error('fixture object missing');
    objects.set(key, {
      ...o,
      bytes: body,
      metadata: { ...o.metadata, authrim_payload_sha256: digest },
    });
    f.db
      .prepare('UPDATE log_iceberg_outbox SET expires_at=0,payload_digest=?,payload_bytes=?')
      .run(digest, body.length);
    expect((await run()).failed).toBe(1);
    expect(objects.get(key)?.bytes.length).toBeGreaterThan(0);
  });
  it('skips a tenant a backup export asked to wait: no failure, error code or later retry time', async () => {
    const record = await f.record('zero', { expiresAt: 0 });
    const { id, key } = await stage(record);
    const read = () => f.db.prepare('SELECT * FROM log_iceberg_outbox WHERE id=?').get(id);
    const before = read();
    ports.coverTenant = async () => {
      throw new TenantBackupMutationDeferredError();
    };
    expect(await run()).toEqual({ leased: true, retired: 0, retained: 0, failed: 0 });
    expect(read()).toEqual(before);
    expect(objects.get(key)?.bytes.length).toBeGreaterThan(0);
  });
  it('keeps capturing backup preimages and fails before a stale lease can mark an object', async () => {
    const record = await f.record('zero', { expiresAt: 0 });
    const { key } = await stage(record);
    capturing.add('key-a');
    expect((await run()).retained).toBe(1);
    expect(objects.get(key)?.bytes.length).toBeGreaterThan(0);
    capturing.clear();
    ports.authenticate = async () => {
      f.db.exec("UPDATE scheduled_task_leases SET lease_token='new-owner'");
    };
    await expect(run()).rejects.toThrow('stale_fence');
    expect(objects.get(key)?.bytes.length).toBeGreaterThan(0);
  });
  it('does not abort preparing work by age and retires only an authoritative aborted publication intent', async () => {
    const record = await f.record('preparing', { expiresAt: 0 });
    const staged = await stage(record, 'preparing');
    f.db.exec('UPDATE log_iceberg_outbox SET created_at=0');
    expect((await run()).retired).toBe(0);
    f.db
      .prepare(
        `INSERT INTO log_iceberg_publications(id,tenant_id,storage_generation,record_id,source_dataset,payload_hmac,mode,source_json,source_digest,source_token,state,created_at,updated_at) VALUES(?,'tenant-a',?,?,?,?,'pipeline','{}',?,'token','aborted',0,0)`
      )
      .run(
        'c'.repeat(64),
        f.config.generation,
        staged.id,
        record.source_dataset,
        record.payload_hmac,
        'd'.repeat(64)
      );
    f.db
      .prepare(
        'UPDATE log_iceberg_outbox SET publication_id=?,payload_digest=NULL,payload_bytes=NULL'
      )
      .run('c'.repeat(64));
    objects.delete(staged.key);
    expect((await run()).retired).toBe(1);
    expect(isLogIcebergRetryErasureMarker(await bucket.head(staged.key), staged.id)).toBe(true);
  });
});
