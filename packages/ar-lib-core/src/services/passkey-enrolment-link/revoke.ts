/**
 * Revokes a user's issued enrolment link: one batch whose first statement moves the row from
 * `issued` to `revoked` at the version read (compare-and-swap), followed by the caller's
 * co-committed statements selected from the row as that statement leaves it. A link that is
 * already revoked, used or absent is answered without a write. The outcome is read back from the
 * row, never taken from row counts (D1 checks those only after the commit).
 */
import type { DatabaseAdapter, PreparedStatement } from '../../db/adapter';
import { linkKeyParams, linkKeySql, linkWriteGate, readEnrolmentLink } from './row';
import type { EnrolmentCoCommit, EnrolmentLinkRecord, RevokeEnrolmentLinkResult } from './types';

export interface RevokeEnrolmentLinkInput {
  tenantId: string;
  userId: string;
  /** This revocation's id: written to the row's correlation_id. */
  operationId: string;
  /** The instant of the revocation (ms). */
  now: number;
  /** The link version the caller acted on; a different current version refuses (`account_busy`). */
  expectedVersion?: number;
  coCommit?: readonly EnrolmentCoCommit[];
}

function settledReason(
  link: EnrolmentLinkRecord | null
): Exclude<RevokeEnrolmentLinkResult, { ok: true }>['reason'] | null {
  if (!link) return 'not_found';
  if (link.status === 'revoked') return 'already_revoked';
  if (link.status === 'consumed') return 'enrolment_link_used';
  return null;
}

export async function revokeEnrolmentLink(
  adapter: DatabaseAdapter,
  input: RevokeEnrolmentLinkInput
): Promise<RevokeEnrolmentLinkResult> {
  if (!input.tenantId || !input.userId || !input.operationId)
    throw new Error('enrolment_revoke_input_invalid');
  if (!Number.isSafeInteger(input.now) || input.now < 0)
    throw new Error('enrolment_revoke_time_invalid');

  const link = await readEnrolmentLink(adapter, input.tenantId, input.userId);
  const settled = settledReason(link);
  if (settled || !link) return { ok: false, reason: settled ?? 'not_found' };
  if (input.expectedVersion !== undefined && input.expectedVersion !== link.version)
    return { ok: false, reason: 'account_busy' };

  const version = link.version + 1;
  const gate = linkWriteGate({
    tenantId: input.tenantId,
    userId: input.userId,
    status: 'revoked',
    version,
    operationId: input.operationId,
  });
  const statements: PreparedStatement[] = [
    {
      sql: `UPDATE core_coordination_state
               SET status = 'revoked', epoch_or_version = CAST(? AS BIGINT), correlation_id = ?,
                   updated_at = ?
             WHERE ${linkKeySql()} AND status = 'issued' AND epoch_or_version = ?`,
      params: [
        version,
        input.operationId,
        input.now,
        ...linkKeyParams(input.tenantId, input.userId),
        link.version,
      ],
    },
    ...(input.coCommit ?? []).map((build) => build(gate)),
  ];

  let failure: Error | undefined;
  try {
    await adapter.batch(statements, { retry: false });
  } catch (error) {
    failure = error instanceof Error ? error : new Error('database_batch_failed', { cause: error });
  }

  const current = await readEnrolmentLink(adapter, input.tenantId, input.userId);
  if (
    current?.status === 'revoked' &&
    current.correlationId === input.operationId &&
    current.version === version
  )
    return { ok: true, version };
  const reason = settledReason(current);
  if (reason) return { ok: false, reason };
  if (failure !== undefined) throw failure;
  return { ok: false, reason: 'account_busy' };
}
