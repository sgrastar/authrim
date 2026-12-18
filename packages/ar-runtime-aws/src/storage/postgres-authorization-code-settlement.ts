/**
 * Settlement of the revocations an authorization code owes (a replay, a conflicting registration,
 * an issuance its redeemer abandoned), and the bounded sweep that retries them and removes rows
 * nobody needs any more.
 *
 * There is no timer on this runtime that wakes a code: pending obligations are settled when the
 * code is next touched (consume, registration, the token endpoint's settle call) and by the sweep,
 * which the periodic maintenance task runs. External calls never run inside a write: the calls are
 * made first, then one compare-and-swap applies their results to the obligations still pending,
 * so a result that arrives after a newer write is applied to that newer state or dropped.
 */
import {
  applyAccessSettlements,
  applyFamilySettlements,
  familyObligationRevision,
  hasLivePendingObligations,
  pendingAccessObligations,
  pendingFamilyObligations,
  retainsCodeRow,
  SETTLEMENT_RETRY_BASE_MS,
  SETTLEMENT_RETRY_MAX_MS,
  type AccessObligation,
  type AccessSettlementResult,
  type FamilyObligation,
  type FamilySettlementCallResult,
  type FamilySettlementResult,
  type Obligation,
} from '@authrim/ar-lib-core/durable-objects/authorization-code-authority';
import type { PostgresQueryClient } from './postgres-transient-state';
import {
  ADMISSIONS_TABLE,
  CODES_TABLE,
  DB_NOW_MS,
  awaitsCodeRegistration,
  readCode,
  runRead,
  runWrite,
  updateCode,
} from './postgres-authorization-code-record';

/** Budget for settling a code's obligations while a request waits for the answer. */
export const SYNC_SETTLEMENT_BUDGET_MS = 2_000;
/** Budget for one sweep's settlement calls, across all the codes it picks. */
export const SWEEP_SETTLEMENT_BUDGET_MS = 10_000;
const DEFAULT_SWEEP_LIMIT = 100;
const MAX_SWEEP_LIMIT = 1_000;
/**
 * Pages one sweep pass reads past rows it could not handle. A page full of rows that fail (an
 * unreadable row, a settlement that throws) does not stop the pass at the same rows every time;
 * a page with no such row ends it.
 */
const MAX_SWEEP_PAGES = 5;

/**
 * One acknowledged revocation write: `acknowledged` only when the store proved it keeps the
 * longer of two expiries (so a later shorter write cannot shorten it), with the expiry it now
 * holds. `unsupported` (no such proof) and `failure` keep the obligation pending.
 */
export type RevocationAcknowledgement =
  | { kind: 'acknowledged'; expiresAt: number }
  | { kind: 'unsupported' }
  | { kind: 'failure' };

/** The proven outcome of a refresh family obligation, or why it stays pending. */
export type FamilySettlementAnswer =
  | { kind: 'proven'; outcome: 'revoked' | 'absent' | 'replaced'; owner?: string }
  | { kind: 'pending'; reason: 'unresolved' | 'unsupported' | 'failure' };

/**
 * The revocation stores obligations are settled against. Without `settleFamily`, refresh family
 * obligations stay pending (this runtime issues no refresh tokens from a code today).
 */
export interface AuthorizationCodeObligationSettler {
  revokeAccessToken(input: {
    tenantId: string;
    jti: string;
    ttlSeconds: number;
    reason: string;
  }): Promise<RevocationAcknowledgement>;
  settleFamily?(input: {
    tenantId: string;
    clientId: string;
    firstJti: string;
    ownerHint?: string;
  }): Promise<FamilySettlementAnswer>;
}

/**
 * Settles one access obligation: the revocation must outlive the token, so its TTL is the token's
 * remaining life (settled by expiry at or below zero). Settlement needs the store's proof of
 * keeping the longer expiry and one further acknowledged write; anything else stays pending.
 *
 * `dbNow` is the database's time: the token's expiry and the expiry the revocation store answers
 * are both database times, so comparing them with this process's clock would misjudge every
 * settlement by the skew between the two (a process clock ahead of the database would never see
 * one acknowledged).
 */
async function settleAccess(
  settler: AuthorizationCodeObligationSettler,
  obligation: AccessObligation,
  tenantId: string,
  dbNow: () => number
): Promise<AccessSettlementResult> {
  let monotonicProven = obligation.monotonicProven === true;
  let confirmingWriteDone = obligation.confirmingWriteDone === true;
  let attempted = false;
  const pending = (failure: 'unsupported' | 'failure'): AccessSettlementResult => ({
    jti: obligation.jti,
    attempted,
    monotonicProven,
    confirmingWriteDone,
    settled: false,
    failure,
  });
  while (!(monotonicProven && confirmingWriteDone)) {
    const now = dbNow();
    const ttlSeconds = Math.ceil((obligation.expiresAtMs - now) / 1000);
    if (ttlSeconds <= 0) {
      return {
        jti: obligation.jti,
        attempted,
        monotonicProven,
        confirmingWriteDone,
        settled: true,
      };
    }
    attempted = true;
    let answer: RevocationAcknowledgement;
    try {
      answer = await settler.revokeAccessToken({
        tenantId,
        jti: obligation.jti,
        ttlSeconds,
        reason: 'Authorization code replay',
      });
    } catch {
      answer = { kind: 'failure' };
    }
    if (answer.kind !== 'acknowledged') return pending(answer.kind);
    if (!Number.isSafeInteger(answer.expiresAt) || answer.expiresAt < now + ttlSeconds * 1000) {
      return pending('failure');
    }
    if (!monotonicProven) monotonicProven = true;
    else confirmingWriteDone = true;
  }
  return { jti: obligation.jti, attempted, monotonicProven, confirmingWriteDone, settled: true };
}

async function settleFamily(
  settler: AuthorizationCodeObligationSettler,
  obligation: FamilyObligation,
  tenantId: string
): Promise<FamilySettlementCallResult> {
  if (!settler.settleFamily) return { firstJti: obligation.firstJti, pending: 'unsupported' };
  try {
    const answer = await settler.settleFamily({
      tenantId,
      clientId: obligation.clientId,
      firstJti: obligation.firstJti,
      ...(obligation.owner !== undefined ? { ownerHint: obligation.owner } : {}),
    });
    if (answer.kind === 'proven') {
      return {
        firstJti: obligation.firstJti,
        outcome: answer.outcome,
        ...(answer.owner !== undefined ? { owner: answer.owner } : {}),
      };
    }
    return { firstJti: obligation.firstJti, pending: answer.reason };
  } catch {
    return { firstJti: obligation.firstJti, pending: 'failure' };
  }
}

/**
 * Settles the pending obligations of one code (all of them, or only the due ones) within
 * `budgetMs`: the calls first, outside any write; a call that has not answered within the budget
 * counts as a failure and its late answer is ignored. Then one compare-and-swap applies the
 * results to the obligations still pending. Answers whether live obligations remain.
 */
export async function settleCodeObligations(
  db: PostgresQueryClient,
  settler: AuthorizationCodeObligationSettler | undefined,
  input: { tenantId: string; hash: string; dueOnly: boolean; budgetMs: number }
): Promise<'settled' | 'pending'> {
  const { record, nowMs } = await readCode(db, input.tenantId, input.hash);
  if (!record) return 'settled';
  // The database's time from that read, advanced by the time elapsed here since: never later than
  // the database's own clock, so a TTL from it is never shorter than the token's remaining life.
  const readAt = performance.now();
  const dbNow = () => nowMs + Math.floor(performance.now() - readAt);
  const isDue = (obligation: Obligation) => !input.dueOnly || obligation.nextAttemptAtMs <= nowMs;
  const access = pendingAccessObligations(record).filter(isDue);
  const families = pendingFamilyObligations(record).filter(isDue);
  if (!settler || (access.length === 0 && families.length === 0)) {
    return hasLivePendingObligations(record, nowMs) ? 'pending' : 'settled';
  }

  const accessResults = new Map<string, AccessSettlementResult>();
  const familyResults = new Map<string, FamilySettlementResult>();
  const work = (async () => {
    for (const obligation of access) {
      accessResults.set(
        obligation.jti,
        await settleAccess(settler, obligation, record.tenantId, dbNow)
      );
    }
    for (const obligation of families) {
      // Tagged with the revision seen before the call: a registration that confirms the family
      // meanwhile makes this result stale, and it is dropped when applied.
      familyResults.set(obligation.firstJti, {
        ...(await settleFamily(settler, obligation, record.tenantId)),
        revision: familyObligationRevision(obligation),
      });
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, input.budgetMs);
  });
  try {
    await Promise.race([work, budget]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  const settledAccess = new Map(accessResults);
  for (const obligation of access) {
    if (!settledAccess.has(obligation.jti)) {
      settledAccess.set(obligation.jti, {
        jti: obligation.jti,
        attempted: true,
        monotonicProven: false,
        confirmingWriteDone: false,
        settled: false,
        failure: 'failure',
      });
    }
  }
  const settledFamilies = new Map(familyResults);
  for (const obligation of families) {
    if (!settledFamilies.has(obligation.firstJti)) {
      settledFamilies.set(obligation.firstJti, {
        firstJti: obligation.firstJti,
        revision: familyObligationRevision(obligation),
        pending: 'failure',
      });
    }
  }
  return updateCode(db, input.tenantId, input.hash, (current, now) => {
    if (!current) return { next: null, result: 'settled' as const };
    const afterAccess = applyAccessSettlements(current, settledAccess, now);
    const afterFamilies = applyFamilySettlements(afterAccess ?? current, settledFamilies, now);
    const next = afterFamilies ?? afterAccess;
    return {
      next,
      result: hasLivePendingObligations(next ?? current, now) ? 'pending' : 'settled',
    };
  });
}

export interface AuthorizationCodeSweepResult {
  /** Codes whose due obligations were attempted. */
  attempted: number;
  /** Of those, codes with live obligations still pending afterwards. */
  pending: number;
  /**
   * Codes whose settlement or removal failed (a row the store cannot read, a write that kept
   * losing): passed over for this sweep and tried again by a later one.
   */
  failed: number;
  /** Code rows removed (expired, owing nothing). */
  deletedCodes: number;
  /** Per-user admission rows removed (every code they counted has expired). */
  deletedAdmissions: number;
}

/**
 * Moves a code whose settlement threw out of the due set for a while: its next attempt becomes
 * the database's time plus its age (so the delay doubles with each failure), at least
 * SETTLEMENT_RETRY_BASE_MS and at most SETTLEMENT_RETRY_MAX_MS. Only while the row still holds
 * the due time the sweep picked it at: a write that moved it meanwhile decides on its own. A
 * failure here leaves the row due, as it was.
 */
async function deferFailedSettlement(
  db: PostgresQueryClient,
  row: { tenant_id: string; code_sha256: string; next_attempt_at_ms: string | number }
): Promise<void> {
  await runWrite(
    db,
    `UPDATE ${CODES_TABLE}
        SET next_attempt_at_ms = ${DB_NOW_MS}
              + LEAST(${SETTLEMENT_RETRY_MAX_MS}, GREATEST(${SETTLEMENT_RETRY_BASE_MS},
                  ${DB_NOW_MS} - created_at_ms))
      WHERE tenant_id = $1 AND code_sha256 = $2 AND next_attempt_at_ms = $3
        AND next_attempt_at_ms <= ${DB_NOW_MS}
      RETURNING tenant_id`,
    [row.tenant_id, row.code_sha256, row.next_attempt_at_ms]
  );
}

type SweepRow = { tenant_id: string; code_sha256: string; key_ms: string | number };

/**
 * Reads the rows of one sweep pass page by page, in `column` order with a keyset after the last
 * row of the previous page, and hands each to `visit`, which answers whether the row failed. The
 * pass ends after `limit` rows that did not fail, at a short page, at a page without a failing
 * row, after MAX_SWEEP_PAGES pages, or when `stop` says so.
 */
async function sweepPages(
  db: PostgresQueryClient,
  column: 'next_attempt_at_ms' | 'delete_after_ms',
  limit: number,
  visit: (row: SweepRow) => Promise<'done' | 'failed' | 'stop'>
): Promise<void> {
  let after: SweepRow | null = null;
  let handled = 0;
  for (let page = 0; page < MAX_SWEEP_PAGES; page++) {
    const rows: SweepRow[] = await runRead<SweepRow>(
      db,
      `SELECT tenant_id, code_sha256, ${column} AS key_ms FROM ${CODES_TABLE}
        WHERE ${column} <= ${DB_NOW_MS}
          ${after ? `AND (${column}, tenant_id, code_sha256) > ($2, $3, $4)` : ''}
        ORDER BY ${column}, tenant_id, code_sha256 LIMIT $1`,
      after ? [limit, after.key_ms, after.tenant_id, after.code_sha256] : [limit]
    );
    let failedOnPage = false;
    for (const row of rows) {
      const outcome = await visit(row);
      if (outcome === 'stop') return;
      if (outcome === 'failed') failedOnPage = true;
      else if (++handled >= limit) return;
    }
    if (rows.length < limit || !failedOnPage) return;
    after = rows[rows.length - 1] ?? null;
  }
}

/**
 * One bounded maintenance pass over the authorization codes of every tenant: settles the due
 * obligations of up to `limit` codes (needs `settler`), deletes up to `limit` expired rows that
 * owe nothing, and up to `limit` admission rows whose codes have all expired. Safe to run
 * concurrently with requests and with itself: every change is a compare-and-swap.
 *
 * A code that fails is counted in `failed` and passed over without a retry in this pass. A code
 * whose settlement threw is also moved out of the due set for a while (deferFailedSettlement), and
 * both passes read on past a page of failing rows (sweepPages), so rows that keep failing at the
 * head of the order do not stop every sweep at the same place. Only a failure to pick the rows at
 * all ends the pass.
 */
export async function sweepAuthorizationCodes(
  db: PostgresQueryClient,
  options: {
    settler?: AuthorizationCodeObligationSettler;
    limit?: number;
    budgetMs?: number;
  } = {}
): Promise<AuthorizationCodeSweepResult> {
  const limit = options.limit ?? DEFAULT_SWEEP_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SWEEP_LIMIT) {
    throw new Error('aws_authorization_code_sweep_limit_invalid');
  }
  const deadline = Date.now() + (options.budgetMs ?? SWEEP_SETTLEMENT_BUDGET_MS);
  const result: AuthorizationCodeSweepResult = {
    attempted: 0,
    pending: 0,
    failed: 0,
    deletedCodes: 0,
    deletedAdmissions: 0,
  };

  const settler = options.settler;
  if (settler) {
    await sweepPages(db, 'next_attempt_at_ms', limit, async (row) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return 'stop';
      result.attempted += 1;
      let outcome: 'settled' | 'pending';
      try {
        outcome = await settleCodeObligations(db, settler, {
          tenantId: row.tenant_id,
          hash: row.code_sha256,
          dueOnly: true,
          budgetMs: remaining,
        });
      } catch {
        result.failed += 1;
        await deferFailedSettlement(db, { ...row, next_attempt_at_ms: row.key_ms });
        return 'failed';
      }
      if (outcome === 'pending') result.pending += 1;
      return 'done';
    });
  }

  await sweepPages(db, 'delete_after_ms', limit, async (row) => {
    let read: Awaited<ReturnType<typeof readCode>>;
    try {
      read = await readCode(db, row.tenant_id, row.code_sha256);
    } catch {
      // Kept: a row that cannot be read is never judged removable.
      result.failed += 1;
      return 'failed';
    }
    const { record, nowMs } = read;
    if (
      !record ||
      record.expiresAt > nowMs ||
      retainsCodeRow(record, nowMs) ||
      awaitsCodeRegistration(record, nowMs)
    ) {
      return 'done';
    }
    // Removed only at the revision judged: an obligation added meanwhile keeps the row.
    const removed = await runWrite(
      db,
      `DELETE FROM ${CODES_TABLE} WHERE tenant_id = $1 AND code_sha256 = $2 AND revision = $3
       RETURNING tenant_id`,
      [row.tenant_id, row.code_sha256, record.revision]
    );
    if (removed.kind === 'done') {
      result.deletedCodes += removed.rows.length;
      return 'done';
    }
    // A refused or unanswered removal leaves the row for a later sweep.
    result.failed += 1;
    return 'failed';
  });

  const admissions = await runWrite<{ tenant_id: string }>(
    db,
    `DELETE FROM ${ADMISSIONS_TABLE} a
      WHERE a.latest_expires_at_ms <= ${DB_NOW_MS}
        AND (a.tenant_id, a.user_id) IN (
          SELECT tenant_id, user_id FROM ${ADMISSIONS_TABLE}
           WHERE latest_expires_at_ms <= ${DB_NOW_MS}
           ORDER BY latest_expires_at_ms LIMIT $1)
      RETURNING a.tenant_id`,
    [limit]
  );
  if (admissions.kind === 'done') result.deletedAdmissions = admissions.rows.length;
  return result;
}
