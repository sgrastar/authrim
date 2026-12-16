/**
 * Core and PII databases on files (every current D1 migration on SQLite), each opened through as
 * many INDEPENDENT connections as a test asks for (`PRAGMA foreign_keys = ON` on each), each
 * connection behind the real D1Adapter over a D1-like binding: a batch commits as one
 * transaction, then `expectedRowsAffected` is checked (D1's post-commit row-count model; a SQL
 * error rolls the batch back). `hooked` puts test hooks in front of one connection's batches.
 */
// @ts-expect-error node:sqlite is available in the required runtime but this package omits Node types.
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import { renderPortableMigrationSql } from '../../../migrations/sql-portability';
import { ensureDatabaseAdapter } from '../../../db/adapter-source';
import type { DatabaseAdapter, PreparedStatement } from '../../../db/adapter';

export interface Sqlite {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): { changes: number | bigint };
  };
  close(): void;
}

const MIGRATIONS = new URL('../../../../../../migrations/', import.meta.url);

class Statement {
  constructor(
    private readonly db: Sqlite,
    private readonly sql: string,
    private readonly values: unknown[] = []
  ) {}
  bind(...values: unknown[]): Statement {
    return new Statement(
      this.db,
      this.sql,
      values.map((value) => value ?? null)
    );
  }
  private wrap<T>(run: () => T): T {
    try {
      return run();
    } catch (error) {
      throw new Error(`D1_ERROR: ${(error as Error).message}`, { cause: error });
    }
  }
  async first<T>(): Promise<T | null> {
    return this.wrap(
      () => (this.db.prepare(this.sql).get(...this.values) as T | undefined) ?? null
    );
  }
  async all<T>() {
    return this.wrap(() => ({
      success: true,
      results: this.db.prepare(this.sql).all(...this.values) as T[],
      meta: {},
    }));
  }
  runSync() {
    return this.wrap(() => {
      const result = this.db.prepare(this.sql).run(...this.values);
      return {
        success: true,
        results: [],
        meta: { changes: Number(result.changes), last_row_id: 0 },
      };
    });
  }
  async run() {
    return this.runSync();
  }
}

/** A D1-like binding over one connection (for a test that wraps it before the adapter). */
export function d1Binding(db: Sqlite): unknown {
  return binding(db);
}

function binding(db: Sqlite): unknown {
  return {
    prepare: (sql: string) => new Statement(db, sql),
    batch: async (statements: Statement[]) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map((statement) => statement.runSync());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    exec: async (sql: string) => {
      db.exec(sql);
      return { count: 0, duration: 0 };
    },
  };
}

export interface Connection {
  db: Sqlite;
  adapter: DatabaseAdapter;
}

export interface TwoConnectionStores {
  /** A new, independent connection to the Core database (the request's own). */
  core(): Connection;
  /** A new, independent connection to the PII database. */
  pii(): Connection;
  close(): void;
}

const FAMILIES = ['core', 'pii'] as const;
type Family = (typeof FAMILIES)[number];

/**
 * The migrated databases' bytes, built once per tenant in a test file's worker. Running every
 * migration is the whole cost of a store (the Core stream alone is some 600 KB of SQL: about a
 * second on an idle machine, over ten on a loaded CI runner, which is the hook timeout), so a
 * test gets a copy of the files instead of its own migration run.
 */
const migrated = new Map<string, Record<Family, Uint8Array>>();

function migratedDatabases(tenantId: string): Record<Family, Uint8Array> {
  const known = migrated.get(tenantId);
  if (known) return known;
  const dir = mkdtempSync(join(tmpdir(), 'existing-user-update-template-'));
  try {
    const images = {} as Record<Family, Uint8Array>;
    for (const family of FAMILIES) {
      const path = join(dir, `${family}.sqlite`);
      const db = new DatabaseSync(path) as Sqlite;
      try {
        for (const sql of readCurrentStreamSql(new URL(`${family}/d1/`, MIGRATIONS)))
          db.exec(renderPortableMigrationSql(sql, 'sqlite'));
        if (family === 'core')
          db.prepare(
            `INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
             SELECT ?, ?, ?, ?, 1, 1 WHERE NOT EXISTS (SELECT 1 FROM tenants WHERE id = ?)`
          ).run(tenantId, `code-${tenantId}`, `key-${tenantId}`, `Tenant ${tenantId}`, tenantId);
      } finally {
        // Closed before it is read: the file is then the whole database (no journal beside it).
        db.close();
      }
      images[family] = readFileSync(path);
    }
    migrated.set(tenantId, images);
    return images;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Runs the migrations for `tenantId` ahead of the tests (a `beforeAll` with a timeout of its
 * own), so that no test's `beforeEach` pays for them inside the default hook timeout.
 */
export function prepareTwoConnectionStores(tenantId: string): void {
  migratedDatabases(tenantId);
}

export function twoConnectionStores(tenantId: string): TwoConnectionStores {
  const images = migratedDatabases(tenantId);
  const dir = mkdtempSync(join(tmpdir(), 'existing-user-update-'));
  const paths = { core: join(dir, 'core.sqlite'), pii: join(dir, 'pii.sqlite') };
  for (const family of FAMILIES) writeFileSync(paths[family], images[family]);
  const open: Sqlite[] = [];
  const connect = (family: Family): Connection => {
    const db = new DatabaseSync(paths[family]) as Sqlite;
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 2000');
    open.push(db);
    return { db, adapter: ensureDatabaseAdapter(binding(db) as never, `test-${family}`) };
  };
  return {
    core: () => connect('core'),
    pii: () => connect('pii'),
    close() {
      for (const db of open.splice(0)) db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A hook in front of a connection's next matching batch. */
export interface BatchHook {
  when: (statements: readonly PreparedStatement[]) => boolean;
  /** Runs first (a pause, a concurrent request). */
  before?: () => Promise<void>;
  /**
   * `fail`: the batch is never sent and the call throws (no acknowledgement, nothing applied);
   * `lose_ack`: the batch commits, then the call throws (the acknowledgement was lost).
   */
  mode?: 'fail' | 'lose_ack';
  /** Runs after the batch was sent (or refused), before the call returns or throws. */
  after?: () => Promise<void> | void;
}

export interface HookedAdapter {
  adapter: DatabaseAdapter;
  on(hook: BatchHook): void;
  /** Every call fails (the database cannot be reached) while true. */
  down: { value: boolean };
  /** The next `value` reads fail (a transient read error). */
  failReads: { value: number };
}

export function hooked(inner: DatabaseAdapter): HookedAdapter {
  const hooks: BatchHook[] = [];
  const down = { value: false };
  const failReads = { value: 0 };
  const guard = () => {
    if (down.value) throw new Error('database_unreachable');
  };
  const read = () => {
    guard();
    if (failReads.value > 0) {
      failReads.value -= 1;
      throw new Error('read_failed');
    }
  };
  /** Runs one write (a batch, or `execute` as a batch of one) through the first matching hook. */
  const write = async <T>(statements: PreparedStatement[], send: () => Promise<T>): Promise<T> => {
    guard();
    const index = hooks.findIndex((hook) => hook.when(statements));
    if (index < 0) return send();
    const [hook] = hooks.splice(index, 1);
    await hook.before?.();
    if (hook.mode === 'fail') {
      await hook.after?.();
      throw new Error('network_error');
    }
    if (hook.mode === 'lose_ack') {
      await send();
      await hook.after?.();
      throw new Error('network_error');
    }
    try {
      return await send();
    } finally {
      await hook.after?.();
    }
  };
  const adapter = Object.create(inner) as DatabaseAdapter;
  Object.assign(adapter, {
    async query(sql: string, params?: unknown[], options?: unknown) {
      read();
      return inner.query(sql, params, options as never);
    },
    async queryOne(sql: string, params?: unknown[], options?: unknown) {
      read();
      return inner.queryOne(sql, params, options as never);
    },
    async execute(sql: string, params?: unknown[]) {
      return write([{ sql, params: params ?? [] }], () => inner.execute(sql, params));
    },
    async batch(statements: PreparedStatement[], options?: { retry?: boolean }) {
      return write(statements, () => inner.batch(statements, options));
    },
  });
  return { adapter, on: (hook) => hooks.push(hook), down, failReads };
}

/** A pause a test opens: `arrived` resolves when the paused code reaches it. */
export function pause() {
  let open!: () => void;
  let reached!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const arrived = new Promise<void>((resolve) => (reached = resolve));
  return {
    arrived,
    open,
    wait: async () => {
      reached();
      await opened;
    },
  };
}

/** The unit a batch is, by its statements (existing-user-update.ts). */
export const unit = {
  leaseAcquire: (s: readonly PreparedStatement[]) =>
    s.length === 1 && /UPDATE identity_accounts SET metadata_json = \?\s+WHERE/.test(s[0].sql),
  // The Core unit's batch (the audit marker with the account's statements; not a lone write).
  core: (s: readonly PreparedStatement[]) =>
    s.length > 1 &&
    s.some((statement) => statement.sql.includes('INSERT INTO idempotency_records')),
  references: (s: readonly PreparedStatement[]) =>
    /UPDATE identity_accounts[\s\S]*metadata_json = \?, updated_at = CASE/.test(
      s.at(-1)?.sql ?? ''
    ),
  piiWrite: (s: readonly PreparedStatement[]) =>
    s.length === 1 && /UPDATE account_pii_records\s+SET email = \?/.test(s[0].sql),
  piiBump: (s: readonly PreparedStatement[]) =>
    s.length === 1 && /UPDATE account_pii_records SET version = \?/.test(s[0].sql),
};
