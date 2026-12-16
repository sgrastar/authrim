import { describe, expect, it } from 'vitest';
import { legacyCompletedDatasetIds } from '../container-input-store';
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

describe('legacyCompletedDatasetIds', () => {
  it('reads the completed datasets of a receipt, none when absent, and rejects other shapes', () => {
    expect(legacyCompletedDatasetIds('{"formatVersion":2}')).toEqual([]);
    expect(legacyCompletedDatasetIds('{"legacyCompleted":["core.a"]}')).toEqual(['core.a']);
    expect(() => legacyCompletedDatasetIds('{"legacyCompleted":"core.a"}')).toThrow();
    expect(() => legacyCompletedDatasetIds('{"legacyCompleted":[1]}')).toThrow();
  });
});
