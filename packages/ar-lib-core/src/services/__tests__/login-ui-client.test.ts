import { describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import { isManagedLoginUiClient } from '../login-ui-client';

describe('managed Login UI credential client', () => {
  it('requires a single setup-owned registration and the same client ID', async () => {
    for (const rows of [
      [],
      [{ client_id: 'login-ui' }],
      [{ client_id: 'login-ui' }, { client_id: 'imitation' }],
    ]) {
      const db = { query: async () => rows } as unknown as DatabaseAdapter;
      expect(await isManagedLoginUiClient(db, 'tenant', 'login-ui')).toBe(rows.length === 1);
      expect(await isManagedLoginUiClient(db, 'tenant', 'ordinary-rp')).toBe(false);
    }
  });
});
