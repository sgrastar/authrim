/**
 * The history of a user's consent to an app's requested scopes (`core_audit_events`,
 * `event_category = 'consent'`): granted, updated, withdrawn. Consent to statements (documents)
 * uses `event_category = 'consent_item'` (`statement-consent-transitions.ts`).
 *
 * @packageDocumentation
 */

import type { DatabaseAdapter } from '../db';
import type { ConsentHistoryAction } from '../types/consent';

/** Records a scope consent action in `core_audit_events`, for the audit trail. Returns its id. */
export async function recordConsentHistory(
  adapter: DatabaseAdapter,
  params: {
    tenantId: string;
    userId: string;
    clientId: string;
    action: ConsentHistoryAction;
    scopesBefore?: string[];
    scopesAfter?: string[];
    ipAddressHash?: string;
    userAgent?: string;
    metadata?: Record<string, unknown>;
  }
): Promise<string> {
  const historyId = crypto.randomUUID();
  const now = Date.now();
  const isSaml = params.metadata?.protocol === 'saml';

  await adapter.execute(
    `INSERT INTO core_audit_events (
      id, tenant_id, event_category, event_type,
      actor_type, actor_id, subject_id, subject_type,
      client_id, saml_sp_id, resource_type, resource_id,
      ip_address_hash, user_agent, payload_json, created_at
    ) VALUES (?, ?, 'consent', ?, 'user', ?, ?, 'user', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      historyId,
      params.tenantId,
      params.action,
      params.userId,
      params.userId,
      params.clientId,
      isSaml ? params.clientId : null,
      isSaml ? 'saml_sp' : 'oauth_client',
      params.clientId,
      params.ipAddressHash ?? null,
      params.userAgent ?? null,
      JSON.stringify({
        scopes_before: params.scopesBefore ?? null,
        scopes_after: params.scopesAfter ?? null,
        metadata: params.metadata ?? null,
      }),
      now,
    ]
  );

  return historyId;
}
