import type { DatabaseAdapter, Env } from '@authrim/ar-lib-core';
import {
  oauthClientConsentRevocationStatement,
  recordOAuthClientConsentRevocation,
  revokeUserRefreshTokenFamilies,
} from '@authrim/ar-lib-core';

/**
 * Withdraw a user's consent for a client, ending the tokens issued under it. `core` is the user's
 * account database, which holds its consents, their history, and the refresh-token family index.
 *
 * 1. The withdrawal watermark is recorded first on `protocol_release_consents`, moving
 *    `revocation_generation` on while preserving `status = 'active'` until step 2 finishes:
 *    from then on ar-token refuses codes, approvals and refresh-token families granted under an
 *    earlier generation, while a failed step 2 still leaves the row discoverable for retry.
 * 2. The indexed families are revoked in their rotators, so they end without a refresh attempt.
 * 3. The audit event (`core_audit_events`, `event_category = 'consent'`) is co-committed with the
 *    final `status = 'revoked'` transition and generation bump in one atomic batch.
 */
export async function withdrawOAuthClientConsent(
  env: Env,
  core: DatabaseAdapter,
  input: {
    tenantId: string;
    userId: string;
    clientId: string;
    previousScopes: string[];
  }
): Promise<{ revokedAt: number; refreshTokenFamilies: number }> {
  const key = { tenantId: input.tenantId, userId: input.userId, clientId: input.clientId };
  await recordOAuthClientConsentRevocation(core, { ...key, revokedAt: Date.now() });

  const { familyCount } = await revokeUserRefreshTokenFamilies(env, core, {
    ...key,
    reason: 'consent_revoked',
  });

  // Also the time a cached consent must postdate: a cache may still hold the one withdrawn here.
  const revokedAt = Date.now();
  await core.batch([
    // Lock the consent row first so the release decision read for the audit history is serialized
    // with any racing approval before transitioning status = 'revoked'.
    {
      sql: `UPDATE protocol_release_consents SET updated_at = updated_at
             WHERE tenant_id = ? AND protocol = 'oauth2' AND user_id = ? AND target_id = ?`,
      params: [input.tenantId, input.userId, input.clientId],
    },
    {
      sql: `INSERT INTO core_audit_events (
              id, tenant_id, event_category, event_type,
              actor_type, actor_id, subject_id, subject_type,
              client_id, resource_type, resource_id,
              payload_json, created_at
            )
            VALUES (
              ?, ?, 'consent', 'revoked',
              'user', ?, ?, 'user',
              ?, 'oauth_client', ?,
              '{"scopes_before":' || ? || ',"scopes_after":null,"metadata":' || COALESCE((
                SELECT '{"release":{"approved":' || COALESCE(approved_json, '[]')
                       || ',"declined":' || COALESCE(declined_json, '[]') || '}}'
                  FROM protocol_release_consents
                 WHERE tenant_id = ? AND protocol = 'oauth2' AND user_id = ? AND target_id = ?
                   AND status = 'active' AND decided_at IS NOT NULL
              ), 'null') || '}',
              ?
            )`,
      params: [
        crypto.randomUUID(),
        input.tenantId,
        input.userId,
        input.userId,
        input.clientId,
        input.clientId,
        JSON.stringify(input.previousScopes),
        input.tenantId,
        input.userId,
        input.clientId,
        revokedAt,
      ],
    },
    oauthClientConsentRevocationStatement({ ...key, revokedAt, finalizeRevoked: true }),
  ]);

  return { revokedAt, refreshTokenFamilies: familyCount };
}
