/** Registration provisioning must not create or publish a login definition. */
import { afterEach, describe, it, expect } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core';
import { seedDefaultRegistrationFlow } from '../admin-flows';
import { openCoreStore } from './helpers/core-schema-sqlite';
import type { SQLiteDatabase } from './test-sqlite';
const opened: SQLiteDatabase[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});
function open() {
  const { db, adapter } = openCoreStore('new-tenant');
  opened.push(db);
  return adapter;
}
describe('explicit login definitions during provisioning', () => {
  it('seeds registration only and never creates Standard sign-in', async () => {
    const db = open();
    await seedDefaultRegistrationFlow(db, 'new-tenant', 1000);
    const flows = await db.query<{ kind: string }>('SELECT kind FROM flows WHERE tenant_id = ?', [
      'new-tenant',
    ]);
    expect(flows).toEqual([{ kind: 'registration' }]);
    expect(
      await db.query("SELECT * FROM flow_assignments WHERE tenant_id = ? AND flow_kind='login'", [
        'new-tenant',
      ])
    ).toEqual([]);
    expect(await seedDefaultRegistrationFlow(db, 'new-tenant', 1001)).toBeNull();
  });
  it('rolls back a failed provisioning write', async () => {
    const db = open();
    const broken = {
      ...db,
      batch: (statements: Parameters<DatabaseAdapter['batch']>[0]) =>
        db.batch(
          statements.map((s, i) => (i === statements.length - 1 ? { ...s, sql: 'BAD' } : s))
        ),
    };
    await expect(seedDefaultRegistrationFlow(broken, 'new-tenant', 1000)).rejects.toThrow();
    expect(await db.query('SELECT id FROM flows WHERE tenant_id = ?', ['new-tenant'])).toEqual([]);
  });
});
