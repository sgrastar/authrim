/**
 * End-user credential revocation worker (Phase 1A, A4b).
 *
 * Consumes the `credential_revocation` events the issuance setting writes (`policy.revoke`,
 * `policy.reevaluate`), the wallet bulk revoke (`wallet.revoke`) and the user events of a
 * lifecycle, role or claim-source change (`user.force_revoke`, `user.reevaluate`; see
 * `end-user-user-events.ts`) from the tenant metadata database, and re-evaluates credentials whose
 * `reevaluate_at` has passed. Leased-outbox model of the account lifecycle events: a claim sets
 * `status = 'leased'` with an owner and expiry, an expired lease can be taken over, and every
 * later write (extension, completion, release) is guarded by `status = 'leased' AND lease_owner
 * AND attempt_count`, so a worker that lost its lease can neither complete nor release. Times
 * are epoch seconds. Only columns the AWS admin writer role may update are written.
 *
 * What an event revokes:
 * - The current setting decides, not the event's type. Disabled: every end-user credential that
 *   is active, suspended or pending at processing time is revoked (a disabled setting cannot
 *   issue, so "all of them now" is the target set). Enabled: re-evaluation of each credential
 *   (a disable that was undone before the worker ran is therefore NOT a blanket revoke).
 *   Unset, unreadable or older than the event: retry, never a revocation.
 * - Each revocation is one atomic unit with its audit row, audit id `<event id>:<credential id>`;
 *   re-running after a crash finds the credential revoked and writes nothing more.
 */
import {
  IssuedCredentialRepository,
  loadEndUserIssuanceSetting,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import {
  END_USER_DUE_RETRY_SECONDS,
  END_USER_REVIEW_STATUSES,
  createEndUserReviewDependencies,
  reviewEndUserCredential,
  revokeEndUserCredential,
  silentRevocationLogger,
  type EndUserReviewContext,
  type EndUserReviewDependencies,
  type RevocationLogger,
} from './end-user-credential-review';
import { WALLET_REVOKE_EVENT_TYPE, processWalletRevokeEvent } from './end-user-wallet-revocation';
import {
  USER_FORCE_REVOKE_EVENT_TYPE,
  USER_REEVALUATE_EVENT_TYPE,
  processUserEvent,
} from './end-user-user-events';

export const END_USER_REVOCATION_LEASE_SECONDS = 120;
export const END_USER_REVOCATION_RETENTION_SECONDS = 30 * 24 * 60 * 60;
const OUTBOX_KIND = 'credential_revocation';
const PAGE_SIZE = 25;

export interface EndUserRevocationBudget {
  /** Events claimed per tenant per run (default 3). */
  maxEvents?: number;
  /** Credentials examined per tenant per run, events and due times separately (default 100). */
  maxCredentials?: number;
}

export interface EndUserRevocationRunInput {
  tenantId: string;
  metadataAdapter: DatabaseAdapter;
  /** Epoch seconds. */
  now?: number;
  /** Real time in epoch seconds for lease checks (default: `now` when given, else the clock). */
  clock?: () => number;
  budget?: EndUserRevocationBudget;
  deps?: EndUserReviewDependencies;
  log?: RevocationLogger;
  ownerId?: string;
}

export interface EndUserRevocationRunResult {
  eventsCompleted: number;
  eventsRetried: number;
  eventsDeadLettered: number;
  eventsContinued: number;
  /** Events whose lease was lost to another worker; nothing was written for them after that. */
  staleLeases: number;
  revoked: number;
  kept: number;
}

interface OutboxClaim {
  id: string;
  event_type: string;
  payload_json: string;
  metadata_json: string | null;
  attempt_count: number;
  max_attempts: number;
}

class StaleLeaseError extends Error {
  constructor() {
    super('end_user_credential_revocation_stale_lease');
  }
}

function retryDelaySeconds(eventId: string, attemptCount: number): number {
  let jitter = 0;
  for (let index = 0; index < eventId.length; index += 1) {
    jitter = (jitter * 33 + eventId.charCodeAt(index)) % 31;
  }
  return Math.min(1800, 30 * 2 ** Math.min(6, Math.max(0, attemptCount - 1))) + jitter;
}

const CLAIMABLE = `(
  (status IN ('pending', 'retry') AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
  OR (status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
)`;

/**
 * Oldest first, except that `user.reevaluate` (a latency event, queued in bulk by imports and role
 * changes) goes after every other type: a backlog of them never delays a force revoke, a policy
 * event or a wallet revoke inside the per-run budget.
 */
async function claimEvent(
  adapter: DatabaseAdapter,
  tenantId: string,
  ownerId: string,
  now: number
): Promise<OutboxClaim | null> {
  const candidate = await adapter.queryOne<{ id: string }>(
    `SELECT id FROM core_event_outbox
      WHERE tenant_id = ? AND outbox_kind = '${OUTBOX_KIND}' AND ${CLAIMABLE}
      ORDER BY CASE WHEN event_type = 'user.reevaluate' THEN 1 ELSE 0 END, created_at, id LIMIT 1`,
    [tenantId, now, now]
  );
  if (!candidate) return null;
  const claimed = await adapter.execute(
    `UPDATE core_event_outbox
        SET status = 'leased', attempt_count = attempt_count + 1,
            lease_owner = ?, lease_expires_at = ?, next_attempt_at = NULL,
            last_error_code = NULL, updated_at = ?
      WHERE id = ? AND tenant_id = ? AND outbox_kind = '${OUTBOX_KIND}' AND ${CLAIMABLE}`,
    [ownerId, now + END_USER_REVOCATION_LEASE_SECONDS, now, candidate.id, tenantId, now, now]
  );
  if (claimed.rowsAffected !== 1) return null;
  return adapter.queryOne<OutboxClaim>(
    `SELECT id, event_type, payload_json, metadata_json, attempt_count, max_attempts
       FROM core_event_outbox
      WHERE id = ? AND tenant_id = ? AND status = 'leased' AND lease_owner = ?`,
    [candidate.id, tenantId, ownerId]
  );
}

const LEASE_GUARD = `id = ? AND tenant_id = ? AND outbox_kind = '${OUTBOX_KIND}'
        AND status = 'leased' AND lease_owner = ? AND attempt_count = ?`;

function leaseGuardParams(tenantId: string, ownerId: string, claim: OutboxClaim): unknown[] {
  return [claim.id, tenantId, ownerId, claim.attempt_count];
}

async function guarded(adapter: DatabaseAdapter, sql: string, params: unknown[]): Promise<void> {
  const result = await adapter.execute(sql, params);
  if (result.rowsAffected !== 1) throw new StaleLeaseError();
}

async function extendLease(
  adapter: DatabaseAdapter,
  tenantId: string,
  ownerId: string,
  claim: OutboxClaim,
  now: number
): Promise<void> {
  await guarded(
    adapter,
    `UPDATE core_event_outbox SET lease_expires_at = ?, updated_at = ? WHERE ${LEASE_GUARD}`,
    [now + END_USER_REVOCATION_LEASE_SECONDS, now, ...leaseGuardParams(tenantId, ownerId, claim)]
  );
}

async function completeEvent(
  adapter: DatabaseAdapter,
  tenantId: string,
  ownerId: string,
  claim: OutboxClaim,
  now: number
): Promise<void> {
  await guarded(
    adapter,
    `UPDATE core_event_outbox
        SET status = 'succeeded', completed_at = COALESCE(completed_at, ?),
            lease_owner = NULL, lease_expires_at = NULL, next_attempt_at = NULL,
            last_error_code = NULL, metadata_json = NULL, updated_at = ?
      WHERE ${LEASE_GUARD}`,
    [now, now, ...leaseGuardParams(tenantId, ownerId, claim)]
  );
}

async function deadLetterEvent(
  adapter: DatabaseAdapter,
  tenantId: string,
  ownerId: string,
  claim: OutboxClaim,
  now: number,
  code: string
): Promise<void> {
  await guarded(
    adapter,
    `UPDATE core_event_outbox
        SET status = 'dead_letter', dead_lettered_at = COALESCE(dead_lettered_at, ?),
            lease_owner = NULL, lease_expires_at = NULL, next_attempt_at = NULL,
            last_error_code = ?, updated_at = ?
      WHERE ${LEASE_GUARD}`,
    [now, code, now, ...leaseGuardParams(tenantId, ownerId, claim)]
  );
}

/** A failed attempt: back off, or dead-letter when the attempts are used up. */
async function releaseFailure(
  adapter: DatabaseAdapter,
  tenantId: string,
  ownerId: string,
  claim: OutboxClaim,
  now: number,
  code: string
): Promise<'retried' | 'dead_lettered'> {
  if (claim.attempt_count >= claim.max_attempts) {
    await deadLetterEvent(adapter, tenantId, ownerId, claim, now, code);
    return 'dead_lettered';
  }
  await guarded(
    adapter,
    `UPDATE core_event_outbox
        SET status = 'retry', lease_owner = NULL, lease_expires_at = NULL,
            next_attempt_at = ?, last_error_code = ?, metadata_json = NULL, updated_at = ?
      WHERE ${LEASE_GUARD}`,
    [
      now + retryDelaySeconds(claim.id, claim.attempt_count),
      code,
      now,
      ...leaseGuardParams(tenantId, ownerId, claim),
    ]
  );
  return 'retried';
}

/** Budget ran out with work left: release at once, without counting the attempt. */
async function releaseContinuation(
  adapter: DatabaseAdapter,
  tenantId: string,
  ownerId: string,
  claim: OutboxClaim,
  now: number,
  cursor: string | null
): Promise<void> {
  await guarded(
    adapter,
    `UPDATE core_event_outbox
        SET status = 'pending', attempt_count = ?, lease_owner = NULL, lease_expires_at = NULL,
            next_attempt_at = ?, metadata_json = ?, updated_at = ?
      WHERE ${LEASE_GUARD}`,
    [
      Math.max(0, claim.attempt_count - 1),
      now,
      cursor === null ? null : JSON.stringify({ cursor }),
      now,
      ...leaseGuardParams(tenantId, ownerId, claim),
    ]
  );
}

function parseCursor(metadataJson: string | null): string | null {
  if (!metadataJson) return null;
  try {
    const parsed: unknown = JSON.parse(metadataJson);
    const cursor = (parsed as { cursor?: unknown } | null)?.cursor;
    return typeof cursor === 'string' && cursor !== '' ? cursor : null;
  } catch {
    return null;
  }
}

function parsePayloadRevision(payloadJson: string, tenantId: string): number | null {
  try {
    const payload = JSON.parse(payloadJson) as Record<string, unknown>;
    if (
      payload.tenant_id === tenantId &&
      payload.setting_kind === 'end_user_haip' &&
      Number.isInteger(payload.revision) &&
      (payload.revision as number) >= 1
    ) {
      return payload.revision as number;
    }
  } catch {
    // fall through
  }
  return null;
}

type EventOutcome =
  | { kind: 'done' }
  | { kind: 'retry'; code: string }
  | { kind: 'continue'; cursor: string | null };

interface RunState {
  credentialsLeft: number;
  result: EndUserRevocationRunResult;
}

async function processEvent(
  ctx: EndUserReviewContext,
  claim: OutboxClaim,
  ownerId: string,
  state: RunState,
  clock: () => number
): Promise<EventOutcome> {
  const { adapter, tenantId, log } = ctx;
  const revision = parsePayloadRevision(claim.payload_json, tenantId);
  if (revision === null) return { kind: 'retry', code: 'event_payload_invalid' };
  const extend = () => extendLease(adapter, tenantId, ownerId, claim, clock());
  // Every credential write is preceded by a lease check on the real clock (see beforeWrite).
  ctx.beforeWrite = extend;

  let mode: 'revoke' | 'reevaluate' | null = null;
  let safeCursor: string | null = null; // just before the first unresolved credential
  let cursor: string | null = null;
  let retryCode: string | null = null;
  let first = true;
  for (;;) {
    // The setting is read again for every page: a blanket revoke only continues while it is
    // still disabled, and then only for credentials issued below the disabled revision (one
    // issued after a later re-enable carries a higher revision and is never matched).
    let setting: Awaited<ReturnType<typeof loadEndUserIssuanceSetting>>;
    try {
      setting = await loadEndUserIssuanceSetting(adapter, tenantId);
    } catch {
      return { kind: 'retry', code: 'setting_unavailable' };
    }
    if (setting.state === 'unset') {
      log.error('End-user credential revocation: setting is unset', {
        tenantId,
        eventId: claim.id,
      });
      return { kind: 'retry', code: 'setting_unset' };
    }
    if (setting.revision < revision) return { kind: 'retry', code: 'setting_revision_stale' };
    const pageMode = setting.state === 'disabled' ? 'revoke' : 'reevaluate';
    if (first) {
      mode = pageMode;
      cursor = mode === 'reevaluate' ? parseCursor(claim.metadata_json) : null;
      safeCursor = cursor;
      first = false;
    } else if (pageMode !== mode) {
      // The setting changed under the event: release it to be decided afresh.
      return { kind: 'continue', cursor: null };
    }
    const page = await ctx.repository.findEndUserCredentialsForReview(
      tenantId,
      {
        statuses: END_USER_REVIEW_STATUSES,
        ...(mode === 'revoke' ? { policyRevisionBelow: setting.revision } : {}),
      },
      { after: cursor, limit: PAGE_SIZE }
    );
    for (const credential of page.items) {
      if (state.credentialsLeft <= 0) {
        // An unresolved credential must not be skipped by a stored cursor, and the event must not
        // succeed over it: with one behind us the event is retried (cursor reset) instead.
        return retryCode === null
          ? { kind: 'continue', cursor: safeCursor }
          : { kind: 'retry', code: retryCode };
      }
      await extend();
      state.credentialsLeft -= 1;
      const auditId = `${claim.id}:${credential.id}`;
      let unresolved = false;
      if (mode === 'revoke') {
        const outcome = await revokeEndUserCredential(ctx, credential.id, {
          id: auditId,
          eventType: 'credential.revoked.policy',
          reasonCode: 'setting_disabled',
          payload: { previous_status: credential.status, setting_revision: setting.revision },
        });
        if (outcome === 'revoked') state.result.revoked += 1;
        else if (outcome === 'conflict') {
          retryCode ??= 'status_conflict';
          unresolved = true;
        }
      } else {
        const outcome = await reviewEndUserCredential(ctx, credential, auditId);
        if (outcome.result === 'revoked') state.result.revoked += 1;
        else if (outcome.result === 'kept') state.result.kept += 1;
        else {
          retryCode ??= outcome.code;
          unresolved = true;
        }
      }
      cursor = credential.id;
      if (!unresolved && retryCode === null) safeCursor = credential.id;
    }
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  return retryCode === null ? { kind: 'done' } : { kind: 'retry', code: retryCode };
}

function newReviewContext(
  env: Env,
  input: EndUserRevocationRunInput,
  nowSeconds: number
): EndUserReviewContext {
  return {
    env,
    tenantId: input.tenantId,
    adapter: input.metadataAdapter,
    repository: new IssuedCredentialRepository(input.metadataAdapter),
    deps: input.deps ?? createEndUserReviewDependencies(env),
    log: input.log ?? silentRevocationLogger,
    nowSeconds,
  };
}

export async function processEndUserCredentialRevocation(
  env: Env,
  input: EndUserRevocationRunInput
): Promise<EndUserRevocationRunResult> {
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const ownerId = input.ownerId ?? `end-user-revocation-${crypto.randomUUID()}`;
  const ctx = newReviewContext(env, input, now);
  const fixedNow = input.now;
  const clock =
    input.clock ?? (fixedNow !== undefined ? () => fixedNow : () => Math.floor(Date.now() / 1000));
  const { adapter, tenantId, log } = ctx;
  const state: RunState = {
    credentialsLeft: input.budget?.maxCredentials ?? 100,
    result: {
      eventsCompleted: 0,
      eventsRetried: 0,
      eventsDeadLettered: 0,
      eventsContinued: 0,
      staleLeases: 0,
      revoked: 0,
      kept: 0,
    },
  };
  const maxEvents = input.budget?.maxEvents ?? 3;

  for (let handled = 0; handled < maxEvents && state.credentialsLeft > 0; handled += 1) {
    const claim = await claimEvent(adapter, tenantId, ownerId, clock());
    if (!claim) break;
    try {
      let outcome: EventOutcome;
      if (claim.attempt_count > claim.max_attempts) {
        // Attempts burned by workers that died holding the lease.
        await deadLetterEvent(adapter, tenantId, ownerId, claim, clock(), 'attempts_exhausted');
        state.result.eventsDeadLettered += 1;
        continue;
      }
      if (
        claim.event_type !== 'policy.revoke' &&
        claim.event_type !== 'policy.reevaluate' &&
        claim.event_type !== WALLET_REVOKE_EVENT_TYPE &&
        claim.event_type !== USER_FORCE_REVOKE_EVENT_TYPE &&
        claim.event_type !== USER_REEVALUATE_EVENT_TYPE
      ) {
        log.error('End-user credential revocation: unknown event type', {
          tenantId,
          eventId: claim.id,
          eventType: claim.event_type,
        });
        await deadLetterEvent(adapter, tenantId, ownerId, claim, clock(), 'unknown_event_type');
        state.result.eventsDeadLettered += 1;
        continue;
      }
      try {
        if (claim.event_type === WALLET_REVOKE_EVENT_TYPE) {
          const budget = { credentialsLeft: state.credentialsLeft, revoked: 0 };
          try {
            outcome = await processWalletRevokeEvent(ctx, claim, budget, () =>
              extendLease(adapter, tenantId, ownerId, claim, clock())
            );
          } finally {
            state.credentialsLeft = budget.credentialsLeft;
            state.result.revoked += budget.revoked;
          }
        } else if (
          claim.event_type === USER_FORCE_REVOKE_EVENT_TYPE ||
          claim.event_type === USER_REEVALUATE_EVENT_TYPE
        ) {
          const budget = { credentialsLeft: state.credentialsLeft, revoked: 0, kept: 0 };
          try {
            outcome = await processUserEvent(ctx, claim, budget, () =>
              extendLease(adapter, tenantId, ownerId, claim, clock())
            );
          } finally {
            state.credentialsLeft = budget.credentialsLeft;
            state.result.revoked += budget.revoked;
            state.result.kept += budget.kept;
          }
        } else {
          outcome = await processEvent(ctx, claim, ownerId, state, clock);
        }
      } catch (error) {
        if (error instanceof StaleLeaseError) throw error;
        log.error(
          'End-user credential revocation: event failed',
          { tenantId, eventId: claim.id },
          error instanceof Error ? error : undefined
        );
        outcome = { kind: 'retry', code: 'event_processing_failed' };
      }
      if (outcome.kind === 'done') {
        await completeEvent(adapter, tenantId, ownerId, claim, clock());
        state.result.eventsCompleted += 1;
      } else if (outcome.kind === 'continue') {
        await releaseContinuation(adapter, tenantId, ownerId, claim, clock(), outcome.cursor);
        state.result.eventsContinued += 1;
      } else {
        const released = await releaseFailure(
          adapter,
          tenantId,
          ownerId,
          claim,
          clock(),
          outcome.code
        );
        if (released === 'dead_lettered') {
          log.error('End-user credential revocation: event dead-lettered', {
            tenantId,
            eventId: claim.id,
            code: outcome.code,
          });
          state.result.eventsDeadLettered += 1;
        } else {
          state.result.eventsRetried += 1;
        }
      }
    } catch (error) {
      if (!(error instanceof StaleLeaseError)) throw error;
      // Another worker owns the event now: its writes stand and ours stop here.
      log.warn('End-user credential revocation: lease lost', { tenantId, eventId: claim.id });
      state.result.staleLeases += 1;
    }
  }
  return state.result;
}

/** A dead-lettered event, run again from the start. False when it is not dead-lettered. */
export async function requeueEndUserCredentialRevocationEvent(
  adapter: DatabaseAdapter,
  tenantId: string,
  eventId: string,
  now: number = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  const result = await adapter.execute(
    `UPDATE core_event_outbox
        SET status = 'pending', attempt_count = 0, next_attempt_at = ?,
            lease_owner = NULL, lease_expires_at = NULL, dead_lettered_at = NULL,
            last_error_code = NULL, metadata_json = NULL, updated_at = ?
      WHERE id = ? AND tenant_id = ? AND outbox_kind = '${OUTBOX_KIND}'
        AND status IN ('dead_letter', 'dead_lettered')`,
    [now, now, eventId, tenantId]
  );
  return result.rowsAffected === 1;
}

/** Completed events older than the retention (30 days). Returns how many were deleted. */
export async function pruneEndUserCredentialRevocationEvents(
  adapter: DatabaseAdapter,
  tenantId: string,
  now: number = Math.floor(Date.now() / 1000),
  limit = 500
): Promise<number> {
  const result = await adapter.execute(
    `DELETE FROM core_event_outbox
      WHERE id IN (
        SELECT id FROM core_event_outbox
         WHERE tenant_id = ? AND outbox_kind = '${OUTBOX_KIND}'
           AND status = 'succeeded' AND completed_at IS NOT NULL AND completed_at < ?
         ORDER BY completed_at LIMIT ?
      )`,
    [tenantId, now - END_USER_REVOCATION_RETENTION_SECONDS, limit]
  );
  return result.rowsAffected;
}

export interface DueReevaluationResult {
  revoked: number;
  kept: number;
  retry: number;
  /** Rows whose due time was cleared because the credential is no longer live. */
  cleared: number;
}

/**
 * Credentials whose `reevaluate_at` has passed (a role assignment's expiry), evaluated like an
 * event's credentials with audit id `due:<reevaluate_at>:<credential id>`. A credential that
 * cannot be decided keeps its due time and is looked at again on the next run.
 */
export async function processDueEndUserCredentialReevaluations(
  env: Env,
  input: EndUserRevocationRunInput
): Promise<DueReevaluationResult> {
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const ctx = newReviewContext(env, input, now);
  const result: DueReevaluationResult = { revoked: 0, kept: 0, retry: 0, cleared: 0 };
  let left = input.budget?.maxCredentials ?? 100;
  let cursor: string | null = null;
  for (;;) {
    const page = await ctx.repository.findEndUserCredentialsDueForReevaluation(ctx.tenantId, now, {
      after: cursor,
      limit: PAGE_SIZE,
    });
    for (const credential of page.items) {
      // Every row costs budget, clearing a revoked one included.
      if (left <= 0) return result;
      left -= 1;
      cursor = credential.id;
      if (credential.reevaluateAt === null) continue;
      if (!END_USER_REVIEW_STATUSES.includes(credential.status)) {
        // The finder does not look at the status: a revoked row must stop coming back.
        if (
          await ctx.repository.setEndUserCredentialReevaluateAt(ctx.tenantId, credential.id, null, {
            ifCurrent: credential.reevaluateAt,
          })
        ) {
          result.cleared += 1;
        }
        continue;
      }
      const outcome = await reviewEndUserCredential(
        ctx,
        credential,
        `due:${credential.reevaluateAt}:${credential.id}`
      );
      if (outcome.result === 'revoked') result.revoked += 1;
      else if (outcome.result === 'kept') result.kept += 1;
      else {
        result.retry += 1;
        // Undecidable: never revoked or cleared, but moved back so later rows are reached. A lost
        // CAS (the row changed under us) is left for the next tick.
        if (outcome.code !== 'reevaluate_at_conflict') {
          await ctx.repository.setEndUserCredentialReevaluateAt(
            ctx.tenantId,
            credential.id,
            now + END_USER_DUE_RETRY_SECONDS,
            { ifCurrent: credential.reevaluateAt }
          );
        }
      }
    }
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  return result;
}

/** The 5-minute job: events, then due times, for each tenant; one tenant's failure is isolated. */
export async function processScheduledEndUserCredentialRevocation(
  env: Env,
  tenantIds: readonly string[],
  resolveMetadataAdapter: (tenantId: string) => Promise<DatabaseAdapter>,
  log: RevocationLogger,
  options: { now?: number; budget?: EndUserRevocationBudget; deps?: EndUserReviewDependencies } = {}
): Promise<void> {
  for (const tenantId of tenantIds) {
    try {
      const metadataAdapter = await resolveMetadataAdapter(tenantId);
      const input = { tenantId, metadataAdapter, log, ...options };
      await processEndUserCredentialRevocation(env, input);
      await processDueEndUserCredentialReevaluations(env, input);
    } catch (error) {
      log.warn('End-user credential revocation deferred', {
        tenantId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }
}

/** The 6-hour job: prune old completed events, per tenant, failures isolated. */
export async function pruneScheduledEndUserCredentialRevocationEvents(
  tenantIds: readonly string[],
  resolveMetadataAdapter: (tenantId: string) => Promise<DatabaseAdapter>,
  log: Pick<RevocationLogger, 'warn'>,
  now?: number
): Promise<void> {
  for (const tenantId of tenantIds) {
    try {
      await pruneEndUserCredentialRevocationEvents(
        await resolveMetadataAdapter(tenantId),
        tenantId,
        now
      );
    } catch (error) {
      log.warn('End-user credential revocation event cleanup deferred', {
        tenantId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }
}
