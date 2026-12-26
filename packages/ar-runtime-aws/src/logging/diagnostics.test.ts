import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  keepSqlState,
  logDatabaseConnectionLost,
  logRequestFailure,
  sqlStateOf,
} from './diagnostics';

const refused = () =>
  Object.assign(new Error('remaining connection slots are reserved for db.internal'), {
    name: 'error',
    code: '53300',
  });

function capture() {
  const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  return () =>
    write.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
}

afterEach(() => vi.restoreAllMocks());

describe('failure diagnostics', () => {
  it('takes a SQLSTATE only', () => {
    expect(sqlStateOf(refused())).toBe('53300');
    for (const code of ['EPIPE', 'ECONNRESET', '5330', '533000', '5330a', 53300, undefined])
      expect(sqlStateOf(Object.assign(new Error('x'), { code }))).toBeUndefined();
    for (const value of [null, undefined, '53300']) expect(sqlStateOf(value)).toBeUndefined();
  });

  it('keeps the SQLSTATE on the named error that replaces a driver error, and nothing else', () => {
    const named = keepSqlState(new Error('tenant_phase_unavailable'), refused());
    expect(sqlStateOf(named)).toBe('53300');
    expect(named.cause).toBeUndefined();
    expect(Object.keys(keepSqlState(new Error('a'), new Error('b')))).toEqual([]);
  });

  it('leaves out a tenant that is not known to exist', () => {
    const lines = capture();
    logRequestFailure('authrim.aws_tenant_request_failure', 'resolve_tenant', undefined, refused());
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).not.toHaveProperty('tenantId');
  });

  it('logs the SQLSTATE of a refused connection without the message', () => {
    const lines = capture();
    logRequestFailure('authrim.aws_tenant_request_failure', 'ready', 'default', refused());
    expect(lines()).toEqual([
      {
        timestamp: expect.any(String) as string,
        level: 'ERROR',
        event: 'authrim.aws_tenant_request_failure',
        stage: 'ready',
        tenantId: 'default',
        errorName: 'error',
        sqlState: '53300',
      },
    ]);
  });

  it('logs a lost connection by its kind and SQLSTATE only', () => {
    const lines = capture();
    logDatabaseConnectionLost('state')(refused());
    logDatabaseConnectionLost('role')(new Error('read ECONNRESET db.internal'));
    expect(lines()).toEqual([
      {
        timestamp: expect.any(String) as string,
        level: 'WARN',
        event: 'authrim.aws_database_connection_lost',
        connection: 'state',
        sqlState: '53300',
      },
      {
        timestamp: expect.any(String) as string,
        level: 'WARN',
        event: 'authrim.aws_database_connection_lost',
        connection: 'role',
      },
    ]);
  });

  it('logs a connection closed for being idle as information, any other cause as a warning', () => {
    const lines = capture();
    // The idle session timeout, then a timeout inside a transaction and an administrator's command.
    for (const code of ['57P05', '25P03', '57P01'])
      logDatabaseConnectionLost('role')(Object.assign(new Error('terminating'), { code }));
    expect(lines()).toMatchObject([
      { level: 'INFO', connection: 'role', sqlState: '57P05' },
      { level: 'WARN', connection: 'role', sqlState: '25P03' },
      { level: 'WARN', connection: 'role', sqlState: '57P01' },
    ]);
  });
});
