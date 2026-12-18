/**
 * The retention of a consumed code while its redeeming request registers the tokens, and the
 * sweep passing over a code it cannot handle instead of stopping
 * (postgres-authorization-code-record.ts, postgres-authorization-code-settlement.ts).
 */
import { describe, expect, it, vi } from 'vitest';
import { ABSENT_FAMILY_REGISTRATION_WINDOW_MS } from '@authrim/ar-lib-core/durable-objects/authorization-code-authority';
import {
  CONSUMED_REGISTRATION_WINDOW_MS,
  awaitsCodeRegistration,
  deleteAfterMs,
  type CodeRecord,
} from './postgres-authorization-code-record';
import { sweepAuthorizationCodes } from './postgres-authorization-code-settlement';
import type { PostgresQueryClient } from './postgres-transient-state';

const NOW = 1_800_000_000_000;
const EXPIRED_AT = NOW - 1_000;

function record(overrides: Partial<CodeRecord> = {}): CodeRecord {
  return {
    tenantId: 'tenant-a',
    userId: 'user-a',
    clientId: 'rp-client',
    redirectUri: 'https://rp.example.test/cb',
    scope: 'openid',
    authorizationServer: 'default',
    subjectType: 'end_user',
    createdAt: EXPIRED_AT - 60_000,
    expiresAt: EXPIRED_AT,
    revision: 2,
    used: true,
    redemptionId: 'redemption-1',
    ...overrides,
  };
}

describe('the retention of a consumed code', () => {
  it('reuses the window the authority gives a late registration', () => {
    expect(CONSUMED_REGISTRATION_WINDOW_MS).toBe(ABSENT_FAMILY_REGISTRATION_WINDOW_MS);
  });

  it('keeps a consumed code past its expiry until the registration window has passed', () => {
    const consumed = record();
    expect(deleteAfterMs(consumed)).toBe(EXPIRED_AT + CONSUMED_REGISTRATION_WINDOW_MS);
    expect(awaitsCodeRegistration(consumed, NOW)).toBe(true);
    expect(awaitsCodeRegistration(consumed, EXPIRED_AT + CONSUMED_REGISTRATION_WINDOW_MS - 1)).toBe(
      true
    );
    expect(awaitsCodeRegistration(consumed, EXPIRED_AT + CONSUMED_REGISTRATION_WINDOW_MS)).toBe(
      false
    );
  });

  it('gives the window to no other state', () => {
    const registered = record({ finalizedAtMs: EXPIRED_AT - 10 });
    const replayed = record({ replayDetectedBeforeTokenRegistration: true });
    const issued = record({ used: false, redemptionId: undefined });
    for (const other of [registered, replayed, issued]) {
      expect(deleteAfterMs(other)).toBe(EXPIRED_AT);
      expect(awaitsCodeRegistration(other, NOW)).toBe(false);
    }
  });

  it('gives no window to a consumed code its redeemer abandoned (it will not register)', () => {
    const late = EXPIRED_AT + 5_000;
    const abandoned = record({
      obligations: [
        {
          kind: 'access',
          jti: 'at-1',
          expiresAtMs: late,
          expirySource: 'registered',
          state: 'pending',
          attempts: 0,
          nextAttemptAtMs: NOW,
        },
      ],
    });
    expect(deleteAfterMs(abandoned)).toBe(late);
    expect(awaitsCodeRegistration(abandoned, NOW)).toBe(false);
  });
});

type Row = Record<string, unknown>;

function codeRow(overrides: Row = {}): Row {
  return {
    tenant_id: 'tenant-a',
    user_id: 'user-a',
    client_id: 'rp-client',
    payload: { redirectUri: 'https://rp.example.test/cb', scope: 'openid' },
    created_at_ms: String(EXPIRED_AT - 60_000),
    expires_at_ms: String(EXPIRED_AT),
    revocation_bound_at_ms: null,
    bound_source: null,
    grant_state: 'registered',
    redemption_id: 'redemption-1',
    access_token_jti: 'at-1',
    refresh_token_jti: null,
    access_token_expires_at_ms: String(EXPIRED_AT),
    finalized_at_ms: String(EXPIRED_AT - 10),
    issued_refresh_family: null,
    obligations: [],
    revision: '2',
    last_write_id: null,
    ...overrides,
  };
}

/**
 * A database holding `rows` by code hash; `due` and `expired` are what the sweep selects, in that
 * order, a page of at most the statement's limit after the keyset it names (the hashes sort in the
 * order given; every row has the same key time).
 */
function sweepDb(input: { rows: Record<string, Row>; due?: string[]; expired: string[] }) {
  const deleted: string[] = [];
  const deferred: unknown[][] = [];
  const page = (hashes: string[], sql: string, params: unknown[]) => {
    const limit = params[0] as number;
    const keyset = sql.includes('> ($2, $3, $4)');
    if (keyset && (params[1] !== String(NOW - 5) || params[2] !== 'tenant-a'))
      throw new Error('keyset_not_the_last_row');
    const start = keyset ? hashes.indexOf(params[3] as string) + 1 : 0;
    return {
      rows: hashes.slice(start, start + limit).map((hash) => ({
        tenant_id: 'tenant-a',
        code_sha256: hash,
        key_ms: String(NOW - 5),
      })),
    };
  };
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('LEFT JOIN authrim_aws_authorization_codes')) {
      const row = input.rows[params[1] as string];
      return { rows: [{ now_ms: String(NOW), ...(row ?? { tenant_id: null }) }] };
    }
    if (sql.includes('WHERE next_attempt_at_ms <=')) return page(input.due ?? [], sql, params);
    if (sql.includes('WHERE delete_after_ms <=')) return page(input.expired, sql, params);
    if (sql.includes('SET next_attempt_at_ms =')) {
      deferred.push(params);
      return { rows: [{ tenant_id: 'tenant-a' }] };
    }
    if (sql.includes('DELETE FROM authrim_aws_authorization_codes ')) {
      deleted.push(params[1] as string);
      return { rows: [{ tenant_id: 'tenant-a' }] };
    }
    if (sql.includes('DELETE FROM authrim_aws_authorization_code_admissions')) {
      return { rows: [] };
    }
    throw new Error(`unexpected statement: ${sql}`);
  });
  return { db: { query } as unknown as PostgresQueryClient, deleted, deferred, query };
}

const settler = { revokeAccessToken: vi.fn() };

describe('the authorization code sweep', () => {
  it('does not delete a consumed code whose registration may still be running', async () => {
    const { db, deleted } = sweepDb({
      rows: {
        consumed: codeRow({
          grant_state: 'consumed',
          finalized_at_ms: null,
          access_token_expires_at_ms: null,
        }),
        registered: codeRow(),
      },
      expired: ['consumed', 'registered'],
    });
    const result = await sweepAuthorizationCodes(db);
    expect(deleted).toEqual(['registered']);
    expect(result).toMatchObject({ deletedCodes: 1, failed: 0 });
  });

  it('passes over a row it cannot read, once, and goes on with the rows behind it', async () => {
    const { db, deleted, query } = sweepDb({
      rows: {
        corrupt: codeRow({ grant_state: 'unknown_state' }),
        due: codeRow(),
        registered: codeRow(),
      },
      due: ['corrupt', 'due'],
      expired: ['corrupt', 'registered'],
    });
    const result = await sweepAuthorizationCodes(db, { settler });
    expect(deleted).toEqual(['registered']);
    expect(result).toEqual({
      attempted: 2,
      pending: 0,
      failed: 2,
      deletedCodes: 1,
      deletedAdmissions: 0,
    });
    // One read of the failing row per phase: no retry within the pass.
    const corruptReads = query.mock.calls.filter(
      ([sql, params]) => String(sql).includes('LEFT JOIN') && params?.[1] === 'corrupt'
    );
    expect(corruptReads).toHaveLength(2);
  });

  it('moves a code whose settlement failed out of the due set, at the due time it read', async () => {
    const { db, deferred, query } = sweepDb({
      rows: { corrupt: codeRow({ grant_state: 'unknown_state' }) },
      due: ['corrupt'],
      expired: [],
    });
    const result = await sweepAuthorizationCodes(db, { settler });
    expect(result).toMatchObject({ attempted: 1, failed: 1 });
    expect(deferred).toEqual([['tenant-a', 'corrupt', String(NOW - 5)]]);
    const update = query.mock.calls.find(([sql]) => String(sql).includes('SET next_attempt_at_ms'));
    // The delay is the code's age on the database clock, between 30 s and 15 min, and only while
    // the row is still due at the time read.
    expect(String(update?.[0])).toMatch(/LEAST\(900000, GREATEST\(30000,/u);
    expect(String(update?.[0])).toMatch(/next_attempt_at_ms = \$3/u);
    expect(String(update?.[0])).not.toMatch(/FOR UPDATE|ctid/u);
  });

  it('reads past a full page of rows it cannot handle to the rows behind them', async () => {
    const corrupt = codeRow({ grant_state: 'unknown_state' });
    const { db, deleted } = sweepDb({
      rows: { bad1: corrupt, bad2: corrupt, good1: codeRow(), good2: codeRow(), good3: codeRow() },
      due: ['bad1', 'bad2', 'good1'],
      expired: ['bad1', 'bad2', 'good1', 'good2', 'good3'],
    });
    const settle = { revokeAccessToken: vi.fn() };
    const result = await sweepAuthorizationCodes(db, { settler: settle, limit: 2 });
    // Two healthy removals fill the pass's limit; the third waits for the next pass.
    expect(deleted).toEqual(['good1', 'good2']);
    expect(result).toMatchObject({ attempted: 3, failed: 4, deletedCodes: 2 });
  });

  it('stops paging after a bounded number of pages that only fail', async () => {
    const corrupt = codeRow({ grant_state: 'unknown_state' });
    const hashes = Array.from({ length: 20 }, (_, i) => `bad${String(i).padStart(2, '0')}`);
    const { db, query } = sweepDb({
      rows: Object.fromEntries(hashes.map((hash) => [hash, corrupt])),
      expired: hashes,
    });
    const result = await sweepAuthorizationCodes(db, { limit: 2 });
    expect(result.failed).toBe(10);
    expect(
      query.mock.calls.filter(([sql]) => String(sql).includes('WHERE delete_after_ms <='))
    ).toHaveLength(5);
  });

  it('counts a removal the server refused as failed and keeps going', async () => {
    const { db, query } = sweepDb({
      rows: { first: codeRow(), second: codeRow() },
      expired: ['first', 'second'],
    });
    const base = query.getMockImplementation();
    if (!base) throw new Error('sweep database without an implementation');
    query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('DELETE FROM authrim_aws_authorization_codes ') && params[1] === 'first') {
        throw Object.assign(new Error('refused'), { code: '40001', severity: 'ERROR' });
      }
      return base(sql, params);
    });
    const result = await sweepAuthorizationCodes(db);
    expect(result).toMatchObject({ deletedCodes: 1, failed: 1 });
  });

  it('ends the pass when the rows cannot be picked at all', async () => {
    const query = vi.fn(async () => {
      throw new Error('connection lost');
    });
    await expect(sweepAuthorizationCodes({ query })).rejects.toThrow(
      'authorization_code_store_unavailable'
    );
  });
});
