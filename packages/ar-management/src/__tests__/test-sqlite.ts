import { createRequire } from 'node:module';
export type SQLInputValue = null | number | bigint | string | Uint8Array;
export type SQLParam = SQLInputValue | Record<string, SQLInputValue>;
export interface StatementSync {
  run(...params: SQLParam[]): { changes: number | bigint; lastInsertRowid?: number | bigint };
  get(...params: SQLParam[]): unknown;
  all(...params: SQLParam[]): unknown[];
}
export interface SQLiteDatabase {
  readonly isTransaction?: boolean;
  function(name: string, callback: (...args: SQLInputValue[]) => SQLInputValue): void;
  exec(sql: string): void;
  prepare(sql: string): StatementSync;
  close(): void;
}
export type DatabaseSync = SQLiteDatabase;
export const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (filename: string) => SQLiteDatabase;
};
