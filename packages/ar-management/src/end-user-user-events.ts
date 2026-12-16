/**
 * The user-side events of the end-user credential revocation worker (Phase 1C, C12):
 * `user.force_revoke` and `user.reevaluate` (written by `end-user-credential-events.ts` in
 * ar-lib-core after an account lifecycle change, a role change or a change of a claim source).
 *
 * - `user.force_revoke { user_id, lifecycle, version_ms }`: the account left the active
 *   lifecycle. The user's active, suspended and pending credentials issued at or before that
 *   lifecycle version (or recording none) are revoked, audit id `<event id>:<credential id>`.
 *   A credential issued under a later lifecycle version (the account was resumed and the user
 *   issued again) is kept: a stale event never touches it. A resumed account does not un-revoke
 *   anything, and a revoked credential is never looked at again by a re-evaluation.
 * - `user.reevaluate { user_id }`: each of the user's credentials gets the review of the daily
 *   re-check (`reviewEndUserCredential`): revoked only on a decision, never on "cannot tell".
 *
 * Like the policy events, an unset or unreadable setting is a retry, never a revocation. A user
 * with no credential left is a finished event.
 */
import { loadEndUserIssuanceSetting } from '@authrim/ar-lib-core';
import {
  END_USER_REVIEW_STATUSES,
  reviewEndUserCredential,
  revokeEndUserCredential,
  type EndUserReviewContext,
} from './end-user-credential-review';

export const USER_FORCE_REVOKE_EVENT_TYPE = 'user.force_revoke';
export const USER_REEVALUATE_EVENT_TYPE = 'user.reevaluate';
const PAGE_SIZE = 25;

export type UserEventOutcome =
  | { kind: 'done' }
  | { kind: 'retry'; code: string }
  | { kind: 'continue'; cursor: string | null };

export interface UserEventBudget {
  credentialsLeft: number;
  revoked: number;
  kept: number;
}

interface UserEventPayload {
  userId: string;
  lifecycle: string | null;
  versionMs: number | null;
}

function parseUserEventPayload(
  payloadJson: string,
  tenantId: string,
  eventType: string
): UserEventPayload | null {
  try {
    const payload = JSON.parse(payloadJson) as Record<string, unknown>;
    if (
      payload.tenant_id !== tenantId ||
      typeof payload.user_id !== 'string' ||
      payload.user_id === ''
    ) {
      return null;
    }
    if (eventType === USER_FORCE_REVOKE_EVENT_TYPE) {
      if (
        typeof payload.lifecycle !== 'string' ||
        payload.lifecycle === '' ||
        payload.lifecycle === 'active' ||
        !Number.isSafeInteger(payload.version_ms) ||
        (payload.version_ms as number) < 0
      ) {
        return null;
      }
      return {
        userId: payload.user_id,
        lifecycle: payload.lifecycle,
        versionMs: payload.version_ms as number,
      };
    }
    return { userId: payload.user_id, lifecycle: null, versionMs: null };
  } catch {
    return null;
  }
}

function parseCursor(metadataJson: string | null): string | null {
  if (!metadataJson) return null;
  try {
    const cursor = (JSON.parse(metadataJson) as { cursor?: unknown } | null)?.cursor;
    return typeof cursor === 'string' && cursor !== '' ? cursor : null;
  } catch {
    return null;
  }
}

/** The audit reason of a force revoke, by the lifecycle the account moved to. */
export function forceRevokeReason(lifecycle: string): string {
  switch (lifecycle) {
    case 'suspended':
      return 'account_suspended';
    case 'locked':
      return 'account_locked';
    case 'deleting':
    case 'deleted':
      return 'account_deleted';
    case 'inactive':
      return 'account_inactive';
    default:
      return 'account_not_active';
  }
}

/**
 * `extend` re-checks and extends the event's lease (throwing when it was lost); it runs before
 * every credential write and is also installed as the context's `beforeWrite`.
 */
export async function processUserEvent(
  ctx: EndUserReviewContext,
  claim: { id: string; event_type: string; payload_json: string; metadata_json: string | null },
  budget: UserEventBudget,
  extend: () => Promise<void>
): Promise<UserEventOutcome> {
  const payload = parseUserEventPayload(claim.payload_json, ctx.tenantId, claim.event_type);
  if (payload === null) return { kind: 'retry', code: 'event_payload_invalid' };
  ctx.beforeWrite = extend;

  try {
    const setting = await loadEndUserIssuanceSetting(ctx.adapter, ctx.tenantId);
    if (setting.state === 'unset') {
      ctx.log.error('End-user credential user event: setting is unset', {
        tenantId: ctx.tenantId,
        eventId: claim.id,
      });
      return { kind: 'retry', code: 'setting_unset' };
    }
  } catch {
    return { kind: 'retry', code: 'setting_unavailable' };
  }

  const forceRevoke = claim.event_type === USER_FORCE_REVOKE_EVENT_TYPE;
  let cursor = parseCursor(claim.metadata_json);
  let safeCursor = cursor;
  let retryCode: string | null = null;
  for (;;) {
    const page = await ctx.repository.findEndUserCredentialsForReview(
      ctx.tenantId,
      { statuses: END_USER_REVIEW_STATUSES, userId: payload.userId },
      { after: cursor, limit: PAGE_SIZE }
    );
    for (const credential of page.items) {
      if (budget.credentialsLeft <= 0) {
        return retryCode === null
          ? { kind: 'continue', cursor: safeCursor }
          : { kind: 'retry', code: retryCode };
      }
      await extend();
      budget.credentialsLeft -= 1;
      const auditId = `${claim.id}:${credential.id}`;
      let unresolved = false;
      if (forceRevoke) {
        const version = payload.versionMs as number;
        if (
          credential.accountLifecycleVersion !== null &&
          credential.accountLifecycleVersion > version
        ) {
          // Issued after the lifecycle this event is about (the account came back and the user
          // issued again): not this event's to revoke.
          budget.kept += 1;
        } else {
          const outcome = await revokeEndUserCredential(ctx, credential.id, {
            id: auditId,
            eventType: 'credential.revoked.ineligible',
            reasonCode: forceRevokeReason(payload.lifecycle as string),
            payload: {
              previous_status: credential.status,
              lifecycle: payload.lifecycle,
              version_ms: version,
            },
          });
          if (outcome === 'revoked') budget.revoked += 1;
          else if (outcome === 'conflict') {
            retryCode ??= 'status_conflict';
            unresolved = true;
          }
        }
      } else {
        const outcome = await reviewEndUserCredential(ctx, credential, auditId);
        if (outcome.result === 'revoked') budget.revoked += 1;
        else if (outcome.result === 'kept') budget.kept += 1;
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
