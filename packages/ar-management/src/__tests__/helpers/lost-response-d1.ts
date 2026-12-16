import type { D1Database } from '@cloudflare/workers-types';

interface Bound {
  first(...args: unknown[]): Promise<unknown>;
  all(): Promise<unknown>;
  run(): Promise<unknown>;
}

class LosingStatement {
  constructor(
    readonly sql: string,
    readonly inner: Bound,
    private readonly onCommitted: (sql: string) => void
  ) {}

  first(...args: unknown[]) {
    return this.inner.first(...args);
  }

  all() {
    return this.inner.all();
  }

  async run() {
    const result = await this.inner.run();
    this.onCommitted(this.sql);
    return result;
  }
}

/**
 * A D1 binding whose write naming `match` commits and then loses its response: the change is
 * kept and `error` is thrown in its place, once per commit. `commits()` counts the commits of
 * that write, so a test sees whether the caller ran it again.
 */
export function withLostResponse(
  binding: D1Database,
  match: string,
  error: unknown
): { binding: D1Database; commits: () => number } {
  let commits = 0;
  const onCommitted = (sql: string) => {
    if (!sql.includes(match)) return;
    commits += 1;
    throw error;
  };
  const prepare = (sql: string) => {
    const statement = binding.prepare(sql);
    return {
      bind: (...values: unknown[]) =>
        new LosingStatement(sql, statement.bind(...values), onCommitted),
    };
  };
  const batch = async (statements: unknown[]) => {
    const inner = statements.map((statement) =>
      statement instanceof LosingStatement ? statement.inner : statement
    );
    const results = await binding.batch(inner as Parameters<D1Database['batch']>[0]);
    for (const statement of statements) {
      if (statement instanceof LosingStatement) onCommitted(statement.sql);
    }
    return results;
  };
  const wrapped = {
    ...binding,
    prepare,
    batch,
    withSession: (constraint: string) => {
      const session = binding.withSession(constraint);
      return { ...session, prepare, batch, getBookmark: () => session.getBookmark() };
    },
  } as unknown as D1Database;
  return { binding: wrapped, commits: () => commits };
}
