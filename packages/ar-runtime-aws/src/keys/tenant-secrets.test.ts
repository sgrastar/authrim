// Writing a tenant's sign-in secrets into its sealed key state, over a SQLite stand-in of the core
// database and an in-memory KMS: made once, made as the KeyManager makes them, never replaced,
// read back through the serving ports, audited without values, and nothing committed on a race.
import { beforeEach, describe, expect, it } from 'vitest';
import { MAPPING_HASH_SECRET_REF } from '@authrim/ar-lib-core/services/mapping-hash-ref';
import { openKeyManagerState } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import {
  freshTenantDatabases,
  TENANT,
  type FreshTenantDatabases,
} from '../__tests__/fresh-tenant-fixture';
import { SigningKeyMaintenanceError } from '../maintenance/signing-keys';
import { createAwsKeyRuntimePorts } from './key-runtime-ports';
import { ensureExternalIdpTokenKey, readExternalIdpTokenKey } from './external-idp-token-key';
import { createKeyStateStore, KeyStateConflictError } from './key-state-store';
import { createAwsMappingHashKeyProvisioner } from './mapping-hash-key';
import { tenantSetupSecretRefs } from './tenant-secret-refs';
import { initializeTenantSecrets, tenantSignInSecretRefs } from './tenant-secrets';

let databases: FreshTenantDatabases;
let now: number;

beforeEach(async () => {
  databases = await freshTenantDatabases();
  now = 1_800_000_500_000;
}, 60_000);

const context = (overrides: Partial<Parameters<typeof initializeTenantSecrets>[0]> = {}) => ({
  adapter: databases.coreEndUser,
  dataKeys: databases.kms.port,
  tenantId: TENANT,
  now: (now += 1),
  ...overrides,
});

async function secretsOf() {
  const row = await createKeyStateStore(databases.coreEndUser).read(TENANT);
  if (!row) throw new Error('no key state');
  const opened = await openKeyManagerState({
    tenantId: TENANT,
    envelope: row.envelope,
    dataKeys: databases.kms.port,
  });
  return {
    secrets: opened.snapshot.rsa.secrets,
    revision: row.revision,
    snapshot: opened.snapshot,
  };
}

const auditRows = () =>
  databases.coreDb
    .prepare(
      `SELECT event_category, event_type, resource_type, payload_json FROM core_audit_events
        WHERE resource_type = 'tenant_secrets'`
    )
    .all() as Array<{ event_category: string; event_type: string; payload_json: string }>;

describe('initializeTenantSecrets', () => {
  it('refuses a tenant without key state: the secrets go on top of its signing keys', async () => {
    await expect(initializeTenantSecrets(context())).rejects.toBeInstanceOf(
      SigningKeyMaintenanceError
    );
    await expect(initializeTenantSecrets(context())).rejects.toThrow(
      'aws_signing_keys_not_initialized'
    );
    expect(auditRows()).toEqual([]);
  });

  it('makes every missing secret once, as the KeyManager makes one, one revision up', async () => {
    await databases.sealKeys({ signingKeysOnly: true });
    const before = await secretsOf();
    const result = await initializeTenantSecrets(context());
    expect(result).toEqual({
      changed: true,
      created: tenantSetupSecretRefs(TENANT),
      revision: before.revision + 1,
    });
    const after = await secretsOf();
    expect(after.revision).toBe(before.revision + 1);
    expect(Object.keys(after.secrets).sort()).toEqual(
      [
        'field-mapping-hash',
        'identifier-salt:default',
        'tenant:default:consent:ip-salt',
        'tenant:default:external-idp:token-key',
        'tenant:default:subject-reference',
      ].sort()
    );
    const values = new Set<string>();
    for (const [ref, secret] of Object.entries(after.secrets)) {
      expect(secret.secretRef).toBe(ref);
      expect(secret.active.value).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(secret.active.kid).toMatch(/^secret-\d+-[0-9a-f-]{36}$/u);
      expect(secret.active.createdAt).toBe(secret.updatedAt);
      expect(secret.previous).toBeUndefined();
      values.add(secret.active.value);
    }
    expect(values.size).toBe(5);
    // The signing keys are untouched.
    expect(after.snapshot.rsa.keys).toEqual(before.snapshot.rsa.keys);
    expect(after.snapshot.oidcEs256).toEqual(before.snapshot.oidcEs256);

    const audits = auditRows();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      event_category: 'signing_key',
      event_type: 'key_manager.tenant_secrets.initialize',
    });
    for (const value of values) expect(audits[0].payload_json).not.toContain(value);
  });

  it('changes nothing on a second run, and keeps a secret that is already there', async () => {
    await databases.sealKeys({ signingKeysOnly: true });
    await initializeTenantSecrets(context());
    const first = await secretsOf();
    const again = await initializeTenantSecrets(context());
    expect(again).toEqual({ changed: false, created: [], revision: first.revision });
    expect(await secretsOf()).toEqual(first);
    expect(auditRows()).toHaveLength(1);
  });

  it('serves what it wrote through the serving key ports, with when it was made', async () => {
    await databases.sealKeys({ signingKeysOnly: true });
    await initializeTenantSecrets(context());
    const { secrets } = await secretsOf();
    const ports = createAwsKeyRuntimePorts({
      store: createKeyStateStore(databases.coreEndUser),
      dataKeys: databases.kms.port,
    });
    for (const ref of tenantSignInSecretRefs(TENANT)) {
      const read = await ports.getSecret({ tenantId: TENANT, secretRef: ref });
      expect(read?.active).toEqual(secrets[ref].active);
      expect(read?.updatedAt).toBe(secrets[ref].updatedAt);
    }
  });

  it('makes the external sign-in key once where a tenant has none, and gives it as hex', async () => {
    await databases.sealKeys({ signingKeysOnly: true });
    const input = {
      core: databases.coreEndUser,
      dataKeys: databases.kms.port,
      tenantId: TENANT,
    };
    const ports = () =>
      createAwsKeyRuntimePorts({
        store: createKeyStateStore(databases.coreEndUser),
        dataKeys: databases.kms.port,
      });
    expect(await readExternalIdpTokenKey(ports(), TENANT)).toBeUndefined();
    const key = await ensureExternalIdpTokenKey(input);
    expect(key).toMatch(/^[0-9a-f]{64}$/u);
    expect(await ensureExternalIdpTokenKey(input)).toBe(key);
    expect(await readExternalIdpTokenKey(ports(), TENANT)).toBe(key);
    expect(auditRows()).toHaveLength(1);
  });

  it('makes the mapping hash key where a tenant has none, and never replaces it', async () => {
    const keys = createAwsKeyRuntimePorts({
      store: createKeyStateStore(databases.coreEndUser),
      dataKeys: databases.kms.port,
      cacheTtlMs: 0,
    });
    const provisioner = createAwsMappingHashKeyProvisioner({
      core: databases.coreEndUser,
      dataKeys: databases.kms.port,
      keys,
    });
    const read = () => keys.getSecret({ tenantId: TENANT, secretRef: MAPPING_HASH_SECRET_REF });
    // No key state to add it to: the signing keys come first.
    await expect(provisioner.ensureMappingHashKey({ tenantId: TENANT })).rejects.toThrow(
      'aws_signing_keys_not_initialized'
    );
    await databases.sealKeys({ signingKeysOnly: true });
    expect(await read()).toBeNull();
    await provisioner.ensureMappingHashKey({ tenantId: TENANT });
    const made = await read();
    expect(made?.active.value).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    await provisioner.ensureMappingHashKey({ tenantId: TENANT });
    expect(await read()).toEqual(made);
    expect(auditRows()).toHaveLength(1);
    // The platform's mappings have no key state of their own and need none.
    await provisioner.ensureMappingHashKey({ tenantId: 'platform' });
    expect(auditRows()).toHaveLength(1);
  });

  it('commits nothing when the state changed after it was read', async () => {
    await databases.sealKeys({ signingKeysOnly: true });
    const before = await secretsOf();
    // Another writer moves the state on while this run seals.
    const racing = {
      ...databases.kms.port,
      generateDataKey: async (input: Record<string, string>) => {
        databases.coreDb
          .prepare(
            `UPDATE core_coordination_state SET epoch_or_version = epoch_or_version + 100
              WHERE scope_id = ? AND namespace = 'key_manager_state'`
          )
          .run(TENANT);
        return databases.kms.port.generateDataKey(input);
      },
    };
    await expect(initializeTenantSecrets(context({ dataKeys: racing }))).rejects.toBeInstanceOf(
      KeyStateConflictError
    );
    expect(auditRows()).toEqual([]);
    const row = databases.coreDb
      .prepare(`SELECT epoch_or_version FROM core_coordination_state WHERE scope_id = ?`)
      .get(TENANT) as { epoch_or_version: number };
    expect(row.epoch_or_version).toBe(before.revision + 100);
  });

  it('refuses random bytes of the wrong length rather than write a short secret', async () => {
    await databases.sealKeys({ signingKeysOnly: true });
    await expect(
      initializeTenantSecrets(context({ randomBytes: () => new Uint8Array(16) }))
    ).rejects.toThrow('aws_tenant_secrets_random_invalid');
    expect(auditRows()).toEqual([]);
  });
});
