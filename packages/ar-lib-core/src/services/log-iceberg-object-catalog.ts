import {
  IcebergBudgetError,
  IcebergCatalogConflictError,
  IcebergCatalogProtocolError,
  applyLogArchiveIcebergCommit,
  createEmptyScheduledLogArchiveTableMetadata,
  parseLogArchiveTableMetadata,
  serializeLogArchiveTableMetadata,
  type IcebergCatalogPort,
  type IcebergCommit,
  type IcebergLoadedTable,
} from '@authrim/ar-lib-logging/iceberg';
import type { DatabaseAdapter } from '../db/adapter';
import type { LogIcebergRemoteConfig } from './log-iceberg-config';
import { LOG_ICEBERG_CATALOG_MAX_RESPONSE_BYTES } from './log-iceberg-catalog';
import { LOG_ICEBERG_DB_NOW, logIcebergDbNow } from './log-iceberg-lease';

const POINTER_SCOPE_ID = '__platform__';
const POINTER_NAMESPACE = 'tenant_runtime_bootstrap';
const MIN_RETAINED_METADATA_LOCATIONS = 8;
const MAX_RETAINED_METADATA_LOCATIONS = 128;
const METADATA_READER_GRACE_MS = 5 * 60_000;
const MAX_POINTER_RELOAD_ATTEMPTS = 4;
/** Exceeds worst-case S3 PutObject retry duration (`maxAttempts: 3 * requestTimeout: 30_000` + backoff). */
const STAGED_METADATA_CANDIDATE_GRACE_MS = 3 * 60_000;
const METADATA_GC_SWEEP_LIMIT = 16;
/** Maximum wall-clock time post-commit synchronous metadata GC may spend inside `commit()`. */
const POST_COMMIT_GC_BUDGET_MS = 2_500;

export type SqlObjectStoreIcebergCatalogBucket = Pick<R2Bucket, 'get' | 'put' | 'delete'> & {
  deleteWithOptions?: (key: string, options?: { timeoutMs?: number }) => Promise<void>;
};

export interface SqlObjectStoreIcebergCatalogInput {
  admin: DatabaseAdapter;
  bucket: SqlObjectStoreIcebergCatalogBucket;
  config: LogIcebergRemoteConfig;
  access: 'read' | 'write';
  now?: () => number;
}

interface RetainedMetadataEntry {
  location: string;
  committedAtMs: number;
}

interface StoredCatalogPointer {
  formatVersion: 1;
  tableUuid: string;
  storageGeneration: string;
  metadataLocation: string;
  recentMetadataLocations?: string[];
  recentMetadataEntries?: RetainedMetadataEntry[];
}

function tableLocation(config: LogIcebergRemoteConfig): string {
  return `s3://${config.bucket}/${config.namespace}/${config.table}`;
}

function pointerStateKey(tableUuid: string): string {
  return `iceberg_catalog:${tableUuid}`;
}

function metadataGcPrefix(tableUuid: string): string {
  return `iceberg_catalog_gc:${tableUuid}:`;
}

function metadataGcUpperBound(tableUuid: string): string {
  return `iceberg_catalog_gc:${tableUuid};`;
}

interface PendingMetadataGcMarker {
  kind: 'staged' | 'retired';
  location: string;
  createdAtMs: number;
}

function parsePendingMetadataGcMarker(raw: string | null): PendingMetadataGcMarker | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (
      (rec.kind !== 'staged' && rec.kind !== 'retired') ||
      typeof rec.location !== 'string' ||
      !rec.location ||
      typeof rec.createdAtMs !== 'number' ||
      !Number.isFinite(rec.createdAtMs)
    ) {
      return null;
    }
    return {
      kind: rec.kind,
      location: rec.location,
      createdAtMs: rec.createdAtMs,
    };
  } catch {
    return null;
  }
}

function objectKeyFromUri(bucketName: string, locationUri: string): string {
  const prefix = `s3://${bucketName}/`;
  if (
    !locationUri.startsWith(prefix) ||
    locationUri.length <= prefix.length ||
    /[%?#]/u.test(locationUri) ||
    locationUri
      .slice(prefix.length)
      .split('/')
      .some((part) => !part || part === '.' || part === '..')
  ) {
    throw new IcebergCatalogProtocolError(
      'Iceberg metadata location is outside the archive bucket'
    );
  }
  return locationUri.slice(prefix.length);
}

function parsePointerJson(
  raw: string | null,
  config: LogIcebergRemoteConfig
): StoredCatalogPointer {
  if (typeof raw !== 'string' || !raw) {
    throw new IcebergCatalogProtocolError('Missing Iceberg catalog pointer document');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new IcebergCatalogProtocolError('Malformed Iceberg catalog pointer document');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new IcebergCatalogProtocolError('Invalid Iceberg catalog pointer document');
  }
  const value = parsed as Record<string, unknown>;
  if (
    value.formatVersion !== 1 ||
    value.tableUuid !== config.tableUuid ||
    value.storageGeneration !== config.generation ||
    typeof value.metadataLocation !== 'string' ||
    !value.metadataLocation
  ) {
    throw new IcebergCatalogProtocolError('Iceberg catalog pointer identity mismatch');
  }
  const recent = Array.isArray(value.recentMetadataLocations)
    ? value.recentMetadataLocations.filter((item): item is string => typeof item === 'string')
    : undefined;
  const recentEntries = Array.isArray(value.recentMetadataEntries)
    ? value.recentMetadataEntries.filter(
        (item): item is RetainedMetadataEntry =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as RetainedMetadataEntry).location === 'string' &&
          typeof (item as RetainedMetadataEntry).committedAtMs === 'number' &&
          Number.isFinite((item as RetainedMetadataEntry).committedAtMs)
      )
    : undefined;
  return {
    formatVersion: 1,
    tableUuid: config.tableUuid,
    storageGeneration: config.generation,
    metadataLocation: value.metadataLocation,
    ...(recent ? { recentMetadataLocations: recent } : {}),
    ...(recentEntries ? { recentMetadataEntries: recentEntries } : {}),
  };
}

async function sha256Bytes(bytes: Uint8Array): Promise<{ hex: string; raw: ArrayBuffer }> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const raw = await crypto.subtle.digest('SHA-256', copy.buffer);
  const hex = [...new Uint8Array(raw)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return { hex, raw };
}

/**
 * Cloud-neutral `IcebergCatalogPort` backed by immutable metadata JSON objects in `R2Bucket` (or
 * an S3-backed `R2Bucket` adapter) and an atomic CAS pointer in `admin_coordination_state`.
 *
 * - Read-only callers (`access === 'read'`) perform zero database writes and zero S3 writes; when
 *   no catalog pointer row exists yet, `loadTable()` returns the empty v0 scheduled table metadata.
 * - Write callers (`access === 'write'`) check Iceberg requirements against the currently loaded
 *   metadata, write an immutable `metadata/v<revision>-<uuid>.metadata.json` object, and advance
 *   `epoch_or_version` atomically via optimistic CAS.
 */
export function createSqlObjectStoreIcebergCatalog(
  input: SqlObjectStoreIcebergCatalogInput
): IcebergCatalogPort {
  const { admin, bucket, config, access } = input;
  const now = input.now ?? Date.now;
  const location = tableLocation(config);
  const stateKey = pointerStateKey(config.tableUuid);
  const dbNow =
    typeof (admin as Partial<DatabaseAdapter>).getType === 'function'
      ? logIcebergDbNow(admin)
      : LOG_ICEBERG_DB_NOW;

  const queryPointerRow = () =>
    admin.queryOne<{
      epoch_or_version: number | string;
      value_json: string | null;
    }>(
      `SELECT epoch_or_version, value_json
         FROM admin_coordination_state
        WHERE scope_id = ? AND namespace = ? AND state_key = ?`,
      [POINTER_SCOPE_ID, POINTER_NAMESPACE, stateKey],
      { consistencyClass: 'primary_required' }
    );

  const gcPrefix = metadataGcPrefix(config.tableUuid);
  const gcUpper = metadataGcUpperBound(config.tableUuid);

  const deleteGcMarker = (markerStateKey: string) =>
    admin.execute(
      `DELETE FROM admin_coordination_state
        WHERE scope_id = ? AND namespace = ? AND state_key = ?`,
      [POINTER_SCOPE_ID, POINTER_NAMESPACE, markerStateKey]
    );

  async function deleteBucketKey(key: string, maxWaitMs?: number): Promise<void> {
    if (typeof bucket.deleteWithOptions === 'function') {
      await bucket.deleteWithOptions(
        key,
        maxWaitMs !== undefined ? { timeoutMs: Math.max(1, Math.floor(maxWaitMs)) } : undefined
      );
      return;
    }
    if (maxWaitMs === undefined) {
      await bucket.delete(key);
      return;
    }
    const clampedMs = Math.max(1, Math.floor(maxWaitMs));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        bucket.delete(key),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error('log_iceberg_catalog_gc_delete_timeout'));
          }, clampedMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function sweepPendingMetadataDeletes(options?: {
    limit?: number;
    deadlineMs?: number;
  }): Promise<{ reclaimed: number; hasMore: boolean }> {
    const deadlineMs = options?.deadlineMs;
    if (deadlineMs !== undefined && now() >= deadlineMs) {
      return { reclaimed: 0, hasMore: true };
    }
    const limit =
      typeof options?.limit === 'number' && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(METADATA_GC_SWEEP_LIMIT, Math.floor(options.limit)))
        : METADATA_GC_SWEEP_LIMIT;
    const latestRow = await queryPointerRow();
    if (deadlineMs !== undefined && now() >= deadlineMs) {
      return { reclaimed: 0, hasMore: true };
    }
    const protectedLocations = new Set<string>();
    if (latestRow) {
      const pointer = parsePointerJson(latestRow.value_json, config);
      protectedLocations.add(pointer.metadataLocation);
      for (const loc of pointer.recentMetadataLocations ?? []) {
        protectedLocations.add(loc);
      }
      for (const entry of pointer.recentMetadataEntries ?? []) {
        protectedLocations.add(entry.location);
      }
    }

    const fetched = await admin.query<{
      state_key: string;
      value_json: string | null;
    }>(
      `SELECT state_key, value_json
         FROM admin_coordination_state
        WHERE scope_id = ? AND namespace = ? AND state_key >= ? AND state_key < ?
        ORDER BY updated_at ASC, state_key ASC
        LIMIT ?`,
      [POINTER_SCOPE_ID, POINTER_NAMESPACE, gcPrefix, gcUpper, limit + 1],
      { consistencyClass: 'primary_required' }
    );
    const hasMoreFetched = fetched.length > limit;
    const candidates = fetched.slice(0, limit);

    let reclaimed = 0;
    let deferredCount = 0;
    for (let idx = 0; idx < candidates.length; idx += 1) {
      if (deadlineMs !== undefined && now() >= deadlineMs) {
        deferredCount += candidates.length - idx;
        break;
      }
      const row = candidates[idx];
      if (!row) continue;
      const sweepNowMs = now();
      const marker = parsePendingMetadataGcMarker(row.value_json);
      if (!marker) {
        await deleteGcMarker(row.state_key)
          .then(() => {
            reclaimed += 1;
          })
          .catch(() => {
            deferredCount += 1;
          });
        continue;
      }
      if (protectedLocations.has(marker.location)) {
        // The candidate won an uncertain CAS or is still retained by the active pointer: keep the
        // S3 object intact and remove only the stale GC marker.
        await deleteGcMarker(row.state_key)
          .then(() => {
            reclaimed += 1;
          })
          .catch(() => {
            deferredCount += 1;
          });
        continue;
      }
      if (
        marker.kind === 'staged' &&
        sweepNowMs - marker.createdAtMs < STAGED_METADATA_CANDIDATE_GRACE_MS
      ) {
        deferredCount += 1;
        continue;
      }
      let candidateKey: string;
      try {
        candidateKey = objectKeyFromUri(config.bucket, marker.location);
      } catch {
        await deleteGcMarker(row.state_key)
          .then(() => {
            reclaimed += 1;
          })
          .catch(() => {
            deferredCount += 1;
          });
        continue;
      }
      const remainingMs = deadlineMs !== undefined ? deadlineMs - now() : undefined;
      if (remainingMs !== undefined && remainingMs <= 0) {
        deferredCount += candidates.length - idx;
        break;
      }
      try {
        await deleteBucketKey(candidateKey, remainingMs);
        await deleteGcMarker(row.state_key);
        reclaimed += 1;
      } catch {
        deferredCount += 1;
        // Rotate failed S3 delete behind newer markers so later sweeps retry without head-of-line blocking.
        await admin
          .execute(
            `UPDATE admin_coordination_state
                SET updated_at = ${dbNow}
              WHERE scope_id = ? AND namespace = ? AND state_key = ?`,
            [POINTER_SCOPE_ID, POINTER_NAMESPACE, row.state_key]
          )
          .catch(() => undefined);
      }
    }
    return { reclaimed, hasMore: hasMoreFetched || deferredCount > 0 };
  }

  async function readPointerAndTable(): Promise<{
    revision: number;
    recentMetadataEntries: RetainedMetadataEntry[];
    loaded: IcebergLoadedTable;
  }> {
    let row = await queryPointerRow();
    for (let attempt = 0; attempt < MAX_POINTER_RELOAD_ATTEMPTS; attempt += 1) {
      if (!row) {
        return {
          revision: 0,
          recentMetadataEntries: [],
          loaded: {
            metadata: createEmptyScheduledLogArchiveTableMetadata({
              tableUuid: config.tableUuid,
              location,
              storageGeneration: config.generation,
              lastUpdatedMs: config.activatedAt,
            }),
            metadataLocation: `${location}/metadata/v0-initial.metadata.json`,
          },
        };
      }
      const revision = Number(row.epoch_or_version);
      if (!Number.isSafeInteger(revision) || revision < 1) {
        throw new IcebergCatalogProtocolError('Invalid Iceberg catalog pointer revision');
      }
      const pointer = parsePointerJson(row.value_json, config);
      const key = objectKeyFromUri(config.bucket, pointer.metadataLocation);
      const object = await bucket.get(key);
      if (!object) {
        // A concurrent burst of commits past the retention window can retire an old metadata file
        // between reading the SQL pointer and fetching S3. Reload if the pointer revision moved.
        if (attempt + 1 < MAX_POINTER_RELOAD_ATTEMPTS) {
          const latestRow = await queryPointerRow();
          if (latestRow && Number(latestRow.epoch_or_version) !== revision) {
            row = latestRow;
            continue;
          }
        }
        throw new IcebergCatalogProtocolError('Referenced Iceberg metadata object is missing');
      }
      if (typeof object.size === 'number' && object.size > LOG_ICEBERG_CATALOG_MAX_RESPONSE_BYTES) {
        throw new IcebergBudgetError('Iceberg metadata object exceeds maximum size');
      }
      const buffer = await object.arrayBuffer();
      if (buffer.byteLength > LOG_ICEBERG_CATALOG_MAX_RESPONSE_BYTES) {
        throw new IcebergBudgetError('Iceberg metadata object exceeds maximum size');
      }
      const metadata = parseLogArchiveTableMetadata(new TextDecoder().decode(buffer));
      const fallbackTimestamp = metadata['last-updated-ms'] ?? 0;
      const entries: RetainedMetadataEntry[] =
        pointer.recentMetadataEntries && pointer.recentMetadataEntries.length > 0
          ? pointer.recentMetadataEntries
          : (pointer.recentMetadataLocations ?? [pointer.metadataLocation]).map((loc) => ({
              location: loc,
              committedAtMs: fallbackTimestamp,
            }));
      return {
        revision,
        recentMetadataEntries: entries,
        loaded: {
          metadata,
          metadataLocation: pointer.metadataLocation,
        },
      };
    }
    throw new IcebergCatalogProtocolError('Referenced Iceberg metadata object is missing');
  }

  return {
    async loadTable(): Promise<IcebergLoadedTable> {
      const { loaded } = await readPointerAndTable();
      return loaded;
    },

    async commit(update: IcebergCommit): Promise<IcebergLoadedTable> {
      if (access !== 'write') {
        throw new Error('log_iceberg_catalog_write_denied');
      }
      const current = await readPointerAndTable();
      const committedAtMs = now();
      const nextMetadata = applyLogArchiveIcebergCommit(current.loaded.metadata, update);
      const nextRevision = current.revision + 1;
      const candidateId = crypto.randomUUID();
      const nextLocation = `${location}/metadata/v${nextRevision}-${candidateId}.metadata.json`;
      const combinedEntries: RetainedMetadataEntry[] = [
        ...current.recentMetadataEntries,
        { location: nextLocation, committedAtMs },
      ];
      const graceCutoffMs = committedAtMs - METADATA_READER_GRACE_MS;
      const retiredLocations: string[] = [];
      const keptEntries: RetainedMetadataEntry[] = [];
      for (let idx = 0; idx < combinedEntries.length; idx += 1) {
        const entry = combinedEntries[idx];
        if (!entry) continue;
        const distanceFromHead = combinedEntries.length - idx;
        const withinMinimum = distanceFromHead <= MIN_RETAINED_METADATA_LOCATIONS;
        const withinGraceAndCap =
          distanceFromHead <= MAX_RETAINED_METADATA_LOCATIONS &&
          entry.committedAtMs > graceCutoffMs;
        if (withinMinimum || withinGraceAndCap) {
          keptEntries.push(entry);
        } else {
          retiredLocations.push(entry.location);
        }
      }
      if (current.revision > 0 && current.loaded.metadataLocation) {
        const retainedPreviousSet = new Set(
          keptEntries
            .filter((entry) => entry.location !== nextLocation)
            .map((entry) => entry.location)
        );
        const previousLogs = Array.isArray(nextMetadata['metadata-log'])
          ? nextMetadata['metadata-log']
          : [];
        nextMetadata['metadata-log'] = [
          ...previousLogs,
          {
            'timestamp-ms': current.loaded.metadata['last-updated-ms'],
            'metadata-file': current.loaded.metadataLocation,
          },
        ]
          .filter((item) => retainedPreviousSet.has(item['metadata-file']))
          .slice(-(MAX_RETAINED_METADATA_LOCATIONS - 1));
      }
      const nextKey = objectKeyFromUri(config.bucket, nextLocation);
      const serialized = serializeLogArchiveTableMetadata(nextMetadata);
      const bytes = new TextEncoder().encode(serialized);
      if (bytes.byteLength > LOG_ICEBERG_CATALOG_MAX_RESPONSE_BYTES) {
        throw new IcebergBudgetError('Updated Iceberg metadata exceeds maximum size');
      }
      const digest = await sha256Bytes(bytes);
      const identity = `iceberg-metadata:${config.tableUuid}:${nextRevision}`;
      const stagedMarkerKey = `${gcPrefix}staged:${candidateId}`;
      const stagedMarkerJson = JSON.stringify({
        kind: 'staged',
        location: nextLocation,
        createdAtMs: committedAtMs,
      } satisfies PendingMetadataGcMarker);
      await admin.execute(
        `INSERT INTO admin_coordination_state
           (scope_id, namespace, state_key, status, epoch_or_version, correlation_id, value_json, updated_at)
         VALUES (?, ?, ?, 'pending', ?, ?, ?, ${dbNow})
         ON CONFLICT (scope_id, namespace, state_key) DO NOTHING`,
        [
          POINTER_SCOPE_ID,
          POINTER_NAMESPACE,
          stagedMarkerKey,
          nextRevision,
          candidateId,
          stagedMarkerJson,
        ]
      );

      const written = await bucket.put(nextKey, bytes, {
        onlyIf: { etagDoesNotMatch: '*' },
        sha256: digest.raw,
        httpMetadata: { contentType: 'application/json' },
        customMetadata: {
          authrim_identity: identity,
          authrim_sha256: digest.hex,
        },
      });
      if (!written) {
        throw new IcebergCatalogConflictError('Iceberg metadata object conditional write failed');
      }

      // Persist durable retirement markers BEFORE removing retired locations from the pointer so a
      // failed S3 delete is always retried on later commits.
      for (const oldUri of retiredLocations) {
        const oldDigest = (await sha256Bytes(new TextEncoder().encode(oldUri))).hex;
        const retiredMarkerKey = `${gcPrefix}retired:${oldDigest}`;
        const retiredMarkerJson = JSON.stringify({
          kind: 'retired',
          location: oldUri,
          createdAtMs: committedAtMs,
        } satisfies PendingMetadataGcMarker);
        await admin.execute(
          `INSERT INTO admin_coordination_state
             (scope_id, namespace, state_key, status, epoch_or_version, correlation_id, value_json, updated_at)
           VALUES (?, ?, ?, 'pending', 0, NULL, ?, ${dbNow})
           ON CONFLICT (scope_id, namespace, state_key) DO NOTHING`,
          [POINTER_SCOPE_ID, POINTER_NAMESPACE, retiredMarkerKey, retiredMarkerJson]
        );
      }

      const keptLocations = keptEntries.map((entry) => entry.location);
      const pointerDoc: StoredCatalogPointer = {
        formatVersion: 1,
        tableUuid: config.tableUuid,
        storageGeneration: config.generation,
        metadataLocation: nextLocation,
        recentMetadataLocations: keptLocations,
        recentMetadataEntries: keptEntries,
      };
      const valueJson = JSON.stringify(pointerDoc);

      const casResult =
        current.revision === 0
          ? await admin.execute(
              `INSERT INTO admin_coordination_state
                 (scope_id, namespace, state_key, status, epoch_or_version, correlation_id, value_json, updated_at)
               VALUES (?, ?, ?, 'ready', 1, ?, ?, ${dbNow})
               ON CONFLICT (scope_id, namespace, state_key) DO NOTHING`,
              [
                POINTER_SCOPE_ID,
                POINTER_NAMESPACE,
                stateKey,
                String(nextMetadata['current-snapshot-id'] ?? ''),
                valueJson,
              ]
            )
          : await admin.execute(
              `UPDATE admin_coordination_state
                  SET status = 'ready',
                      epoch_or_version = ?,
                      correlation_id = ?,
                      value_json = ?,
                      updated_at = ${dbNow}
                WHERE scope_id = ? AND namespace = ? AND state_key = ? AND epoch_or_version = ?`,
              [
                nextRevision,
                String(nextMetadata['current-snapshot-id'] ?? ''),
                valueJson,
                POINTER_SCOPE_ID,
                POINTER_NAMESPACE,
                stateKey,
                current.revision,
              ]
            );

      if (casResult.rowsAffected !== 1) {
        try {
          await deleteBucketKey(nextKey, POST_COMMIT_GC_BUDGET_MS);
          await deleteGcMarker(stagedMarkerKey).catch(() => undefined);
        } catch {
          // Leave `stagedMarkerKey` in `admin_coordination_state` for automatic retry on later sweeps.
        }
        throw new IcebergCatalogConflictError('Iceberg catalog pointer CAS conflict');
      }

      await deleteGcMarker(stagedMarkerKey).catch(() => undefined);
      await sweepPendingMetadataDeletes({
        deadlineMs: now() + POST_COMMIT_GC_BUDGET_MS,
      }).catch(() => undefined);

      return {
        metadata: nextMetadata,
        metadataLocation: nextLocation,
      };
    },

    async sweepPendingMetadata(options?: {
      limit?: number;
      deadlineMs?: number;
    }): Promise<{ reclaimed: number; hasMore: boolean }> {
      if (access !== 'write') {
        throw new Error('log_iceberg_catalog_write_denied');
      }
      return sweepPendingMetadataDeletes(options);
    },
  };
}
