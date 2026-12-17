import type { Context } from 'hono';
import {
  directoryIdentityLookupSubject,
  guestResumeCredentialLookupSubject,
  getChallengeStoreByChallengeId,
  getTenantIdFromContext,
  getTenantMetadataContextFromHono,
  isCanonicalAccountIdForUser,
  isValidPersistedUserId,
  passkeyCredentialLookupSubject,
  resolveAccountDataContextFromHono,
  resolveAccountDataContextByIdentifierFromHono,
  type AccountDataContext,
  type AuthGuestResumeCredentialProvisioningInput,
  type AuthAccountProvisioningFlow,
  type AuthAccountProvisioningInput,
  type CanonicalRuntimeUserWriteInput,
  type CanonicalSensitiveUserField,
  type Challenge,
  type Env,
  type StoreChallengeRequest,
  usesRoutedAccountStorage as usesRoutedAccountStorageFor,
} from '@authrim/ar-lib-core';

const RESUME_TTL_SECONDS = 5 * 60;
const RESUME_TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;

type ProvisioningRuntimeUser = Omit<CanonicalRuntimeUserWriteInput, 'userId' | 'tenantId'> & {
  piiFields?: Partial<Record<CanonicalSensitiveUserField, boolean>>;
  sensitiveValues?: Partial<Record<CanonicalSensitiveUserField, unknown>>;
};

export interface ProvisionAccountInput {
  tenantId: string;
  candidateUserId: string;
  flow: AuthAccountProvisioningFlow;
  email: string | null;
  runtimeUser: ProvisioningRuntimeUser;
}

export type ProvisionEmailAccountResult =
  | { status: 'ready'; accountId: string; userId: string }
  | { status: 'pending'; response: Response };

export interface PublishPasskeyRouteInput {
  tenantId: string;
  userId: string;
  passkeyId: string;
  credentialId: string;
  rpId: string;
}

export interface ProvisionGuestAccountInput {
  tenantId: string;
  candidateUserId: string;
  resumeCredential: Omit<AuthGuestResumeCredentialProvisioningInput, 'id'>;
}

export interface AccountProvisioningResumeMetadata {
  schema_version: 1;
  operation_id: string;
  flow: AuthAccountProvisioningFlow;
  account_id: string;
  user_id: string;
}

interface AccountProvisioningChallengeStore {
  storeChallengeRpc(request: StoreChallengeRequest): Promise<{ success: boolean }>;
  getChallengeRpc(challengeId: string): Promise<Challenge | null>;
}

async function accountProvisioningChallengeStore(
  env: Env,
  challengeId: string,
  tenantId: string
): Promise<AccountProvisioningChallengeStore> {
  return (await getChallengeStoreByChallengeId(
    env,
    challengeId,
    tenantId
  )) as unknown as AccountProvisioningChallengeStore;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function canonicalJson(value: unknown, ancestors = new Set<object>()): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('account_provisioning_value_invalid');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw new Error('account_provisioning_value_invalid');
    ancestors.add(value);
    const encoded = `[${value.map((item) => canonicalJson(item, ancestors)).join(',')}]`;
    ancestors.delete(value);
    return encoded;
  }
  if (typeof value === 'object') {
    if (ancestors.has(value)) throw new Error('account_provisioning_value_invalid');
    ancestors.add(value);
    const record = value as Record<string, unknown>;
    const encoded = `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key], ancestors)}`)
      .join(',')}}`;
    ancestors.delete(value);
    return encoded;
  }
  throw new Error('account_provisioning_value_invalid');
}

function randomResumeToken(): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

function resumeMetadata(value: unknown): AccountProvisioningResumeMetadata | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const metadata = value as Record<string, unknown>;
  if (
    metadata.schema_version !== 1 ||
    typeof metadata.operation_id !== 'string' ||
    !SAFE_ID.test(metadata.operation_id) ||
    typeof metadata.flow !== 'string' ||
    ![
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
    ].includes(metadata.flow) ||
    !isCanonicalAccountIdForUser(metadata.account_id, metadata.user_id) ||
    Object.keys(metadata).length !== 5
  ) {
    return null;
  }
  return metadata as unknown as AccountProvisioningResumeMetadata;
}

/**
 * Resolve a browser-bound account provisioning resume token without exposing the
 * operation identifier or other internal routing metadata to the caller.
 */
export async function resolveAccountProvisioningResume(
  c: Context<{ Bindings: Env }>,
  token: unknown
): Promise<AccountProvisioningResumeMetadata | null> {
  if (typeof token !== 'string' || !RESUME_TOKEN.test(token)) return null;

  const tenantId = getTenantIdFromContext(c);
  const tokenHash = await sha256Hex(token);
  const challengeId = `account_provisioning:${tokenHash}`;
  const challengeStore = await accountProvisioningChallengeStore(c.env, challengeId, tenantId);
  const challenge = await challengeStore.getChallengeRpc(challengeId);
  const metadata = resumeMetadata(challenge?.metadata);
  if (
    !challenge ||
    challenge.type !== 'account_provisioning_resume' ||
    challenge.tenantId !== tenantId ||
    challenge.userId !== metadata?.user_id ||
    challenge.challenge !== tokenHash ||
    challenge.consumed ||
    !metadata
  ) {
    return null;
  }
  return metadata;
}

export async function resolvePasskeyProvisioningResumeUserId(
  c: Context<{ Bindings: Env }>,
  token: unknown,
  resumeUserId: unknown
): Promise<string | null> {
  if (typeof resumeUserId !== 'string' || !resumeUserId.trim()) return null;
  const metadata = await resolveAccountProvisioningResume(c, token);
  return metadata?.flow === 'passkey' && metadata.user_id === resumeUserId
    ? metadata.user_id
    : null;
}

export async function resolveEmailAccountRoute(
  c: Context<{ Bindings: Env }>,
  email: string
): Promise<'resolved' | 'not_found'> {
  try {
    await resolveAccountDataContextByIdentifierFromHono(c, {
      indexKind: 'email_exact',
      identifier: email,
    });
    return 'resolved';
  } catch (error) {
    if (error instanceof Error && error.message === 'account_data_route_not_found') {
      return 'not_found';
    }
    throw error;
  }
}

export async function resolvePasskeyAccountRoute(
  c: Context<{ Bindings: Env }>,
  input: { credentialId: string; rpId: string }
): Promise<AccountDataContext | null> {
  return resolveAccountDataContextByIdentifierFromHono(c, {
    indexKind: 'external_subject',
    identifier: passkeyCredentialLookupSubject(input),
  });
}

export async function resolveGuestAccountRoute(
  c: Context<{ Bindings: Env }>,
  credentialHash: string
): Promise<AccountDataContext | null> {
  return resolveAccountDataContextByIdentifierFromHono(c, {
    indexKind: 'external_subject',
    identifier: guestResumeCredentialLookupSubject(credentialHash),
  });
}

export async function publishPasskeyRoute(
  c: Context<{ Bindings: Env }>,
  input: PublishPasskeyRouteInput
): Promise<201 | 202> {
  if (!c.env.ACCOUNT_PROVISIONER) throw new Error('account_provisioner_unavailable');
  const account = await resolveAccountDataContextFromHono(c, input.userId);
  if (account.legacyUserId !== input.userId) {
    throw new Error('passkey_route_account_mismatch');
  }
  const stableRequest = canonicalJson({
    schemaVersion: 1,
    tenantId: input.tenantId,
    accountId: account.accountId,
    userId: input.userId,
    passkeyId: input.passkeyId,
    credentialId: input.credentialId,
    rpId: input.rpId,
  });
  const operationId = `passkey-route-${input.passkeyId}`;
  const result = await c.env.ACCOUNT_PROVISIONER.publishAuthPasskeyRoute({
    schemaVersion: 1,
    operationId,
    idempotencyKey: `auth-passkey-route:${await sha256Hex(stableRequest)}`,
    tenantId: input.tenantId,
    accountId: account.accountId,
    userId: input.userId,
    passkeyId: input.passkeyId,
    credentialId: input.credentialId,
    rpId: input.rpId,
  });
  if (
    result.operationId !== operationId ||
    result.accountId !== account.accountId ||
    (result.status !== 201 && result.status !== 202)
  ) {
    throw new Error('passkey_route_publication_result_invalid');
  }
  return result.status;
}

export interface PublishDirectoryRouteInput {
  tenantId: string;
  userId: string;
  connectorId: string;
  directorySubject: string;
}

/**
 * The account a directory identity's Lookup route (external_subject) names, attached to the
 * request; null where the identity has no route.
 */
export async function resolveDirectoryAccountRoute(
  c: Context<{ Bindings: Env }>,
  input: { connectorId: string; directorySubject: string }
): Promise<AccountDataContext | null> {
  try {
    return await resolveAccountDataContextByIdentifierFromHono(c, {
      indexKind: 'external_subject',
      identifier: directoryIdentityLookupSubject(input),
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'account_data_route_not_found') return null;
    throw error;
  }
}

/**
 * Publish the Lookup route of a directory identity linked to the user's account, so that the
 * directory sign-in finds the account by the identity. The link must already be in the account's
 * Core database: the Control Plane publishes only a route whose link it finds there. A retry of
 * the same link is the same operation.
 */
export async function publishDirectoryRoute(
  c: Context<{ Bindings: Env }>,
  input: PublishDirectoryRouteInput
): Promise<201 | 202> {
  if (!c.env.ACCOUNT_PROVISIONER) throw new Error('account_provisioner_unavailable');
  const account = await resolveAccountDataContextFromHono(c, input.userId);
  if (account.legacyUserId !== input.userId) {
    throw new Error('directory_route_account_mismatch');
  }
  const digest = await sha256Hex(
    canonicalJson({
      schemaVersion: 1,
      tenantId: input.tenantId,
      accountId: account.accountId,
      userId: input.userId,
      connectorId: input.connectorId,
      directorySubject: input.directorySubject,
    })
  );
  const operationId = `directory-route-${digest.slice(0, 32)}`;
  const result = await c.env.ACCOUNT_PROVISIONER.publishAuthDirectoryRoute({
    schemaVersion: 1,
    operationId,
    idempotencyKey: `auth-directory-route:${digest}`,
    tenantId: input.tenantId,
    accountId: account.accountId,
    userId: input.userId,
    connectorId: input.connectorId,
    directorySubject: input.directorySubject,
  });
  if (
    result.operationId !== operationId ||
    result.accountId !== account.accountId ||
    (result.status !== 201 && result.status !== 202)
  ) {
    throw new Error('directory_route_publication_result_invalid');
  }
  return result.status;
}

async function provisionAuthAccountWithReconciliation(
  provisioner: NonNullable<Env['ACCOUNT_PROVISIONER']>,
  request: AuthAccountProvisioningInput
) {
  try {
    return await provisioner.provisionAuthAccount(request);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'auth_account_provisioning_internal_error') {
      throw error;
    }
    return provisioner.provisionAuthAccount(request);
  }
}

export async function provisionAccount(
  c: Context<{ Bindings: Env }>,
  input: ProvisionAccountInput
): Promise<ProvisionEmailAccountResult> {
  if (!c.env.ACCOUNT_PROVISIONER) throw new Error('account_provisioner_unavailable');
  const stableRequest = canonicalJson({
    schemaVersion: 1,
    tenantId: input.tenantId,
    flow: input.flow,
    email: input.email,
    runtimeUser: input.runtimeUser,
  });
  const request: AuthAccountProvisioningInput = {
    schemaVersion: 1,
    operationId: `account-create-${crypto.randomUUID()}`,
    idempotencyKey: `auth-account:${await sha256Hex(stableRequest)}`,
    tenantId: input.tenantId,
    candidateUserId: input.candidateUserId,
    flow: input.flow,
    email: input.email,
    runtimeUser: input.runtimeUser,
  };
  const result = await provisionAuthAccountWithReconciliation(c.env.ACCOUNT_PROVISIONER, request);
  if (result.status === 201) {
    return { status: 'ready', accountId: result.accountId, userId: result.userId };
  }

  const token = randomResumeToken();
  const tokenHash = await sha256Hex(token);
  const challengeId = `account_provisioning:${tokenHash}`;
  const challengeStore = await accountProvisioningChallengeStore(
    c.env,
    challengeId,
    input.tenantId
  );
  await challengeStore.storeChallengeRpc({
    id: challengeId,
    tenantId: input.tenantId,
    type: 'account_provisioning_resume',
    userId: result.userId,
    challenge: tokenHash,
    ttl: RESUME_TTL_SECONDS,
    metadata: {
      schema_version: 1,
      operation_id: result.operationId,
      flow: input.flow,
      account_id: result.accountId,
      user_id: result.userId,
    } satisfies AccountProvisioningResumeMetadata,
  });
  return {
    status: 'pending',
    response: c.json(
      {
        status: 'provisioning',
        provisioning_token: token,
        status_endpoint: '/api/v1/auth/account-provisioning/status',
        retry_after_ms: 500,
        expires_in: RESUME_TTL_SECONDS,
        ...(input.flow === 'passkey' ? { resume_user_id: result.userId } : {}),
      },
      202
    ),
  };
}

// Kept as an internal compatibility alias for callers that still use the old
// email-oriented name. The account directory can also provision email-less
// passkey accounts; the input validation is enforced by the management worker.
export const provisionEmailAccount = provisionAccount;

/**
 * Whether the tenant's accounts are routed to their own databases. One definition for every
 * Worker: see usesRoutedAccountStorage in ar-lib-core (ar-management decides with it too).
 */
export function usesRoutedAccountStorage(c: Context<{ Bindings: Env }>): boolean {
  return usesRoutedAccountStorageFor(getTenantMetadataContextFromHono(c));
}

/**
 * The failure of an address lookup whose route (cached from before) points at an account that is
 * no longer active there, such as one just deleted. Other failures (an unreachable store, a
 * missing binding) are not.
 */
export function isDeletedDestinationRouteError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message === 'lookup_destination_revalidation_failed' &&
    error.cause === 'account_inactive'
  );
}

export async function resolveTenantD1EmailAccountRoute(
  c: Context<{ Bindings: Env }>,
  email: string
): Promise<'not_required' | 'resolved' | 'not_found'> {
  if (!usesRoutedAccountStorage(c)) return 'not_required';
  return resolveEmailAccountRoute(c, email);
}

export async function resolveTenantD1PasskeyAccountRoute(
  c: Context<{ Bindings: Env }>,
  input: { credentialId: string; rpId: string }
): Promise<AccountDataContext | null> {
  if (!usesRoutedAccountStorage(c)) return null;
  return resolvePasskeyAccountRoute(c, input);
}

export async function publishTenantD1PasskeyRoute(
  c: Context<{ Bindings: Env }>,
  input: PublishPasskeyRouteInput
): Promise<201 | 202> {
  if (!usesRoutedAccountStorage(c)) return 201;
  return publishPasskeyRoute(c, input);
}

export const provisionTenantD1Account = provisionAccount;
export const provisionTenantD1EmailAccount = provisionTenantD1Account;

export async function provisionGuestAccount(
  c: Context<{ Bindings: Env }>,
  input: ProvisionGuestAccountInput
): Promise<ProvisionEmailAccountResult> {
  if (!c.env.ACCOUNT_PROVISIONER) throw new Error('account_provisioner_unavailable');
  const externalSubject = guestResumeCredentialLookupSubject(input.resumeCredential.credentialHash);
  const guestResumeCredential: AuthGuestResumeCredentialProvisioningInput = {
    id: `guest-resume-${input.resumeCredential.credentialHash.slice(0, 32)}`,
    ...input.resumeCredential,
  };
  const runtimeUser: ProvisioningRuntimeUser = {
    active: true,
    emailVerified: false,
    userType: 'end_user',
    registrationState: 'guest',
    sourceRef: 'auth:guest',
    piiFields: {},
    sensitiveValues: {},
  };
  const stableRequest = canonicalJson({
    schemaVersion: 1,
    tenantId: input.tenantId,
    flow: 'guest',
    externalSubject,
    guestResumeCredential,
    runtimeUser,
  });
  const request: AuthAccountProvisioningInput = {
    schemaVersion: 1,
    operationId: `account-create-${crypto.randomUUID()}`,
    idempotencyKey: `auth-account:${await sha256Hex(stableRequest)}`,
    tenantId: input.tenantId,
    candidateUserId: input.candidateUserId,
    flow: 'guest',
    email: null,
    externalSubject,
    guestResumeCredential,
    runtimeUser,
  };
  const result = await provisionAuthAccountWithReconciliation(c.env.ACCOUNT_PROVISIONER, request);
  if (result.status === 201) {
    return { status: 'ready', accountId: result.accountId, userId: result.userId };
  }

  const token = randomResumeToken();
  const tokenHash = await sha256Hex(token);
  const challengeId = `account_provisioning:${tokenHash}`;
  const challengeStore = await accountProvisioningChallengeStore(
    c.env,
    challengeId,
    input.tenantId
  );
  await challengeStore.storeChallengeRpc({
    id: challengeId,
    tenantId: input.tenantId,
    type: 'account_provisioning_resume',
    userId: result.userId,
    challenge: tokenHash,
    ttl: RESUME_TTL_SECONDS,
    metadata: {
      schema_version: 1,
      operation_id: result.operationId,
      flow: 'guest',
      account_id: result.accountId,
      user_id: result.userId,
    } satisfies AccountProvisioningResumeMetadata,
  });
  return {
    status: 'pending',
    response: c.json(
      {
        status: 'provisioning',
        provisioning_token: token,
        status_endpoint: '/api/v1/auth/account-provisioning/status',
        retry_after_ms: 500,
        expires_in: RESUME_TTL_SECONDS,
      },
      202
    ),
  };
}

export async function accountProvisioningStatusHandler(c: Context<{ Bindings: Env }>) {
  try {
    const body = await c.req.json<{ provisioning_token?: unknown }>();
    if (
      !body ||
      typeof body !== 'object' ||
      Object.keys(body).length !== 1 ||
      typeof body.provisioning_token !== 'string' ||
      !RESUME_TOKEN.test(body.provisioning_token)
    ) {
      return c.json({ error: 'invalid_request' }, 400);
    }
    const tenantId = getTenantIdFromContext(c);
    const metadata = await resolveAccountProvisioningResume(c, body.provisioning_token);
    if (!metadata || !c.env.ACCOUNT_PROVISIONER) {
      return c.json({ error: 'invalid_or_expired_provisioning_token' }, 400);
    }
    const status = await c.env.ACCOUNT_PROVISIONER.getAuthAccountProvisioningStatus({
      schemaVersion: 1,
      tenantId,
      operationId: metadata.operation_id,
      flow: metadata.flow,
    });
    if (
      status.operationId !== metadata.operation_id ||
      status.accountId !== metadata.account_id ||
      status.userId !== metadata.user_id
    ) {
      return c.json({ error: 'account_provisioning_state_invalid' }, 500);
    }
    if (status.status === 'failed') {
      return c.json({ status: 'failed' }, 409);
    }
    return c.json({
      status: status.status,
      ...(status.status === 'ready' && metadata.flow === 'guest' ? { restart_required: true } : {}),
      ...(status.status === 'pending' ? { retry_after_ms: 500 } : {}),
    });
  } catch {
    return c.json({ error: 'account_provisioning_status_unavailable' }, 503);
  }
}
