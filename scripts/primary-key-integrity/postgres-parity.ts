import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  MIGRATION_STREAM_CONTRACTS,
  type MigrationSchemaFamily,
  type MigrationStreamId,
} from '../../packages/ar-lib-core/src/services/control-plane/migration-stream-contract.js';
import { readReleaseMigrationManifest } from '../../packages/setup/src/core/release-migrations.js';

export interface ParsedPostgresStreamObjects {
  streamId: MigrationStreamId;
  family: MigrationSchemaFamily;
  tables: string[];
  views: string[];
  triggers: string[];
  functions: string[];
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--[^\n]*/gu, '').replace(/\/\*[\s\S]*?\*\//gu, '');
}

export function parsePostgresStreamSql(
  streamId: MigrationStreamId,
  family: MigrationSchemaFamily,
  sqlFiles: readonly string[]
): ParsedPostgresStreamObjects {
  const tables = new Set<string>();
  const views = new Set<string>();
  const triggers = new Set<string>();
  const triggerTables = new Map<string, string>();
  const functions = new Set<string>();

  for (const rawSql of sqlFiles) {
    const sql = stripSqlComments(rawSql);

    const createTriggerOnTablePattern =
      /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\s+(?:"([a-zA-Z0-9_]+)"|([a-zA-Z0-9_]+))[\s\S]*?\bON\s+(?:(?:public|"public")\.)?(?:"([a-zA-Z0-9_]+)"|([a-zA-Z0-9_]+))/giu;
    for (const match of sql.matchAll(createTriggerOnTablePattern)) {
      const triggerName = match[1] ?? match[2];
      const tableName = match[3] ?? match[4];
      if (triggerName && tableName) {
        triggerTables.set(triggerName, tableName);
      }
    }

    const ddlPattern =
      /\b(CREATE|DROP)\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?(TABLE|VIEW|TRIGGER|FUNCTION)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:(?:public|"public")\.)?(?:"([a-zA-Z0-9_]+)"|([a-zA-Z0-9_]+))/giu;

    for (const match of sql.matchAll(ddlPattern)) {
      const action = match[1]?.toUpperCase();
      const kind = match[2]?.toUpperCase();
      const name = match[3] ?? match[4];
      if (!action || !kind || !name) continue;

      const targetSet =
        kind === 'TABLE'
          ? tables
          : kind === 'VIEW'
            ? views
            : kind === 'TRIGGER'
              ? triggers
              : functions;

      if (action === 'CREATE') {
        targetSet.add(name);
      } else {
        targetSet.delete(name);
        if (kind === 'TABLE') {
          for (const [trg, tbl] of triggerTables.entries()) {
            if (tbl === name) {
              triggers.delete(trg);
              triggerTables.delete(trg);
            }
          }
        } else if (kind === 'TRIGGER') {
          triggerTables.delete(name);
        }
      }
    }
  }

  return {
    streamId,
    family,
    tables: [...tables].sort(),
    views: [...views].sort(),
    triggers: [...triggers].sort(),
    functions: [...functions].sort(),
  };
}

export function inspectPostgresStreams(repositoryRoot: string): ParsedPostgresStreamObjects[] {
  const manifestPath = resolve(repositoryRoot, 'migrations/release-manifest.draft.json');
  const manifest = readReleaseMigrationManifest(manifestPath);
  const results: ParsedPostgresStreamObjects[] = [];

  for (const contract of MIGRATION_STREAM_CONTRACTS) {
    if (contract.dialect !== 'postgresql') continue;
    const manifestStream = manifest.streams.find((stream) => stream.id === contract.id);
    const files = (manifestStream?.files ?? []).map((entry) =>
      readFileSync(resolve(repositoryRoot, 'migrations', contract.directory, entry.path), 'utf8')
    );
    results.push(parsePostgresStreamSql(contract.id, contract.schemaFamily, files));
  }

  return results;
}
