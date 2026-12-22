import {
  CanonicalAccountRemovedError,
  GuestLifecycleRepository,
  accountDirectoryOutboxId,
  accountDirectoryRemovalOutboxId,
  createLogger,
  didLookupSubject,
  directoryIdentityLookupSubject,
  encodeCanonicalSensitiveValueRef,
  ensureDatabaseAdapter,
  executeWithActiveAccountPiiAnchor,
  guestResumeCredentialLookupSubject,
  isAccountRegistrationPendingFlow,
  isCanonicalAccountIdForUser,
  isValidPersistedUserId,
  newAccountRegistrationPendingMark,
  normalizeLookupEmail,
  passkeyCredentialLookupSubject,
  persistAccountEmailMutation,
  resolveAccountDataContext,
  resolveAuthCorePersistenceAdapterFromEnv,
  runTenantBackupCoveredEffect,
  toCanonicalAccountId,
  validateAccountDirectoryPublication,
  validateAccountDirectoryRemovalPublication,
  type AccountDirectoryPublication,
  type AccountDirectoryRemovalPublication,
  type AuthAccountEmailVerificationInput,
  type AuthAccountEmailVerificationResult,
  type AuthAccountProvisioningInput,
  type AuthAccountProvisioningResult,
  type AuthAccountProvisioningStatusInput,
  type AuthAccountProvisioningStatusResult,
  type AuthDidRoutePublicationInput,
  type AuthDidRoutePublicationResult,
  type AuthDirectoryRoutePublicationInput,
  type AuthDirectoryRoutePublicationResult,
  type AuthExternalIdpIdentityProvisioningInput,
  type AuthGuestResumeCredentialProvisioningInput,
  type AuthPasskeyRoutePublicationInput,
  type AuthPasskeyRoutePublicationResult,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import {
  AccountCreationOperationRepository,
  hashAccountCreationRequest,
} from './account-creation-operation';
import { writeCanonicalAccountAuthoritative } from './account-authoritative-write';
import { executeDurableInitialAccountDirectoryWrite } from './account-directory-producer';
import { InitialAccountIdentifierReservationService } from './account-directory-reservation';
import {
  buildAccountEmailAddition,
  publishAccountExternalSubjectAddition,
} from './account-identifier-addition';
import {
  buildPasskeyRouteOutboxInput,
  lookupWriteRouteOnFirstUse,
  publishPasskeyRoute,
  type PasskeyRouteOutboxInput,
} from './passkey-route-publication';

export const SAFE_PROVISIONING_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;
export const SAFE_PROVISIONING_FIELD = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const IDEMPOTENCY_KEY = /^auth-account:[a-f0-9]{64}$/u;
const PASSKEY_ROUTE_IDEMPOTENCY_KEY = /^auth-passkey-route:[a-f0-9]{64}$/u;
const DIRECTORY_ROUTE_IDEMPOTENCY_KEY = /^auth-directory-route:[a-f0-9]{64}$/u;
const DID_ROUTE_IDEMPOTENCY_KEY = /^auth-did-route:[a-f0-9]{64}$/u;
const EMAIL_VERIFY_IDEMPOTENCY_KEY = /^auth-email-verify:[a-f0-9]{64}$/u;
const EMAIL_VERIFY_INPUT_KEYS = new Set([
  'schemaVersion',
  'operationId',
  'idempotencyKey',
  'tenantId',
  'accountId',
  'userId',
  'email',
]);
export const PROVISIONING_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
export const PROVISIONING_FLOWS = new Set([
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

export function rethrowBackupMutationUnavailable(error: unknown): void {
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

export function logProvisioningFailure(error: unknown): void {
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

export function jsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function boundedJson(value: unknown): void {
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

function validateExternalIdentity(
  value: unknown
): value is AuthExternalIdpIdentityProvisioningInput {
  if (
    !jsonObject(value) ||
    Object.keys(value).length !== EXTERNAL_IDENTITY_KEYS.size ||
    Object.keys(value).some((key) => !EXTERNAL_IDENTITY_KEYS.has(key)) ||
    typeof value.id !== 'string' ||
    !SAFE_PROVISIONING_ID.test(value.id) ||
    typeof value.providerId !== 'string' ||
    !SAFE_PROVISIONING_ID.test(value.providerId) ||
    typeof value.providerUserId !== 'string' ||
    value.providerUserId.length < 1 ||
    value.providerUserId.length > 2048 ||
    (value.providerEmail !== null &&
      (typeof value.providerEmail !== 'string' ||
        value.providerEmail.length > 320 ||
        value.providerEmail !== value.providerEmail.trim().toLowerCase() ||
        !PROVISIONING_EMAIL_PATTERN.test(value.providerEmail))) ||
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
    !SAFE_PROVISIONING_ID.test(value.id) ||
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

export function validateProvisioningInput(value: unknown): AuthAccountProvisioningInput {
  boundedJson(value);
  if (
    !jsonObject(value) ||
    Object.keys(value).some((key) => !INPUT_KEYS.has(key)) ||
    REQUIRED_INPUT_KEYS.some((key) => !Object.hasOwn(value, key)) ||
    value.schemaVersion !== 1 ||
    typeof value.operationId !== 'string' ||
    !SAFE_PROVISIONING_ID.test(value.operationId) ||
    typeof value.idempotencyKey !== 'string' ||
    !IDEMPOTENCY_KEY.test(value.idempotencyKey) ||
    typeof value.tenantId !== 'string' ||
    !SAFE_PROVISIONING_ID.test(value.tenantId) ||
    !isValidPersistedUserId(value.candidateUserId) ||
    typeof value.flow !== 'string' ||
    !PROVISIONING_FLOWS.has(value.flow) ||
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
        PROVISIONING_EMAIL_PATTERN.test(value.email) &&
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
        !SAFE_PROVISIONING_FIELD.test(key) ||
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

export function validateProvisioningStatusInput(
  value: unknown
): AuthAccountProvisioningStatusInput {
  boundedJson(value);
  if (
    !jsonObject(value) ||
    Object.keys(value).length !== STATUS_INPUT_KEYS.size ||
    Object.keys(value).some((key) => !STATUS_INPUT_KEYS.has(key)) ||
    value.schemaVersion !== 1 ||
    typeof value.tenantId !== 'string' ||
    !SAFE_PROVISIONING_ID.test(value.tenantId) ||
    typeof value.operationId !== 'string' ||
    !SAFE_PROVISIONING_ID.test(value.operationId) ||
    typeof value.flow !== 'string' ||
    !PROVISIONING_FLOWS.has(value.flow)
  ) {
    throw new Error('auth_account_provisioning_status_input_invalid');
  }
  return value as unknown as AuthAccountProvisioningStatusInput;
}

export function validatePasskeyRouteInput(value: unknown): AuthPasskeyRoutePublicationInput {
  boundedJson(value);
  if (
    !jsonObject(value) ||
    Object.keys(value).length !== PASSKEY_ROUTE_INPUT_KEYS.size ||
    Object.keys(value).some((key) => !PASSKEY_ROUTE_INPUT_KEYS.has(key)) ||
    value.schemaVersion !== 1 ||
    typeof value.operationId !== 'string' ||
    !SAFE_PROVISIONING_ID.test(value.operationId) ||
    typeof value.idempotencyKey !== 'string' ||
    !PASSKEY_ROUTE_IDEMPOTENCY_KEY.test(value.idempotencyKey) ||
    typeof value.tenantId !== 'string' ||
    !SAFE_PROVISIONING_ID.test(value.tenantId) ||
    !isCanonicalAccountIdForUser(value.accountId, value.userId) ||
    typeof value.passkeyId !== 'string' ||
    !SAFE_PROVISIONING_ID.test(value.passkeyId) ||
    typeof value.credentialId !== 'string' ||
    typeof value.rpId !== 'string'
  ) {
    throw new Error('auth_passkey_route_input_invalid');
  }
  passkeyCredentialLookupSubject({ rpId: value.rpId, credentialId: value.credentialId });
  return value as unknown as AuthPasskeyRoutePublicationInput;
}

export function validateDirectoryRouteInput(value: unknown): AuthDirectoryRoutePublicationInput {
  boundedJson(value);
  if (
    !jsonObject(value) ||
    Object.keys(value).length !== DIRECTORY_ROUTE_INPUT_KEYS.size ||
    Object.keys(value).some((key) => !DIRECTORY_ROUTE_INPUT_KEYS.has(key)) ||
    value.schemaVersion !== 1 ||
    typeof value.operationId !== 'string' ||
    !SAFE_PROVISIONING_ID.test(value.operationId) ||
    typeof value.idempotencyKey !== 'string' ||
    !DIRECTORY_ROUTE_IDEMPOTENCY_KEY.test(value.idempotencyKey) ||
    typeof value.tenantId !== 'string' ||
    !SAFE_PROVISIONING_ID.test(value.tenantId) ||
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

export function validateDidRouteInput(value: unknown): AuthDidRoutePublicationInput {
  boundedJson(value);
  if (
    !jsonObject(value) ||
    Object.keys(value).length !== DID_ROUTE_INPUT_KEYS.size ||
    Object.keys(value).some((key) => !DID_ROUTE_INPUT_KEYS.has(key)) ||
    value.schemaVersion !== 1 ||
    typeof value.operationId !== 'string' ||
    !SAFE_PROVISIONING_ID.test(value.operationId) ||
    typeof value.idempotencyKey !== 'string' ||
    !DID_ROUTE_IDEMPOTENCY_KEY.test(value.idempotencyKey) ||
    typeof value.tenantId !== 'string' ||
    !SAFE_PROVISIONING_ID.test(value.tenantId) ||
    !isCanonicalAccountIdForUser(value.accountId, value.userId) ||
    typeof value.linkedIdentityId !== 'string' ||
    !SAFE_PROVISIONING_ID.test(value.linkedIdentityId) ||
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

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function assertNoOpenExternalIdentifierUnlink(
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

export async function writeExternalIdentityAuthority(input: {
  tenantPii: ReturnType<typeof ensureDatabaseAdapter>;
  tenantId: string;
  userId: string;
  identity: AuthExternalIdpIdentityProvisioningInput;
}): Promise<void> {
  const now = Date.now();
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

export async function provisionValidatedAccountWithDirectory(
  env: Env,
  directory: NonNullable<Env['ACCOUNT_DIRECTORY']>,
  validated: AuthAccountProvisioningInput
): Promise<AuthAccountProvisioningResult> {
  return runTenantBackupCoveredEffect(env, { tenantId: validated.tenantId }, async () => {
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
        ACCOUNT_DIRECTORY: directory,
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

export async function runProvisionAuthAccount(
  env: Env,
  resolveDirectory: () => NonNullable<Env['ACCOUNT_DIRECTORY']>,
  input: unknown,
  authorize?: () => void
): Promise<AuthAccountProvisioningResult> {
  try {
    authorize?.();
    const validated = validateProvisioningInput(input);
    if (validated.externalIdentity !== undefined && validated.externalIdentity !== null) {
      throw new Error('auth_account_provisioning_input_invalid');
    }
    return await provisionValidatedAccountWithDirectory(env, resolveDirectory(), validated);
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

export async function runGetAuthAccountProvisioningStatus(
  env: Env,
  input: unknown,
  authorize?: () => void
): Promise<AuthAccountProvisioningStatusResult> {
  try {
    authorize?.();
    const validated = validateProvisioningStatusInput(input);
    const operationAdapter = await resolveAuthCorePersistenceAdapterFromEnv(
      env,
      'auth-account-provisioning-status',
      { tenantId: validated.tenantId }
    );
    const operation = await new AccountCreationOperationRepository(operationAdapter).findForActor({
      tenantId: validated.tenantId,
      actorId: `auth:${validated.flow}`,
      operationId: validated.operationId,
    });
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

export async function runPrepareAuthPasskeyRoute(
  env: Env,
  input: unknown,
  authorize?: () => void
): Promise<PasskeyRouteOutboxInput> {
  try {
    authorize?.();
    const validated = validatePasskeyRouteInput(input);
    if (validated.operationId !== `passkey-route-${validated.passkeyId}`) {
      throw new Error('auth_passkey_route_input_invalid');
    }
    const context = await resolveAccountDataContext(env, {
      tenantId: validated.tenantId,
      accountId: validated.accountId,
    });
    if (context.accountId !== validated.accountId || context.legacyUserId !== validated.userId) {
      throw new Error('auth_passkey_route_account_mismatch');
    }
    return await buildPasskeyRouteOutboxInput(
      env,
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

export async function runPublishAuthPasskeyRoute(
  env: Env,
  resolveDirectory: () => NonNullable<Env['ACCOUNT_DIRECTORY']>,
  input: unknown,
  authorize?: () => void
): Promise<AuthPasskeyRoutePublicationResult> {
  try {
    authorize?.();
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
        directory: resolveDirectory(),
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

export async function runPublishAuthDirectoryRoute(
  env: Env,
  resolveDirectory: () => NonNullable<Env['ACCOUNT_DIRECTORY']>,
  input: unknown,
  authorize?: () => void
): Promise<AuthDirectoryRoutePublicationResult> {
  try {
    authorize?.();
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
        directory: resolveDirectory(),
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

export async function runPublishAuthDidRoute(
  env: Env,
  resolveDirectory: () => NonNullable<Env['ACCOUNT_DIRECTORY']>,
  input: unknown,
  authorize?: () => void
): Promise<AuthDidRoutePublicationResult> {
  try {
    authorize?.();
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
        directory: resolveDirectory(),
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

export function validateAccountEmailVerificationInput(
  value: unknown
): AuthAccountEmailVerificationInput {
  boundedJson(value);
  if (
    !jsonObject(value) ||
    Object.keys(value).length !== EMAIL_VERIFY_INPUT_KEYS.size ||
    Object.keys(value).some((key) => !EMAIL_VERIFY_INPUT_KEYS.has(key)) ||
    value.schemaVersion !== 1 ||
    typeof value.operationId !== 'string' ||
    !SAFE_PROVISIONING_ID.test(value.operationId) ||
    typeof value.idempotencyKey !== 'string' ||
    !EMAIL_VERIFY_IDEMPOTENCY_KEY.test(value.idempotencyKey) ||
    typeof value.tenantId !== 'string' ||
    !SAFE_PROVISIONING_FIELD.test(value.tenantId) ||
    typeof value.accountId !== 'string' ||
    typeof value.userId !== 'string' ||
    !isValidPersistedUserId(value.userId) ||
    !isCanonicalAccountIdForUser(value.accountId, value.userId) ||
    typeof value.email !== 'string' ||
    value.email.length > 254 ||
    value.email !== value.email.trim().toLowerCase() ||
    !PROVISIONING_EMAIL_PATTERN.test(value.email)
  ) {
    throw new Error('auth_email_verification_input_invalid');
  }
  try {
    if (normalizeLookupEmail(value.email) !== value.email) {
      throw new Error('auth_email_verification_input_invalid');
    }
  } catch {
    throw new Error('auth_email_verification_input_invalid');
  }
  return {
    schemaVersion: 1,
    operationId: value.operationId,
    idempotencyKey: value.idempotencyKey,
    tenantId: value.tenantId,
    accountId: value.accountId,
    userId: value.userId,
    email: value.email,
  };
}

async function sha256HexLocal(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const FLOW_EMAIL_VERIFY_LEASE_SECONDS = 60;

async function acquireFlowEmailVerifyLease(
  core: DatabaseAdapter,
  tenantId: string,
  accountId: string,
  nowSec: number
): Promise<string> {
  const leaseToken = crypto.randomUUID();
  const expiresAt = nowSec + FLOW_EMAIL_VERIFY_LEASE_SECONDS;
  const stateKey = `flow_email_verify:${accountId}`;
  await core.execute(
    `INSERT INTO core_coordination_state (
       scope_id, namespace, state_key, status, epoch_or_version, fencing_token,
       correlation_id, expires_at, created_at, updated_at
     ) VALUES (?, 'directory_release_advisory', ?, 'leased', 1, 1, ?, ?, ?, ?)
     ON CONFLICT (scope_id, namespace, state_key) DO UPDATE SET
       status = 'leased',
       epoch_or_version = core_coordination_state.epoch_or_version + 1,
       correlation_id = excluded.correlation_id,
       expires_at = excluded.expires_at,
       updated_at = excluded.updated_at
     WHERE core_coordination_state.status <> 'leased'
        OR core_coordination_state.expires_at IS NULL
        OR core_coordination_state.expires_at <= excluded.updated_at`,
    [tenantId, stateKey, leaseToken, expiresAt, nowSec, nowSec]
  );
  const held = await core.queryOne<{ status: string | null; correlation_id: string | null }>(
    `SELECT status, correlation_id FROM core_coordination_state
      WHERE scope_id = ? AND namespace = 'directory_release_advisory' AND state_key = ?`,
    [tenantId, stateKey],
    { consistencyClass: 'primary_required' }
  );
  if (held?.status !== 'leased' || held.correlation_id !== leaseToken) {
    throw new Error('auth_email_verification_lease_busy');
  }
  return leaseToken;
}

async function releaseFlowEmailVerifyLease(
  core: DatabaseAdapter,
  tenantId: string,
  accountId: string,
  leaseToken: string,
  nowSec: number
): Promise<void> {
  const stateKey = `flow_email_verify:${accountId}`;
  await core
    .execute(
      `UPDATE core_coordination_state
          SET status = 'idle',
              expires_at = ?,
              updated_at = ?
        WHERE scope_id = ? AND namespace = 'directory_release_advisory' AND state_key = ?
          AND correlation_id = ?`,
      [nowSec, nowSec, tenantId, stateKey, leaseToken]
    )
    .catch(() => undefined);
}

interface OutboxRoutingRow {
  id: string;
  operation_id: string;
  event_type: string;
  payload_json: string;
  status: string;
}

async function analyzeAccountEmailOutboxHistory(
  tenantCoreUsers: DatabaseAdapter,
  input: {
    tenantId: string;
    accountId: string;
    targetDigests: ReadonlySet<string>;
  }
): Promise<{
  activeIndexesByDigest: Map<string, AccountDirectoryRemovalPublication['indexes'][number]>;
  pendingTargetAdditions: AccountDirectoryPublication[];
  pendingRemovalsForTarget: AccountDirectoryRemovalPublication[];
  staleEmailIndexesByDigest: Map<string, AccountDirectoryRemovalPublication['indexes'][number]>;
}> {
  const rows = await tenantCoreUsers.query<OutboxRoutingRow>(
    `SELECT id, operation_id, event_type, payload_json, status
       FROM core_event_outbox
      WHERE tenant_id = ? AND outbox_kind = 'account_routing' AND subject_id = ?
      ORDER BY created_at ASC, id ASC`,
    [input.tenantId, input.accountId],
    { consistencyClass: 'primary_required' }
  );
  const activeIndexesByDigest = new Map<
    string,
    AccountDirectoryRemovalPublication['indexes'][number]
  >();
  const pendingAdditionByDigest = new Map<string, AccountDirectoryPublication>();
  const pendingRemovalsForTarget: AccountDirectoryRemovalPublication[] = [];

  for (const row of rows) {
    if (!['pending', 'leased', 'retry', 'succeeded'].includes(row.status)) {
      continue;
    }
    if (row.event_type === 'identifier_removed') {
      try {
        const parsed = await validateAccountDirectoryRemovalPublication(
          JSON.parse(row.payload_json) as AccountDirectoryRemovalPublication
        );
        let touchesTarget = false;
        for (const idx of parsed.indexes) {
          if (idx.indexKind === 'email_exact') {
            activeIndexesByDigest.delete(idx.digest);
            pendingAdditionByDigest.delete(idx.digest);
            if (input.targetDigests.has(idx.digest)) {
              touchesTarget = true;
            }
          }
        }
        if (touchesTarget && row.status !== 'succeeded') {
          pendingRemovalsForTarget.push(parsed);
        }
      } catch {
        // Ignore unreadable legacy payload.
      }
      continue;
    }
    if (row.event_type === 'account_created' || row.event_type === 'identifier_added') {
      try {
        const parsed = await validateAccountDirectoryPublication(
          JSON.parse(row.payload_json) as AccountDirectoryPublication
        );
        const emailIndexes = parsed.indexes.filter((idx) => idx.indexKind === 'email_exact');
        for (const idx of emailIndexes) {
          activeIndexesByDigest.set(idx.digest, idx);
          if (row.status !== 'succeeded') {
            pendingAdditionByDigest.set(idx.digest, parsed);
          } else {
            pendingAdditionByDigest.delete(idx.digest);
          }
        }
      } catch {
        // Ignore malformed historical payload.
      }
    }
  }

  const pendingAdditionsSeen = new Set<string>();
  const pendingTargetAdditions: AccountDirectoryPublication[] = [];
  for (const digest of input.targetDigests) {
    const pub = pendingAdditionByDigest.get(digest);
    if (pub && !pendingAdditionsSeen.has(pub.operationId)) {
      pendingAdditionsSeen.add(pub.operationId);
      pendingTargetAdditions.push(pub);
    }
  }

  const staleEmailIndexesByDigest = new Map<
    string,
    AccountDirectoryRemovalPublication['indexes'][number]
  >();
  for (const [digest, idx] of activeIndexesByDigest) {
    if (!input.targetDigests.has(digest)) {
      staleEmailIndexesByDigest.set(digest, idx);
    }
  }

  return {
    activeIndexesByDigest,
    pendingTargetAdditions,
    pendingRemovalsForTarget,
    staleEmailIndexesByDigest,
  };
}

export async function runVerifyAuthAccountEmail(
  env: Env,
  resolveDirectory: () => NonNullable<Env['ACCOUNT_DIRECTORY']>,
  input: unknown,
  authorize?: () => void
): Promise<AuthAccountEmailVerificationResult> {
  try {
    authorize?.();
    const validated = validateAccountEmailVerificationInput(input);
    const context = await resolveAccountDataContext(env, {
      tenantId: validated.tenantId,
      accountId: validated.accountId,
    });
    if (context.accountId !== validated.accountId || context.legacyUserId !== validated.userId) {
      throw new Error('auth_email_verification_account_mismatch');
    }
    const tenantCoreUsers = ensureDatabaseAdapter(
      context.coreDb,
      'auth-email-verification-tenant-core'
    );
    const tenantPii = ensureDatabaseAdapter(context.piiDb, 'auth-email-verification-tenant-pii');
    const nowInitSec = Math.floor(Date.now() / 1000);
    const leaseToken = await acquireFlowEmailVerifyLease(
      tenantCoreUsers,
      validated.tenantId,
      validated.accountId,
      nowInitSec
    );

    try {
      const account = await tenantCoreUsers.queryOne<{
        id: string;
        primary_subject_id: string;
        tenant_id: string;
        user_id: string;
        account_type: string;
        registration_state: 'guest' | 'registered';
        directory_publication_state: string;
        lifecycle_state: string;
        email_verified: number | string | null;
        pii_field_keys_json: string | null;
        registration_pending_flow: string | null;
      }>(
        `SELECT id, primary_subject_id, tenant_id, user_id, account_type, registration_state,
                directory_publication_state, lifecycle_state, email_verified,
                pii_field_keys_json, registration_pending_flow
           FROM identity_accounts
          WHERE tenant_id = ? AND id = ? AND user_id = ? AND lifecycle_state = 'active'
          LIMIT 1`,
        [validated.tenantId, validated.accountId, validated.userId],
        { consistencyClass: 'primary_required' }
      );
      if (
        !account ||
        account.account_type !== 'user' ||
        account.directory_publication_state !== 'active'
      ) {
        throw new Error('auth_email_verification_account_not_found');
      }
      const existingContact = await tenantCoreUsers.queryOne<{
        verification_state: string;
      }>(
        `SELECT verification_state
           FROM contact_points
          WHERE tenant_id = ? AND contact_type = 'email' AND lifecycle_state = 'active'
            AND (account_id = ? OR subject_id = ?)
          LIMIT 1`,
        [validated.tenantId, account.id, account.primary_subject_id],
        { consistencyClass: 'primary_required' }
      );
      const currentPii = await tenantPii.queryOne<{ email: string | null }>(
        `SELECT email FROM account_pii_records
          WHERE tenant_id = ? AND user_id = ? AND lifecycle_state = 'active'
          LIMIT 1`,
        [validated.tenantId, validated.userId],
        { consistencyClass: 'primary_required' }
      );
      const currentEmail =
        typeof currentPii?.email === 'string' && currentPii.email.trim() !== ''
          ? currentPii.email.trim().toLowerCase()
          : null;
      const wasVerified =
        Number(account.email_verified ?? 0) === 1 ||
        existingContact?.verification_state === 'verified';
      if (wasVerified && currentEmail !== null && currentEmail !== validated.email) {
        throw new Error('auth_email_verification_email_conflict');
      }
      const otherOwner = await tenantPii.queryOne<{ user_id: string }>(
        `SELECT user_id FROM account_pii_records
          WHERE tenant_id = ? AND LOWER(email) = ? AND lifecycle_state = 'active' AND user_id <> ?
          LIMIT 1`,
        [validated.tenantId, validated.email, validated.userId],
        { consistencyClass: 'primary_required' }
      );
      if (otherOwner) {
        throw new Error('auth_email_verification_email_conflict');
      }

      const directory = resolveDirectory();
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      const lookupForBucket = lookupWriteRouteOnFirstUse(env);
      const reservationService = new InitialAccountIdentifierReservationService({
        lookupForBucket,
        now: () => nowSec,
        leaseSeconds: FLOW_EMAIL_VERIFY_LEASE_SECONDS,
      });

      const candidateAddition = await buildAccountEmailAddition(
        env,
        {
          operationId: validated.operationId,
          idempotencyKey: validated.idempotencyKey,
          tenantId: validated.tenantId,
          accountId: account.id,
          email: validated.email,
          routeProjection: context.membership.routeProjection,
        },
        tenantCoreUsers
      );
      const targetDigests = new Set(
        candidateAddition.indexes
          .filter((idx) => idx.indexKind === 'email_exact')
          .map((idx) => idx.digest)
      );

      const history = await analyzeAccountEmailOutboxHistory(tenantCoreUsers, {
        tenantId: validated.tenantId,
        accountId: account.id,
        targetDigests,
      });

      // Drain any prior `identifier_removed` outbox rows for `validated.email` that have not yet
      // finished releasing the Lookup reservation so a subsequent re-reservation of `validated.email`
      // on the same account does not collide with an unretired claim.
      for (const pendingRemoval of history.pendingRemovalsForTarget) {
        await directory.removeAccountDirectory?.(pendingRemoval);
      }

      const accountIdIndexes = candidateAddition.indexes.filter(
        (idx) => idx.indexKind === 'account_id'
      );
      const missingTargetIndexes = candidateAddition.indexes.filter(
        (idx) => idx.indexKind === 'email_exact' && !history.activeIndexesByDigest.has(idx.digest)
      );
      const additionToCommit =
        missingTargetIndexes.length > 0
          ? await validateAccountDirectoryPublication({
              ...candidateAddition,
              indexes: [...accountIdIndexes, ...missingTargetIndexes],
            })
          : null;

      // Step 1: Reserve (do NOT publish yet!) any missing Lookup claim(s) for `validated.email`.
      // If PII or Core fails below, `catch` immediately releases this reservation so no orphaned
      // Lookup route or reservation ever remains.
      if (additionToCommit) {
        try {
          await reservationService.reserve(additionToCommit);
        } catch (reserveError) {
          await reservationService.release(additionToCommit).catch(() => undefined);
          if (
            reserveError instanceof Error &&
            reserveError.message === 'directory_identifier_reservation_conflict'
          ) {
            throw new Error('auth_email_verification_email_conflict');
          }
          throw reserveError;
        }
      }

      const removalsToCommit: AccountDirectoryRemovalPublication[] = [];
      for (const [digest, idx] of history.staleEmailIndexesByDigest) {
        const retireKeyDigest = await sha256HexLocal(
          `${validated.operationId}\0${validated.tenantId}\0${account.id}\0${digest}`
        );
        const retireOpId = `flow-email-retire-${retireKeyDigest.slice(0, 44)}`;
        removalsToCommit.push(
          await validateAccountDirectoryRemovalPublication({
            operationId: retireOpId,
            tenantId: validated.tenantId,
            accountId: account.id,
            idempotencyKey: `auth-email-retire:${retireKeyDigest}`,
            routeProjection: context.membership.routeProjection,
            scope: 'identifier',
            indexes: [idx],
          })
        );
      }

      try {
        // Step 2: Persist `validated.email` to PII FIRST and verify primary reflection before
        // touching Core `contact_points`, `identity_accounts`, or `core_event_outbox`.
        if (currentEmail !== validated.email) {
          await persistAccountEmailMutation(tenantPii, account, validated.email, {
            ...(currentEmail === null ? { onlyIfAbsent: true } : {}),
            now: nowMs,
          });
        }
        const reflectedPii = await tenantPii.queryOne<{ email: string | null }>(
          `SELECT email FROM account_pii_records
            WHERE tenant_id = ? AND user_id = ? AND lifecycle_state = 'active'
            LIMIT 1`,
          [validated.tenantId, validated.userId],
          { consistencyClass: 'primary_required' }
        );
        if (reflectedPii?.email?.trim().toLowerCase() !== validated.email) {
          throw new Error('auth_email_verification_email_conflict');
        }

        // Step 3: Atomically commit verified `contact_points`, `identity_accounts.email_verified`,
        // the `pending` `identifier_added` outbox row for `validated.email` (when newly reserved),
        // and `pending` `identifier_removed` outbox rows for any prior published emails.
        let piiKeys: string[] = [];
        if (typeof account.pii_field_keys_json === 'string' && account.pii_field_keys_json.trim()) {
          try {
            const parsed = JSON.parse(account.pii_field_keys_json) as unknown;
            if (Array.isArray(parsed)) {
              piiKeys = parsed.filter((item): item is string => typeof item === 'string');
            }
          } catch {
            piiKeys = [];
          }
        }
        if (!piiKeys.includes('email')) piiKeys.push('email');

        const clearPending = account.registration_pending_flow === 'email_code';
        const coreBatchStatements: Array<{ sql: string; params: unknown[] }> = [
          {
            sql: `INSERT INTO contact_points (
                    id, tenant_id, subject_id, account_id, contact_type, purpose, normalized_hash,
                    value_storage_ref, display_label, is_primary, verification_state, lifecycle_state,
                    created_at, updated_at, deleted_at
                  ) VALUES (?, ?, ?, ?, 'email', 'primary', ?, ?, NULL, 1, 'verified', 'active', ?, ?, NULL)
                  ON CONFLICT(id) DO UPDATE SET
                    subject_id = excluded.subject_id,
                    account_id = excluded.account_id,
                    normalized_hash = excluded.normalized_hash,
                    value_storage_ref = excluded.value_storage_ref,
                    is_primary = 1,
                    verification_state = 'verified',
                    lifecycle_state = 'active',
                    updated_at = excluded.updated_at,
                    deleted_at = NULL
                  WHERE contact_points.tenant_id = excluded.tenant_id
                    AND contact_points.contact_type = 'email'`,
            params: [
              `contact:${validated.userId}:email`,
              validated.tenantId,
              account.primary_subject_id,
              account.id,
              `canonical-sensitive:${validated.userId}:email`,
              encodeCanonicalSensitiveValueRef({
                tenantId: validated.tenantId,
                userId: validated.userId,
                field: 'email',
              }),
              nowMs,
              nowMs,
            ],
          },
          {
            sql: clearPending
              ? `UPDATE identity_accounts
                    SET email_verified = 1,
                        pii_field_keys_json = ?,
                        registration_pending_flow = NULL,
                        registration_pending_created_at = NULL,
                        registration_pending_expires_at = NULL,
                        updated_at = ?
                  WHERE tenant_id = ? AND id = ? AND lifecycle_state = 'active'`
              : `UPDATE identity_accounts
                    SET email_verified = 1,
                        pii_field_keys_json = ?,
                        updated_at = ?
                  WHERE tenant_id = ? AND id = ? AND lifecycle_state = 'active'`,
            params: [JSON.stringify(piiKeys), nowMs, validated.tenantId, account.id],
          },
        ];

        if (additionToCommit) {
          coreBatchStatements.push({
            sql: `INSERT INTO core_event_outbox (
                    id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
                    operation_id, route_generation, route_schema_version, hmac_key_generation,
                    payload_json, status, attempt_count, next_attempt_at, created_at, updated_at
                  )
                  SELECT ?, account.tenant_id, 'account_routing', 'account.routing', 'identifier_added',
                         'account', account.id, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?
                    FROM identity_accounts account
                   WHERE account.tenant_id = ? AND account.id = ?
                     AND account.account_route_generation = ?
                     AND account.lifecycle_state = 'active'
                     AND account.directory_publication_state = 'active'
                  ON CONFLICT (id) DO NOTHING`,
            params: [
              accountDirectoryOutboxId(additionToCommit.operationId),
              additionToCommit.operationId,
              additionToCommit.routeProjection.accountRouteGeneration,
              additionToCommit.routeProjection.schemaVersion,
              Math.max(...additionToCommit.indexes.map((idx) => idx.hmacKeyGeneration)),
              JSON.stringify(additionToCommit),
              nowSec,
              nowSec,
              nowSec,
              additionToCommit.tenantId,
              additionToCommit.accountId,
              additionToCommit.routeProjection.accountRouteGeneration,
            ],
          });
        }

        for (const removal of removalsToCommit) {
          coreBatchStatements.push({
            sql: `INSERT INTO core_event_outbox (
                    id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
                    operation_id, route_generation, route_schema_version, hmac_key_generation,
                    payload_json, status, attempt_count, next_attempt_at, created_at, updated_at
                  )
                  SELECT ?, account.tenant_id, 'account_routing', 'account.routing', 'identifier_removed',
                         'account', account.id, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?
                    FROM identity_accounts account
                   WHERE account.tenant_id = ? AND account.id = ?
                     AND account.account_route_generation = ?
                  ON CONFLICT (id) DO NOTHING`,
            params: [
              accountDirectoryRemovalOutboxId(removal.operationId),
              removal.operationId,
              removal.routeProjection.accountRouteGeneration,
              removal.routeProjection.schemaVersion,
              Math.max(...removal.indexes.map((idx) => idx.hmacKeyGeneration)),
              JSON.stringify(removal),
              nowSec,
              nowSec,
              nowSec,
              removal.tenantId,
              removal.accountId,
              removal.routeProjection.accountRouteGeneration,
            ],
          });
        }

        await tenantCoreUsers.batch(coreBatchStatements);
      } catch (commitError) {
        if (additionToCommit) {
          // Only release the Lookup reservation when primary Core reflection proves the outbox row
          // did NOT commit. If the Core batch committed before a transport drop (or Core cannot
          // answer), keep the reservation so the durable routing outbox can still publish it.
          const outboxOutcome = await tenantCoreUsers
            .queryOne<{ id: string }>(
              `SELECT id FROM core_event_outbox
                WHERE id = ? AND tenant_id = ? AND outbox_kind = 'account_routing'
                LIMIT 1`,
              [accountDirectoryOutboxId(additionToCommit.operationId), additionToCommit.tenantId],
              { consistencyClass: 'primary_required' }
            )
            .then(
              (row) => (row ? ('committed' as const) : ('not_committed' as const)),
              () => 'unknown' as const
            );
          if (outboxOutcome === 'not_committed') {
            await reservationService.release(additionToCommit).catch(() => undefined);
          }
        }
        throw commitError;
      }

      // Step 4: Best-effort immediate Lookup publication/removal; the `pending` `core_event_outbox`
      // rows committed atomically in Step 3 are the durable retry boundary.
      const publicationsToDeliver: AccountDirectoryPublication[] = [
        ...history.pendingTargetAdditions,
        ...(additionToCommit ? [additionToCommit] : []),
      ];
      let publicationStatus: 201 | 202 = publicationsToDeliver.length > 0 ? 202 : 201;
      if (publicationsToDeliver.length > 0) {
        let allDelivered = true;
        for (const pub of publicationsToDeliver) {
          try {
            const published = await directory.publishAccountDirectory(pub);
            if (
              published.status !== 201 ||
              published.operationId !== pub.operationId ||
              published.accountId !== pub.accountId
            ) {
              allDelivered = false;
            }
          } catch {
            allDelivered = false;
          }
        }
        if (allDelivered) {
          publicationStatus = 201;
        }
      }

      for (const removal of removalsToCommit) {
        try {
          await directory.removeAccountDirectory?.(removal);
        } catch {
          // Pending outbox row will be retired by the routing processor.
        }
      }

      return {
        status: publicationStatus,
        operationId: validated.operationId,
        accountId: account.id,
      };
    } finally {
      await releaseFlowEmailVerifyLease(
        tenantCoreUsers,
        validated.tenantId,
        validated.accountId,
        leaseToken,
        Math.floor(Date.now() / 1000)
      );
    }
  } catch (error) {
    rethrowBackupMutationUnavailable(error);
    if (
      error instanceof Error &&
      /^(auth_account_provisioning_rpc_caller_unauthorized|auth_email_verification_(input_invalid|account_mismatch|account_not_found|email_conflict|lease_busy)|account_identifier_addition_[a-z0-9_]+|directory_[a-z0-9_]+)$/u.test(
        error.message
      )
    ) {
      throw new Error(error.message);
    }
    throw new Error('auth_email_verification_internal_error');
  }
}
