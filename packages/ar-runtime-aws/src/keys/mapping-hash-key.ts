/**
 * The key a mapping's hash step uses (`field-mapping-hash`), made sure of when an administrator
 * saves such a step. A tenant's setup writes it with its other secrets (tenant-secrets.ts); this
 * makes it for a tenant whose key state does not have it. A key already there is never replaced.
 */
import {
  PLATFORM_MAPPING_TENANT_ID,
  type DatabaseAdapter,
  type KeyRuntimePorts,
  type MappingHashKeyProvisioner,
} from '@authrim/ar-lib-core';
import { MAPPING_HASH_SECRET_REF } from '@authrim/ar-lib-core/services/mapping-hash-ref';
import type { KeyStateDataKeyPort } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import { KeyStateConflictError } from './key-state-store';
import { initializeTenantSecrets } from './tenant-secrets';

/** The tenant's key state still has no such key after it was asked to make one. */
export const AWS_MAPPING_HASH_KEY_UNAVAILABLE = 'aws_mapping_hash_key_unavailable';

export function createAwsMappingHashKeyProvisioner(input: {
  /** A connection that may write key state. */
  core: DatabaseAdapter;
  dataKeys: KeyStateDataKeyPort;
  /** Reads the same key state, with no cache. */
  keys: Pick<KeyRuntimePorts, 'getSecret'>;
}): MappingHashKeyProvisioner {
  const { core, dataKeys, keys } = input;
  const exists = async (tenantId: string): Promise<boolean> =>
    (await keys.getSecret({ tenantId, secretRef: MAPPING_HASH_SECRET_REF })) !== null;
  return {
    async ensureMappingHashKey({ tenantId }) {
      // The platform's own mappings are no tenant's, so there is no key state to look in: the
      // tenant a mapping is applied for hashes with its own key.
      if (tenantId === PLATFORM_MAPPING_TENANT_ID) return;
      if (await exists(tenantId)) return;
      try {
        await initializeTenantSecrets({ adapter: core, dataKeys, tenantId, now: Date.now() });
      } catch (error) {
        // Another request changed the state in between, most likely to add this very key.
        if (!(error instanceof KeyStateConflictError)) throw error;
      }
      if (!(await exists(tenantId))) throw new Error(AWS_MAPPING_HASH_KEY_UNAVAILABLE);
    },
  };
}
