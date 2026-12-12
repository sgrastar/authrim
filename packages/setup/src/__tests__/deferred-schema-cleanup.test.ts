import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { renderPortableMigrationSql } from '../core/sql-portability.js';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

interface StreamFixture {
  baseline?: string;
  streamDir?: string;
  label: string;
  removedTables: readonly string[];
  retainedTables: readonly string[];
}

const STREAMS: readonly StreamFixture[] = [
  {
    label: 'migrations/core/d1/001_0_4_0_core_baseline.sql',
    baseline: 'migrations/core/d1/001_0_4_0_core_baseline.sql',
    removedTables: [
      'support_operation_break_glass_reveals',
      'support_operation_break_glass_requests',
      'identifier_change_notification_outbox',
      'websocket_subscriptions',
      'trust_groups',
      'linked_identities',
      'subject_identifiers',
      'verified_attributes',
    ],
    retainedTables: [
      'account_routing_outbox',
      'plugin_hook_outbox',
      'user_verified_attributes',
      'attribute_verifications',
    ],
  },
  {
    label: 'migrations/admin/d1/001_0_4_0_admin_baseline.sql',
    baseline: 'migrations/admin/d1/001_0_4_0_admin_baseline.sql',
    removedTables: [
      'recovery_set_artifacts',
      'restore_validation_jobs',
      'recovery_sets',
      'quota_usage_snapshots',
      'quota_policies',
      'retention_cleanup_jobs',
      'federation_trust_rank_profiles',
      'federation_trust_fail_policies',
      'persistent_identifier_values',
      'tenant_database_migration_job_targets',
      'tenant_database_migration_jobs',
      'tenant_database_slot_audit_events',
      'tenant_database_slots',
    ],
    retainedTables: ['logging_quota_policies', 'admin_users', 'admin_sessions'],
  },
  {
    label: 'migrations/control/d1',
    streamDir: 'migrations/control/d1',
    removedTables: [
      'control_lookup_rebalance_bucket_targets',
      'control_lookup_rebalance_batches',
      'control_lookup_retention_targets',
      'control_lookup_retention_operations',
    ],
    retainedTables: [
      'control_lookup_bucket_assignments',
      'control_lookup_shards',
      'control_governance_projections',
      'control_environments',
    ],
  },
];

function migration(path: string): string {
  const sql = readFileSync(resolve(REPO_ROOT, path), 'utf8')
    .replaceAll('__AUTHRIM_NOW_EPOCH_SECONDS__', '1')
    .replaceAll('__AUTHRIM_NOW_EPOCH_MILLISECONDS__', '1000');
  return renderPortableMigrationSql(sql, 'sqlite');
}

function schemaObjectNames(db: DatabaseSync): Set<string> {
  return new Set(
    (
      db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all() as Array<{
        name: string;
      }>
    ).map(({ name }) => name)
  );
}

describe('final baseline deferred schema cleanup', () => {
  for (const stream of STREAMS) {
    it(`omits deferred tables and retains canonical replacements in ${stream.label}`, () => {
      const db = new DatabaseSync(':memory:');
      db.exec('PRAGMA foreign_keys = ON;');
      if (stream.streamDir) {
        for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, stream.streamDir))) {
          db.exec(sql);
        }
        db.exec('PRAGMA foreign_keys = ON;');
      } else if (stream.baseline) {
        db.exec(migration(stream.baseline));
      }

      const schemaObjects = schemaObjectNames(db);
      for (const table of stream.removedTables) {
        expect(schemaObjects.has(table), table).toBe(false);
        const tableIdentifier = new RegExp(
          `(^|[^a-z0-9_])${table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9_]|$)`,
          'i'
        );
        const staleReferences = (
          db
            .prepare(
              `SELECT type, name, sql
                 FROM sqlite_schema
                WHERE type IN ('index', 'trigger', 'view')
                  AND sql IS NOT NULL`
            )
            .all() as Array<{ type: string; name: string; sql: string }>
        ).filter(({ sql }) => tableIdentifier.test(sql));
        expect(staleReferences, table).toEqual([]);
      }
      for (const table of stream.retainedTables) {
        expect(schemaObjects.has(table), table).toBe(true);
      }

      db.close();
    });
  }
});
