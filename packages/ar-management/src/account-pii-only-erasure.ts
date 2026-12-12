/**
 * What a PII-only deletion (`DELETE /api/admin/users/:id/pii`) erases besides the profile fields
 * the canonical writer marks deleted: the account stays and can be signed in to, so the sign-in
 * identifiers (its linked identities' provider and subject) stay too.
 *
 * - First (`findPiiOnlyErasureBlocker`): the deletion waits while an operation still needs the
 *   values: an identifier change or an external identifier's unlinking under way, a guest's
 *   registration under way (its proof holds the address), or an external identity provider's
 *   account creation pending (its encrypted plan is the linked identity's profile data). The
 *   check is not a fence: an operation started right after it keeps its values until it has
 *   finished. The handler checks again once it has erased, and answers 409 then (the deletion is
 *   run again once the operation has finished).
 * - The identifier change tables name the account by its user id (self-service, SCIM) or by its
 *   account id (`account:<user id>`): both are matched.
 * - Before the profile is changed (`redactEarlierWebhookEmailSnapshots`): the addresses earlier
 *   account webhook events kept for their deliveries, as JSON `null` (a redacted value, which a
 *   delivery still sends). A notice that an address was removed (`email_after_json` null) keeps
 *   the removed address until it expires as any snapshot does: so the deletion's own notice,
 *   written after this, still reaches the webhooks, also when the deletion is retried.
 * - After it (`eraseRetainedAccountPii`): every value the account keeps in
 *   `identity_sensitive_values` (the writer only moves the profile fields' lifecycle, and leaves
 *   the per-field PII custom attributes active), the linked
 *   identities' provider profile (address, name, raw attributes and claims, profile data) and
 *   their stored provider tokens (with which the profile could be fetched again; a sign-in
 *   through the provider gets new ones), the
 *   raw values of finished identifier changes, of identifier change challenges (an unused one
 *   can no longer be verified) and of finished or stopped external identifier unlinkings, the
 *   proofs of finished guest registrations, the screen response records and the core custom
 *   attributes.
 *
 * No erasure marker is written: unlike a full deletion, the person may enter a profile again
 * afterwards (or bring one from an identity provider).
 *
 * Dynamic group memberships (`stopDynamicMembershipsForErasure`, before and after the erasure):
 * the account stays, but a membership a service-group rule derived from an erased attribute must
 * not keep granting. Its published `dynamic` rows are made stale at once (they stop counting in
 * effective roles and claims) and the subject is evaluated again on the erased inputs; until a
 * fresh result is published, no dynamic membership counts. Done again after the erasure, so a
 * publication racing it (from a result still fresh before the values changed) is made stale too.
 */
import type { KVNamespace } from '@cloudflare/workers-types';
import {
  evaluateAndPublishDynamicMemberships,
  markDynamicMembershipsStale,
  parseAccountWebhookSnapshots,
  resolveDynamicFreshnessSeconds,
  serializeAccountWebhookSnapshots,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import { serviceGroupRuntime } from './dynamic-groups-runtime';

export async function stopDynamicMembershipsForErasure(
  core: DatabaseAdapter,
  input: { tenantId: string; userId: string },
  cache?: KVNamespace
): Promise<void> {
  await markDynamicMembershipsStale(core, input.tenantId, input.userId, cache);
}

/**
 * Evaluates the subject's service groups on its erased inputs and publishes the result. Best
 * effort: a failure leaves the rows stale (no dynamic membership), and the reconcile path evaluates
 * the subject again later.
 */
export async function reevaluateDynamicMembershipsAfterErasure(
  env: Env,
  input: { tenantId: string; userId: string }
): Promise<void> {
  try {
    const { store, reader } = await serviceGroupRuntime(env, input.tenantId, input.userId);
    if (!reader || !(await store.catalog())) return;
    await evaluateAndPublishDynamicMemberships(store, reader, {
      cache: env.REBAC_CACHE,
      freshnessSeconds: await resolveDynamicFreshnessSeconds(env, input.tenantId),
    });
  } catch {
    // Left stale; retried by the service-group reconcile.
  }
}

export type PiiOnlyErasureBlocker =
  | 'identifier_change_in_progress'
  | 'external_unlink_in_progress'
  | 'guest_upgrade_in_progress'
  | 'account_provisioning_pending';

/** The ids the identifier change tables may name the account by. */
function accountIds(userId: string): [string, string] {
  return [userId, `account:${userId}`];
}

export async function findPiiOnlyErasureBlocker(
  pii: DatabaseAdapter,
  input: { tenantId: string; userId: string }
): Promise<PiiOnlyErasureBlocker | null> {
  const change = await pii.queryOne<{ operation_id: string }>(
    `SELECT operation_id FROM pii_identity_operations
      WHERE operation_kind = 'identifier_replacement'
        AND tenant_id = ? AND account_id IN (?, ?) AND state NOT IN ('completed', 'canceled')
      LIMIT 1`,
    [input.tenantId, ...accountIds(input.userId)],
    { consistencyClass: 'primary_required' }
  );
  if (change) return 'identifier_change_in_progress';
  const unlink = await pii.queryOne<{ operation_id: string }>(
    `SELECT operation_id FROM pii_identity_operations
      WHERE operation_kind = 'external_unlink'
        AND tenant_id = ? AND user_id = ? AND state IN ('pending', 'directory_pending')
      LIMIT 1`,
    [input.tenantId, input.userId],
    { consistencyClass: 'primary_required' }
  );
  if (unlink) return 'external_unlink_in_progress';
  const upgrade = await pii.queryOne<{ operation_id: string }>(
    `SELECT operation_id FROM pii_identity_operations
      WHERE operation_kind = 'guest_upgrade'
        AND tenant_id = ? AND user_id = ? AND state IN ('awaiting_proof', 'verified', 'committing')
      LIMIT 1`,
    [input.tenantId, input.userId],
    { consistencyClass: 'primary_required' }
  );
  if (upgrade) return 'guest_upgrade_in_progress';
  const pending = await pii.queryOne<{ id: string }>(
    `SELECT id FROM linked_identities
      WHERE tenant_id = ? AND user_id = ? AND provisioning_state = 'pending'
      LIMIT 1`,
    [input.tenantId, input.userId],
    { consistencyClass: 'primary_required' }
  );
  return pending ? 'account_provisioning_pending' : null;
}

export async function redactEarlierWebhookEmailSnapshots(
  pii: DatabaseAdapter,
  input: { tenantId: string; userId: string }
): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const row = await pii.queryOne<{
      webhook_snapshot_json: string | null;
      version: number;
    }>(
      `SELECT webhook_snapshot_json, version
         FROM account_pii_records
        WHERE tenant_id = ? AND user_id = ?`,
      [input.tenantId, input.userId],
      { consistencyClass: 'primary_required' }
    );
    if (!row || !row.webhook_snapshot_json) return;
    const snapshots = parseAccountWebhookSnapshots(row.webhook_snapshot_json);
    let mutated = false;
    for (const entry of Object.values(snapshots)) {
      if (entry.email_after_json !== null && entry.email_after_json !== 'null') {
        entry.email_before_json = 'null';
        entry.email_after_json = 'null';
        mutated = true;
      }
    }
    if (!mutated) return;
    const serialized = serializeAccountWebhookSnapshots(snapshots);
    const updated = await pii.execute(
      `UPDATE account_pii_records
          SET webhook_snapshot_json = ?, version = version + 1
        WHERE tenant_id = ? AND user_id = ? AND version = ?`,
      [serialized, input.tenantId, input.userId, Number(row.version)]
    );
    if (updated.rowsAffected === 1) return;
  }
}

export async function eraseRetainedAccountPii(
  pii: DatabaseAdapter,
  core: DatabaseAdapter,
  input: { tenantId: string; userId: string },
  nowMs = Date.now()
): Promise<void> {
  const now = Math.floor(nowMs / 1000);
  const ids = accountIds(input.userId);
  const statements = [
    {
      // Every PII value the account keeps: keep lifecycle_state = 'active' so sign-in identifiers
      // (linked_identities FKs) remain valid and the person can re-enter profile values later.
      sql: `UPDATE account_pii_records
          SET email = NULL, phone_number = NULL, preferred_username = NULL, display_name = NULL,
              claims_json = '{}', custom_attributes_json = '{}',
              version = version + 1, updated_at = ?
        WHERE tenant_id = ? AND user_id = ?
          AND (email IS NOT NULL OR phone_number IS NOT NULL OR preferred_username IS NOT NULL
               OR display_name IS NOT NULL OR claims_json <> '{}' OR custom_attributes_json <> '{}')`,
      params: [nowMs, input.tenantId, input.userId],
    },
    {
      sql: `UPDATE linked_identities
          SET provider_email = NULL, provider_name = NULL, raw_attributes = NULL,
              raw_claims = NULL, profile_data = NULL,
              access_token_encrypted = NULL, refresh_token_encrypted = NULL,
              token_expires_at = NULL, updated_at = ?
        WHERE tenant_id = ? AND user_id = ? AND provisioning_state = 'active'`,
      params: [nowMs, input.tenantId, input.userId],
    },
    {
      sql: `UPDATE pii_audit_events
          SET old_value_json = NULL, new_value_json = NULL, raw_values_erased_at = ?
        WHERE event_kind = 'identifier_replacement'
          AND raw_values_erased_at IS NULL
          AND operation_id IN (
            SELECT operation_id FROM pii_identity_operations
             WHERE operation_kind = 'identifier_replacement'
               AND tenant_id = ? AND account_id IN (?, ?) AND state IN ('completed', 'canceled')
          )`,
      params: [now, input.tenantId, ...ids],
    },
    {
      // An unused challenge is used up with its value (its code is answered as invalid).
      sql: `UPDATE pii_identity_operations
          SET raw_payload_json = 'null', raw_values_erased_at = ?,
              attempt_count = CASE WHEN consumed_at IS NULL AND attempt_count < attempt_limit
                THEN attempt_limit ELSE attempt_count END,
              updated_at = ?
        WHERE operation_kind = 'identifier_challenge'
          AND tenant_id = ? AND account_id IN (?, ?) AND raw_values_erased_at IS NULL`,
      params: [now, now, input.tenantId, ...ids],
    },
    {
      // An unlinked external identifier, kept while its unlinking ran (a stopped one keeps it).
      sql: `UPDATE pii_identity_operations
          SET raw_payload_json = NULL, raw_values_erased_at = ?, updated_at = ?
        WHERE operation_kind = 'external_unlink'
          AND tenant_id = ? AND user_id = ? AND state IN ('completed', 'blocked')
          AND raw_values_erased_at IS NULL`,
      params: [now, now, input.tenantId, input.userId],
    },
    {
      // A finished guest registration's proof (its address) and verifier.
      sql: `UPDATE pii_identity_operations
          SET raw_payload_json = NULL, projections_json = NULL,
              challenge_verifier = NULL, raw_values_erased_at = COALESCE(raw_values_erased_at, ?),
              updated_at = ?
        WHERE operation_kind = 'guest_upgrade'
          AND tenant_id = ? AND user_id = ? AND state IN ('completed', 'canceled')
          AND (raw_payload_json IS NOT NULL OR projections_json IS NOT NULL
               OR challenge_verifier IS NOT NULL)`,
      params: [now, now, input.tenantId, input.userId],
    },
    {
      // What the person answered to login screens (their response records).
      sql: 'DELETE FROM screen_responses WHERE tenant_id = ? AND user_id = ?',
      params: [input.tenantId, input.userId],
    },
  ];
  const results = await pii.batch(statements);
  if (results.length !== statements.length || results.some((result) => !result.success)) {
    throw new Error('account_pii_only_erasure_batch_failed');
  }
  await core.execute(
    `UPDATE identity_accounts
        SET custom_fields_json = '{}'
      WHERE tenant_id = ? AND user_id = ? AND custom_fields_json != '{}'`,
    [input.tenantId, input.userId]
  );
}
