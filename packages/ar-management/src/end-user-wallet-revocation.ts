/**
 * The `wallet.revoke` event of the end-user credential revocation worker (Phase 1A, A5a).
 *
 * Revokes every end-user credential of the event's tenant issued to the event's wallet client
 * that is active, suspended or pending and was created at or before the event's base time (the
 * server time when the administrator's request was accepted): credentials issued afterwards
 * survive. It does not look at the issuance setting; the request is the decision. Each
 * revocation is one atomic unit with its audit row (`credential.revoked.wallet`, id
 * `<event id>:<credential id>`), so a re-run finds it revoked and writes nothing more.
 */
import { WALLET_REVOKE_OUTBOX_EVENT } from '@authrim/ar-lib-core';
import {
  END_USER_REVIEW_STATUSES,
  revokeEndUserCredential,
  type EndUserReviewContext,
} from './end-user-credential-review';

export const WALLET_REVOKE_EVENT_TYPE = WALLET_REVOKE_OUTBOX_EVENT;
const PAGE_SIZE = 25;

export type WalletRevokeOutcome =
  | { kind: 'done' }
  | { kind: 'retry'; code: string }
  | { kind: 'continue'; cursor: string | null };

export interface WalletRevokeBudget {
  credentialsLeft: number;
  revoked: number;
}

interface WalletRevokePayload {
  clientId: string;
  baseTimeMs: number;
}

function parseWalletRevokePayload(
  payloadJson: string,
  tenantId: string
): WalletRevokePayload | null {
  try {
    const payload = JSON.parse(payloadJson) as Record<string, unknown>;
    if (
      payload.tenant_id === tenantId &&
      typeof payload.client_id === 'string' &&
      payload.client_id !== '' &&
      Number.isSafeInteger(payload.base_time_ms) &&
      (payload.base_time_ms as number) >= 1
    ) {
      return { clientId: payload.client_id, baseTimeMs: payload.base_time_ms as number };
    }
  } catch {
    // fall through
  }
  return null;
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

/**
 * `extend` re-checks and extends the event's lease (throwing when it was lost); it runs before
 * every credential write and is also installed as the context's `beforeWrite`.
 */
export async function processWalletRevokeEvent(
  ctx: EndUserReviewContext,
  claim: { id: string; payload_json: string; metadata_json: string | null },
  budget: WalletRevokeBudget,
  extend: () => Promise<void>
): Promise<WalletRevokeOutcome> {
  const payload = parseWalletRevokePayload(claim.payload_json, ctx.tenantId);
  if (payload === null) return { kind: 'retry', code: 'event_payload_invalid' };
  ctx.beforeWrite = extend;

  // The revoked credentials leave the target set, so a stored cursor only saves re-reading; it
  // never passes an unresolved credential (see `safeCursor`).
  let cursor = parseCursor(claim.metadata_json);
  let safeCursor = cursor;
  let retryCode: string | null = null;
  for (;;) {
    const page = await ctx.repository.findEndUserCredentialsForReview(
      ctx.tenantId,
      {
        statuses: END_USER_REVIEW_STATUSES,
        walletClientId: payload.clientId,
        createdAtOrBefore: payload.baseTimeMs,
      },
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
      const outcome = await revokeEndUserCredential(ctx, credential.id, {
        id: `${claim.id}:${credential.id}`,
        eventType: 'credential.revoked.wallet',
        reasonCode: 'wallet_revoked',
        payload: {
          previous_status: credential.status,
          client_id: payload.clientId,
          base_time_ms: payload.baseTimeMs,
        },
      });
      if (outcome === 'revoked') budget.revoked += 1;
      const unresolved = outcome === 'conflict';
      if (unresolved) retryCode ??= 'status_conflict';
      cursor = credential.id;
      if (!unresolved && retryCode === null) safeCursor = credential.id;
    }
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  return retryCode === null ? { kind: 'done' } : { kind: 'retry', code: retryCode };
}
