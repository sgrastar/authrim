import { ColdArchiveReader, type OpenedColdArchive } from '@authrim/ar-lib-logging/iceberg';
import type { DatabaseAdapter } from '../db/adapter';
import {
  resolvePlatformSettingsWithSources,
  type EffectiveSettingsEnv,
} from './effective-settings';
import {
  coldArchiveTouched,
  openColdArchive,
  resolveColdArchiveConfig,
} from './log-archive-cold-archive';
import type { Env } from '../types/env';

/**
 * The archive is read from two tables: a UTC day the cold transfer has completed
 * (`admin_coordination_state` `namespace = 'log_cold_day_marker'`, `status = 'complete'`) is read
 * from the cold table ONLY, every other day from the hot table ONLY. One side per day means a row
 * can never be listed twice, and the hot copy of a completed day may be deleted later without
 * changing what is read.
 */
export const DAY_MS = 86_400_000;
/** The far end of an unbounded window (exclusive). */
export const WINDOW_END = Number.MAX_SAFE_INTEGER;

export function coldDayMarkerScopeId(tables: {
  hotTableUuid: string;
  coldTableUuid: string;
}): string {
  return `${tables.hotTableUuid}:${tables.coldTableUuid}`;
}

export function encodeColdDayMarkerKey(dayStartMs: number): string {
  return String(Math.max(0, Math.trunc(dayStartMs))).padStart(16, '0');
}

export interface DayRun {
  from: number;
  to: number;
}
export interface ReadSegment {
  kind: 'hot' | 'cold';
  /** Inclusive start, exclusive end (epoch ms). */
  from: number;
  to: number;
}

/** Adjacent completed days as one run (`to` exclusive). */
export function mergeDays(days: readonly number[]): DayRun[] {
  const runs: DayRun[] = [];
  for (const day of [...days].sort((a, b) => a - b)) {
    const last = runs[runs.length - 1];
    if (last && last.to === day) last.to = day + DAY_MS;
    else runs.push({ from: day, to: day + DAY_MS });
  }
  return runs;
}

/** The window cut into hot and cold parts, newest first. `runs` are completed days. */
export function planSegments(
  lo: number,
  hiExclusive: number,
  runs: readonly DayRun[]
): ReadSegment[] {
  const out: ReadSegment[] = [];
  let cursor = lo;
  for (const run of [...runs].sort((a, b) => a.from - b.from)) {
    const from = Math.max(run.from, lo);
    const to = Math.min(run.to, hiExclusive);
    if (from >= to) continue;
    if (cursor < from) out.push({ kind: 'hot', from: cursor, to: from });
    out.push({ kind: 'cold', from, to });
    cursor = to;
  }
  if (cursor < hiExclusive) out.push({ kind: 'hot', from: cursor, to: hiExclusive });
  return out.reverse();
}

/** The window's end (exclusive) from a scope's inclusive `toMs`. */
export function windowBounds(fromMs: number | undefined, toMs: number | undefined) {
  return {
    lo: fromMs ?? 0,
    hi: toMs === undefined || toMs >= WINDOW_END ? WINDOW_END : toMs + 1,
  };
}

/** Completed days that touch [lo, hi), merged into runs. One admin query. */
export async function loadCompleteRuns(
  admin: DatabaseAdapter,
  tables: { hotTableUuid: string; coldTableUuid: string },
  lo: number,
  hi: number
): Promise<DayRun[]> {
  const rows = await admin.query<{ state_key: string }>(
    `SELECT state_key FROM admin_coordination_state
     WHERE scope_id=? AND namespace='log_cold_day_marker' AND status='complete'
       AND state_key>=? AND state_key<? ORDER BY state_key`,
    [
      coldDayMarkerScopeId(tables),
      encodeColdDayMarkerKey(Math.floor(lo / DAY_MS) * DAY_MS),
      encodeColdDayMarkerKey(hi),
    ],
    { consistencyClass: 'primary_required' }
  );
  return mergeDays(rows.map((row) => Number(row.state_key)));
}

/** Short stable hash of the runs inside the window: a cursor is valid only while it is the same. */
export function runsVersion(runs: readonly DayRun[], lo: number, hi: number): string {
  let hash = 5381;
  for (const run of runs) {
    const text = `${Math.max(run.from, lo)}-${Math.min(run.to, hi)};`;
    for (let i = 0; i < text.length; i++) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

/** What a composite cursor carries in its snapshot slot. `null`: that side is not pinned yet. */
export interface CompositePin {
  hot: string | null;
  cold: string | null;
  version: string;
}
const PIN_PATTERN = /^c1\.(\d{1,20}|-)\.(\d{1,20}|-)\.([0-9a-z]{1,8})$/;
export function encodeCompositePin(pin: CompositePin): string {
  return `c1.${pin.hot ?? '-'}.${pin.cold ?? '-'}.${pin.version}`;
}
/** Null when the value is not a composite pin (a plain snapshot id, or nothing). */
export function parseCompositePin(value: string | undefined): CompositePin | null {
  const match = value === undefined ? null : PIN_PATTERN.exec(value);
  if (!match) return null;
  return {
    hot: match[1] === '-' ? null : match[1],
    cold: match[2] === '-' ? null : match[2],
    version: match[3],
  };
}

/** The cold table as the reader sees it: its identity and a lazy, pinned-per-call opener. */
export interface ColdReadSource {
  tableUuid: string;
  open(pinnedSnapshotId?: string): Promise<OpenedColdArchive>;
}

type ColdReadEnv = EffectiveSettingsEnv & { AUTHRIM_LOG_ARCHIVE_COLD_READ?: string };

type ColdTransferEnv = EffectiveSettingsEnv & { AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER?: string };

/**
 * Whether the hot -> cold transfer is switched on, and where the answer came from: KV override,
 * else the environment variable, else off. A failed settings read keeps the variable.
 * `fresh` skips the cache (a status read right after a save).
 */
export async function archiveColdTransferSetting(
  env: ColdTransferEnv,
  options: { fresh?: boolean } = {}
): Promise<{ selected: 'on' | 'off'; source: 'kv' | 'env' | 'default' }> {
  const key = 'log-storage.archive_cold_transfer';
  try {
    const { values, sources } = await resolvePlatformSettingsWithSources(
      env,
      'log-storage',
      options.fresh ? { fresh: true } : {}
    );
    const source = sources[key];
    return {
      selected: values[key] === 'on' ? 'on' : 'off',
      source: source === 'kv' || source === 'env' ? source : 'default',
    };
  } catch {
    const fromEnv = env.AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER;
    return {
      selected: fromEnv === 'on' ? 'on' : 'off',
      source: fromEnv === 'on' || fromEnv === 'off' ? 'env' : 'default',
    };
  }
}

/** KV override, else the environment variable, else off; a failed settings read keeps the variable. */
export async function archiveColdReadSetting(env: ColdReadEnv): Promise<'on' | 'off'> {
  try {
    const { values } = await resolvePlatformSettingsWithSources(env, 'log-storage', {});
    return values['log-storage.archive_cold_read'] === 'on' ? 'on' : 'off';
  } catch {
    return env.AUTHRIM_LOG_ARCHIVE_COLD_READ === 'on' ? 'on' : 'off';
  }
}

/**
 * The cold source for this deployment, or undefined while cold reading is off or not possible.
 * The table is opened lazily, so a read that never reaches a completed day costs nothing extra.
 * Cold table lineage is deliberately not checked against a read watermark: the hot table needs
 * one because its snapshots are expired by maintenance that a pinned page must outlive, while the
 * cold table's destructive paths (erasure sweeps, the reaper) detect a restore themselves and the
 * reader pins the table uuid, schema, physical fingerprint and the snapshot.
 */
export function createColdReadSource(env: Env): ColdReadSource | undefined {
  if (!coldArchiveTouched(env)) return undefined;
  const config = resolveColdArchiveConfig(env);
  if (!config) return undefined;
  return {
    tableUuid: config.tableUuid,
    open: async (pinned) => {
      const archive = await openColdArchive(env, config);
      return new ColdArchiveReader({ catalog: archive.catalog, store: archive.store }).open(pinned);
    },
  };
}
