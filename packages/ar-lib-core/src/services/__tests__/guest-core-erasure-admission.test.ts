import { afterEach, describe, expect, it } from 'vitest';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import { createGuestCoreErasureAdmissionGuard } from '../guest-core-erasure-admission';

const stores: ReturnType<typeof sqliteAdapter>[] = [];
afterEach(() => stores.splice(0).forEach((store) => store.db.close()));

function fixture() {
  const f = sqliteAdapter();
  stores.push(f);
  const db = { ...f.adapter, getType: () => 'd1' as const };
  return { ...f, guard: createGuestCoreErasureAdmissionGuard(db) };
}

describe('Guest Core source admission preflight (consolidated trigger-free schema)', () => {
  it('accepts the consolidated trigger-free schema and rereads coordination epoch on each invocation', async () => {
    const f = fixture();
    expect(
      f.db.prepare("SELECT name, type FROM sqlite_schema WHERE type IN ('trigger', 'view')").all()
    ).toEqual([]);
    await f.guard();
    f.db.exec(
      "DELETE FROM core_coordination_state WHERE scope_id = '__shard__' AND namespace = 'guest_mutation_epoch' AND state_key = 'singleton'"
    );
    await expect(f.guard()).rejects.toThrow('guest_core_admission_unavailable');
  });

  it('rejects a negative coordination epoch value', async () => {
    const f = fixture();
    f.db.exec(
      "UPDATE core_coordination_state SET epoch_or_version = -1 WHERE scope_id = '__shard__' AND namespace = 'guest_mutation_epoch' AND state_key = 'singleton'"
    );
    await expect(f.guard()).rejects.toThrow('guest_core_admission_unavailable');
  });

  it.each([
    'passkeys',
    'totp_credentials',
    'guest_accounts',
    'core_event_outbox',
    'legal_holds',
    'core_coordination_state',
  ])('rejects missing consolidated table before any deletion effect: %s', async (table) => {
    const f = fixture();
    f.db.exec(`PRAGMA foreign_keys = OFF; DROP TABLE ${table};`);
    await expect(f.guard()).rejects.toThrow('guest_core_admission_unavailable');
  });

  it('rejects an incomplete pre-consolidation guest_accounts column shape', async () => {
    const f = fixture();
    f.db.exec(
      'DROP TABLE guest_accounts; CREATE TABLE guest_accounts (tenant_id TEXT, user_id TEXT, phase TEXT);'
    );
    await expect(f.guard()).rejects.toThrow('guest_core_admission_unavailable');
  });
});
