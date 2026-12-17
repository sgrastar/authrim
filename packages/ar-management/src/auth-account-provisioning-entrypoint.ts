import { runSamlDrCoveredOperation } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { WorkerEntrypoint } from 'cloudflare:workers';
import {
  assertLoginMethodRemovalLeaseHeld,
  CanonicalAccountRemovedError,
  ensureActiveAccountPiiAnchorStatement,
  executeWithActiveAccountPiiAnchor,
  toCanonicalAccountId,
  guestResumeCredentialLookupSubject,
  GuestLifecycleRepository,
  directoryIdentityLookupSubject,
  didLookupSubject,
  createLogger,
  ensureDatabaseAdapter,
  isCanonicalAccountIdForUser,
  isValidPersistedUserId,
  passkeyCredentialLookupSubject,
  resolveAccountDataContext,
  resolveAuthCorePersistenceAdapterFromEnv,
  runTenantBackupCoveredEffect,
  type AuthAccountProvisioningInput,
  type AuthGuestResumeCredentialProvisioningInput,
  type AuthExternalIdpIdentityProvisioningInput,
  type AuthAccountProvisioningResult,
  type AuthAccountProvisioningStatusInput,
  type AuthAccountProvisioningStatusResult,
  type AuthPasskeyRoutePublicationInput,
  type AuthPasskeyRoutePublicationResult,
  type AuthDirectoryRoutePublicationInput,
  type AuthDirectoryRoutePublicationResult,
  type AuthDidRoutePublicationInput,
  type AuthDidRoutePublicationResult,
  type ExternalIdpRoutePublicationInput,
  type ExternalIdpRoutePublicationResult,
  type ExternalIdpRouteRemovalInput,
  type ExternalIdpRouteRemovalResult,
  type ExternalIdpRouteRemovalStatusInput,
  type ExternalIdpPiiSourceShard,
  type ExternalIdpPiiSourceShardListInput,
  type DatabaseAdapter,
  type Env,
  isAccountRegistrationPendingFlow,
  newAccountRegistrationPendingMark,
} from '@authrim/ar-lib-core';
import {
  AccountCreationOperationRepository,
  hashAccountCreationRequest,
} from './account-creation-operation';
import { writeCanonicalAccountAuthoritative } from './account-authoritative-write';
import { executeDurableInitialAccountDirectoryWrite } from './account-directory-producer';
import type { AccountDirectoryRpcProps } from './account-directory-entrypoint';
import {
  publishAccountExternalSubjectAddition,
  publishAccountExternalSubjectRemoval,
} from './account-identifier-addition';
import {
  buildPasskeyRouteOutboxInput,
  lookupWriteRouteOnFirstUse,
  publishPasskeyRoute,
  type PasskeyRouteOutboxInput,
} from './passkey-route-publication';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;
const SAFE_FIELD = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const IDEMPOTENCY_KEY = /^auth-account:[a-f0-9]{64}$/u;
const PASSKEY_ROUTE_IDEMPOTENCY_KEY = /^auth-passkey-route:[a-f0-9]{64}$/u;
const DIRECTORY_ROUTE_IDEMPOTENCY_KEY = /^auth-directory-route:[a-f0-9]{64}$/u;
const DID_ROUTE_IDEMPOTENCY_KEY = /^auth-did-route:[a-f0-9]{64}$/u;
const EXTERNAL_IDP_ROUTE_IDEMPOTENCY_KEY = /^auth-external-idp-route:[a-f0-9]{64}$/u;
const EXTERNAL_IDP_ROUTE_REMOVAL_IDEMPOTENCY_KEY = /^auth-external-idp-route-remove:[a-f0-9]{64}$/u;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const FLOWS = new Set([
  'email_code',
  'passkey',
  'totp',
  'directory_password',
  'external_idp',
  'saml',
  'did',
  'test_stub',
  'guest',
  'guest_upgrade',
]);

function rethrowBackupMutationUnavailable(error: unknown): void {
  if (error instanceof Error && error.message === 'backup_mutation_unavailable') {
    throw new Error(error.message);
  }
}
const INPUT_KEYS = new Set([
  'schemaVersion',
  'operationId',
  'idempotencyKey',
  'tenantId',
  'candidateUserId',
  'flow',
  'email',
  'externalSubject',
  'guestResumeCredential',
  'externalIdentity',
  'runtimeUser',
]);
const REQUIRED_INPUT_KEYS = [
  'schemaVersion',
  'operationId',
  'idempotencyKey',
  'tenantId',
  'candidateUserId',
  'flow',
  'email',
  'runtimeUser',
] as const;

const SAFE_PROVISIONING_DIAGNOSTIC =
  /^(account_[a-z0-9_]+|account_creation_[a-z0-9_]+|auth_[a-z0-9_]+|canonical_[a-z0-9_]+|d1_[a-z0-9_]+|directory_[a-z0-9_]+|external_[a-z0-9_]+|lookup_[a-z0-9_]+|tenant_[a-z0-9_]+)$/u;

function logProvisioningFailure(error: unknown): void {
  const errorCode =
    error instanceof Error && SAFE_PROVISIONING_DIAGNOSTIC.test(error.message)
      ? error.message
      : 'auth_account_provisioning_internal_error';
  createLogger().module('AUTH-ACCOUNT-PROVISIONING').error('Account provisioning failed', {
    errorCode,
  });
}
const GUEST_RESUME_CREDENTIAL_KEYS = new Set(['id', 'credentialHash', 'expiresInDays']);
const EXTERNAL_IDENTITY_KEYS = new Set([
  'id',
  'providerId',
  'providerUserId',
  'providerEmail',
  'emailVerified',
  'accessTokenEncrypted',
  'refreshTokenEncrypted',
  'tokenExpiresAt',
  'rawClaimsJson',
  'profileDataEncrypted',
]);
const RUNTIME_USER_KEYS = new Set([
  'active',
  'emailVerified',
  'phoneNumberVerified',
  'userType',
  'registrationState',
  'displayName',
  'locale',
  'zoneinfo',
  'sourceRef',
  'externalId',
  'passwordHash',
  'piiFields',
  'sensitiveValues',
  'inlineProfileFields',
  'addressJson',
  'customAttributesJson',
]);
const STATUS_INPUT_KEYS = new Set(['schemaVersion', 'tenantId', 'operationId', 'flow']);
const PASSKEY_ROUTE_INPUT_KEYS = new Set([
  'schemaVersion',
  'operationId',
  'idempotencyKey',
  'tenantId',
  'accountId',
  'userId',
  'passkeyId',
  'credentialId',
  'rpId',
]);
const DIRECTORY_ROUTE_INPUT_KEYS = new Set([
  'schemaVersion',
  'operationId',
  'idempotencyKey',
  'tenantId',
  'accountId',
  'userId',
  'connectorId',
  'directorySubject',
]);
const DID_ROUTE_INPUT_KEYS = new Set([
  'schemaVersion',
  'operationId',
  'idempotencyKey',
  'tenantId',
  'accountId',
  'userId',
  'linkedIdentityId',
  'did',
]);
const EXTERNAL_IDP_ROUTE_INPUT_KEYS = new Set([
  'schemaVersion',
  'operationId',
  'idempotencyKey',
  'tenantId',
  'accountId',
  'userId',
  'linkedIdentityId',
  'providerId',
  'providerUserId',
]);
const EXTERNAL_IDP_ROUTE_REMOVAL_STATUS_KEYS = new Set([
  'schemaVersion',
  'tenantId',
  'accountId',
  'userId',
  'operationId',
]);
const EXTERNAL_IDP_PII_SOURCE_LIST_KEYS = new Set(['schemaVersion', 'afterShardId', 'limit']);
const SENSITIVE_FIELDS = new Set([
  'email',
  'phone_number',
  'name',
  'given_name',
  'family_name',
  'middle_name',
  'nickname',
  'preferred_username',
  'profile',
  'picture',
  'website',
  'gender',
  'birthdate',
  'zoneinfo',
  'locale',
  'address_formatted',
  'address_street_address',
  'address_locality',
  'address_region',
  'address_postal_code',
  'address_country',
  'address_json',
  'custom_attributes_json',
]);

export interface AuthAccountProvisioningRpcProps {
  caller: 'ar-auth';
  environmentId: string;
  audience: 'authrim-auth-account-provisioning-v1';
}

export interface ExternalIdpAccountProvisioningRpcProps {
  caller: 'ar-bridge';
  environmentId: string;
  audience: 'authrim-external-idp-account-provisioning-v1';
}

export interface SamlAccountProvisioningRpcProps {
  caller: 'ar-saml';
  environmentId: string;
  audience: 'authrim-saml-account-provisioning-v1';
}

interface ManagementInternalExports {
  AccountDirectoryEntrypoint(options: {
    props: AccountDirectoryRpcProps;
  }): NonNullable<Env['ACCOUNT_DIRECTORY']>;
}

function authorized(
  props:
    | AuthAccountProvisioningRpcProps
    | ExternalIdpAccountProvisioningRpcProps
    | SamlAccountProvisioningRpcProps,
  env: Env,
  options: { authOnly?: boolean } = {}
): string {
  const environmentId = env.AUTHRIM_ENVIRONMENT_NAME;
  if (
    !(
      (props?.caller === 'ar-auth' && props.audience === 'authrim-auth-account-provisioning-v1') ||
      (!options.authOnly &&
        props?.caller === 'ar-saml' &&
        props.audience === 'authrim-saml-account-provisioning-v1')
    ) ||
    typeof environmentId !== 'string' ||
    !SAFE_ID.test(environmentId) ||
    props.environmentId !== environmentId
  ) {
    throw new Error('auth_account_provisioning_rpc_caller_unauthorized');
  }
  return environmentId;
}

function authorizedExternalIdp(
  props:
    | AuthAccountProvisioningRpcProps
    | ExternalIdpAccountProvisioningRpcProps
    | SamlAccountProvisioningRpcProps,
  env: Env
): string {
  const environmentId = env.AUTHRIM_ENVIRONMENT_NAME;
  if (
    !(
      (props?.caller === 'ar-bridge' &&
        props.audience === 'authrim-external-idp-account-provisioning-v1') ||
      (props?.caller === 'ar-saml' && props.audience === 'authrim-saml-account-provisioning-v1')
    ) ||
    typeof environmentId !== 'string' ||
    !SAFE_ID.test(environmentId) ||
    props.environmentId !== environmentId
  ) {
    throw new Error('external_idp_account_provisioning_rpc_caller_unauthorized');
  }
  return environmentId;
}

function jsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function boundedJson(value: unknown): void {
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new Error('auth_account_provisioning_input_invalid');
  }
  if (new TextEncoder().encode(encoded).byteLength > 64 * 1024) {
    throw new Error('auth_account_provisioning_input_too_large');
  }
}

function validateExternalIdpPiiSourceShardListInput(
  value: unknown
): ExternalIdpPiiSourceShardListInput {
  boundedJson(value);
  if (
    !jsonObject(value) ||
    Object.keys(value).length !== EXTERNAL_IDP_PII_SOURCE_LIST_KEYS.size ||
    Object.keys(value).some((key) => !EXTERNAL_IDP_PII_SOURCE_LIST_KEYS.has(key)) ||
    value.schemaVersion !== 1 ||
    (value.afterShardId !== null &&
      (typeof value.afterShardId !== 'string' || !SAFE_FIELD.test(value.afterShardId))) ||
    !Number.isSafeInteger(value.limit) ||
    (value.limit as number) < 1 ||
    (value.limit as number) > 100
  ) {
    throw new Error('external_idp_pii_source_list_input_invalid');
  }
  return value as unknown as ExternalIdpPiiSourceShardListInput;
}

function validateExternalIdpPiiSourceShards(value: unknown): ExternalIdpPiiSourceShard[] {
  if (!Array.isArray(value) || value.length > 100) {
    throw new Error('external_idp_pii_source_list_response_invalid');
  }
  const seen = new Set<string>();
  return value.map((candidate) => {
    if (
      !jsonObject(candidate) ||
      Object.keys(candidate).length !== 5 ||
      candidate.dataRole !== 'tenant_pii' ||
      typeof candidate.shardId !== 'string' ||
      !SAFE_FIELD.test(candidate.shardId) ||
      seen.has(candidate.shardId) ||
      typeof candidate.bindingRef !== 'string' ||
      !/^[A-Z][A-Z0-9_]{0,127}$/u.test(candidate.bindingRef) ||
      typeof candidate.residencyPartition !== 'string' ||
      !SAFE_FIELD.test(candidate.residencyPartition) ||
      !Number.isSafeInteger(candidate.routeGeneration) ||
      (candidate.routeGeneration as number) < 1
    ) {
      throw new Error('external_idp_pii_source_list_response_invalid');
    }
    seen.add(candidate.shardId);
    return {
      shardId: candidate.shardId,
      bindingRef: candidate.bindingRef,
      residencyPartition: candidate.residencyPartition,
      routeGeneration: candidate.routeGeneration as number,
    };
  });
}

function encodedJsonObject(value: unknown, maximumLength: number): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'string' || value.length > maximumLength) return false;
  try {
    return jsonObject(JSON.parse(value));
  } catch {
    return false;
  }
}

function optionalString(value: unknown, maximumLength: number): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.length <= maximumLength)
  );
}

function jsonValue(value: unknown, depth = 0): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (depth >= 8) return false;
  if (Array.isArray(value)) {
    return value.length <= 256 && value.every((item) => jsonValue(item, depth + 1));
  }
  if (!jsonObject(value) || Object.keys(value).length > 256) return false;
  return Object.values(value).every((item) => jsonValue(item, depth + 1));
}

function validateInput(value: unknown): AuthAccountProvisioningInput {
  boundedJson(value);
  if (
    !jsonObject(value) ||
    Object.keys(value).some((key) => !INPUT_KEYS.has(key)) ||
    REQUIRED_INPUT_KEYS.some((key) => !Object.hasOwn(value, key)) ||
    value.schemaVersion !== 1 ||
    typeof value.operationId !== 'string' ||
    !SAFE_ID.test(value.operationId) ||
    typeof value.idempotencyKey !== 'string' ||
    !IDEMPOTENCY_KEY.test(value.idempotencyKey) ||
    typeof value.tenantId !== 'string' ||
    !SAFE_ID.test(value.tenantId) ||
    !isValidPersistedUserId(value.candidateUserId) ||
    typeof value.flow !== 'string' ||
    !FLOWS.has(value.flow) ||
    (value.email !== null && typeof value.email !== 'string') ||
    !jsonObject(value.runtimeUser) ||
    Object.keys(value.runtimeUser).some((key) => !RUNTIME_USER_KEYS.has(key))
  ) {
    throw new Error('auth_account_provisioning_input_invalid');
  }

  const runtimeUser = value.runtimeUser;
  const piiFields = runtimeUser.piiFields;
  const sensitiveValues = runtimeUser.sensitiveValues;
  const piiEntries = jsonObject(piiFields) ? Object.entries(piiFields) : [];
  const sensitiveEntries = jsonObject(sensitiveValues) ? Object.entries(sensitiveValues) : [];
  const inlineProfileFields = runtimeUser.inlineProfileFields;
  const inlineEntries = jsonObject(inlineProfileFields) ? Object.entries(inlineProfileFields) : [];
  const externalSubject = value.externalSubject;
  const externalSubjectValid =
    externalSubject === undefined ||
    externalSubject === null ||
    (jsonObject(externalSubject) &&
      Object.keys(externalSubject).length === 2 &&
      typeof externalSubject.issuer === 'string' &&
      externalSubject.issuer.length >= 1 &&
      externalSubject.issuer.length <= 2048 &&
      typeof externalSubject.subject === 'string' &&
      externalSubject.subject.length >= 1 &&
      externalSubject.subject.length <= 2048);
  const guestResumeCredential = value.guestResumeCredential;
  const guestResumeCredentialValid = validateGuestResumeCredential(guestResumeCredential);
  const externalIdentity = value.externalIdentity;
  const externalIdentityValid = validateExternalIdentity(externalIdentity);
  const guestFlowValid =
    value.flow === 'guest'
      ? value.email === null &&
        jsonObject(externalSubject) &&
        guestResumeCredentialValid &&
        externalSubject.issuer ===
          guestResumeCredentialLookupSubject(guestResumeCredential.credentialHash).issuer &&
        externalSubject.subject === guestResumeCredential.credentialHash &&
        runtimeUser.sourceRef === 'auth:guest' &&
        runtimeUser.userType === 'end_user' &&
        runtimeUser.registrationState === 'guest' &&
        jsonObject(piiFields) &&
        piiEntries.length === 0 &&
        jsonObject(sensitiveValues) &&
        sensitiveEntries.length === 0
      : true;
  const emailAccountFlowValid =
    value.flow !== 'passkey' || value.email !== null
      ? typeof value.email === 'string' &&
        value.email.length <= 320 &&
        value.email === value.email.trim().toLowerCase() &&
        EMAIL.test(value.email) &&
        runtimeUser.sourceRef === `auth:${value.flow}` &&
        jsonObject(piiFields) &&
        piiFields.email === true &&
        jsonObject(sensitiveValues) &&
        sensitiveValues.email === value.email &&
        (guestResumeCredential === undefined || guestResumeCredential === null)
      : false;
  const emailLessPasskeyFlowValid =
    value.flow === 'passkey' &&
    value.email === null &&
    runtimeUser.sourceRef === 'auth:passkey' &&
    jsonObject(piiFields) &&
    piiFields.email !== true &&
    jsonObject(sensitiveValues) &&
    !Object.hasOwn(sensitiveValues, 'email') &&
    (guestResumeCredential === undefined || guestResumeCredential === null);
  const externalIdpFlowValid =
    value.flow === 'external_idp'
      ? jsonObject(externalSubject) &&
        externalIdentityValid &&
        externalSubject.issuer === externalIdentity.providerId &&
        externalSubject.subject === externalIdentity.providerUserId
      : externalIdentity === undefined || externalIdentity === null;
  if (
    runtimeUser.active !== true ||
    !externalSubjectValid ||
    !guestFlowValid ||
    !(value.flow === 'guest' || emailAccountFlowValid || emailLessPasskeyFlowValid) ||
    !externalIdpFlowValid ||
    piiEntries.length > 32 ||
    piiEntries.some(
      ([key, enabled]) => !SENSITIVE_FIELDS.has(key) || typeof enabled !== 'boolean'
    ) ||
    sensitiveEntries.length > 32 ||
    sensitiveEntries.some(
      ([key, fieldValue]) => !SENSITIVE_FIELDS.has(key) || !jsonValue(fieldValue)
    ) ||
    (inlineProfileFields !== undefined && !jsonObject(inlineProfileFields)) ||
    inlineEntries.length > 64 ||
    inlineEntries.some(
      ([key, fieldValue]) =>
        !SAFE_FIELD.test(key) ||
        (fieldValue !== null &&
          typeof fieldValue !== 'string' &&
          typeof fieldValue !== 'number' &&
          typeof fieldValue !== 'boolean') ||
        (typeof fieldValue === 'number' && !Number.isFinite(fieldValue))
    ) ||
    (runtimeUser.emailVerified !== undefined && typeof runtimeUser.emailVerified !== 'boolean') ||
    (runtimeUser.phoneNumberVerified !== undefined &&
      typeof runtimeUser.phoneNumberVerified !== 'boolean') ||
    !optionalString(runtimeUser.userType, 64) ||
    (runtimeUser.registrationState !== undefined &&
      runtimeUser.registrationState !== 'guest' &&
      runtimeUser.registrationState !== 'registered') ||
    (value.flow !== 'guest' && runtimeUser.registrationState === 'guest') ||
    !optionalString(runtimeUser.displayName, 512) ||
    !optionalString(runtimeUser.locale, 64) ||
    !optionalString(runtimeUser.zoneinfo, 128) ||
    !optionalString(runtimeUser.externalId, 1024) ||
    (runtimeUser.passwordHash !== undefined &&
      (typeof runtimeUser.passwordHash !== 'string' || runtimeUser.passwordHash.length > 4096)) ||
    !encodedJsonObject(runtimeUser.customAttributesJson, 16 * 1024) ||
    !encodedJsonObject(runtimeUser.addressJson, 16 * 1024)
  ) {
    throw new Error('auth_account_provisioning_runtime_user_invalid');
  }
  return value as unknown as AuthAccountProvisioningInput;
}

function validateExternalIdentity(
  value: unknown
): value is AuthExternalIdpIdentityProvisioningInput {
  if (
    !jsonObject(value) ||
    Object.keys(value).length !== EXTERNAL_IDENTITY_KEYS.size ||
    Object.keys(value).some((key) => !EXTERNAL_IDENTITY_KEYS.has(key)) ||
    typeof value.id !== 'string' ||
    !SAFE_ID.test(value.id) ||
    typeof value.providerId !== 'string' ||
    !SAFE_ID.test(value.providerId) ||
    typeof value.providerUserId !== 'string' ||
    value.providerUserId.length < 1 ||
    value.providerUserId.length > 2048 ||
    (value.providerEmail !== null &&
      (typeof value.providerEmail !== 'string' ||
        value.providerEmail.length > 320 ||
        value.providerEmail !== value.providerEmail.trim().toLowerCase() ||
        !EMAIL.test(value.providerEmail))) ||
    typeof value.emailVerified !== 'boolean' ||
    typeof value.accessTokenEncrypted !== 'string' ||
    value.accessTokenEncrypted.length < 1 ||
    value.accessTokenEncrypted.length > 32 * 1024 ||
    (value.refreshTokenEncrypted !== null &&
      (typeof value.refreshTokenEncrypted !== 'string' ||
        value.refreshTokenEncrypted.length < 1 ||
        value.refreshTokenEncrypted.length > 32 * 1024)) ||
    (value.tokenExpiresAt !== null &&
      (!Number.isSafeInteger(value.tokenExpiresAt) || Number(value.tokenExpiresAt) < 0)) ||
    typeof value.rawClaimsJson !== 'string' ||
    !encodedJsonObject(value.rawClaimsJson, 32 * 1024) ||
    typeof value.profileDataEncrypted !== 'string' ||
    value.profileDataEncrypted.length < 1 ||
    value.profileDataEncrypted.length > 32 * 1024
  ) {
    return false;
  }
  return true;
}

function validateGuestLifecycle(value: unknown): boolean {
  if (value === undefined) return true;
  return (
    jsonObject(value) &&
    Object.keys(value).length === 3 &&
    typeof value.clientId === 'string' &&
    value.clientId.length > 0 &&
    value.clientId.length <= 256 &&
    typeof value.policyVersion === 'string' &&
    value.policyVersion.length > 0 &&
    value.policyVersion.length <= 256 &&
    (value.deletionAfterDays === null ||
      (Number.isSafeInteger(value.deletionAfterDays) &&
        Number(value.deletionAfterDays) >= 1 &&
        Number(value.deletionAfterDays) <= 3650))
  );
}

function validateGuestResumeCredential(
  value: unknown
): value is AuthGuestResumeCredentialProvisioningInput {
  if (
    !jsonObject(value) ||
    Object.keys(value).filter((key) => key !== 'guestLifecycle').length !==
      GUEST_RESUME_CREDENTIAL_KEYS.size ||
    Object.keys(value).some(
      (key) => !GUEST_RESUME_CREDENTIAL_KEYS.has(key) && key !== 'guestLifecycle'
    ) ||
    !validateGuestLifecycle(value.guestLifecycle) ||
    typeof value.id !== 'string' ||
    !SAFE_ID.test(value.id) ||
    typeof value.credentialHash !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(value.credentialHash) ||
    (value.expiresInDays !== null &&
      (!Number.isSafeInteger(value.expiresInDays) ||
        Number(value.expiresInDays) < 1 ||
        Number(value.expiresInDays) > 3650))
  ) {
    return false;
  }
  return true;
}

function validateStatusInput(value: unknown): AuthAccountProvisioningStatusInput {
  boundedJson(value);
  if (
    !jsonObject(value) ||
    Object.keys(value).length !== STATUS_INPUT_KEYS.size ||
    Object.keys(value).some((key) => !STATUS_INPUT_KEYS.has(key)) ||
    value.schemaVersion !== 1 ||
    typeof value.tenantId !== 'string' ||
    !SAFE_ID.test(value.tenantId) ||
    typeof value.operationId !== 'string' ||
    !SAFE_ID.test(value.operationId) ||
    typeof value.flow !== 'string' ||
    !FLOWS.has(value.flow)
  ) {
    throw new Error('auth_account_provisioning_status_input_invalid');
  }
  return value as unknown as AuthAccountProvisioningStatusInput;
}

function validatePasskeyRouteInput(value: unknown): AuthPasskeyRoutePublicationInput {
  boundedJson(value);
  if (
    !jsonObject(value) ||
    Object.keys(value).length !== PASSKEY_ROUTE_INPUT_KEYS.size ||
    Object.keys(value).some((key) => !PASSKEY_ROUTE_INPUT_KEYS.has(key)) ||
    value.schemaVersion !== 1 ||
    typeof value.operationId !== 'string' ||
    !SAFE_ID.test(value.operationId) ||
    typeof value.idempotencyKey !== 'string' ||
    !PASSKEY_ROUTE_IDEMPOTENCY_KEY.test(value.idempotencyKey) ||
    typeof value.tenantId !== 'string' ||
    !SAFE_ID.test(value.tenantId) ||
    !isCanonicalAccountIdForUser(value.accountId, value.userId) ||
    typeof value.passkeyId !== 'string' ||
    !SAFE_ID.test(value.passkeyId) ||
    typeof value.credentialId !== 'string' ||
    typeof value.rpId !== 'string'
  ) {
    throw new Error('auth_passkey_route_input_invalid');
  }
  passkeyCredentialLookupSubject({ rpId: value.rpId, credentialId: value.credentialId });
  return value as unknown as AuthPasskeyRoutePublicationInput;
}

function validateDirectoryRouteInput(value: unknown): AuthDirectoryRoutePublicationInput {
  boundedJson(value);
  if (
    !jsonObject(value) ||
    Object.keys(value).length !== DIRECTORY_ROUTE_INPUT_KEYS.size ||
    Object.keys(value).some((key) => !DIRECTORY_ROUTE_INPUT_KEYS.has(key)) ||
    value.schemaVersion !== 1 ||
    typeof value.operationId !== 'string' ||
    !SAFE_ID.test(value.operationId) ||
    typeof value.idempotencyKey !== 'string' ||
    !DIRECTORY_ROUTE_IDEMPOTENCY_KEY.test(value.idempotencyKey) ||
    typeof value.tenantId !== 'string' ||
    !SAFE_ID.test(value.tenantId) ||
    !isCanonicalAccountIdForUser(value.accountId, value.userId) ||
    typeof value.connectorId !== 'string' ||
    typeof value.directorySubject !== 'string'
  ) {
    throw new Error('auth_directory_route_input_invalid');
  }
  directoryIdentityLookupSubject({
    connectorId: value.connectorId,
    directorySubject: value.directorySubject,
  });
  return value as unknown as AuthDirectoryRoutePublicationInput;
}

function validateDidRouteInput(value: unknown): AuthDidRoutePublicationInput {
  boundedJson(value);
  if (
    !jsonObject(value) ||
    Object.keys(value).length !== DID_ROUTE_INPUT_KEYS.size ||
    Object.keys(value).some((key) => !DID_ROUTE_INPUT_KEYS.has(key)) ||
    value.schemaVersion !== 1 ||
    typeof value.operationId !== 'string' ||
    !SAFE_ID.test(value.operationId) ||
    typeof value.idempotencyKey !== 'string' ||
    !DID_ROUTE_IDEMPOTENCY_KEY.test(value.idempotencyKey) ||
    typeof value.tenantId !== 'string' ||
    !SAFE_ID.test(value.tenantId) ||
    !isCanonicalAccountIdForUser(value.accountId, value.userId) ||
    typeof value.linkedIdentityId !== 'string' ||
    !SAFE_ID.test(value.linkedIdentityId) ||
    typeof value.did !== 'string'
  ) {
    throw new Error('auth_did_route_input_invalid');
  }
  try {
    didLookupSubject(value.did);
  } catch {
    throw new Error('auth_did_route_input_invalid');
  }
  return value as unknown as AuthDidRoutePublicationInput;
}

function validateExternalIdpRouteInput(value: unknown): ExternalIdpRoutePublicationInput {
  boundedJson(value);
  if (
    !jsonObject(value) ||
    Object.keys(value).length !== EXTERNAL_IDP_ROUTE_INPUT_KEYS.size ||
    Object.keys(value).some((key) => !EXTERNAL_IDP_ROUTE_INPUT_KEYS.has(key)) ||
    value.schemaVersion !== 1 ||
    typeof value.operationId !== 'string' ||
    !SAFE_ID.test(value.operationId) ||
    typeof value.idempotencyKey !== 'string' ||
    !EXTERNAL_IDP_ROUTE_IDEMPOTENCY_KEY.test(value.idempotencyKey) ||
    typeof value.tenantId !== 'string' ||
    !SAFE_ID.test(value.tenantId) ||
    !isCanonicalAccountIdForUser(value.accountId, value.userId) ||
    typeof value.linkedIdentityId !== 'string' ||
    !SAFE_ID.test(value.linkedIdentityId) ||
    typeof value.providerId !== 'string' ||
    !SAFE_ID.test(value.providerId) ||
    typeof value.providerUserId !== 'string' ||
    value.providerUserId.length < 1 ||
    value.providerUserId.length > 2048
  ) {
    throw new Error('external_idp_route_input_invalid');
  }
  return value as unknown as ExternalIdpRoutePublicationInput;
}

const REMOVAL_LEASE_OWNER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

function validateExternalIdpRouteRemovalInput(value: unknown): ExternalIdpRouteRemovalInput {
  boundedJson(value);
  const keys = jsonObject(value)
    ? Object.keys(value).filter(
        (key) => key !== 'removalLeaseOwner' && key !== 'restrictedAccountAllowed'
      )
    : [];
  if (
    !jsonObject(value) ||
    keys.length !== EXTERNAL_IDP_ROUTE_INPUT_KEYS.size ||
    keys.some((key) => !EXTERNAL_IDP_ROUTE_INPUT_KEYS.has(key)) ||
    (value.removalLeaseOwner !== undefined &&
      (typeof value.removalLeaseOwner !== 'string' ||
        !REMOVAL_LEASE_OWNER.test(value.removalLeaseOwner))) ||
    (value.restrictedAccountAllowed !== undefined && value.restrictedAccountAllowed !== true) ||
    value.schemaVersion !== 1 ||
    typeof value.operationId !== 'string' ||
    !SAFE_ID.test(value.operationId) ||
    typeof value.idempotencyKey !== 'string' ||
    !EXTERNAL_IDP_ROUTE_REMOVAL_IDEMPOTENCY_KEY.test(value.idempotencyKey) ||
    typeof value.tenantId !== 'string' ||
    !SAFE_ID.test(value.tenantId) ||
    !isCanonicalAccountIdForUser(value.accountId, value.userId) ||
    typeof value.linkedIdentityId !== 'string' ||
    !SAFE_ID.test(value.linkedIdentityId) ||
    typeof value.providerId !== 'string' ||
    !SAFE_ID.test(value.providerId) ||
    typeof value.providerUserId !== 'string' ||
    value.providerUserId.length < 1 ||
    value.providerUserId.length > 2048
  ) {
    throw new Error('external_idp_route_removal_input_invalid');
  }
  return value as unknown as ExternalIdpRouteRemovalInput;
}

function validateExternalIdpRouteRemovalStatusInput(
  value: unknown
): ExternalIdpRouteRemovalStatusInput {
  boundedJson(value);
  const keys = jsonObject(value)
    ? Object.keys(value).filter((key) => key !== 'restrictedAccountAllowed')
    : [];
  if (
    !jsonObject(value) ||
    keys.length !== EXTERNAL_IDP_ROUTE_REMOVAL_STATUS_KEYS.size ||
    keys.some((key) => !EXTERNAL_IDP_ROUTE_REMOVAL_STATUS_KEYS.has(key)) ||
    (value.restrictedAccountAllowed !== undefined && value.restrictedAccountAllowed !== true) ||
    value.schemaVersion !== 1 ||
    typeof value.tenantId !== 'string' ||
    !SAFE_ID.test(value.tenantId) ||
    !isCanonicalAccountIdForUser(value.accountId, value.userId) ||
    typeof value.operationId !== 'string' ||
    !SAFE_ID.test(value.operationId)
  ) {
    throw new Error('external_idp_route_removal_status_input_invalid');
  }
  return value as unknown as ExternalIdpRouteRemovalStatusInput;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * An identifier that was unlinked is only free again once its unlink operation is completed. Until
 * then the operation can still run its directory cleanup against the account's route, and a route
 * published for the same identifier in the meantime would be torn down by it. The link is
 * published again (the caller repeats the same request) after the cleanup ends.
 */
async function assertNoOpenExternalIdentifierUnlink(
  tenantPii: DatabaseAdapter,
  input: { tenantId: string; accountId: string; issuer: string; subject: string }
): Promise<void> {
  const [issuerDigest, subjectDigest] = await Promise.all([
    sha256Hex(input.issuer),
    sha256Hex(input.subject),
  ]);
  const open = await tenantPii.queryOne<{ operation_id: string }>(
    `SELECT operation_id FROM pii_identity_operations
      WHERE operation_kind = 'external_unlink'
        AND state IN ('pending', 'directory_pending')
        AND tenant_id = ? AND account_id = ? AND issuer_sha256 = ? AND subject_sha256 = ?
      LIMIT 1`,
    [input.tenantId, input.accountId, issuerDigest, subjectDigest],
    { consistencyClass: 'primary_required' }
  );
  if (open) throw new Error('account_identifier_addition_unlink_pending');
}

function internalDirectoryBinding(
  context: { exports?: Partial<ManagementInternalExports> },
  environmentId: string
): NonNullable<Env['ACCOUNT_DIRECTORY']> {
  const exports = context.exports;
  if (typeof exports?.AccountDirectoryEntrypoint !== 'function') {
    throw new Error('auth_account_provisioning_directory_unavailable');
  }
  return exports.AccountDirectoryEntrypoint({
    props: {
      caller: 'ar-management',
      environmentId,
      audience: 'authrim-account-directory-v1',
    },
  });
}

async function writeGuestResumeCredentialAuthority(input: {
  tenantCoreUsers: ReturnType<typeof ensureDatabaseAdapter>;
  tenantId: string;
  userId: string;
  credential: AuthGuestResumeCredentialProvisioningInput;
}): Promise<void> {
  const now = Date.now();
  const expiresAt =
    input.credential.expiresInDays === null
      ? null
      : now + input.credential.expiresInDays * 24 * 60 * 60 * 1000;
  if (input.credential.guestLifecycle) {
    const account = await input.tenantCoreUsers.queryOne<{ created_at: number }>(
      'SELECT created_at FROM identity_accounts WHERE tenant_id = ? AND user_id = ?',
      [input.tenantId, input.userId],
      { consistencyClass: 'primary_required' }
    );
    if (!account) throw new Error('guest_account_authority_missing');
    await new GuestLifecycleRepository(input.tenantCoreUsers, input.tenantId).enroll({
      userId: input.userId,
      clientId: input.credential.guestLifecycle.clientId,
      createdAt: Math.floor(account.created_at / 1000),
      deletionAfterDays: input.credential.guestLifecycle.deletionAfterDays,
      policyVersion: input.credential.guestLifecycle.policyVersion,
    });
  }
  const deviceRecord = {
    id: input.credential.id,
    resume_credential_hash: input.credential.credentialHash,
    expires_at: expiresAt,
    created_at: now,
    last_used_at: now,
    is_active: 1,
  };
  await input.tenantCoreUsers.execute(
    `UPDATE guest_accounts
        SET primary_device_id = COALESCE(primary_device_id, ?),
            primary_resume_credential_hash = COALESCE(primary_resume_credential_hash, ?),
            devices_json = CASE
              WHEN primary_device_id IS NULL THEN ?
              ELSE devices_json
            END,
            updated_at = ?
      WHERE tenant_id = ? AND user_id = ?`,
    [
      input.credential.id,
      input.credential.credentialHash,
      JSON.stringify([deviceRecord]),
      now,
      input.tenantId,
      input.userId,
    ]
  );
  const reflected = await input.tenantCoreUsers.queryOne<{
    primary_device_id: string | null;
    user_id: string;
  }>(
    `SELECT primary_device_id, user_id
       FROM guest_accounts
      WHERE tenant_id = ? AND primary_resume_credential_hash = ? AND phase IN ('active', 'upgrading')`,
    [input.tenantId, input.credential.credentialHash],
    { consistencyClass: 'primary_required' }
  );
  if (
    !reflected ||
    reflected.primary_device_id !== input.credential.id ||
    reflected.user_id !== input.userId
  ) {
    throw new Error('auth_guest_resume_credential_authority_conflict');
  }
}

/** Exported for the provisioning-external-identity tests only. */
export async function writeExternalIdentityAuthority(input: {
  tenantPii: ReturnType<typeof ensureDatabaseAdapter>;
  tenantId: string;
  userId: string;
  identity: AuthExternalIdpIdentityProvisioningInput;
}): Promise<void> {
  const now = Date.now();
  // K1: the anchor upsert and the link commit together, so the link is never written once the
  // account's PII is frozen for deletion. `account_id` is NOT NULL and keyed like every other
  // link (linked-identity.ts). A link that already exists under this id is kept (replay); one
  // that holds the provider subject under another id fails the batch, and the read below reports
  // the conflict.
  try {
    await executeWithActiveAccountPiiAnchor(
      input.tenantPii,
      { tenantId: input.tenantId, userId: input.userId, now },
      [
        {
          sql: `INSERT INTO linked_identities (
             id, tenant_id, account_id, user_id, provider_id, provider_user_id,
             provider_email, email_verified, access_token_encrypted,
             refresh_token_encrypted, token_expires_at, raw_claims,
             profile_data, linked_at, last_login_at, updated_at, provisioning_state
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
           ON CONFLICT (id) DO NOTHING`,
          params: [
            input.identity.id,
            input.tenantId,
            toCanonicalAccountId(input.userId),
            input.userId,
            input.identity.providerId,
            input.identity.providerUserId,
            input.identity.providerEmail,
            input.identity.emailVerified ? 1 : 0,
            input.identity.accessTokenEncrypted,
            input.identity.refreshTokenEncrypted,
            input.identity.tokenExpiresAt,
            input.identity.rawClaimsJson,
            input.identity.profileDataEncrypted,
            now,
            now,
            now,
          ],
        },
      ]
    );
  } catch (error) {
    if (error instanceof Error && error.message === 'account_pii_erasure_mutation_blocked')
      throw new CanonicalAccountRemovedError();
    const holder = await input.tenantPii.queryOne<{ id: string }>(
      `SELECT id FROM linked_identities WHERE tenant_id = ? AND provider_id = ? AND provider_user_id = ?`,
      [input.tenantId, input.identity.providerId, input.identity.providerUserId],
      { consistencyClass: 'primary_required' }
    );
    if (!holder || holder.id === input.identity.id) throw error;
    throw new Error('external_idp_identity_authority_conflict');
  }
  const reflected = await input.tenantPii.queryOne<{
    id: string;
    user_id: string;
    provider_id: string;
    provider_user_id: string;
    provisioning_state: string;
  }>(
    `SELECT id, user_id, provider_id, provider_user_id, provisioning_state
       FROM linked_identities
      WHERE tenant_id = ? AND provider_id = ? AND provider_user_id = ?`,
    [input.tenantId, input.identity.providerId, input.identity.providerUserId],
    { consistencyClass: 'primary_required' }
  );
  if (
    !reflected ||
    reflected.id !== input.identity.id ||
    reflected.user_id !== input.userId ||
    reflected.provider_id !== input.identity.providerId ||
    reflected.provider_user_id !== input.identity.providerUserId ||
    !['pending', 'active'].includes(reflected.provisioning_state)
  ) {
    throw new Error('external_idp_identity_authority_conflict');
  }
}

async function provisionValidatedAccount(
  env: Env,
  context: { exports?: Partial<ManagementInternalExports> },
  environmentId: string,
  validated: AuthAccountProvisioningInput
): Promise<AuthAccountProvisioningResult> {
  return runTenantBackupCoveredEffect(env, { tenantId: validated.tenantId }, async () => {
    // An email code's or a passkey's account is a sign-up's made before it is proven (those flows
    // come only from the sign-up starts): marked for the clean-up, for the tenant's lifetime now,
    // with the account in its batch. Implied by the flow, never asked by the caller, so neither
    // the request's key nor its hash changes and no request of the same key goes unmarked; a
    // resumed write of an account already made keeps the mark it was made with.
    const registrationPending = isAccountRegistrationPendingFlow(validated.flow)
      ? await newAccountRegistrationPendingMark(env, validated.tenantId, validated.flow)
      : undefined;
    const operationAdapter = await resolveAuthCorePersistenceAdapterFromEnv(
      env,
      'auth-account-provisioning-operation',
      { tenantId: validated.tenantId }
    );
    const result = await executeDurableInitialAccountDirectoryWrite(
      {
        ...env,
        ACCOUNT_DIRECTORY: internalDirectoryBinding(context, environmentId),
      },
      {
        tenantId: validated.tenantId,
        actorId: `auth:${validated.flow}`,
        idempotencyKey: validated.idempotencyKey,
        requestHash: await hashAccountCreationRequest({
          schemaVersion: validated.schemaVersion,
          tenantId: validated.tenantId,
          flow: validated.flow,
          email: validated.email,
          ...(validated.externalSubject !== undefined
            ? { externalSubject: validated.externalSubject }
            : {}),
          ...(validated.guestResumeCredential !== undefined
            ? { guestResumeCredential: validated.guestResumeCredential }
            : {}),
          runtimeUser: validated.runtimeUser,
        }),
        candidateOperationId: validated.operationId,
        candidateUserId: validated.candidateUserId,
        email: validated.email,
        externalSubject: validated.externalSubject,
        residencyPolicyId: env.DEFAULT_RESIDENCY_PROFILE_ID ?? 'builtin:residency:default',
        residencyPartition: 'default',
        // The key is fixed by the request: the same sign-up after its account was deleted makes a
        // new one. A guest's is refused instead: its key is the browser's resume credential, whose
        // device row the deletion leaves (a new account could not take it over).
        onDeletedAccount: validated.flow === 'guest' ? 'refuse' : 'renew',
      },
      {
        operationRepository: new AccountCreationOperationRepository(operationAdapter),
        writeAuthoritative: async (writeContext) => {
          await writeCanonicalAccountAuthoritative({
            publication: writeContext.publication,
            tenantCoreUsers: writeContext.tenantCoreUsers,
            tenantPii: writeContext.tenantPii,
            runtimeUser: registrationPending
              ? { ...validated.runtimeUser, registrationPending }
              : validated.runtimeUser,
          });
          const userId = writeContext.publication.accountId.slice('account:'.length);
          if (validated.flow === 'guest' && validated.guestResumeCredential) {
            await writeGuestResumeCredentialAuthority({
              tenantCoreUsers: writeContext.tenantCoreUsers,
              tenantId: validated.tenantId,
              userId,
              credential: validated.guestResumeCredential,
            });
          }
          if (validated.flow === 'external_idp' && validated.externalIdentity) {
            await writeExternalIdentityAuthority({
              tenantPii: writeContext.tenantPii,
              tenantId: validated.tenantId,
              userId,
              identity: validated.externalIdentity,
            });
          }
        },
      }
    );
    return {
      status: result.delivery.status,
      operationId: result.operation.operationId,
      accountId: result.publication.accountId,
      userId: result.operation.userId,
    };
  });
}

export class AuthAccountProvisioningEntrypoint extends WorkerEntrypoint<
  Env,
  | AuthAccountProvisioningRpcProps
  | ExternalIdpAccountProvisioningRpcProps
  | SamlAccountProvisioningRpcProps
> {
  async listExternalIdpPiiSourceShards(input: unknown): Promise<ExternalIdpPiiSourceShard[]> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#listExternalIdpPiiSourceShards(input, env)
    );
  }

  async #listExternalIdpPiiSourceShards(
    input: unknown,
    env: Env
  ): Promise<ExternalIdpPiiSourceShard[]> {
    try {
      authorizedExternalIdp(this.ctx.props, env);
      const validated = validateExternalIdpPiiSourceShardListInput(input);
      if (!env.CONTROL) throw new Error('external_idp_pii_source_list_control_unavailable');
      return validateExternalIdpPiiSourceShards(
        await env.CONTROL.listAccountRouteSourceShards({
          dataRole: 'tenant_pii',
          afterShardId: validated.afterShardId,
          limit: validated.limit,
        })
      );
    } catch (error) {
      if (
        error instanceof Error &&
        /^(external_idp_(account_provisioning_rpc_caller_unauthorized|pii_source_list_(input_invalid|response_invalid|control_unavailable)))$/u.test(
          error.message
        )
      ) {
        throw new Error(error.message);
      }
      throw new Error('external_idp_pii_source_list_internal_error');
    }
  }

  async getExternalIdpRouteRemovalStatus(input: unknown): Promise<ExternalIdpRouteRemovalResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#getExternalIdpRouteRemovalStatus(input, env)
    );
  }

  async #getExternalIdpRouteRemovalStatus(
    input: unknown,
    env: Env
  ): Promise<ExternalIdpRouteRemovalResult> {
    try {
      authorizedExternalIdp(this.ctx.props, env);
      const validated = validateExternalIdpRouteRemovalStatusInput(input);
      const context = await resolveAccountDataContext(env, {
        tenantId: validated.tenantId,
        accountId: validated.accountId,
        ...(validated.restrictedAccountAllowed ? { acceptLifecycle: 'restricted' as const } : {}),
      });
      if (context.accountId !== validated.accountId || context.legacyUserId !== validated.userId) {
        throw new Error('external_idp_route_removal_status_account_mismatch');
      }
      const tenantPii = ensureDatabaseAdapter(
        context.piiDb,
        'external-idp-route-removal-status-pii'
      );
      const operation = await tenantPii.queryOne<{
        account_id: string;
        user_id: string;
        state: string;
      }>(
        `SELECT account_id, user_id, state FROM pii_identity_operations
          WHERE operation_id = ? AND operation_kind = 'external_unlink'`,
        [validated.operationId],
        { consistencyClass: 'primary_required' }
      );
      if (!operation) throw new Error('external_idp_route_removal_status_not_found');
      if (
        operation.account_id !== validated.accountId ||
        operation.user_id !== validated.userId ||
        !['pending', 'directory_pending', 'completed', 'blocked'].includes(operation.state)
      ) {
        throw new Error('external_idp_route_removal_status_conflict');
      }
      if (operation.state === 'blocked') {
        throw new Error('external_idp_route_removal_status_blocked');
      }
      return {
        status: operation.state === 'completed' ? 201 : 202,
        operationId: validated.operationId,
        accountId: validated.accountId,
      };
    } catch (error) {
      if (
        error instanceof Error &&
        /^(external_idp_(account_provisioning_rpc_caller_unauthorized|route_removal_status_(input_invalid|account_mismatch|not_found|conflict|blocked)))$/u.test(
          error.message
        )
      ) {
        throw new Error(error.message);
      }
      throw new Error('external_idp_route_removal_status_internal_error');
    }
  }

  async removeExternalIdpRoute(input: unknown): Promise<ExternalIdpRouteRemovalResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#removeExternalIdpRoute(input, env)
    );
  }

  async #removeExternalIdpRoute(input: unknown, env: Env): Promise<ExternalIdpRouteRemovalResult> {
    try {
      authorizedExternalIdp(this.ctx.props, env);
      const validated = validateExternalIdpRouteRemovalInput(input);
      return await runTenantBackupCoveredEffect(env, { tenantId: validated.tenantId }, async () => {
        const context = await resolveAccountDataContext(env, {
          tenantId: validated.tenantId,
          accountId: validated.accountId,
          ...(validated.restrictedAccountAllowed ? { acceptLifecycle: 'restricted' as const } : {}),
        });
        if (
          context.accountId !== validated.accountId ||
          context.legacyUserId !== validated.userId
        ) {
          throw new Error('external_idp_route_removal_account_mismatch');
        }
        const tenantPii = ensureDatabaseAdapter(context.piiDb, 'external-idp-route-removal-pii');
        const [issuerDigest, subjectDigest] = await Promise.all([
          sha256Hex(validated.providerId),
          sha256Hex(validated.providerUserId),
        ]);
        const routeProjectionJson = JSON.stringify(context.membership.routeProjection);
        const existing = await tenantPii.queryOne<{
          operation_id: string;
          account_id: string;
          user_id: string;
          issuer_sha256: string;
          subject_sha256: string;
          route_projection_json: string;
          state: string;
        }>(
          `SELECT operation_id, account_id, user_id, issuer_sha256, subject_sha256,
                projections_json AS route_projection_json, state
           FROM pii_identity_operations
          WHERE operation_id = ? AND operation_kind = 'external_unlink'`,
          [validated.operationId],
          { consistencyClass: 'primary_required' }
        );
        if (
          existing &&
          (existing.account_id !== validated.accountId ||
            existing.user_id !== validated.userId ||
            existing.issuer_sha256 !== issuerDigest ||
            existing.subject_sha256 !== subjectDigest ||
            existing.route_projection_json !== routeProjectionJson ||
            !['pending', 'directory_pending', 'completed'].includes(existing.state))
        ) {
          throw new Error('external_idp_route_removal_operation_conflict');
        }
        if (!existing) {
          const authority = await tenantPii.queryOne<{
            id: string;
            user_id: string;
            provider_id: string;
            provider_user_id: string;
            provisioning_state: string;
          }>(
            `SELECT id, user_id, provider_id, provider_user_id, provisioning_state
             FROM linked_identities
            WHERE id = ? AND tenant_id = ? AND user_id = ?`,
            [validated.linkedIdentityId, validated.tenantId, validated.userId],
            { consistencyClass: 'primary_required' }
          );
          if (
            !authority ||
            authority.id !== validated.linkedIdentityId ||
            authority.user_id !== validated.userId ||
            authority.provider_id !== validated.providerId ||
            authority.provider_user_id !== validated.providerUserId ||
            authority.provisioning_state !== 'active'
          ) {
            throw new Error('external_idp_route_removal_authority_not_found');
          }
          // The caller's removal lease must still be its own right before the removal writes.
          if (validated.removalLeaseOwner) {
            await assertLoginMethodRemovalLeaseHeld(
              env,
              validated.tenantId,
              validated.userId,
              validated.removalLeaseOwner
            );
          }
          const now = Math.floor(Date.now() / 1000);
          const results = await tenantPii.batch([
            // K1: the unlink operation is created only while the account's PII anchor is
            // active; once the account is frozen for deletion the batch rolls back.
            ensureActiveAccountPiiAnchorStatement({
              tenantId: validated.tenantId,
              userId: validated.userId,
            }),
            {
              sql: `INSERT INTO pii_identity_operations (
               operation_id, tenant_id, operation_kind, account_id, user_id, state,
               issuer_sha256, subject_sha256, raw_payload_json, projections_json,
               attempt_count, fencing_token, created_at, updated_at
             ) VALUES (
               ?, ?, 'external_unlink', ?, ?, 'pending', ?, ?, ?, ?, 0,
               COALESCE((
                 SELECT MAX(fencing_token) FROM pii_identity_operations
                  WHERE tenant_id = ? AND account_id = ? AND operation_kind = 'external_unlink'
               ), 0) + 1,
               ?, ?
             )`,
              params: [
                validated.operationId,
                validated.tenantId,
                validated.accountId,
                validated.userId,
                issuerDigest,
                subjectDigest,
                JSON.stringify({
                  issuer: validated.providerId,
                  subject: validated.providerUserId,
                }),
                routeProjectionJson,
                validated.tenantId,
                validated.accountId,
                now,
                now,
              ],
            },
            {
              sql: `DELETE FROM linked_identities
                   WHERE id = ? AND tenant_id = ? AND user_id = ?
                     AND provider_id = ? AND provider_user_id = ?
                     AND provisioning_state = 'active'`,
              params: [
                validated.linkedIdentityId,
                validated.tenantId,
                validated.userId,
                validated.providerId,
                validated.providerUserId,
              ],
            },
          ]);
          if (results[1]?.rowsAffected !== 1 || results[2]?.rowsAffected !== 1) {
            throw new Error('external_idp_route_removal_write_conflict');
          }
        }
        const reflected = await tenantPii.queryOne<{
          state: string;
          account_id: string;
          user_id: string;
        }>(
          `SELECT state, account_id, user_id FROM pii_identity_operations
          WHERE operation_id = ? AND operation_kind = 'external_unlink'`,
          [validated.operationId],
          { consistencyClass: 'primary_required' }
        );
        const remaining = await tenantPii.queryOne<{ id: string }>(
          'SELECT id FROM linked_identities WHERE id = ? AND tenant_id = ? AND user_id = ?',
          [validated.linkedIdentityId, validated.tenantId, validated.userId],
          { consistencyClass: 'primary_required' }
        );
        if (
          !reflected ||
          reflected.account_id !== validated.accountId ||
          reflected.user_id !== validated.userId ||
          !['pending', 'directory_pending', 'completed'].includes(reflected.state) ||
          remaining
        ) {
          throw new Error('external_idp_route_removal_reflection_conflict');
        }
        return {
          status: reflected.state === 'completed' ? 201 : 202,
          operationId: validated.operationId,
          accountId: validated.accountId,
        };
      });
    } catch (error) {
      rethrowBackupMutationUnavailable(error);
      if (
        error instanceof Error &&
        /^(login_method_removal_in_progress|external_idp_(account_provisioning_rpc_caller_unauthorized|route_removal_(input_invalid|account_mismatch|operation_conflict|authority_not_found|write_conflict|reflection_conflict)))$/u.test(
          error.message
        )
      ) {
        throw new Error(error.message);
      }
      throw new Error('external_idp_route_removal_internal_error');
    }
  }

  async publishExternalIdpRoute(input: unknown): Promise<ExternalIdpRoutePublicationResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#publishExternalIdpRoute(input, env)
    );
  }

  async #publishExternalIdpRoute(
    input: unknown,
    env: Env
  ): Promise<ExternalIdpRoutePublicationResult> {
    try {
      const environmentId = authorizedExternalIdp(this.ctx.props, env);
      const validated = validateExternalIdpRouteInput(input);
      const context = await resolveAccountDataContext(env, {
        tenantId: validated.tenantId,
        accountId: validated.accountId,
      });
      if (context.accountId !== validated.accountId || context.legacyUserId !== validated.userId) {
        throw new Error('external_idp_route_account_mismatch');
      }
      const tenantCoreUsers = ensureDatabaseAdapter(
        context.coreDb,
        'external-idp-route-tenant-core-users'
      );
      const tenantPii = ensureDatabaseAdapter(context.piiDb, 'external-idp-route-tenant-pii');
      const identity = await tenantPii.queryOne<{
        id: string;
        user_id: string;
        provider_id: string;
        provider_user_id: string;
        provisioning_state: string;
      }>(
        `SELECT id, user_id, provider_id, provider_user_id, provisioning_state
           FROM linked_identities
          WHERE id = ? AND tenant_id = ? AND user_id = ?`,
        [validated.linkedIdentityId, validated.tenantId, validated.userId],
        { consistencyClass: 'primary_required' }
      );
      if (
        !identity ||
        identity.id !== validated.linkedIdentityId ||
        identity.user_id !== validated.userId ||
        identity.provider_id !== validated.providerId ||
        identity.provider_user_id !== validated.providerUserId ||
        identity.provisioning_state !== 'active'
      ) {
        throw new Error('external_idp_route_authority_not_found');
      }
      await assertNoOpenExternalIdentifierUnlink(tenantPii, {
        tenantId: validated.tenantId,
        accountId: validated.accountId,
        issuer: validated.providerId,
        subject: validated.providerUserId,
      });
      const result = await publishAccountExternalSubjectAddition(
        env,
        {
          operationId: validated.operationId,
          idempotencyKey: validated.idempotencyKey,
          tenantId: validated.tenantId,
          accountId: validated.accountId,
          externalSubject: {
            issuer: validated.providerId,
            subject: validated.providerUserId,
          },
          routeProjection: context.membership.routeProjection,
        },
        {
          tenantCoreUsers,
          lookupForBucket: lookupWriteRouteOnFirstUse(env),
          directory: internalDirectoryBinding(this.ctx, environmentId),
        }
      );
      return {
        status: result.status,
        operationId: result.operationId,
        accountId: result.accountId,
      };
    } catch (error) {
      rethrowBackupMutationUnavailable(error);
      if (
        error instanceof Error &&
        /^(external_idp_(account_provisioning_rpc_caller_unauthorized|route_(input_invalid|account_mismatch|authority_not_found))|account_identifier_addition_[a-z0-9_]+|directory_[a-z0-9_]+)$/u.test(
          error.message
        )
      ) {
        throw new Error(error.message);
      }
      throw new Error('external_idp_route_internal_error');
    }
  }

  async publishAuthPasskeyRoute(input: unknown): Promise<AuthPasskeyRoutePublicationResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#publishAuthPasskeyRoute(input, env)
    );
  }

  async #publishAuthPasskeyRoute(
    input: unknown,
    env: Env
  ): Promise<AuthPasskeyRoutePublicationResult> {
    try {
      const environmentId = authorized(this.ctx.props, env);
      const validated = validatePasskeyRouteInput(input);
      const context = await resolveAccountDataContext(env, {
        tenantId: validated.tenantId,
        accountId: validated.accountId,
      });
      if (context.accountId !== validated.accountId || context.legacyUserId !== validated.userId) {
        throw new Error('auth_passkey_route_account_mismatch');
      }
      const tenantCoreUsers = ensureDatabaseAdapter(
        context.coreDb,
        'auth-passkey-route-tenant-core-users'
      );
      const result = await publishPasskeyRoute(
        env,
        {
          operationId: validated.operationId,
          idempotencyKey: validated.idempotencyKey,
          tenantId: validated.tenantId,
          accountId: validated.accountId,
          userId: validated.userId,
          passkeyId: validated.passkeyId,
          credentialId: validated.credentialId,
          rpId: validated.rpId,
          routeProjection: context.membership.routeProjection,
        },
        {
          tenantCoreUsers,
          lookupForBucket: lookupWriteRouteOnFirstUse(env),
          directory: internalDirectoryBinding(this.ctx, environmentId),
        }
      );
      return {
        status: result.status,
        operationId: result.operationId,
        accountId: result.accountId,
      };
    } catch (error) {
      rethrowBackupMutationUnavailable(error);
      if (
        error instanceof Error &&
        /^(auth_account_provisioning_rpc_caller_unauthorized|auth_passkey_route_(input_invalid|account_mismatch|authority_not_found)|passkey_route_[a-z0-9_]+|account_identifier_addition_[a-z0-9_]+|directory_[a-z0-9_]+)$/u.test(
          error.message
        )
      ) {
        throw new Error(error.message);
      }
      throw new Error('auth_passkey_route_internal_error');
    }
  }

  /**
   * The route row a passkey registration writes `prepared` together with the passkey (the same
   * input as publishAuthPasskeyRoute, whose later call then takes the row as its own). Reads only:
   * the account's route and the Lookup keys.
   */
  async prepareAuthPasskeyRoute(input: unknown): Promise<PasskeyRouteOutboxInput> {
    try {
      authorized(this.ctx.props, this.env);
      const validated = validatePasskeyRouteInput(input);
      if (validated.operationId !== `passkey-route-${validated.passkeyId}`) {
        throw new Error('auth_passkey_route_input_invalid');
      }
      const context = await resolveAccountDataContext(this.env, {
        tenantId: validated.tenantId,
        accountId: validated.accountId,
      });
      if (context.accountId !== validated.accountId || context.legacyUserId !== validated.userId) {
        throw new Error('auth_passkey_route_account_mismatch');
      }
      return await buildPasskeyRouteOutboxInput(
        this.env,
        {
          tenantId: validated.tenantId,
          accountId: validated.accountId,
          userId: validated.userId,
          passkeyId: validated.passkeyId,
          credentialId: validated.credentialId,
          rpId: validated.rpId,
          idempotencyKey: validated.idempotencyKey,
          routeProjection: context.membership.routeProjection,
          accountRouteGeneration: context.accountRouteGeneration,
          now: Date.now(),
        },
        ensureDatabaseAdapter(context.coreDb, 'auth-passkey-route-prepare-tenant-core-users')
      );
    } catch (error) {
      if (
        error instanceof Error &&
        /^(auth_account_provisioning_rpc_caller_unauthorized|auth_passkey_route_(input_invalid|account_mismatch)|passkey_route_[a-z0-9_]+|account_identifier_addition_[a-z0-9_]+|account_data_[a-z0-9_]+|lookup_[a-z0-9_]+)$/u.test(
          error.message
        )
      ) {
        throw new Error(error.message);
      }
      throw new Error('auth_passkey_route_internal_error');
    }
  }

  async publishAuthDirectoryRoute(input: unknown): Promise<AuthDirectoryRoutePublicationResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#publishAuthDirectoryRoute(input, env)
    );
  }

  async #publishAuthDirectoryRoute(
    input: unknown,
    env: Env
  ): Promise<AuthDirectoryRoutePublicationResult> {
    try {
      const environmentId = authorized(this.ctx.props, env);
      const validated = validateDirectoryRouteInput(input);
      const context = await resolveAccountDataContext(env, {
        tenantId: validated.tenantId,
        accountId: validated.accountId,
      });
      if (context.accountId !== validated.accountId || context.legacyUserId !== validated.userId) {
        throw new Error('auth_directory_route_account_mismatch');
      }
      const tenantCoreUsers = ensureDatabaseAdapter(
        context.coreDb,
        'auth-directory-route-tenant-core-users'
      );
      const authority = await tenantCoreUsers.queryOne<{ user_id: string }>(
        `SELECT user_id FROM directory_identity_links
          WHERE tenant_id = ? AND connector_id = ? AND directory_subject = ?`,
        [validated.tenantId, validated.connectorId, validated.directorySubject],
        { consistencyClass: 'primary_required' }
      );
      if (authority?.user_id !== validated.userId) {
        throw new Error('auth_directory_route_authority_not_found');
      }
      const result = await publishAccountExternalSubjectAddition(
        env,
        {
          operationId: validated.operationId,
          idempotencyKey: validated.idempotencyKey,
          tenantId: validated.tenantId,
          accountId: validated.accountId,
          externalSubject: directoryIdentityLookupSubject({
            connectorId: validated.connectorId,
            directorySubject: validated.directorySubject,
          }),
          routeProjection: context.membership.routeProjection,
        },
        {
          tenantCoreUsers,
          lookupForBucket: lookupWriteRouteOnFirstUse(env),
          directory: internalDirectoryBinding(this.ctx, environmentId),
        }
      );
      return {
        status: result.status,
        operationId: result.operationId,
        accountId: result.accountId,
      };
    } catch (error) {
      rethrowBackupMutationUnavailable(error);
      if (
        error instanceof Error &&
        /^(auth_account_provisioning_rpc_caller_unauthorized|auth_directory_route_(input_invalid|account_mismatch|authority_not_found)|directory_route_[a-z0-9_]+|account_identifier_addition_[a-z0-9_]+|directory_[a-z0-9_]+)$/u.test(
          error.message
        )
      ) {
        throw new Error(error.message);
      }
      throw new Error('auth_directory_route_internal_error');
    }
  }

  async publishAuthDidRoute(input: unknown): Promise<AuthDidRoutePublicationResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#publishAuthDidRoute(input, env)
    );
  }

  async #publishAuthDidRoute(input: unknown, env: Env): Promise<AuthDidRoutePublicationResult> {
    try {
      const environmentId = authorized(this.ctx.props, env, { authOnly: true });
      const validated = validateDidRouteInput(input);
      const context = await resolveAccountDataContext(env, {
        tenantId: validated.tenantId,
        accountId: validated.accountId,
      });
      if (context.accountId !== validated.accountId || context.legacyUserId !== validated.userId) {
        throw new Error('auth_did_route_account_mismatch');
      }
      const tenantCoreUsers = ensureDatabaseAdapter(context.coreDb, 'auth-did-route-tenant-core');
      const tenantPii = ensureDatabaseAdapter(context.piiDb, 'auth-did-route-tenant-pii');
      // The link row on the account's own PII database is the authority for the route.
      const identity = await tenantPii.queryOne<{
        id: string;
        user_id: string;
        provider_id: string;
        provider_user_id: string;
        provisioning_state: string;
      }>(
        `SELECT id, user_id, provider_id, provider_user_id, provisioning_state
           FROM linked_identities
          WHERE id = ? AND tenant_id = ? AND user_id = ?`,
        [validated.linkedIdentityId, validated.tenantId, validated.userId],
        { consistencyClass: 'primary_required' }
      );
      if (
        !identity ||
        identity.id !== validated.linkedIdentityId ||
        identity.user_id !== validated.userId ||
        identity.provider_id !== 'did' ||
        identity.provider_user_id !== validated.did ||
        identity.provisioning_state !== 'active'
      ) {
        throw new Error('auth_did_route_authority_not_found');
      }
      await assertNoOpenExternalIdentifierUnlink(tenantPii, {
        tenantId: validated.tenantId,
        accountId: validated.accountId,
        issuer: didLookupSubject(validated.did).issuer,
        subject: validated.did,
      });
      const result = await publishAccountExternalSubjectAddition(
        env,
        {
          operationId: validated.operationId,
          idempotencyKey: validated.idempotencyKey,
          tenantId: validated.tenantId,
          accountId: validated.accountId,
          externalSubject: didLookupSubject(validated.did),
          routeProjection: context.membership.routeProjection,
        },
        {
          tenantCoreUsers,
          lookupForBucket: lookupWriteRouteOnFirstUse(env),
          directory: internalDirectoryBinding(this.ctx, environmentId),
        }
      );
      return {
        status: result.status,
        operationId: result.operationId,
        accountId: result.accountId,
      };
    } catch (error) {
      rethrowBackupMutationUnavailable(error);
      if (
        error instanceof Error &&
        /^(auth_account_provisioning_rpc_caller_unauthorized|auth_did_route_(input_invalid|account_mismatch|authority_not_found)|account_identifier_addition_[a-z0-9_]+|directory_[a-z0-9_]+)$/u.test(
          error.message
        )
      ) {
        throw new Error(error.message);
      }
      throw new Error('auth_did_route_internal_error');
    }
  }

  async getAuthAccountProvisioningStatus(
    input: unknown
  ): Promise<AuthAccountProvisioningStatusResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#getAuthAccountProvisioningStatus(input, env)
    );
  }

  async #getAuthAccountProvisioningStatus(
    input: unknown,
    env: Env
  ): Promise<AuthAccountProvisioningStatusResult> {
    try {
      authorized(this.ctx.props, env);
      const validated = validateStatusInput(input);
      const operationAdapter = await resolveAuthCorePersistenceAdapterFromEnv(
        env,
        'auth-account-provisioning-status',
        { tenantId: validated.tenantId }
      );
      const operation = await new AccountCreationOperationRepository(operationAdapter).findForActor(
        {
          tenantId: validated.tenantId,
          actorId: `auth:${validated.flow}`,
          operationId: validated.operationId,
        }
      );
      if (!operation) throw new Error('auth_account_provisioning_status_not_found');
      return {
        status:
          operation.status === 'succeeded'
            ? 'ready'
            : operation.status === 'blocked' || operation.status === 'canceled'
              ? 'failed'
              : 'pending',
        operationId: operation.operationId,
        accountId: operation.accountId,
        userId: operation.userId,
      };
    } catch (error) {
      if (
        error instanceof Error &&
        /^(auth_account_provisioning_(rpc_caller_unauthorized|status_input_invalid|status_not_found))$/u.test(
          error.message
        )
      ) {
        throw new Error(error.message);
      }
      throw new Error('auth_account_provisioning_internal_error');
    }
  }

  async provisionAuthAccount(input: unknown): Promise<AuthAccountProvisioningResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#provisionAuthAccount(input, env)
    );
  }

  async #provisionAuthAccount(input: unknown, env: Env): Promise<AuthAccountProvisioningResult> {
    try {
      const environmentId = authorized(this.ctx.props, env);
      const validated = validateInput(input);
      if (validated.externalIdentity !== undefined && validated.externalIdentity !== null) {
        throw new Error('auth_account_provisioning_input_invalid');
      }
      return await provisionValidatedAccount(env, this.ctx, environmentId, validated);
    } catch (error) {
      logProvisioningFailure(error);
      rethrowBackupMutationUnavailable(error);
      if (
        error instanceof Error &&
        /^(auth_account_provisioning_(rpc_caller_unauthorized|input_invalid|input_too_large|runtime_user_invalid|directory_unavailable)|account_creation_operation_(blocked|canceled)|account_creation_(previous_account_deleting|generations_exhausted))$/u.test(
          error.message
        )
      ) {
        throw new Error(error.message);
      }
      throw new Error('auth_account_provisioning_internal_error');
    }
  }

  async provisionExternalIdpAccount(input: unknown): Promise<AuthAccountProvisioningResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#provisionExternalIdpAccount(input, env)
    );
  }

  async #provisionExternalIdpAccount(
    input: unknown,
    env: Env
  ): Promise<AuthAccountProvisioningResult> {
    try {
      const environmentId = authorizedExternalIdp(this.ctx.props, env);
      const validated = validateInput(input);
      if (validated.flow !== 'external_idp' || !validated.externalIdentity) {
        throw new Error('external_idp_account_provisioning_input_invalid');
      }
      return await provisionValidatedAccount(env, this.ctx, environmentId, validated);
    } catch (error) {
      // Keep external-IdP JIT failures diagnosable without exposing request payloads or secrets.
      // The public RPC error remains intentionally generic below.
      logProvisioningFailure(error);
      rethrowBackupMutationUnavailable(error);
      if (
        error instanceof Error &&
        /^(external_idp_account_provisioning_(rpc_caller_unauthorized|input_invalid)|auth_account_provisioning_(input_invalid|input_too_large|runtime_user_invalid|directory_unavailable)|account_creation_operation_(blocked|canceled)|account_creation_(previous_account_deleting|generations_exhausted)|external_idp_identity_authority_conflict)$/u.test(
          error.message
        )
      ) {
        throw new Error(error.message);
      }
      throw new Error('external_idp_account_provisioning_internal_error');
    }
  }

  async getExternalIdpAccountProvisioningStatus(
    input: unknown
  ): Promise<AuthAccountProvisioningStatusResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#getExternalIdpAccountProvisioningStatus(input, env)
    );
  }

  async #getExternalIdpAccountProvisioningStatus(
    input: unknown,
    env: Env
  ): Promise<AuthAccountProvisioningStatusResult> {
    try {
      authorizedExternalIdp(this.ctx.props, env);
      const validated = validateStatusInput(input);
      if (validated.flow !== 'external_idp') {
        throw new Error('external_idp_account_provisioning_status_input_invalid');
      }
      const operationAdapter = await resolveAuthCorePersistenceAdapterFromEnv(
        env,
        'external-idp-account-provisioning-status',
        { tenantId: validated.tenantId }
      );
      const operation = await new AccountCreationOperationRepository(operationAdapter).findForActor(
        {
          tenantId: validated.tenantId,
          actorId: 'auth:external_idp',
          operationId: validated.operationId,
        }
      );
      if (!operation) throw new Error('external_idp_account_provisioning_status_not_found');
      return {
        status:
          operation.status === 'succeeded'
            ? 'ready'
            : operation.status === 'blocked' || operation.status === 'canceled'
              ? 'failed'
              : 'pending',
        operationId: operation.operationId,
        accountId: operation.accountId,
        userId: operation.userId,
      };
    } catch (error) {
      if (
        error instanceof Error &&
        /^(external_idp_account_provisioning_(rpc_caller_unauthorized|status_input_invalid|status_not_found))$/u.test(
          error.message
        )
      ) {
        throw new Error(error.message);
      }
      throw new Error('external_idp_account_provisioning_internal_error');
    }
  }
}
