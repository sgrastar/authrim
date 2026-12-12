import type { Context } from 'hono';
import {
  checkEmailRegistration,
  createLookupBlindIndexes,
  normalizeLookupEmail,
  invalidateUserCache,
  resolveAccountDataContextFromHono,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import {
  addAccountEmail,
  resumeIdentifierReplacementOperation,
} from './account-identifier-replacement';
import { IdentifierReplacementOperationRepository } from './identifier-replacement-operation';
import { loadLookupHmacRuntimeKeys } from './lookup-hmac-runtime';

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Uses the existing durable replacement and Lookup reservation, including retry/revocation. */
export async function changeAdminUserEmail(
  c: Context<{ Bindings: Env }>,
  input: {
    tenantId: string;
    userId: string;
    actorId: string;
    pii: DatabaseAdapter;
    oldEmail: string | null;
    newEmail: string;
  }
): Promise<boolean> {
  const next = normalizeLookupEmail(input.newEmail);
  const old = input.oldEmail?.trim() || null;
  const pending = await input.pii.queryOne<{ operation_id: string; new_value_json: string }>(
    `SELECT operation.operation_id, history.new_value_json
       FROM pii_identity_operations operation
       JOIN pii_audit_events history
         ON history.operation_id = operation.operation_id
        AND history.event_kind = 'identifier_replacement'
      WHERE operation.operation_kind = 'identifier_replacement'
        AND operation.tenant_id = ? AND operation.account_id = ?
        AND operation.authority = 'admin' AND operation.identifier_kind = 'email_exact'
        AND operation.state NOT IN ('completed', 'canceled')`,
    [input.tenantId, input.userId],
    { consistencyClass: 'primary_required' }
  );
  if (pending) {
    if (JSON.parse(pending.new_value_json) !== next) throw new Error('admin_email_change_conflict');
    await resolveAccountDataContextFromHono(c, input.userId);
    const state = await resumeIdentifierReplacementOperation(c, {
      operationId: pending.operation_id,
      tenantId: input.tenantId,
      accountId: input.userId,
    });
    await requireCompleted(input.pii, pending.operation_id, state);
    return true;
  }
  if (old && normalizeLookupEmail(old) === next) return false;
  const idempotencyKey = c.req.header('Idempotency-Key')?.trim();
  if (!idempotencyKey || !/^[\x21-\x7e]{8,128}$/.test(idempotencyKey)) {
    throw new Error('admin_email_idempotency_required');
  }
  const registration = await checkEmailRegistration(c.env, {
    tenantId: input.tenantId,
    email: next,
  });
  if (registration === 'blocked') throw new Error('admin_email_change_conflict');
  if (registration === 'unavailable') throw new Error('admin_email_change_pending');
  await resolveAccountDataContextFromHono(c, input.userId);
  const idempotencyKeySha256 = await sha256(idempotencyKey);
  if (!old) {
    // A first-address addition must resume the same pinned directory publication even after
    // the form is reloaded. An erased prior value starts a new addition generation.
    const erased = await input.pii.queryOne<{ updated_at: number }>(
      `SELECT updated_at FROM account_pii_records
        WHERE tenant_id = ? AND user_id = ?
          AND (lifecycle_state <> 'active' OR (email IS NULL AND version > 1))`,
      [input.tenantId, input.userId],
      { consistencyClass: 'primary_required' }
    );
    const suffix = await sha256(
      JSON.stringify([
        'admin-email-addition',
        input.tenantId,
        input.userId,
        erased?.updated_at ?? 0,
      ])
    );
    await addAccountEmail(c, {
      tenantId: input.tenantId,
      accountId: input.userId,
      challengeId: `identifier-replacement-${suffix.slice(0, 36)}`,
      email: next,
      idempotencyKeySha256: suffix,
      verified: false,
    });
    await invalidateUserCache(c.env, input.tenantId, input.userId);
    return true;
  }
  const keys = (await loadLookupHmacRuntimeKeys(c.env)).readKeys;
  const [oldIndexes, newIndexes] = await Promise.all([
    createLookupBlindIndexes('email_exact', old, keys),
    createLookupBlindIndexes('email_exact', next, keys),
  ]);
  const seed = await sha256(JSON.stringify([input.tenantId, input.userId, idempotencyKey]));
  const operationId = `identifier-replacement:${seed.slice(0, 8)}-${seed.slice(8, 12)}-5${seed.slice(13, 16)}-8${seed.slice(17, 20)}-${seed.slice(20, 32)}`;
  const repository = new IdentifierReplacementOperationRepository(input.pii);
  const operation = await repository.create({
    operationId,
    outboxId: `outbox:${operationId}`,
    tenantId: input.tenantId,
    accountId: input.userId,
    authority: 'admin',
    actorRef: input.actorId,
    idempotencyKeySha256,
    requestFingerprintSha256: await sha256(
      JSON.stringify([input.tenantId, input.userId, old, next])
    ),
    oldValue: old,
    newValue: next,
    oldValueSha256: await sha256(old),
    newValueSha256: await sha256(next),
    oldIndexes,
    newIndexes,
    authorityEvidence: { authority: 'admin:users:write', actorId: input.actorId },
    verificationEvidence: { method: 'admin_update', verified: false },
  });
  const state = await resumeIdentifierReplacementOperation(c, {
    operationId: operation.operationId,
    tenantId: input.tenantId,
    accountId: input.userId,
  });
  await requireCompleted(input.pii, operation.operationId, state);
  return true;
}

async function requireCompleted(
  pii: DatabaseAdapter,
  operationId: string,
  state: string | null
): Promise<void> {
  if (state === 'completed') return;
  const current = await pii.queryOne<{ state: string }>(
    "SELECT state FROM pii_identity_operations WHERE operation_id = ? AND operation_kind = 'identifier_replacement'",
    [operationId],
    { consistencyClass: 'primary_required' }
  );
  if (current?.state === 'completed') return;
  if (current?.state === 'canceled') throw new Error('admin_email_change_conflict');
  if (current?.state === 'blocked_forward_repair')
    throw new Error('admin_email_change_recovery_required');
  throw new Error('admin_email_change_pending');
}
