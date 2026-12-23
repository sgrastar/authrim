/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any -- fakes of the verified inputs */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadActivatedAwsSamlTenant,
  type LoadActivatedAwsSamlTenantInput,
} from './load-activated-tenant';

/**
 * Only the final startup readiness is under test here. Every verification before it is faked
 * to pass; the Postgres suites (backup-to-saml-passkey, saml-login-probe) cover those.
 */
const h = vi.hoisted(() => ({
  runtime: undefined as any,
  closes: [] as string[],
}));
vi.mock('pg', () => ({
  Client: class {
    constructor(private config: { connectionString: string }) {}
    connect = vi.fn(async () => undefined);
    on = vi.fn();
    end = vi.fn(async () => undefined);
    query = vi.fn(async () => ({
      rows: [{ identity: this.config.connectionString, schema: 'public' }],
    }));
  },
  Pool: class {
    on = vi.fn();
    end = vi.fn(async () => {
      h.closes.push('state');
    });
  },
}));
vi.mock('@authrim/ar-lib-core', () => ({
  PostgresAdapter: class {
    queryOne = vi.fn(async () => ({}));
    close = vi.fn(async () => undefined);
  },
}));
vi.mock('@authrim/ar-lib-core/services/deployment-replication/write-effects', () => ({
  withReplicationSqlQueries: <T>(value: T) => value,
}));
vi.mock('../ui/runtime-ui-config', () => ({ awsRuntimeUiConfigurationEvidence: () => ({}) }));
vi.mock('../storage/postgres-audit', () => ({ createPostgresAuditRuntimePorts: () => ({}) }));
vi.mock('../import/aws-schema-bootstrap', () => ({
  assertAwsRuntimeSchemaReady: vi.fn(async () => undefined),
}));
vi.mock('../import/backup-reader', () => ({
  openVerifiedTenantBackupV2: vi.fn(async () => ({ manifest: MANIFEST, close: async () => {} })),
}));
vi.mock('../import/postgres-restore', () => ({
  validatePostgresFamilyStagingReceiptRow: (_row: unknown, targetId: string) => ({
    status: 'committed_staging',
    family: targetId === 'core-target' ? 'core' : 'pii',
    targetId,
    tenantId: 'tenant-a',
    bundleId: 'bundle-a',
    snapshotId: 'snapshot-a',
    inventoryDigestSha256: 'inventory',
  }),
}));
vi.mock('../import/restore-coordinator', () => ({
  assertAwsRestoreActivationReady: vi.fn(async () => undefined),
}));
vi.mock('../import/restore-evidence', () => ({
  readVerifiedAwsSamlSupplement: vi.fn(async () => ({ state: {} })),
  restoreEvidenceDigest: () => 'digest',
}));
vi.mock('../import/restore-offline', () => ({
  deriveAwsStateSourceExpectations: vi.fn(async () => ({})),
}));
vi.mock('../import/runtime-assembly', () => ({
  assembleAwsSamlTenantFromBackup: vi.fn(async () => h.runtime),
}));
vi.mock('../import/selected-auth-state', () => ({
  awsAuthStateConfigurationEvidence: () => ({}),
  selectAwsAuthState: () => ({
    receipt: {},
    bound: { assertReady: async () => undefined },
    evidence: { config: { backend: 'postgresql' } },
    assertLive: async () => undefined,
    readPasskeyCounters: async () => [],
    close: async () => {},
  }),
}));
vi.mock('./live-database-verification', () => ({
  verifyActivatedDatabaseRows: vi.fn(async () => undefined),
}));

const MANIFEST = {
  source: { tenantId: 'tenant-a', issuer: 'https://tenant-a.example.test' },
  bundleId: 'bundle-a',
  snapshotId: 'snapshot-a',
  inventoryDigestSha256: 'inventory',
  boundaryUnixMs: 1_000,
};
const evidence = {
  restoreId: 'restore-a',
  tenantId: 'tenant-a',
  issuer: 'https://tenant-a.example.test',
  bundleId: 'bundle-a',
  snapshotId: 'snapshot-a',
  inventoryDigestSha256: 'inventory',
  boundaryUnixMs: 1_000,
  activatedAtMs: 2_000,
  maxSnapshotAgeMs: 60_000,
  coreTargetId: 'core-target',
  piiTargetId: 'pii-target',
  backupReceiptSha256: 'digest',
  supplementFileSha256: 'digest',
  configurationSha256: 'digest',
  stateReceiptSha256: 'digest',
  coreReceiptSha256: 'digest',
  piiReceiptSha256: 'digest',
};
const input = (): LoadActivatedAwsSamlTenantInput => ({
  backup: {
    partPaths: [],
    receipt: {},
    maxSnapshotAgeMs: 60_000,
    passphrase: 'p',
  } as unknown as LoadActivatedAwsSamlTenantInput['backup'],
  supplement: { path: '/supplement.json', expectedSha256: 'digest' },
  evidence: evidence as unknown as LoadActivatedAwsSamlTenantInput['evidence'],
  core: { connectionString: 'postgres://core', targetId: 'core-target', bindingRefs: ['c'] },
  pii: { connectionString: 'postgres://pii', targetId: 'pii-target', bindingRefs: ['p'] },
  state: { connectionString: 'postgres://state' },
  environmentName: 'dr',
  spEntityIds: ['https://sp.example.test'],
  allocationScope: 'tenant_exclusive',
  awsFlowRuntimeHmacSecret: 's',
  awsLookupReadKeys: [],
});

const samlFailure = () => vi.fn(async () => Promise.reject(new Error('saml_idp_not_ready')));
function runtime(options: { admin?: 'ready' | 'failing' } = {}) {
  return {
    tenantId: 'tenant-a',
    assertReady: samlFailure(),
    ...(options.admin === undefined
      ? {}
      : {
          admin: {
            assertReady:
              options.admin === 'ready'
                ? vi.fn(async () => undefined)
                : vi.fn(async () => Promise.reject(new Error('aws_runtime_schema_incomplete'))),
            close: vi.fn(async () => {
              h.closes.push('admin');
            }),
          },
        }),
  };
}

beforeEach(() => {
  h.closes = [];
});

describe('startup readiness of an activated tenant load', () => {
  it('keeps the full tenant readiness by default, even for a tenant with an Admin API', async () => {
    // Verification, rehearsal and evidence callers pass no options.
    h.runtime = runtime({ admin: 'ready' });
    await expect(loadActivatedAwsSamlTenant(input())).rejects.toThrow(
      'aws_activated_runtime_load_failed'
    );
    expect(h.runtime.assertReady).toHaveBeenCalledOnce();
    expect(h.closes).toEqual(expect.arrayContaining(['state', 'admin']));
  });

  it('keeps the full tenant readiness for an explicit full load', async () => {
    h.runtime = runtime({ admin: 'ready' });
    await expect(
      loadActivatedAwsSamlTenant(input(), {}, { startupReadiness: 'full' })
    ).rejects.toThrow('aws_activated_runtime_load_failed');
  });

  it('keeps the full tenant readiness on a serving load of a tenant without an Admin API', async () => {
    h.runtime = runtime();
    await expect(
      loadActivatedAwsSamlTenant(input(), {}, { startupReadiness: 'serving' })
    ).rejects.toThrow('aws_activated_runtime_load_failed');
    expect(h.runtime.assertReady).toHaveBeenCalledOnce();
    expect(h.closes).toContain('state');
  });

  it('requires only the admin readiness on a serving load of a tenant with an Admin API', async () => {
    h.runtime = runtime({ admin: 'ready' });
    const loaded = await loadActivatedAwsSamlTenant(input(), {}, { startupReadiness: 'serving' });
    expect(loaded.runtime).toBe(h.runtime);
    expect(h.runtime.admin.assertReady).toHaveBeenCalledOnce();
    // The serving entry checks (and logs) the tenant's own readiness afterwards.
    expect(h.runtime.assertReady).not.toHaveBeenCalled();
    expect(h.closes).toEqual([]);
    await loaded.close();
    expect(h.closes).toEqual(expect.arrayContaining(['state', 'admin']));
  });

  it('fails a serving load when the admin readiness fails', async () => {
    h.runtime = runtime({ admin: 'failing' });
    await expect(
      loadActivatedAwsSamlTenant(input(), {}, { startupReadiness: 'serving' })
    ).rejects.toThrow('aws_activated_runtime_load_failed');
    expect(h.closes).toEqual(expect.arrayContaining(['state', 'admin']));
  });
});
