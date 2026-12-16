import { describe, expect, it } from 'vitest';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import {
  WALLET_REVOKE_REQUESTED_EVENT,
  isValidWalletClientId,
  requestWalletRevocation,
} from '../wallet-revocation-request-store';

const INPUT = {
  tenantId: 't1',
  clientId: 'wallet-a',
  actorId: 'admin-1',
  operationId: 'op-1',
  baseTimeMs: 1_700_000_123_456,
};

describe('requestWalletRevocation', () => {
  it('writes the audit row and the wallet.revoke event together', async () => {
    const { db, adapter } = sqliteAdapter('core');
    await requestWalletRevocation(adapter, INPUT);
    const audit = db.prepare('SELECT * FROM core_audit_events').all() as Record<string, unknown>[];
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      id: 'op-1',
      tenant_id: 't1',
      event_type: WALLET_REVOKE_REQUESTED_EVENT,
      actor_type: 'admin',
      actor_id: 'admin-1',
      event_at: 1_700_000_123_456,
    });
    expect(JSON.parse(audit[0].payload_json as string)).toEqual({
      client_id: 'wallet-a',
      base_time_ms: 1_700_000_123_456,
    });
    const outbox = db
      .prepare("SELECT * FROM core_event_outbox WHERE outbox_kind = 'credential_revocation'")
      .all() as Record<string, unknown>[];
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      outbox_kind: 'credential_revocation',
      event_type: 'wallet.revoke',
      dedupe_key: 'wallet:op-1',
      status: 'pending',
      next_attempt_at: 1_700_000_123,
    });
    expect(JSON.parse(outbox[0].payload_json as string)).toEqual({
      tenant_id: 't1',
      client_id: 'wallet-a',
      base_time_ms: 1_700_000_123_456,
      requested_by: 'admin-1',
    });
  });

  it('writes nothing when the unit fails, and refuses bad input', async () => {
    const { db, adapter } = sqliteAdapter('core');
    await requestWalletRevocation(adapter, INPUT);
    // The same operation id again: the audit row conflicts, so the whole unit is refused.
    await expect(requestWalletRevocation(adapter, INPUT)).rejects.toThrow();
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM core_event_outbox WHERE outbox_kind = 'credential_revocation'"
        )
        .get()
    ).toEqual({ c: 1 });
    await expect(requestWalletRevocation(adapter, { ...INPUT, clientId: '' })).rejects.toThrow(
      'wallet_revocation_request_input_invalid'
    );
    await expect(
      requestWalletRevocation(adapter, { ...INPUT, operationId: 'op-2', baseTimeMs: 0 })
    ).rejects.toThrow('wallet_revocation_request_input_invalid');
  });

  it('validates wallet client ids', () => {
    expect(isValidWalletClientId('wallet-a')).toBe(true);
    for (const bad of ['', 'a\nb', 'x'.repeat(257), 1, null, undefined]) {
      expect(isValidWalletClientId(bad)).toBe(false);
    }
  });
});
