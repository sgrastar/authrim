import type { DatabaseSync } from 'node:sqlite';
import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LookupRetentionProjectionService } from '../lookup-retention-projection';
import { controlDatabase, d1Over } from './support/sqlite-d1';

function d1(database: DatabaseSync): D1Database {
  const base = d1Over(database);
  const session = {
    prepare: base.prepare.bind(base),
    batch: base.batch.bind(base),
    getBookmark: () => 'test-bookmark',
  } as unknown as D1DatabaseSession;
  return {
    prepare: base.prepare.bind(base),
    batch: base.batch.bind(base),
    withSession: () => session,
  } as unknown as D1Database;
}

describe('LookupRetentionProjectionService', () => {
  let database: DatabaseSync;
  let now: number;
  let service: LookupRetentionProjectionService;

  beforeEach(() => {
    database = controlDatabase({ foreignKeys: true });
    database.exec(
      `INSERT INTO control_environments (
         environment_id, environment_name, issuer, lifecycle_state, created_at, updated_at
       ) VALUES ('env-a', 'test', 'urn:authrim:control:env-a', 'active', 1, 1)`
    );
    now = 10_000;
    service = new LookupRetentionProjectionService(d1(database), () => now);
  });

  afterEach(() => database.close());

  it('applies policy generations monotonically and accepts exact idempotent retries', async () => {
    const request = {
      tenantId: 'tenant-a',
      policyGeneration: 1,
      retentionDays: 180,
      sourceOperationId: 'policy-op-1',
      sourceUpdatedAt: 9_000,
    };
    await expect(service.applyPolicy('env-a', request)).resolves.toMatchObject(request);
    await expect(service.applyPolicy('env-a', request)).resolves.toMatchObject(request);
    await expect(
      service.applyPolicy('env-a', {
        ...request,
        retentionDays: 30,
        sourceOperationId: 'policy-op-conflict',
      })
    ).rejects.toThrow('control_lookup_retention_projection_stale');
    now = 11_000;
    await expect(
      service.applyPolicy('env-a', {
        ...request,
        policyGeneration: 2,
        retentionDays: 365,
        sourceOperationId: 'policy-op-2',
        sourceUpdatedAt: 10_500,
      })
    ).resolves.toMatchObject({ policyGeneration: 2, retentionDays: 365 });
  });

  it('rejects stale hold state and reports policy and hold projections together', async () => {
    await service.applyPolicy('env-a', {
      tenantId: 'tenant-a',
      policyGeneration: 1,
      retentionDays: 180,
      sourceOperationId: 'policy-op-1',
      sourceUpdatedAt: 9_000,
    });
    const active = {
      tenantId: 'tenant-a',
      accountId: 'account-a',
      holdId: 'hold-a',
      projectionGeneration: 2,
      holdVersion: 1,
      projectionState: 'active' as const,
      sourceOperationId: 'hold-op-1',
      sourceUpdatedAt: 9_500,
    };
    await service.applyLegalHold('env-a', active);
    await expect(
      service.applyLegalHold('env-a', {
        ...active,
        projectionGeneration: 1,
        sourceOperationId: 'hold-op-stale',
      })
    ).rejects.toThrow('control_account_legal_hold_projection_stale');
    now = 11_000;
    await service.applyLegalHold('env-a', {
      ...active,
      projectionGeneration: 3,
      holdVersion: 2,
      projectionState: 'inactive',
      sourceOperationId: 'hold-op-2',
      sourceUpdatedAt: 10_500,
    });
    await expect(service.status('env-a', 'tenant-a', 'account-a')).resolves.toMatchObject({
      policy: { retentionDays: 180, policyGeneration: 1 },
      legalHold: { projectionState: 'inactive', projectionGeneration: 3 },
    });
    await expect(service.status('env-a', 'tenant-a', 'account-missing')).resolves.toMatchObject({
      policy: { retentionDays: 180 },
      legalHold: null,
    });
  });
});
