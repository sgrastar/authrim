import { describe, expect, it } from 'vitest';
import { loadSqliteDatasetInspectionEras } from '../dataset-inspection-receipt';

const input = { tenantId: 't', operationId: 'op', bundleId: 'b'.repeat(32) };
const database = (rows: { dataset_id: string; state: string | null }[]) => ({
  async query<T>() {
    return rows as T[];
  },
});

describe('loadSqliteDatasetInspectionEras', () => {
  it('returns the recorded era per dataset and omits datasets without one', async () => {
    const eras = await loadSqliteDatasetInspectionEras(
      database([
        { dataset_id: 'core.status_lists', state: 'legacy' },
        { dataset_id: 'core.issued_credentials', state: 'current' },
        { dataset_id: 'core.roles', state: null },
      ]),
      input
    );
    expect([...eras]).toEqual([
      ['core.status_lists', 'legacy'],
      ['core.issued_credentials', 'current'],
    ]);
  });

  it('accepts sessions that agree and rejects ones that do not', async () => {
    const agree = [
      { dataset_id: 'core.status_lists', state: 'legacy' },
      { dataset_id: 'core.status_lists', state: 'legacy' },
    ];
    await expect(loadSqliteDatasetInspectionEras(database(agree), input)).resolves.toBeDefined();
    const disagree = [
      { dataset_id: 'core.status_lists', state: 'legacy' },
      { dataset_id: 'core.status_lists', state: 'current' },
    ];
    await expect(loadSqliteDatasetInspectionEras(database(disagree), input)).rejects.toThrow();
    await expect(
      loadSqliteDatasetInspectionEras(database([{ dataset_id: 'x', state: 'weird' }]), input)
    ).rejects.toThrow();
  });
});
