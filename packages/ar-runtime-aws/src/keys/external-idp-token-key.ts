/**
 * The key external provider secrets and upstream tokens are sealed with, one per tenant: a secret
 * of the tenant's KMS-sealed key state (tenant-secrets.ts), given to external sign-in only in
 * memory and in the form it expects (64 hexadecimal characters).
 */
import { createHmac } from 'node:crypto';
import type {
  DatabaseAdapter,
  EmailDomainHashSecrets,
  KeyRuntimePorts,
} from '@authrim/ar-lib-core';
import type { KeyStateDataKeyPort } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import { createAwsKeyRuntimePorts } from './key-runtime-ports';
import { createKeyStateStore, KeyStateConflictError } from './key-state-store';
import { externalIdpTokenKeySecretRef } from './tenant-secret-refs';
import { initializeTenantSecrets } from './tenant-secrets';

/** The tenant's key state has no such key, or it cannot be read. */
export const AWS_EXTERNAL_IDP_KEY_UNAVAILABLE = 'aws_external_idp_key_unavailable';

function hexKey(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(value)) return undefined;
  const bytes = atob(value.replace(/-/gu, '+').replace(/_/gu, '/'));
  return Array.from(bytes, (byte) => byte.charCodeAt(0).toString(16).padStart(2, '0')).join('');
}

/**
 * What a first sign-in hashes the address's domain with, for the role rules that name a domain
 * (`EMAIL_DOMAIN_HASH_SECRET`). Derived from the tenant's key, so it needs no secret of its own;
 * whatever writes such a rule here must hash with the same value.
 */
export function emailDomainHashSecretOf(tokenKey: string): string {
  return createHmac('sha256', tokenKey).update('authrim:email-domain-hash:v1').digest('hex');
}

/** The tenant's key, or undefined when its key state has none. */
export async function readExternalIdpTokenKey(
  keys: Pick<KeyRuntimePorts, 'getSecret'>,
  tenantId: string
): Promise<string | undefined> {
  const secret = await keys.getSecret({
    tenantId,
    secretRef: externalIdpTokenKeySecretRef(tenantId),
  });
  return hexKey(secret?.active.value);
}

/**
 * The same secret by tenant, for the Admin API, which serves every tenant from one Env: a role rule
 * that is tried out there hashes as the tenant's sign-in does.
 */
export function createAwsEmailDomainHashSecrets(
  keys: Pick<KeyRuntimePorts, 'getSecret'>
): EmailDomainHashSecrets {
  return {
    async getEmailDomainHashSecret({ tenantId }) {
      const key = await readExternalIdpTokenKey(keys, tenantId);
      return key ? emailDomainHashSecretOf(key) : null;
    },
  };
}

/**
 * The tenant's key, made first where the tenant was set up before it existed. For the admin side,
 * which writes key state; a key already there is never replaced.
 */
export async function ensureExternalIdpTokenKey(input: {
  core: DatabaseAdapter;
  dataKeys: KeyStateDataKeyPort;
  tenantId: string;
}): Promise<string> {
  const { core, dataKeys, tenantId } = input;
  const keys = createAwsKeyRuntimePorts({
    store: createKeyStateStore(core),
    dataKeys,
    cacheTtlMs: 0,
  });
  const known = await readExternalIdpTokenKey(keys, tenantId);
  if (known) return known;
  try {
    await initializeTenantSecrets({ adapter: core, dataKeys, tenantId, now: Date.now() });
  } catch (error) {
    // Another request changed the state in between, most likely to add this very key.
    if (!(error instanceof KeyStateConflictError)) throw error;
  }
  const made = await readExternalIdpTokenKey(keys, tenantId);
  if (!made) throw new Error(AWS_EXTERNAL_IDP_KEY_UNAVAILABLE);
  return made;
}
