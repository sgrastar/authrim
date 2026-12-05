import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import { guestDeletionReceiptFixture } from './guest-deletion-receipt-fixture';
import { guestErasureBoundaryId, type GuestErasureSourceReceipt } from '../guest-deletion-receipt';
import {
  createGuestPiiErasurePort,
  GUEST_PII_ERASURE_TABLES,
  type GuestPiiErasureTable,
} from '../guest-pii-erasure';

/** Shared SQLite-backed (D1 profile) fixture for the guest PII erasure tests. */
const stores: ReturnType<typeof sqliteAdapter>[] = [];
export const closeFixtures = () => stores.splice(0).forEach((store) => store.db.close());
export async function fixture(seedAll = false) {
  const store = sqliteAdapter('pii');
  stores.push(store);
  const route = guestDeletionReceiptFixture();
  const receipt: GuestErasureSourceReceipt = {
    tenantId: route.tenantId,
    userId: route.userId,
    accountId: route.accountId,
    operationId: route.operationId,
    accountRouteGeneration: route.accountRouteGeneration,
    piiPin: route.piiPin,
    boundaryId: await guestErasureBoundaryId(route.operationId),
    sourceStartedAtMs: 2000001,
  };
  const adapter = { ...store.adapter, getType: () => 'd1' };
  const port = createGuestPiiErasurePort(adapter, receipt.piiPin);
  const insert = (table: string, row: Record<string, string | number | null>) =>
    store.db
      .prepare(
        `INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row)
          .map(() => '?')
          .join(',')})`
      )
      .run(...Object.values(row));
  const t = receipt.tenantId,
    u = receipt.userId;
  const rows: Record<GuestPiiErasureTable, Record<string, string | number | null>> = {
    users_pii: {
      id: u,
      tenant_id: t,
      email: 'secret@example.invalid',
      email_blind_index: 'private-index',
      created_at: 1,
      updated_at: 1,
    },
    identity_sensitive_values: {
      id: 'sensitive',
      tenant_id: t,
      owner_type: 'runtime_user',
      owner_id: u,
      value_key: 'email',
      value_json: '"secret@example.invalid"',
      value_hash: 'hash',
      created_at: 1,
      updated_at: 1,
    },
    linked_identities: {
      id: 'linked',
      tenant_id: t,
      user_id: u,
      provider_id: 'issuer',
      provider_user_id: 'subject',
      provider_email: 'secret@example.invalid',
      linked_at: 1,
    },
    subject_identifiers: {
      id: 'identifier',
      tenant_id: t,
      subject_id: u,
      identifier_type: 'email',
      identifier_value: 'secret@example.invalid',
      created_at: 1,
      updated_at: 1,
    },
    pairwise_subject_identifiers: {
      id: 'pairwise',
      tenant_id: t,
      user_id: u,
      client_id: 'client',
      sector_identifier: 'sector',
      subject: 'pairwise-value',
      created_at: 1,
    },
    guest_upgrade_operations: {
      operation_id: 'upgrade',
      tenant_id: t,
      user_id: u,
      client_id: 'client',
      initiating_session_id: 'session',
      request_token_hash: 'a'.repeat(64),
      method: 'email',
      proof_payload_json: '{"secret":true}',
      challenge_verifier: 'b'.repeat(64),
      reservation_publication_json: '{}',
      expires_at: 100,
      created_at: 1,
      updated_at: 1,
    },
    identity_identifier_replacement_challenges: {
      challenge_id: 'challenge',
      tenant_id: t,
      account_id: u,
      identifier_kind: 'email_exact',
      normalized_value_json: '"secret@example.invalid"',
      value_sha256: 'a'.repeat(64),
      otp_verifier: 'b'.repeat(64),
      attempt_limit: 5,
      expires_at: 100,
      initiating_session_ref: 'session',
      recent_reauth_verified_at: 1,
      created_at: 1,
      updated_at: 1,
    },
    identity_identifier_replacement_operations: {
      operation_id: 'replacement',
      tenant_id: t,
      account_id: u,
      identifier_kind: 'email_exact',
      authority: 'admin',
      idempotency_key_sha256: 'a'.repeat(64),
      request_fingerprint_sha256: 'b'.repeat(64),
      outbox_id: 'outbox',
      retry_budget_expires_at: 100,
      created_at: 1,
      updated_at: 1,
    },
    identity_identifier_replacement_history: {
      operation_id: 'replacement',
      old_value_json: '"old@example.invalid"',
      new_value_json: '"secret@example.invalid"',
      old_value_sha256: 'a'.repeat(64),
      new_value_sha256: 'b'.repeat(64),
      normalization_version: 1,
      actor_ref: 'actor',
      authority_evidence_json: '{}',
      verification_evidence_json: '{}',
      created_at: 1,
    },
    identity_identifier_replacement_outbox: {
      outbox_id: 'outbox',
      operation_id: 'replacement',
      tenant_id: t,
      account_id: u,
      event_kind: 'identifier_replacement',
      payload_json: JSON.stringify({
        operationId: 'replacement',
        tenantId: t,
        accountId: u,
        projections: [],
      }),
      created_at: 1,
      updated_at: 1,
    },
    external_identifier_unlink_operations: {
      operation_id: 'unlink',
      tenant_id: t,
      account_id: receipt.accountId,
      user_id: u,
      issuer_json: '"issuer"',
      subject_json: '"subject"',
      issuer_sha256: 'a'.repeat(64),
      subject_sha256: 'b'.repeat(64),
      route_projection_json: '{}',
      created_at: 1,
      updated_at: 1,
    },
    user_anonymization_map: {
      id: 'mapping',
      tenant_id: t,
      user_id: u,
      anonymized_user_id: 'anonymous',
      created_at: 1,
    },
  };
  if (seedAll) for (const table of GUEST_PII_ERASURE_TABLES) insert(table, rows[table]);
  return { ...store, adapter, port, receipt, insert, rows };
}
export const primaryKey = (table: GuestPiiErasureTable) =>
  table === 'identity_identifier_replacement_challenges'
    ? 'challenge_id'
    : table === 'identity_identifier_replacement_outbox'
      ? 'outbox_id'
      : table === 'guest_upgrade_operations' ||
          table === 'external_identifier_unlink_operations' ||
          table === 'identity_identifier_replacement_history' ||
          table === 'identity_identifier_replacement_operations'
        ? 'operation_id'
        : 'id';
