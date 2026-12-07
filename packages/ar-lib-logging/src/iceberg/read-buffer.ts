import { avroMetadata } from 'icebird/src/avro/avro.metadata.js';
import { avroRead } from 'icebird/src/avro/avro.read.js';
import { avroRecordBatches } from './avro-batches.js';
import { canSkipRowGroup } from 'hyparquet/src/filter.js';
import {
  decodeParquetFooter,
  measureParquetFooter,
  parquetFooterRetainedBytes,
  safeAvro,
  safeParquetPages,
  safeParquetIndex,
} from './read-safety.js';
import { IcebergBudgetError, type IcebergObjectStore } from './types.js';
export const AVRO_READ_LIMITS = Object.freeze({
  maxRows: 10_000,
  maxNodes: 200_000,
  maxStringBytes: 2 * 1024 * 1024,
  maxDecodedBytes: 8 * 1024 * 1024,
});

export type ArchiveParquetFilter = Parameters<typeof canSkipRowGroup>[0]['filter'];

/** Data files up to this size are fetched in one request and every footer or
 * column range is served from that buffer. Pipeline commits and hourly
 * compaction output are far below it; larger files keep per-range reads. */
export const WHOLE_OBJECT_READ_BYTES = 1024 * 1024;

/** A length advertised by Iceberg metadata (`file_size_in_bytes`,
 * `manifest_length`). Anything but a safe positive integer is ignored so the
 * reader falls back to a HEAD; the value is only ever a reservation, and the
 * object's actual length is still checked against it. */
export function advertisedLength(value: unknown): number | undefined {
  const length = typeof value === 'bigint' ? Number(value) : value;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 1) return undefined;
  if (typeof value === 'bigint' && BigInt(length) !== value) return undefined;
  return length;
}

/** A request-local range cache and allocation guard. IO is serialized before
 * reserved synchronously before IO starts, so upstream Promise.all callers can
 * overlap requests without ever over-reserving a shared budget. */
export function safeReadResolver(options: {
  store: IcebergObjectStore;
  maxFiles: number;
  maxBytes: number;
  maxFileBytes: number;
  maxRows: number;
  deadline: number;
  /** Maximum overlapping object-store requests (default 6). */
  concurrency?: number;
  filters: Map<string, ArchiveParquetFilter>;
  /**
   * Ceiling of the decoded column values charged over the whole read (default 8 MiB). A read that
   * keeps every row it decodes needs the default; a scan that counts rows and lets each page go
   * (`countSnapshotRecords`) may charge more, as the values are only alive page by page.
   */
  maxRetainedBytes?: number;
}) {
  const maxRetainedBytes = options.maxRetainedBytes ?? 8 * 1024 * 1024;
  if (!Number.isSafeInteger(maxRetainedBytes) || maxRetainedBytes < 1)
    throw new Error('Invalid archive retained value budget');
  let deadline = options.deadline;
  let bytes = 0;
  let requests = 0;
  let files = 0;
  let decoded = 0;
  let rows = 0;
  let metadataRows = 0;
  let metadataNodes = 0;
  let metadataStringBytes = 0;
  let metadataDecodedBytes = 0;
  let metadataFailure: IcebergBudgetError | undefined;
  const maximumDecoded = Math.min(8 * 1024 * 1024, options.maxBytes);
  const check = () => {
    if (metadataFailure) throw metadataFailure;
    if (Date.now() >= deadline) throw new IcebergBudgetError('Archive read deadline exceeded');
  };
  // Budgets are admitted and reserved synchronously (no await between the
  // check and the update), so concurrent callers can never each reuse the
  // same remaining allowance. Only the object-store IO itself overlaps, up to
  // `concurrency` requests at a time.
  const concurrency = Math.max(1, options.concurrency ?? 6);
  let active = 0;
  const waiting: (() => void)[] = [];
  const admit = (): void => {
    check();
    // Refused requests are not counted, so the figure `stats()` reports is what was admitted.
    if (requests >= 256) throw new IcebergBudgetError('Archive read request budget exceeded');
    requests++;
  };
  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active < concurrency) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      check();
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
  const serial = async <T>(fn: () => Promise<T>): Promise<T> => {
    admit();
    return run(fn);
  };
  // A transfer of unknown length reserves up to 1 MiB (or everything left), so
  // those run one at a time and refund before the next reserves; exact-length
  // ranges reserve exactly their size and overlap freely.
  let unknownTail: Promise<void> = Promise.resolve();
  const transfer = async (fn: (limit: number) => Promise<Uint8Array>, length?: number) => {
    if (length !== undefined) return reserveAndRead(fn, length);
    const previous = unknownTail;
    let release: () => void = () => undefined;
    unknownTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await reserveAndRead(fn, undefined);
    } finally {
      release();
    }
  };
  const reserveAndRead = async (fn: (limit: number) => Promise<Uint8Array>, length?: number) => {
    admit();
    const remaining = options.maxBytes - bytes;
    const reservation = length ?? Math.min(1024 * 1024, remaining);
    if (
      !Number.isSafeInteger(reservation) ||
      reservation < 1 ||
      reservation > remaining ||
      reservation > options.maxFileBytes
    )
      throw new IcebergBudgetError('Archive byte reservation exceeded');
    bytes += reservation;
    // Failed reads retain their reservation, bounding retries.
    const data = await run(() => fn(reservation));
    if (data.byteLength > reservation || (length !== undefined && data.byteLength !== length))
      throw new IcebergBudgetError('Archive range exceeded reservation');
    bytes -= reservation - data.byteLength;
    check();
    return data;
  };
  let retained = 0;
  const reserveMetadata = (amount: number): void => {
    if (
      !Number.isSafeInteger(amount) ||
      amount < 0 ||
      metadataDecodedBytes + amount > AVRO_READ_LIMITS.maxDecodedBytes
    ) {
      metadataFailure = new IcebergBudgetError('Archive metadata allocation budget exceeded');
      throw metadataFailure;
    }
    metadataDecodedBytes += amount;
  };
  const countFile = (): void => {
    check();
    if (++files > options.maxFiles)
      throw new IcebergBudgetError('Archive file read budget exceeded');
  };
  /** Fetches a whole object whose length is already known. `transfer` reserves
   * exactly that length and rejects a shorter object; a longer one is refused
   * by the store's read limit. Either way a tampered length never pays twice. */
  const readWhole = (path: string, length: number) =>
    transfer((limit) => options.store.read(path, limit), length);
  /** True when an object of this length is read in one request. Larger
   * objects, objects over the per-file cap, and objects that no longer fit the
   * remaining byte budget keep per-range reads (a footer alone may still fit
   * and rule the file out). Checked synchronously right before reserving. */
  const wholeRead = (length: number) =>
    length <= WHOLE_OBJECT_READ_BYTES &&
    length <= options.maxFileBytes &&
    length <= options.maxBytes - bytes;
  /** Metadata allocation each open Parquet file holds (footer and indexes). */
  const parquetCharges = new Map<string, number>();
  const openParquet = async (path: string, expectedSize?: number) => {
    const ranged =
      typeof options.store.size === 'function' && typeof options.store.readRange === 'function';
    let whole: Uint8Array | undefined;
    let sizeValue: number;
    if (!ranged) {
      whole = await transfer((limit) => options.store.read(path, limit), expectedSize);
      sizeValue = whole.byteLength;
    } else if (expectedSize !== undefined && wholeRead(expectedSize)) {
      // One request for a small file: the manifest's size is the reservation.
      whole = await readWhole(path, expectedSize);
      sizeValue = expectedSize;
    } else {
      sizeValue = await serial(() =>
        options.store.size
          ? options.store.size(path)
          : Promise.reject(new Error('Archive size port missing'))
      );
      if (expectedSize !== undefined && sizeValue !== expectedSize)
        throw new Error('Archive object length differs from manifest');
      if (typeof sizeValue !== 'number' || !Number.isSafeInteger(sizeValue) || sizeValue < 12)
        throw new Error('Invalid Parquet object size');
      // The HEAD showed a small file after all: one read instead of per-range reads.
      if (wholeRead(sizeValue)) whole = await readWhole(path, sizeValue);
    }
    if (typeof sizeValue !== 'number' || !Number.isSafeInteger(sizeValue) || sizeValue < 12)
      throw new Error('Invalid Parquet object size');
    const size = sizeValue;
    const cached: { start: number; end: number; data: Uint8Array }[] = [];
    if (whole) cached.push({ start: 0, end: size, data: whole });
    const range = async (start: number, end: number): Promise<Uint8Array> => {
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end < start ||
        end > size
      )
        throw new Error('Invalid bounded Parquet range');
      if (end === start) return new Uint8Array();
      const hit = cached.find((item) => start >= item.start && end <= item.end);
      if (hit) return hit.data.subarray(start - hit.start, end - hit.start);
      const data = await transfer(
        () =>
          options.store.readRange
            ? options.store.readRange(path, start, end - start)
            : Promise.reject(new Error('Archive range port missing')),
        end - start
      );
      cached.push({ start, end, data });
      return data;
    };
    const last = await range(size - 8, size);
    const metadataLength = new DataView(last.buffer, last.byteOffset, last.byteLength).getUint32(
      0,
      true
    );
    if (metadataLength > 256 * 1024 || metadataLength + 8 > size)
      throw new IcebergBudgetError('Parquet footer budget exceeded');
    const footerStart = size - 8 - metadataLength;
    const footer = await range(footerStart, size);
    // The decoded footer and indexes stay retained while the file is open; the
    // file's total is given back by closeParquet. The footer is validated and
    // measured first, charged next, and decoded only once the charge fits (an
    // open that fails after the charge is rolled back by the caller).
    const reserveFileMetadata = (amount: number): void => {
      reserveMetadata(amount);
      parquetCharges.set(path, (parquetCharges.get(path) ?? 0) + amount);
    };
    reserveFileMetadata(
      parquetFooterRetainedBytes(footer.byteLength, measureParquetFooter(footer))
    );
    const metadata = decodeParquetFooter(footer);
    const chargedIndexes = new Set<string>();
    const validatedPages = new WeakMap<ArrayBufferLike, Set<string>>();
    return {
      byteLength: size,
      footerStart,
      metadata,
      readRange: range,
      check,
      async readIndex(start: number, length: number) {
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(length) ||
          start < 4 ||
          length < 1 ||
          start + length > footerStart ||
          length > 256 * 1024
        )
          throw new Error('Invalid Parquet index range');
        const data = await range(start, start + length);
        const nodes = safeParquetIndex(data);
        const key = `${start}:${length}`;
        if (!chargedIndexes.has(key)) {
          reserveFileMetadata(data.byteLength * 32 + nodes * 32);
          chargedIndexes.add(key);
        }
        return data;
      },
      validatePage(
        data: Uint8Array,
        rowLimit: number,
        codec: string,
        column: { type: string; optional: boolean; dictionaryValues?: number }
      ) {
        const key = `${data.byteOffset}:${data.byteLength}:${codec}:${column.type}:${column.optional}:${column.dictionaryValues ?? ''}`;
        const cached = validatedPages.get(data.buffer);
        if (cached?.has(key)) {
          check();
          return;
        }
        const charge = safeParquetPages(data, rowLimit, maximumDecoded - decoded, codec, column);
        const seen = cached ?? new Set<string>();
        seen.add(key);
        validatedPages.set(data.buffer, seen);
        decoded += charge;
        check();
      },
      reserveValues(amount: number) {
        if (!Number.isSafeInteger(amount) || amount < 0 || retained + amount > maxRetainedBytes)
          throw new IcebergBudgetError('Archive retained value budget exceeded');
        retained += amount;
      },
    };
  };
  const avroObjects = new Map<string, Promise<Uint8Array>>();
  /** Starts (once per path) the fetch of a manifest object; later callers share it. */
  const loadAvro = (path: string, advertised: number | undefined): Promise<Uint8Array> => {
    let pending = avroObjects.get(path);
    if (!pending) {
      countFile();
      const sizeReader = options.store.size?.bind(options.store);
      pending = (async () => {
        const length =
          advertised ?? (sizeReader ? await serial(() => sizeReader(path)) : undefined);
        return transfer((limit) => options.store.read(path, limit), length);
      })();
      avroObjects.set(path, pending);
    }
    return pending;
  };
  const parquetFiles = new Map<string, ReturnType<typeof openParquet>>();
  return {
    check,
    /** Object-store requests admitted and bytes reserved so far (for measurement only). */
    stats: (): { requests: number; bytes: number } => ({ requests, bytes }),
    /** Pushes the deadline back by time the read spent on optional work that is not part of it. */
    extendDeadline: (ms: number): void => {
      if (Number.isFinite(ms) && ms > 0) deadline += ms;
    },
    reserveMetadata,
    /** Metadata allocation currently reserved (for planning passes that discard what they read). */
    metadataReserved: () => metadataDecodedBytes,
    /** Gives back a temporary reservation whose descriptors were discarded. */
    releaseMetadata: (amount: number): void => {
      if (Number.isSafeInteger(amount) && amount > 0)
        metadataDecodedBytes = Math.max(0, metadataDecodedBytes - amount);
    },
    /** Starts fetching a manifest the scan is about to need, without waiting for it. The same
     * budgets are charged as when it is read later (once per object); a failure is reported to
     * whoever reads it, never here. */
    prefetchAvro(path: string, expectedLength?: unknown): void {
      const advertised = advertisedLength(expectedLength);
      // An object of unknown length reserves up to 1 MiB until it has been read: that is only
      // done in turn, never ahead of the reads that need the budget.
      if (advertised === undefined && !options.store.size) return;
      try {
        loadAvro(path, advertised).catch(() => undefined);
      } catch {
        // Over budget: the real read reports it in order.
      }
    },
    /** `expectedLength` is the manifest list's `manifest_length` (or another
     * advertised length): with it a manifest costs one request, without it a
     * HEAD precedes the read. */
    async *avroBatches(path: string, expectedLength?: unknown) {
      // Manifests are immutable and each page of a scan re-walks them: fetch
      // (and charge file/request/byte budgets for) each object once per read.
      const advertised = advertisedLength(expectedLength);
      const pending = loadAvro(path, advertised);
      const data = await pending;
      // A cached object is checked against every caller's advertised length too.
      if (advertised !== undefined && data.byteLength !== advertised)
        throw new Error('Archive object length differs from manifest');
      for await (const batch of avroRecordBatches(data, check)) {
        const metrics = safeAvro(batch);
        reserveMetadata(metrics.estimatedDecodedBytes);
        try {
          const reader = {
            view: new DataView(batch.buffer, batch.byteOffset, batch.byteLength),
            offset: 0,
          };
          const { metadata, syncMarker } = avroMetadata(reader);
          const records: unknown[] = avroRead({ reader, metadata, syncMarker });
          yield { records, bytes: batch, metrics };
        } finally {
          metadataDecodedBytes -= metrics.estimatedDecodedBytes;
        }
      }
    },
    /** `expectedSize` is the manifest entry's `file_size_in_bytes`: a small
     * file is then fetched in one request, a large one still has its HEAD
     * compared against it. */
    async openParquet(path: string, expectedSize?: unknown) {
      const advertised = advertisedLength(expectedSize);
      let file = parquetFiles.get(path);
      if (!file) {
        countFile();
        file = openParquet(path, advertised);
        parquetFiles.set(path, file);
        // A failed open is not cached and holds no metadata allocation.
        void file.then(undefined, () => {
          if (parquetFiles.get(path) === file) parquetFiles.delete(path);
          const amount = parquetCharges.get(path) ?? 0;
          parquetCharges.delete(path);
          metadataDecodedBytes = Math.max(0, metadataDecodedBytes - amount);
        });
      }
      const opened = await file;
      // A cached file is checked against every caller's advertised size too.
      if (advertised !== undefined && opened.byteLength !== advertised)
        throw new Error('Archive object length differs from manifest');
      return opened;
    },
    /** Forgets an opened file once its rows are read and gives back the
     * metadata allocation its footer and indexes held. A later open reads and
     * charges it again. Iceberg lists a data file once per snapshot, so no
     * other page of the same read still holds the file. */
    closeParquet(path: string): void {
      if (!parquetFiles.delete(path)) return;
      const amount = parquetCharges.get(path) ?? 0;
      parquetCharges.delete(path);
      metadataDecodedBytes = Math.max(0, metadataDecodedBytes - amount);
    },
    /** icebird passes the manifest's `file_size_in_bytes` as `byteLength`. */
    async reader(path: string, byteLength?: unknown) {
      countFile();
      const advertised = advertisedLength(byteLength);
      if (!path.endsWith('.parquet')) {
        let data = await transfer((limit) => options.store.read(path, limit), advertised);
        try {
          safeAvro(data);
        } catch (error) {
          if (
            !(error instanceof Error) ||
            error.message !== 'Compressed Avro manifest is not supported by the bounded reader'
          )
            throw error;
        }
        // Keep complete helpers bounded and preserve integer DAY partition
        // tuples when a provider annotates Avro ints as logical dates.
        const chunks: Uint8Array[] = [];
        let length = 0;
        for await (const batch of avroRecordBatches(data, check)) {
          safeAvro(batch);
          const reader = {
            view: new DataView(batch.buffer, batch.byteOffset, batch.byteLength),
            offset: 0,
          };
          avroMetadata(reader);
          const part = chunks.length ? Uint8Array.from(batch.subarray(reader.offset)) : batch;
          if (part.length > options.maxFileBytes - length)
            throw new IcebergBudgetError('Avro normalized object budget exceeded');
          chunks.push(part);
          length += part.length;
        }
        // A valid OCF may contain the header and no data blocks. Preserve its
        // original header when the streaming normalizer yields no record batch.
        if (chunks.length) {
          data = new Uint8Array(length);
          let offset = 0;
          for (const chunk of chunks) {
            data.set(chunk, offset);
            offset += chunk.length;
          }
        }
        const metrics = safeAvro(data);
        // No await between this shared reservation and handing bytes to the
        // upstream Avro decoder. Promise.all callers cannot each reuse the
        // same remaining allowance and retain an unbounded decoded graph.
        if (
          metadataRows + metrics.rows > AVRO_READ_LIMITS.maxRows ||
          metadataNodes + metrics.nodes > AVRO_READ_LIMITS.maxNodes ||
          metadataStringBytes + metrics.stringBytes > AVRO_READ_LIMITS.maxStringBytes ||
          metadataDecodedBytes + metrics.estimatedDecodedBytes > AVRO_READ_LIMITS.maxDecodedBytes
        ) {
          metadataFailure = new IcebergBudgetError('Archive metadata allocation budget exceeded');
          throw metadataFailure;
        }
        metadataRows += metrics.rows;
        metadataNodes += metrics.nodes;
        metadataStringBytes += metrics.stringBytes;
        metadataDecodedBytes += metrics.estimatedDecodedBytes;
        return {
          byteLength: data.byteLength,
          slice: (start: number, end?: number) => Uint8Array.from(data.subarray(start, end)).buffer,
        };
      }
      const opened = await openParquet(path, advertised);
      const { byteLength: size, footerStart, metadata, readRange: range } = opened;
      const filter = options.filters.get(path);
      for (const group of metadata.row_groups) {
        const physicalColumns = group.columns.map(
          (column) => column.meta_data?.path_in_schema.join('.') ?? ''
        );
        if (canSkipRowGroup({ rowGroup: group, physicalColumns, filter })) continue;
        const count = Number(group.num_rows);
        if (
          !Number.isSafeInteger(count) ||
          count < 0 ||
          count > options.maxRows ||
          (rows += count) > options.maxRows
        )
          throw new IcebergBudgetError('Archive candidate row budget exceeded');
        for (const column of group.columns) {
          const meta = column.meta_data;
          if (
            !meta ||
            meta.path_in_schema.length !== 1 ||
            !['SNAPPY', 'UNCOMPRESSED', 'ZSTD'].includes(meta.codec)
          )
            throw new Error('Unsupported bounded Parquet column');
          const start = Number(meta.dictionary_page_offset ?? meta.data_page_offset);
          const length = Number(meta.total_compressed_size);
          const uncompressed = Number(meta.total_uncompressed_size);
          if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(length) ||
            !Number.isSafeInteger(uncompressed) ||
            start < 4 ||
            length < 1 ||
            start + length > footerStart ||
            uncompressed > maximumDecoded - decoded
          )
            throw new IcebergBudgetError('Parquet column allocation budget exceeded');
          const data = await range(start, start + length);
          const element = metadata.schema.find((field) => field.name === meta.path_in_schema[0]);
          if (!element || !['REQUIRED', 'OPTIONAL'].includes(element.repetition_type ?? ''))
            throw new Error('Unsupported repeated Parquet column');
          const actual = safeParquetPages(
            data,
            options.maxRows,
            maximumDecoded - decoded,
            meta.codec,
            { type: meta.type, optional: element.repetition_type === 'OPTIONAL' }
          );
          decoded += actual;
        }
      }
      return {
        byteLength: size,
        async slice(start: number, end = size) {
          return Uint8Array.from(await range(start, end)).buffer;
        },
      };
    },
  };
}

export type SafeParquetFile = Awaited<
  ReturnType<ReturnType<typeof safeReadResolver>['openParquet']>
>;
