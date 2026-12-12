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
    u = receipt.userId,
    a = receipt.accountId;
  const rows: Record<GuestPiiErasureTable, Record<string, string | number | null>> = {
    account_pii_records: {
      tenant_id: t,
      account_id: a,
      user_id: u,
      subject_id: `subject:${u}`,
      lifecycle_state: 'active',
      email: 'secret@example.invalid',
      phone_number: null,
      preferred_username: 'guest-handle',
      display_name: 'Guest User',
      claims_json: '{"given_name":"Secret"}',
      custom_attributes_json: '{"secret":true}',
      webhook_snapshot_json: '{"wh":{"account_id":"x"}}',
      version: 1,
      created_at: 1,
      updated_at: 1,
    },
    linked_identities: {
      id: 'linked',
      tenant_id: t,
      account_id: a,
      user_id: u,
      provider_id: 'issuer',
      provider_user_id: 'subject',
      provider_email: 'secret@example.invalid',
      linked_at: 1,
    },
    subject_identifiers: {
      id: 'identifier',
      tenant_id: t,
      account_id: a,
      user_id: u,
      subject_id: u,
      identifier_kind: 'email',
      identifier_type: 'email',
      identifier_value: 'secret@example.invalid',
      created_at: 1,
      updated_at: 1,
    },
    pii_identity_operations: {
      operation_id: 'replacement',
      tenant_id: t,
      operation_kind: 'identifier_replacement',
      account_id: a,
      user_id: u,
      state: 'pending',
      identifier_kind: 'email_exact',
      authority: 'admin',
      idempotency_key_sha256: 'a'.repeat(64),
      request_fingerprint_sha256: 'b'.repeat(64),
      outbox_id: 'outbox',
      raw_payload_json: '{"email":"secret@example.invalid"}',
      projections_json: '{"lookup":[]}',
      expires_at: 100,
      created_at: 1,
      updated_at: 1,
    },
    pii_audit_events: {
      id: 'audit-replacement',
      tenant_id: t,
      event_kind: 'identifier_replacement',
      account_id: a,
      user_id: u,
      operation_id: 'replacement',
      old_value_json: '"old@example.invalid"',
      new_value_json: '"secret@example.invalid"',
      old_value_sha256: 'a'.repeat(64),
      new_value_sha256: 'b'.repeat(64),
      normalization_version: 1,
      actor_user_id: 'actor',
      authority_evidence_json: '{}',
      verification_evidence_json: '{}',
      created_at: 1,
    },
    pii_event_outbox: {
      id: 'outbox',
      tenant_id: t,
      topic: 'identifier.replacement',
      partition_key: 'replacement',
      payload_json: JSON.stringify({
        operationId: 'replacement',
        tenantId: t,
        accountId: a,
        projections: [],
      }),
      status: 'pending',
      attempt_count: 0,
      next_attempt_at: 0,
      created_at: 1,
      updated_at: 1,
    },
    pii_erasure_tombstones: {
      tenant_id: t,
      erasure_kind: 'anonymization_map',
      record_id: u,
      user_id: u,
      account_id: a,
      anonymized_user_id: 'anonymous',
      revision: 1,
      created_at: 1,
      updated_at: 1,
    },
  };
  if (seedAll) {
    // Seed parent anchor row first so child FKs (linked_identities, subject_identifiers) succeed.
    insert('account_pii_records', rows.account_pii_records);
    for (const table of GUEST_PII_ERASURE_TABLES) {
      if (table !== 'account_pii_records') insert(table, rows[table]);
    }
  }
  return { ...store, adapter, port, receipt, insert, rows };
}
export const primaryKey = (table: GuestPiiErasureTable) =>
  table === 'account_pii_records'
    ? 'account_id'
    : table === 'pii_identity_operations'
      ? 'operation_id'
      : table === 'pii_erasure_tombstones'
        ? 'record_id'
        : 'id';
