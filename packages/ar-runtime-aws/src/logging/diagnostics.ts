/**
 * The serving function's structured failure lines. Only identifiers reach them: a stage, a tenant
 * id, an error's name, its message when that is a named code, and a PostgreSQL SQLSTATE. Never any
 * other message, a statement, a parameter, a host name or a connection string.
 */

/** Five characters, with a digit in it: Node's five-letter `EPIPE` is not a SQLSTATE. */
const SQLSTATE = /^(?=[A-Z]*[0-9])[0-9A-Z]{5}$/u;

/** `idle_session_timeout`: PostgreSQL closed a connection that sat unused for too long. */
const IDLE_SESSION_TIMEOUT = '57P05';

/** The SQLSTATE an error carries, as `code` (the driver's errors) or kept by `keepSqlState`. */
export function sqlStateOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const { sqlState, code } = error as { sqlState?: unknown; code?: unknown };
  return [sqlState, code].find(
    (value): value is string => typeof value === 'string' && SQLSTATE.test(value)
  );
}

/**
 * Keep the SQLSTATE of `source` on the named error that replaces it. The driver's error itself is
 * not attached (as a `cause`), since its message must not reach a log.
 */
export function keepSqlState<Named extends Error>(named: Named, source: unknown): Named {
  const sqlState = sqlStateOf(source);
  return sqlState === undefined ? named : Object.assign(named, { sqlState });
}

function writeLine(level: 'ERROR' | 'WARN' | 'INFO', fields: Record<string, unknown>): void {
  try {
    process.stderr.write(
      JSON.stringify({ timestamp: new Date().toISOString(), level, ...fields }) + '\n'
    );
  } catch {
    // A diagnostic failure must not change the response.
  }
}

/** One line for a request that failed at `stage`. */
export function logRequestFailure(
  event: 'authrim.aws_admin_request_failure' | 'authrim.aws_tenant_request_failure',
  stage: string,
  /** Only a tenant known to exist: a name taken from a request that resolved to none is left out. */
  tenantId: string | undefined,
  error: unknown
): void {
  const name = error instanceof Error ? error.name : undefined;
  const message = error instanceof Error ? error.message : undefined;
  const sqlState = sqlStateOf(error);
  writeLine('ERROR', {
    event,
    stage,
    ...(tenantId !== undefined ? { tenantId } : {}),
    errorName: name && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(name) ? name : 'unknown',
    ...(message && /^[a-z0-9_]{1,80}$/u.test(message) ? { errorCode: message } : {}),
    ...(sqlState !== undefined ? { sqlState } : {}),
  });
}

/**
 * The `error` listener of a database client or pool: a connection was lost while nothing was
 * waiting for it. Its owner replaces it; without a listener the event would end the process.
 * PostgreSQL ending an idle session is expected (the admin connection sets that timeout itself), so
 * that one cause is information, and every other one a warning.
 */
export function logDatabaseConnectionLost(connection: 'role' | 'state') {
  return (error: unknown): void => {
    const sqlState = sqlStateOf(error);
    writeLine(sqlState === IDLE_SESSION_TIMEOUT ? 'INFO' : 'WARN', {
      event: 'authrim.aws_database_connection_lost',
      connection,
      ...(sqlState !== undefined ? { sqlState } : {}),
    });
  };
}
