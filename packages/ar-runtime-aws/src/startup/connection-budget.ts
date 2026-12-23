/**
 * How many database connections one serving instance may hold open.
 *
 * Every login role keeps its own connection, so an instance's count is bounded by closing the
 * connection used least recently, never by letting two roles share one. An instance answers one
 * request at a time and a request uses one side, so closing a connection of the other side costs
 * a reconnect only when the instance changes sides.
 */

/**
 * The admin side needs 6 role connections and the state pool's one: 7. The tenant side needs 7
 * role connections and the same state connection: 8. An instance that serves both sides would hold
 * 14, so it closes idle ones as it goes.
 */
export const SERVING_INSTANCE_CONNECTION_BUDGET = 8;

/** As long as connecting itself may take (`connectionTimeoutMillis` of the runtime's clients). */
export const CONNECTION_BUDGET_WAIT_MS = 5_000;

/** Every connection stayed busy for the whole wait. */
export const AWS_CONNECTION_BUDGET_EXHAUSTED = 'aws_connection_budget_exhausted';

/** What the budget asks of the owner of a connection (`PostgresAdapter` answers both). */
export interface EvictableConnection {
  /** When it was last used; null while there is no connection, or while it is in use. */
  idleSince(): number | null;
  /** Close the connection if it is idle; resolves once it is closed. */
  dropIdleConnection(): Promise<boolean>;
}

export interface ServingConnectionBudget {
  /**
   * Run `connect` in a slot. The slot is given back when `connect` fails, or when the returned
   * client has ended.
   */
  open<Client extends { end(): Promise<void> }>(connect: () => Promise<Client>): Promise<Client>;
  /** Let the budget close this owner's connection while it is idle. */
  register(connection: EvictableConnection): void;
  /** A registered owner's connection has become idle: a waiting newcomer may take its place. */
  connectionIdle(): void;
}

interface Waiter {
  grant(): void;
}

export function createServingConnectionBudget(input: {
  /** Connections counted from the start: the state pool's `max`. */
  reserved: number;
  limit?: number;
  waitMs?: number;
}): ServingConnectionBudget {
  const slots = (input.limit ?? SERVING_INSTANCE_CONNECTION_BUDGET) - input.reserved;
  if (!Number.isSafeInteger(slots) || slots < 1) throw new Error('aws_connection_budget_invalid');
  const waitMs = input.waitMs ?? CONNECTION_BUDGET_WAIT_MS;
  const owners = new Set<EvictableConnection>();
  const waiters: Waiter[] = [];
  let held = 0;
  /** Closes under way: each will free one slot, so each already answers one waiter. */
  let evicting = 0;

  function leastRecentlyUsedIdle(): EvictableConnection | undefined {
    let found: EvictableConnection | undefined;
    let oldest = Infinity;
    for (const owner of owners) {
      const since = owner.idleSince();
      if (since === null || since >= oldest) continue;
      found = owner;
      oldest = since;
    }
    return found;
  }

  function serveWaiters(): void {
    while (waiters.length > 0 && held < slots) {
      held += 1;
      waiters.shift()?.grant();
    }
    while (evicting < waiters.length) {
      const victim = leastRecentlyUsedIdle();
      if (!victim) return;
      evicting += 1;
      // The owner forgets its connection synchronously, so the next turn finds another one. The
      // slot itself comes back through the ended client (`open`), not from here.
      void victim
        .dropIdleConnection()
        .catch(() => false)
        .then(() => {
          evicting -= 1;
          serveWaiters();
        });
    }
  }

  function release(): void {
    held -= 1;
    serveWaiters();
  }

  function acquire(): Promise<void> {
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        grant() {
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index !== -1) waiters.splice(index, 1);
        reject(new Error(AWS_CONNECTION_BUDGET_EXHAUSTED));
      }, waitMs);
      waiters.push(waiter);
      serveWaiters();
    });
  }

  return {
    async open(connect) {
      await acquire();
      const client = await connect().catch((error: unknown) => {
        release();
        throw error;
      });
      const end = client.end.bind(client);
      let ending: Promise<void> | undefined;
      client.end = () => (ending ??= end().finally(release));
      return client;
    },
    register(connection) {
      owners.add(connection);
    },
    connectionIdle: serveWaiters,
  };
}
