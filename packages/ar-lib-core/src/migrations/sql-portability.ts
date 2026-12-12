export type MigrationSqlDialect = 'sqlite' | 'postgres' | 'mysql';

export const PORTABLE_SQL_NOW_EPOCH_SECONDS = '__AUTHRIM_NOW_EPOCH_SECONDS__';
export const PORTABLE_SQL_NOW_EPOCH_MILLISECONDS = '__AUTHRIM_NOW_EPOCH_MILLISECONDS__';
export const PORTABLE_SQL_NOW_PRECISE_EPOCH_MILLISECONDS =
  '__AUTHRIM_NOW_PRECISE_EPOCH_MILLISECONDS__';
export const SQLITE_PRECISE_EPOCH_MILLISECONDS_EXPRESSION =
  "(CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))";

type PortableSqlExpressions = {
  nowEpochSeconds: string;
  nowEpochMilliseconds: string;
};

const DIALECT_EXPRESSIONS: Record<MigrationSqlDialect, PortableSqlExpressions> = {
  sqlite: {
    nowEpochSeconds: 'unixepoch()',
    nowEpochMilliseconds: '(unixepoch() * 1000)',
  },
  postgres: {
    nowEpochSeconds: 'CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) AS BIGINT)',
    nowEpochMilliseconds: 'CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS BIGINT)',
  },
  mysql: {
    nowEpochSeconds: 'CAST(UNIX_TIMESTAMP() AS SIGNED)',
    nowEpochMilliseconds: 'CAST(UNIX_TIMESTAMP() * 1000 AS SIGNED)',
  },
};

export function getPortableSqlExpressions(dialect: MigrationSqlDialect): PortableSqlExpressions {
  return DIALECT_EXPRESSIONS[dialect];
}

export function renderPortableMigrationSql(sql: string, dialect: MigrationSqlDialect): string {
  const expressions = getPortableSqlExpressions(dialect);

  // Keep the legacy token's rendering immutable for existing migration artifacts.
  const preciseMilliseconds =
    dialect === 'sqlite'
      ? SQLITE_PRECISE_EPOCH_MILLISECONDS_EXPRESSION
      : expressions.nowEpochMilliseconds;
  return sql
    .replaceAll(PORTABLE_SQL_NOW_PRECISE_EPOCH_MILLISECONDS, preciseMilliseconds)
    .replaceAll(PORTABLE_SQL_NOW_EPOCH_MILLISECONDS, expressions.nowEpochMilliseconds)
    .replaceAll(PORTABLE_SQL_NOW_EPOCH_SECONDS, expressions.nowEpochSeconds);
}

/**
 * Portable 64-bit integer SUM expression across SQLite, PostgreSQL, and Aurora DSQL.
 * In PostgreSQL, `SUM(bigint_col)` returns `NUMERIC` (OID 1700, delivered as string by node-pg)
 * unless explicitly cast back to `BIGINT` (OID 20, normalized to safe JS `number`).
 */
export function sqlSumBigInt(expression: string): string {
  return `CAST(COALESCE(SUM(${expression}), 0) AS BIGINT)`;
}

/**
 * Portable 64-bit integer COUNT expression across SQLite, PostgreSQL, and Aurora DSQL.
 */
export function sqlCountBigInt(expression = '*'): string {
  return `CAST(COUNT(${expression}) AS BIGINT)`;
}
