import {
  LOOKUP_PASSKEY_ISSUER_PREFIX,
  normalizeLookupExternalSubject,
} from './lookup-directory/blind-index';
import type {
  CanonicalRuntimeUserWriteInput,
  CanonicalSensitiveUserField,
} from '../repositories/identity';

export type AuthAccountProvisioningFlow =
  | 'email_code'
  | 'passkey'
  | 'totp'
  | 'directory_password'
  | 'external_idp'
  | 'saml'
  | 'did'
  | 'test_stub'
  | 'guest'
  | 'guest_upgrade';

export interface AuthGuestResumeCredentialProvisioningInput {
  id: string;
  credentialHash: string;
  expiresInDays: number | null;
  guestLifecycle?: {
    clientId: string;
    deletionAfterDays: number | null;
    policyVersion: string;
  };
}

export interface AuthExternalIdpIdentityProvisioningInput {
  id: string;
  providerId: string;
  providerUserId: string;
  providerEmail: string | null;
  emailVerified: boolean;
  accessTokenEncrypted: string;
  refreshTokenEncrypted: string | null;
  tokenExpiresAt: number | null;
  rawClaimsJson: string;
  profileDataEncrypted: string;
}

export interface AuthAccountProvisioningInput {
  schemaVersion: 1;
  operationId: string;
  idempotencyKey: string;
  tenantId: string;
  candidateUserId: string;
  flow: AuthAccountProvisioningFlow;
  email: string | null;
  externalSubject?: { issuer: string; subject: string } | null;
  guestResumeCredential?: AuthGuestResumeCredentialProvisioningInput | null;
  externalIdentity?: AuthExternalIdpIdentityProvisioningInput | null;
  runtimeUser: Omit<
    CanonicalRuntimeUserWriteInput,
    'userId' | 'tenantId' | 'registrationPending'
  > & {
    piiFields?: Partial<Record<CanonicalSensitiveUserField, boolean>>;
    sensitiveValues?: Partial<Record<CanonicalSensitiveUserField, unknown>>;
  };
}

export interface AuthAccountProvisioningResult {
  status: 201 | 202;
  operationId: string;
  accountId: string;
  userId: string;
}

export interface AuthAccountProvisioningStatusInput {
  schemaVersion: 1;
  tenantId: string;
  operationId: string;
  flow: AuthAccountProvisioningFlow;
}

export interface AuthAccountProvisioningStatusResult {
  status: 'pending' | 'ready' | 'failed';
  operationId: string;
  accountId: string;
  userId: string;
}

export interface AuthPasskeyRoutePublicationInput {
  schemaVersion: 1;
  operationId: string;
  idempotencyKey: string;
  tenantId: string;
  accountId: string;
  userId: string;
  passkeyId: string;
  credentialId: string;
  rpId: string;
}

export interface AuthPasskeyRoutePublicationResult {
  status: 201 | 202;
  operationId: string;
  accountId: string;
}

export interface AuthDirectoryRoutePublicationInput {
  schemaVersion: 1;
  operationId: string;
  idempotencyKey: string;
  tenantId: string;
  accountId: string;
  userId: string;
  connectorId: string;
  directorySubject: string;
}

export type AuthDirectoryRoutePublicationResult = AuthPasskeyRoutePublicationResult;

/**
 * Publishes the lookup-directory route (external_subject index) of a DID the signed-in user linked
 * to their own account, so that DID login can find the account again.
 */
export interface AuthDidRoutePublicationInput {
  schemaVersion: 1;
  operationId: string;
  idempotencyKey: string;
  tenantId: string;
  accountId: string;
  userId: string;
  linkedIdentityId: string;
  did: string;
}

export type AuthDidRoutePublicationResult = AuthPasskeyRoutePublicationResult;

export interface AuthAccountEmailVerificationInput {
  schemaVersion: 1;
  operationId: string;
  idempotencyKey: string;
  tenantId: string;
  accountId: string;
  userId: string;
  email: string;
}

export type AuthAccountEmailVerificationResult = AuthPasskeyRoutePublicationResult;

export interface ExternalIdpRoutePublicationInput {
  schemaVersion: 1;
  operationId: string;
  idempotencyKey: string;
  tenantId: string;
  accountId: string;
  userId: string;
  linkedIdentityId: string;
  providerId: string;
  providerUserId: string;
}

export type ExternalIdpRoutePublicationResult = AuthPasskeyRoutePublicationResult;

export type ExternalIdpRouteRemovalInput = ExternalIdpRoutePublicationInput & {
  /**
   * The owner token of the account's sign-in-method removal lease the caller holds; the removal
   * checks it is still held right before it writes (withLoginMethodRemovalLock).
   */
  removalLeaseOwner?: string;
  /**
   * Also remove the link of a suspended or locked account (the identity provider asked for its
   * data to be deleted); the account's state is left as it is. Without it only an active
   * account's link is removed.
   */
  restrictedAccountAllowed?: true;
};
export type ExternalIdpRouteRemovalResult = AuthPasskeyRoutePublicationResult;

export interface ExternalIdpRouteRemovalStatusInput {
  schemaVersion: 1;
  tenantId: string;
  accountId: string;
  userId: string;
  operationId: string;
  /** As for the removal: also read the operation of a suspended or locked account. */
  restrictedAccountAllowed?: true;
}

export interface ExternalIdpPiiSourceShardListInput {
  schemaVersion: 1;
  afterShardId: string | null;
  limit: number;
}

export interface ExternalIdpPiiSourceShard {
  shardId: string;
  bindingRef: string;
  residencyPartition: string;
  routeGeneration: number;
}

/** Base64url, at most `LOOKUP_PASSKEY_SUBJECT_MAX_BYTES` (2,048) characters, so always indexable. */
const PASSKEY_CREDENTIAL_ID = /^[A-Za-z0-9_-]{1,2048}$/u;
const PASSKEY_RP_ID =
  /^(?:localhost|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*)$/u;

export function passkeyCredentialLookupSubject(input: { rpId: string; credentialId: string }): {
  issuer: string;
  subject: string;
} {
  const rpId = input.rpId.trim().toLowerCase().replace(/\.$/u, '');
  if (!PASSKEY_RP_ID.test(rpId) || rpId.length > 253) {
    throw new Error('passkey_route_rp_id_invalid');
  }
  if (!PASSKEY_CREDENTIAL_ID.test(input.credentialId)) {
    throw new Error('passkey_route_credential_id_invalid');
  }
  return {
    issuer: `${LOOKUP_PASSKEY_ISSUER_PREFIX}${rpId}`,
    subject: input.credentialId,
  };
}

export function guestResumeCredentialLookupSubject(credentialHash: string): {
  issuer: string;
  subject: string;
} {
  if (!/^[a-f0-9]{64}$/u.test(credentialHash)) {
    throw new Error('guest_resume_credential_digest_invalid');
  }
  return {
    issuer: 'urn:authrim:guest-resume:v1',
    subject: credentialHash,
  };
}

export function directoryIdentityLookupSubject(input: {
  connectorId: string;
  directorySubject: string;
}): { issuer: string; subject: string } {
  const connectorId = input.connectorId.trim();
  const directorySubject = input.directorySubject.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u.test(connectorId)) {
    throw new Error('directory_route_connector_id_invalid');
  }
  if (!directorySubject || directorySubject.length > 2048) {
    throw new Error('directory_route_subject_invalid');
  }
  return { issuer: `urn:authrim:directory:${connectorId}`, subject: directorySubject };
}

/** DID Core syntax: `did:` method (lowercase letters, digits) `:` method-specific id. */
const DID_SYNTAX = /^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/u;

/** Issuer under which DIDs are stored in linked_identities and in the lookup directory. */
export const DID_LOOKUP_ISSUER = 'did';

/**
 * The lookup-directory subject of a DID. DID login resolves accounts through this same subject, so
 * the link flow (publish) and the login flow (lookup) must both use it. The limits are those of the
 * lookup directory itself (trimmed, non-empty, at most 1024 UTF-8 bytes, no control characters;
 * `normalizeLookupExternalSubject` is the single source of truth), so a DID that passes here can
 * always be indexed. A DID the index would store in a different form (surrounding whitespace) is
 * refused too: the link row and the index must name the same string.
 */
export function didLookupSubject(did: string): { issuer: string; subject: string } {
  // A DID, not a DID URL: DID Core syntax (method, then a method-specific id), so no path, query,
  // fragment or whitespace. Otherwise `did:key:zK`, `did:key:zK/a` and `did:key:zK?x=1`, which
  // resolve to the same key, would index as separate identifiers.
  if (typeof did !== 'string' || !DID_SYNTAX.test(did)) {
    throw new Error('did_route_subject_invalid');
  }
  try {
    normalizeLookupExternalSubject({ issuer: DID_LOOKUP_ISSUER, subject: did });
  } catch {
    throw new Error('did_route_subject_invalid');
  }
  return { issuer: DID_LOOKUP_ISSUER, subject: did };
}

export interface AuthAccountProvisioningServiceBinding {
  provisionAuthAccount(input: AuthAccountProvisioningInput): Promise<AuthAccountProvisioningResult>;
  getAuthAccountProvisioningStatus(
    input: AuthAccountProvisioningStatusInput
  ): Promise<AuthAccountProvisioningStatusResult>;
  publishAuthPasskeyRoute(
    input: AuthPasskeyRoutePublicationInput
  ): Promise<AuthPasskeyRoutePublicationResult>;
  publishAuthDirectoryRoute(
    input: AuthDirectoryRoutePublicationInput
  ): Promise<AuthDirectoryRoutePublicationResult>;
  publishAuthDidRoute(input: AuthDidRoutePublicationInput): Promise<AuthDidRoutePublicationResult>;
  verifyAuthAccountEmail?(
    input: AuthAccountEmailVerificationInput
  ): Promise<AuthAccountEmailVerificationResult>;
}

export interface ExternalIdpAccountProvisioningServiceBinding {
  provisionExternalIdpAccount(
    input: AuthAccountProvisioningInput
  ): Promise<AuthAccountProvisioningResult>;
  getExternalIdpAccountProvisioningStatus(
    input: AuthAccountProvisioningStatusInput
  ): Promise<AuthAccountProvisioningStatusResult>;
  publishExternalIdpRoute(
    input: ExternalIdpRoutePublicationInput
  ): Promise<ExternalIdpRoutePublicationResult>;
  removeExternalIdpRoute(
    input: ExternalIdpRouteRemovalInput
  ): Promise<ExternalIdpRouteRemovalResult>;
  getExternalIdpRouteRemovalStatus(
    input: ExternalIdpRouteRemovalStatusInput
  ): Promise<ExternalIdpRouteRemovalResult>;
  listExternalIdpPiiSourceShards(
    input: ExternalIdpPiiSourceShardListInput
  ): Promise<ExternalIdpPiiSourceShard[]>;
}
