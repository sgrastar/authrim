/**
 * The names of the tenant secrets the sign-in path reads. Kept apart from the action that writes
 * them (tenant-secrets.ts, a setup-time action on the owner's connection) so the serving runtime
 * can check they exist without carrying that action.
 */
import {
  consentIpSaltSecretRef,
  DEFAULT_IDENTIFIER_SALT_REF,
  subjectReferenceSecretRef,
} from '@authrim/ar-lib-core';
import { MAPPING_HASH_SECRET_REF } from '@authrim/ar-lib-core/services/mapping-hash-ref';

/** The secrets a tenant's sign-in path needs, by name. */
export function tenantSignInSecretRefs(tenantId: string): string[] {
  return [
    consentIpSaltSecretRef(tenantId),
    DEFAULT_IDENTIFIER_SALT_REF,
    MAPPING_HASH_SECRET_REF,
    subjectReferenceSecretRef(tenantId),
  ];
}
