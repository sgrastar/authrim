/**
 * Log Storage Settings Category
 *
 * Where audit and security log rows live over time.
 * API: GET/PATCH /api/admin/platform/settings/log-storage
 * Config Level: platform
 */

import type { CategoryMeta, SettingMeta } from '../../utils/settings-manager';

export interface LogStorageSettings {
  /** Days log rows stay in D1 before they move to R2; 0 keeps them in D1 */
  'log-storage.d1_retention_days': number;
  /** Data files of the log archive read at once by the admin log screens (1 reads one at a time) */
  'log-storage.archive_read_concurrency': number;
  /** Which engine reads the log archive for the admin log screens */
  'log-storage.archive_query_engine': string;
  /** Whether the admin log screens also read the cold archive table (days the cold transfer completed) */
  'log-storage.archive_cold_read': string;
  /** Whether the maintenance copies closed days of the hot archive table into the cold one */
  'log-storage.archive_cold_transfer': string;
  /** Seconds of each minute the maintenance may spend on the archive table's snapshot clean-up */
  'log-storage.archive_snapshot_maintenance_seconds': number;
}

export const LOG_STORAGE_SETTINGS_META: Record<keyof LogStorageSettings, SettingMeta> = {
  'log-storage.d1_retention_days': {
    key: 'log-storage.d1_retention_days',
    type: 'number',
    // Off everywhere until the admin screens and APIs read archived rows from R2; setup then
    // turns it on (7) for new environments.
    default: 0,
    label: 'Days in D1',
    description:
      'Audit and security log rows older than this many days move from D1 to R2 as whole rows and are kept there until they expire. The admin screens and APIs read D1 only for now, so moved rows are not shown there. 0 keeps every row in D1.',
    visibility: 'admin',
    min: 0,
    max: 3650,
    integer: true,
  },
  'log-storage.archive_read_concurrency': {
    key: 'log-storage.archive_read_concurrency',
    type: 'number',
    default: 4,
    envKey: 'AUTHRIM_LOG_ARCHIVE_READ_CONCURRENCY',
    label: 'Archive read concurrency',
    description:
      'How many data files of the log archive in R2 the admin log screens read at the same time. Higher values answer faster when many files are involved; 1 reads one at a time. The read limits for rows, bytes and time do not change.',
    visibility: 'admin',
    min: 1,
    max: 8,
    integer: true,
  },
  'log-storage.archive_query_engine': {
    key: 'log-storage.archive_query_engine',
    type: 'enum',
    enum: ['current', 'r2_sql'],
    default: 'current',
    envKey: 'AUTHRIM_LOG_ARCHIVE_QUERY_ENGINE',
    label: 'Archive query engine',
    description:
      'How the admin log screens read the log archive in R2. Only the remote pipeline mode honours r2_sql; the scheduled mode and local staging always use current. current opens the data files in the Worker. r2_sql asks the R2 SQL service instead: it needs the R2 SQL read token on the deployment, always reads the latest data (a listing is eventually consistent), and has no 128-file limit. Without the token, r2_sql reads fail until the setting is changed back.',
    visibility: 'admin',
  },
  'log-storage.archive_cold_read': {
    key: 'log-storage.archive_cold_read',
    type: 'enum',
    enum: ['off', 'on'],
    default: 'off',
    envKey: 'AUTHRIM_LOG_ARCHIVE_COLD_READ',
    label: 'Read the cold archive',
    description:
      'When on, a day the cold transfer has completed is read from the cold archive table instead of the hot one (a day is read from one table only). Both query engines honour it (r2_sql reads the cold bucket through its own R2 SQL client, with LOG_ARCHIVE_COLD_R2_SQL_READ_TOKEN or else the hot bucket token). Leave it off until the cold transfer is on and late-arriving rows are re-copied: a row that reaches the hot table after its day was copied is not shown while this is on.',
    visibility: 'admin',
  },
  'log-storage.archive_cold_transfer': {
    key: 'log-storage.archive_cold_transfer',
    type: 'enum',
    enum: ['off', 'on'],
    default: 'off',
    envKey: 'AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER',
    label: 'Copy closed days to the cold archive',
    description:
      'When on, the maintenance copies each closed UTC day of the hot log archive table into the cold archive table, and later copies rows that reach the hot table after their day was copied. It needs the Pipelines mode and a configured cold archive, and the cold archive reclamation (which deletes unreferenced cold files) only runs while it is on. It does not change what the log screens read: that is the setting to read the cold archive.',
    visibility: 'admin',
  },
  'log-storage.archive_snapshot_maintenance_seconds': {
    key: 'log-storage.archive_snapshot_maintenance_seconds',
    type: 'number',
    default: 30,
    envKey: 'AUTHRIM_LOG_ARCHIVE_SNAPSHOT_MAINTENANCE_SECONDS',
    label: 'Snapshot clean-up time per minute',
    description:
      'How many seconds of each minute the maintenance may spend recording and expiring old snapshots of the log archive table. The clean-up stops earlier when nothing is left to do. A higher value clears a backlog of snapshots faster and delays the other work of the same minute by as much. No step of the clean-up starts later than 40 seconds after the run began, except that the clean-up always gets its first 10 seconds (or this value, when lower).',
    visibility: 'admin',
    min: 5,
    max: 40,
    integer: true,
  },
};

export const LOG_STORAGE_CATEGORY_META: CategoryMeta = {
  category: 'log-storage',
  label: 'Log Storage',
  description: 'How long log rows stay in D1 before they move to R2',
  settings: LOG_STORAGE_SETTINGS_META,
};

export const LOG_STORAGE_DEFAULTS: LogStorageSettings = {
  'log-storage.d1_retention_days': 0,
  'log-storage.archive_read_concurrency': 4,
  'log-storage.archive_query_engine': 'current',
  'log-storage.archive_cold_read': 'off',
  'log-storage.archive_cold_transfer': 'off',
  'log-storage.archive_snapshot_maintenance_seconds': 30,
};
