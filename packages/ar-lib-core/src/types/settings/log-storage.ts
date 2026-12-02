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
};
