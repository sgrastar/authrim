import {
  listMigrationsAfterFreshBaseline,
  readRenderedMigrationSql,
} from '../../../../test/helpers/migration-source.mjs';
import { execFileSync } from 'node:child_process';
import {
  postgresTestContainerStartArgs,
  postgresTestContainerStopArgs,
} from '../../../../scripts/postgres-test-container';

import { setTimeout } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';

it('applies consolidated core and pii PostgreSQL migrations with trigger-free dynamic group tables', async () => {
  const container = `authrim-service-groups-test-${process.pid}`;
  const docker = (args: string[], input?: string) =>
    execFileSync('docker', args, {
      input,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  const sql = (database: string, input: string) =>
    docker(
      [
        'exec',
        '-i',
        container,
        'psql',
        // The image's temporary init server accepts Unix sockets, then shuts down.
        // Only the final server listens on TCP; use it for readiness and migrations.
        '-h',
        '127.0.0.1',
        '-U',
        'postgres',
        '-d',
        database,
        '-XAt',
        '-v',
        'ON_ERROR_STOP=1',
      ],
      input
    );
  try {
    docker(postgresTestContainerStartArgs(container, ['POSTGRES_HOST_AUTH_METHOD=trust']));
    for (let attempt = 0; ; attempt++) {
      try {
        sql('postgres', 'SELECT 1');
        break;
      } catch (error) {
        if (attempt >= 100) throw error;
        await setTimeout(100);
      }
    }
    const streams = {
      core: [
        '001_0_5_0_core_baseline.sql',
        ...listMigrationsAfterFreshBaseline(
          new URL('../../../../migrations/core/postgresql/', import.meta.url),
          '0.5.0'
        ),
      ],
      pii: [
        '001_0_5_0_pii_baseline.sql',
        ...listMigrationsAfterFreshBaseline(
          new URL('../../../../migrations/pii/postgresql/', import.meta.url),
          '0.5.0'
        ),
      ],
    };
    for (const [family, files] of Object.entries(streams)) {
      sql('postgres', `CREATE DATABASE ${family}`);
      for (const file of files) {
        sql(
          family,
          renderPortableMigrationSql(
            readRenderedMigrationSql(
              new URL(`../../../../migrations/${family}/postgresql/`, import.meta.url),
              `${file}`
            ),
            'postgres'
          )
        );
      }
      expect(sql(family, 'SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal')).toBe('0');
    }
    expect(
      sql(
        'core',
        "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('dynamic_group_rules', 'dynamic_group_evaluations', 'core_coordination_state')"
      )
    ).toBe('3');
    expect(
      sql(
        'pii',
        "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'pii_coordination_state'"
      )
    ).toBe('1');
  } finally {
    docker(postgresTestContainerStopArgs(container));
  }
}, 60_000);
