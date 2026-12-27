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

/**
 * The key a tenant's external provider secrets and upstream tokens are sealed with
 * (keys/external-idp-token-key.ts). Only external sign-in reads it, so a tenant without it, set up
 * before it existed, still signs in otherwise.
 */
export function externalIdpTokenKeySecretRef(tenantId: string): string {
  return `tenant:${tenantId}:external-idp:token-key`;
}

/** Every secret a tenant's setup writes: those of the sign-in path, and external sign-in's. */
export function tenantSetupSecretRefs(tenantId: string): string[] {
  return [...tenantSignInSecretRefs(tenantId), externalIdpTokenKeySecretRef(tenantId)];
}

/** The secrets a tenant's sign-in path needs, by name. */
export function tenantSignInSecretRefs(tenantId: string): string[] {
  return [
    consentIpSaltSecretRef(tenantId),
    DEFAULT_IDENTIFIER_SALT_REF,
    MAPPING_HASH_SECRET_REF,
    subjectReferenceSecretRef(tenantId),
  ];
}
