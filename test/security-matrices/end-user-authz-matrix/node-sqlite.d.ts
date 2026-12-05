/**
 * The executable schema fixture (`sqlite-core-schema`) runs on Node's built-in SQLite, whose types
 * the pinned @types/node does not ship. Only the surface the fixture and this suite use.
 */
declare module 'node:sqlite' {
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): {
      all(...params: unknown[]): unknown[];
      get(...params: unknown[]): unknown;
      run(...params: unknown[]): { changes: number | bigint };
    };
    close(): void;
  }
}
