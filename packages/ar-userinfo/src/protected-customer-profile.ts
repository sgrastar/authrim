import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env, IntrospectionResponse, DelegatedWriteAudit } from '@authrim/ar-lib-core';
import {
  ACCESS_TOKEN_SUBJECT_ISSUER_CLAIM,
  buildRequestIssuerUrl,
  consumeStepUpReceipt,
  CUSTOMER_PROFILE_WRITE_SCOPE,
  createDelegatedWriteEnvelopeErrorResponse,
  createAccountAuthContextFromHono,
  createDownstreamGrantProtectedResourceMiddleware,
  createDownstreamGrantServiceAuthorizer,
  createPIIContextFromHono,
  createStepUpErrorResponse,
  createStepUpOperationHash,
  getDownstreamGrantProtectedResourceContext,
  getDownstreamGrantRedactionLevel,
  getPublicKeyByKid,
  getProductProtectedResourceDefinition,
  introspectTokenFromContext,
  isNonAccountSubject,
  issueStepUpToken,
  markIdempotentResponseRetryable,
  parseDelegatedWriteEnvelope,
  projectDownstreamGrantProtectedResource,
  readResponseTextWithLimit,
  requiredIdempotencyMiddleware,
  resolveAccountDataContextFromHono,
  resolveProductProtectedResourceAudience,
  StepUpFlowError,
  SUBJECT_PRINCIPAL_CLAIM,
  SUBJECT_REFERENCE_CLAIM,
  tokenNamesNonAccountPrincipal,
  DelegatedWriteEnvelopeError,
  CanonicalRuntimeUserStore,
  type CanonicalRuntimeUserProjection,
  type CanonicalSensitiveUserField,
  type DownstreamGrantProtectedResourceProjector,
  type DownstreamGrantServiceAuthorizer,
  type ApprovalRedactionLevel,
  type StepUpVerificationTargets,
  verifyToken,
  getClientCached,
  admitPresentedAccessToken,
  presentedAccountFromUserId,
  classifyGrantSubject,
  grantBoundMs,
  openGrantSubjectAccount,
  verifiedProtectedHeader,
} from '@authrim/ar-lib-core';
import { getTenantIdFromContext } from '@authrim/ar-lib-core';

export const USERINFO_CUSTOMER_PROFILE_RESOURCE_CLASS = 'customer_profile';
export const USERINFO_CUSTOMER_PROFILE_DETAIL_CLASS = 'profile_export';
export { CUSTOMER_PROFILE_WRITE_SCOPE };
export const DEFAULT_USERINFO_PROTECTED_AUDIENCE =
  getProductProtectedResourceDefinition(USERINFO_CUSTOMER_PROFILE_RESOURCE_CLASS)
    ?.defaultAudience ?? 'svc://op-userinfo/customer-profile';

export interface ProtectedCustomerProfileResource {
  id: string;
  tenantId: string;
  name: string | null;
  familyName: string | null;
  givenName: string | null;
  middleName: string | null;
  nickname: string | null;
  preferredUsername: string | null;
  picture: string | null;
  locale: string | null;
  zoneinfo: string | null;
  profile: string | null;
  website: string | null;
  birthdate: string | null;
  gender: string | null;
  email: string | null;
  emailVerified: boolean;
  phoneNumber: string | null;
  phoneNumberVerified: boolean;
  address: {
    formatted: string | null;
    street_address: string | null;
    locality: string | null;
    region: string | null;
    postal_code: string | null;
    country: string | null;
  } | null;
  updatedAt: number;
}

export type CustomerProfileUpdateInput = {
  email?: string;
  phone_number?: string | null;
  name?: string | null;
  given_name?: string | null;
  family_name?: string | null;
  middle_name?: string | null;
  nickname?: string | null;
  preferred_username?: string | null;
  profile?: string | null;
  picture?: string | null;
  website?: string | null;
  gender?: string | null;
  birthdate?: string | null;
  locale?: string | null;
  zoneinfo?: string | null;
  address_formatted?: string | null;
  address_street_address?: string | null;
  address_locality?: string | null;
  address_region?: string | null;
  address_postal_code?: string | null;
  address_country?: string | null;
  /** Set by `address: null`: the whole stored address is removed, whatever members it holds. */
  address_clear?: true;
};

export interface ProtectedCustomerProfileSummaryView {
  sub: string;
  tenant_id: string;
  email_verified: boolean;
  phone_number_verified: boolean;
  updated_at: number;
}

export interface ProtectedCustomerProfileMaskedView extends ProtectedCustomerProfileSummaryView {
  name: string | null;
  given_name: string | null;
  family_name: string | null;
  preferred_username: string | null;
  email: string | null;
  phone_number: string | null;
  locale: string | null;
  zoneinfo: string | null;
  address: {
    locality: string | null;
    region: string | null;
    country: string | null;
  } | null;
}

export interface ProtectedCustomerProfileRawView extends ProtectedCustomerProfileSummaryView {
  name: string | null;
  family_name: string | null;
  given_name: string | null;
  middle_name: string | null;
  nickname: string | null;
  preferred_username: string | null;
  picture: string | null;
  profile: string | null;
  website: string | null;
  gender: string | null;
  birthdate: string | null;
  zoneinfo: string | null;
  locale: string | null;
  email: string | null;
  phone_number: string | null;
  address: ProtectedCustomerProfileResource['address'];
}

export interface ProtectedCustomerProfileRouteOptions {
  audience?: string;
  verifyToken?: (input: {
    token: string;
    c: Context<{ Bindings: Env }>;
  }) => Promise<Record<string, unknown>>;
  introspectToken?: (input: {
    token: string;
    c: Context<{ Bindings: Env }>;
  }) => Promise<IntrospectionResponse>;
  loadProfile?: (input: {
    c: Context<{ Bindings: Env }>;
    tenantId: string;
    userId: string;
  }) => Promise<ProtectedCustomerProfileResource | null>;
  validateDelegatedWriteActor?: (input: {
    c: Context<{ Bindings: Env }>;
    subjectUserId: string;
  }) => Promise<DelegatedWriteActorContext | Response>;
  updateProfile?: (input: {
    c: Context<{ Bindings: Env }>;
    tenantId: string;
    subjectUserId: string;
    actor: DelegatedWriteActorContext;
    update: CustomerProfileUpdateInput;
    audit?: DelegatedWriteAudit;
    verifiedTargets?: StepUpVerificationTargets;
  }) => Promise<ProtectedCustomerProfileResource | Response | null>;
}

export interface DelegatedWriteActorContext {
  actorId: string;
  claims: Record<string, unknown>;
}

export interface CustomerProfileDelegatedWriteOperationInput {
  subjectUserId: string;
  input: unknown;
  audit?: DelegatedWriteAudit;
}

function decodeJwtHeader(token: string): { kid?: string } | null {
  try {
    const [header] = token.split('.');
    if (!header) {
      return null;
    }
    const base64 = header.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(base64)) as { kid?: string };
  } catch {
    return null;
  }
}

function resolveProtectedCustomerProfileAudience(
  env: Pick<Env, 'USERINFO_PROTECTED_RESOURCE_AUDIENCE'> | undefined,
  override?: string
): string {
  return (
    resolveProductProtectedResourceAudience({
      resourceClass: USERINFO_CUSTOMER_PROFILE_RESOURCE_CLASS,
      requestedAudience: override ?? env?.USERINFO_PROTECTED_RESOURCE_AUDIENCE,
    }) ?? DEFAULT_USERINFO_PROTECTED_AUDIENCE
  );
}

function resolveProtectedCustomerProfileIntrospectionClient(
  env:
    | Pick<
        Env,
        'DOWNSTREAM_GRANT_INTROSPECTION_CLIENT_ID' | 'DOWNSTREAM_GRANT_INTROSPECTION_CLIENT_SECRET'
      >
    | undefined
): { clientId: string; clientSecret: string } | null {
  const clientId = env?.DOWNSTREAM_GRANT_INTROSPECTION_CLIENT_ID?.trim();
  const clientSecret = env?.DOWNSTREAM_GRANT_INTROSPECTION_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return null;
  }
  return {
    clientId,
    clientSecret,
  };
}

function parseAddress(addressJson: string | null): ProtectedCustomerProfileResource['address'] {
  if (!addressJson) {
    return null;
  }
  try {
    const parsed = JSON.parse(addressJson) as Record<string, unknown>;
    return {
      formatted: typeof parsed.formatted === 'string' ? parsed.formatted : null,
      street_address: typeof parsed.street_address === 'string' ? parsed.street_address : null,
      locality: typeof parsed.locality === 'string' ? parsed.locality : null,
      region: typeof parsed.region === 'string' ? parsed.region : null,
      postal_code: typeof parsed.postal_code === 'string' ? parsed.postal_code : null,
      country: typeof parsed.country === 'string' ? parsed.country : null,
    };
  } catch {
    return null;
  }
}

/** The stored address as a plain object (empty when absent or unreadable), for merging an update. */
function parseStoredAddressObject(addressJson: string | null | undefined): Record<string, unknown> {
  if (!addressJson) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(addressJson);
    return isRecord(parsed) ? { ...parsed } : {};
  } catch {
    return {};
  }
}

function mapCachedUserToProtectedCustomerProfile(
  user: CanonicalRuntimeUserProjection,
  tenantId: string
): ProtectedCustomerProfileResource {
  return {
    id: user.id,
    tenantId,
    name: user.name ?? null,
    familyName: user.family_name ?? null,
    givenName: user.given_name ?? null,
    middleName: user.middle_name ?? null,
    nickname: user.nickname ?? null,
    preferredUsername: user.preferred_username ?? null,
    picture: user.picture ?? null,
    locale: user.locale ?? null,
    zoneinfo: user.zoneinfo ?? null,
    profile: user.profile ?? null,
    website: user.website ?? null,
    birthdate: user.birthdate ?? null,
    gender: user.gender ?? null,
    email: user.email ?? null,
    emailVerified: Boolean(user.email_verified),
    phoneNumber: user.phone_number ?? null,
    phoneNumberVerified: Boolean(user.phone_number_verified),
    address: parseAddress(user.address_json),
    updatedAt: Date.parse(user.updated_at),
  };
}

async function loadProtectedCustomerProfileFromEnv(input: {
  c: Context<{ Bindings: Env }>;
  tenantId: string;
  userId: string;
}): Promise<ProtectedCustomerProfileResource | null> {
  await resolveAccountDataContextFromHono(input.c, input.userId);
  // The account's own Core database, with its PII database: the account just resolved.
  const authCtx = createAccountAuthContextFromHono(input.c, input.tenantId);
  const piiCtx = createPIIContextFromHono(input.c, input.tenantId);
  const runtimeUsers = new CanonicalRuntimeUserStore({
    coreAdapter: authCtx.coreAdapter,
    piiAdapter: piiCtx.defaultPiiAdapter,
    tenantId: input.tenantId,
  });
  const runtimeUser = await runtimeUsers.findById(input.userId);
  if (!runtimeUser) {
    return null;
  }
  return mapCachedUserToProtectedCustomerProfile(runtimeUser, input.tenantId);
}

function noStoreJson(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidDelegatedWriteRequest(message: string, field?: string): Response {
  return noStoreJson(
    {
      error: 'invalid_request',
      error_description: message,
      ...(field ? { field } : {}),
    },
    400
  );
}

function readNullableString(
  input: Record<string, unknown>,
  field: string
): string | null | undefined | Response {
  if (!Object.prototype.hasOwnProperty.call(input, field)) {
    return undefined;
  }
  const value = input[field];
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    return invalidDelegatedWriteRequest(
      `input.${field} must be a string or null`,
      `input.${field}`
    );
  }
  return value;
}

function readRequiredString(
  input: Record<string, unknown>,
  field: string
): string | undefined | Response {
  if (!Object.prototype.hasOwnProperty.call(input, field)) {
    return undefined;
  }
  const value = input[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    return invalidDelegatedWriteRequest(
      `input.${field} must be a non-empty string`,
      `input.${field}`
    );
  }
  return value;
}

function normalizeAddressUpdate(value: unknown): Partial<CustomerProfileUpdateInput> | Response {
  if (value === undefined) {
    return {};
  }
  if (value === null) {
    return {
      address_clear: true,
      address_formatted: null,
      address_street_address: null,
      address_locality: null,
      address_region: null,
      address_postal_code: null,
      address_country: null,
    };
  }
  if (!isRecord(value)) {
    return invalidDelegatedWriteRequest('input.address must be an object or null', 'input.address');
  }

  const allowed = new Set([
    'formatted',
    'street_address',
    'locality',
    'region',
    'postal_code',
    'country',
  ]);
  for (const field of Object.keys(value)) {
    if (!allowed.has(field)) {
      return invalidDelegatedWriteRequest(
        `Unknown input.address field: ${field}`,
        `input.address.${field}`
      );
    }
  }

  const update: Partial<CustomerProfileUpdateInput> = {};
  type NullableStringUpdateField = keyof CustomerProfileUpdateInput;
  const mapping: Array<[string, NullableStringUpdateField]> = [
    ['formatted', 'address_formatted'],
    ['street_address', 'address_street_address'],
    ['locality', 'address_locality'],
    ['region', 'address_region'],
    ['postal_code', 'address_postal_code'],
    ['country', 'address_country'],
  ];
  for (const [source, target] of mapping) {
    const normalized = readNullableString(value, source);
    if (normalized instanceof Response) {
      return normalized;
    }
    if (normalized !== undefined) {
      (update as Record<string, string | null>)[target] = normalized;
    }
  }
  return update;
}

function normalizeCustomerProfileUpdateInput(
  input: unknown
): CustomerProfileUpdateInput | Response {
  if (!isRecord(input)) {
    return invalidDelegatedWriteRequest('input must be an object', 'input');
  }

  const allowed = new Set([
    'email',
    'phone_number',
    'name',
    'given_name',
    'family_name',
    'middle_name',
    'nickname',
    'preferred_username',
    'picture',
    'website',
    'gender',
    'birthdate',
    'locale',
    'zoneinfo',
    'address',
  ]);
  for (const field of Object.keys(input)) {
    if (!allowed.has(field)) {
      return invalidDelegatedWriteRequest(`Unknown input field: ${field}`, `input.${field}`);
    }
  }

  const update: CustomerProfileUpdateInput = {};
  const email = readRequiredString(input, 'email');
  if (email instanceof Response) return email;
  if (email !== undefined) update.email = email;

  type NullableStringUpdateField = keyof CustomerProfileUpdateInput;
  const directStringFields: Array<[string, NullableStringUpdateField]> = [
    ['phone_number', 'phone_number'],
    ['name', 'name'],
    ['given_name', 'given_name'],
    ['family_name', 'family_name'],
    ['middle_name', 'middle_name'],
    ['nickname', 'nickname'],
    ['preferred_username', 'preferred_username'],
    ['picture', 'picture'],
    ['website', 'website'],
    ['gender', 'gender'],
    ['birthdate', 'birthdate'],
    ['locale', 'locale'],
    ['zoneinfo', 'zoneinfo'],
  ];
  for (const [source, target] of directStringFields) {
    const normalized = readNullableString(input, source);
    if (normalized instanceof Response) {
      return normalized;
    }
    if (normalized !== undefined) {
      (update as Record<string, string | null>)[target] = normalized;
    }
  }

  const addressUpdate = normalizeAddressUpdate(input.address);
  if (addressUpdate instanceof Response) {
    return addressUpdate;
  }
  Object.assign(update, addressUpdate);

  if (Object.keys(update).length === 0) {
    return invalidDelegatedWriteRequest('input must include at least one profile field', 'input');
  }
  return update;
}

export function createCustomerProfileDelegatedWriteOperation(
  input: CustomerProfileDelegatedWriteOperationInput
): Record<string, unknown> {
  return {
    resource: 'customer_profile',
    action: 'update',
    method: 'PATCH',
    path: '/api/protected/customer-profiles/users/{subject_user_id}',
    subject_user_id: input.subjectUserId,
    input: input.input,
    audit: input.audit ?? null,
  };
}

function claimsHasAudience(aud: unknown, expectedAudience: string): boolean {
  if (typeof aud === 'string') {
    return aud === expectedAudience;
  }
  if (Array.isArray(aud)) {
    return aud.some((item) => item === expectedAudience);
  }
  return false;
}

function claimsHasScope(scopeClaim: unknown, requiredScope: string): boolean {
  if (typeof scopeClaim === 'string') {
    return scopeClaim.split(/\s+/u).filter(Boolean).includes(requiredScope);
  }
  if (Array.isArray(scopeClaim)) {
    return scopeClaim.some((item) => item === requiredScope);
  }
  return false;
}

async function validateDelegatedWriteActorFromContext(input: {
  c: Context<{ Bindings: Env }>;
  audience?: string;
}): Promise<DelegatedWriteActorContext | Response> {
  const expectedAudience = resolveProtectedCustomerProfileAudience(input.c.env, input.audience);
  const introspection = await introspectTokenFromContext(input.c, { audience: expectedAudience });
  if (!introspection.valid) {
    const error = introspection.error;
    const response = noStoreJson(
      {
        error: error?.error ?? 'invalid_token',
        error_description: error?.error_description ?? 'The access token is invalid',
      },
      error?.statusCode ?? 401
    );
    // Set on the Response itself: a header put on the context is not merged into a raw Response.
    if (error?.wwwAuthenticate) {
      response.headers.set('WWW-Authenticate', error.wwwAuthenticate);
    }
    return response;
  }

  const claims = (introspection.claims ?? {}) as Record<string, unknown>;
  const actorId = typeof claims.sub === 'string' ? claims.sub : '';
  if (!actorId) {
    return noStoreJson(
      {
        error: 'invalid_token',
        error_description: 'Access token must contain an actor subject',
      },
      401
    );
  }
  if (
    !tokenSubjectIsLocalAccountId(actorId, claims) ||
    !claimsHasAudience(claims.aud, expectedAudience) ||
    !claimsHasScope(claims.scope, CUSTOMER_PROFILE_WRITE_SCOPE)
  ) {
    return customerProfileWriteDenied();
  }
  return { actorId, claims };
}

/**
 * Whether the token's sub is itself the id of the local account it acts for, so it can be compared
 * with a path user id. A mapped (pairwise or persistent) sub carries a sealed account reference, an
 * externally asserted subject carries its issuer, a client or admin principal is not an account,
 * and a delegated token (act) acts for someone other than its sub: none of these is an account id.
 */
function tokenSubjectIsLocalAccountId(sub: string, claims: Record<string, unknown>): boolean {
  return (
    claims[SUBJECT_REFERENCE_CLAIM] === undefined &&
    claims[ACCESS_TOKEN_SUBJECT_ISSUER_CLAIM] === undefined &&
    claims[SUBJECT_PRINCIPAL_CLAIM] === undefined &&
    claims.act === undefined &&
    !isNonAccountSubject(sub) &&
    !tokenNamesNonAccountPrincipal(claims)
  );
}

function customerProfileWriteDenied(): Response {
  return noStoreJson(
    {
      error: 'access_denied',
      error_description: 'The access token is not authorized to update this customer profile.',
    },
    403
  );
}

function rejectProductElevationToken(actor: DelegatedWriteActorContext): Response | null {
  if (
    actor.claims.authrim_elevation !== undefined ||
    actor.claims.token_use === 'elevation_grant_subject'
  ) {
    return noStoreJson(
      {
        error: 'access_denied',
        error_description:
          'Product-specific downstream elevation grant tokens are not accepted for standard delegated write.',
      },
      403
    );
  }
  return null;
}

/**
 * Authorizes the token actor against the path subject before any step-up token is issued.
 *
 * No delegated-write authority (scope, grant, RBAC permission) is defined for this route, so the
 * only permitted subject is the actor itself. Step-up confirmation is an additional requirement on
 * top of this check and never grants access to another subject. The response is the same whether
 * or not the target exists.
 */
function authorizeCustomerProfileWriteSubject(
  actor: DelegatedWriteActorContext,
  subjectUserId: string
): Response | null {
  return actor.actorId === subjectUserId ? null : customerProfileWriteDenied();
}

async function updateProtectedCustomerProfileFromEnv(input: {
  c: Context<{ Bindings: Env }>;
  tenantId: string;
  subjectUserId: string;
  update: CustomerProfileUpdateInput;
  verifiedTargets?: StepUpVerificationTargets;
}): Promise<ProtectedCustomerProfileResource | Response | null> {
  await resolveAccountDataContextFromHono(input.c, input.subjectUserId);
  // The account's own Core database, with its PII database: the account just resolved.
  const authCtx = createAccountAuthContextFromHono(input.c, input.tenantId);
  const piiCtx = createPIIContextFromHono(input.c, input.tenantId);
  const runtimeUsers = new CanonicalRuntimeUserStore({
    coreAdapter: authCtx.coreAdapter,
    piiAdapter: piiCtx.defaultPiiAdapter,
    tenantId: input.tenantId,
  });
  const current = await runtimeUsers.findById(input.subjectUserId, { includeInactive: true });
  if (!current) {
    return null;
  }

  const sensitiveValues: Partial<Record<CanonicalSensitiveUserField, unknown>> = {};
  const piiFields: Partial<Record<CanonicalSensitiveUserField, boolean>> = {};
  const updateRecord = input.update as Record<string, unknown>;
  const sensitiveFieldNames = [
    'email',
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
    'phone_number',
  ] as const;
  for (const field of sensitiveFieldNames) {
    if (Object.prototype.hasOwnProperty.call(updateRecord, field)) {
      const rawValue = updateRecord[field] ?? null;
      // The runtime user store looks an email up by its trimmed, lower-cased form (the same
      // normalization it applies on its own writes), so the persisted value is stored that way.
      sensitiveValues[field] =
        field === 'email' && typeof rawValue === 'string'
          ? rawValue.trim().toLowerCase() || null
          : rawValue;
      piiFields[field] = true;
    }
  }

  // PATCH semantics: only the address members that were sent change; the others keep the stored
  // value. A member sent as null is cleared (and `address: null` sends every member as null).
  const addressMembers: Array<[string, string | null | undefined]> = [
    ['formatted', input.update.address_formatted],
    ['street_address', input.update.address_street_address],
    ['locality', input.update.address_locality],
    ['region', input.update.address_region],
    ['postal_code', input.update.address_postal_code],
    ['country', input.update.address_country],
  ];
  const clearsAddress = input.update.address_clear === true;
  const hasAddressUpdate =
    clearsAddress ||
    addressMembers.some(([key]) =>
      Object.prototype.hasOwnProperty.call(input.update, `address_${key}`)
    );
  const addressFields: Record<string, unknown> =
    hasAddressUpdate && !clearsAddress ? parseStoredAddressObject(current.address_json) : {};
  for (const [key, value] of addressMembers) {
    if (Object.prototype.hasOwnProperty.call(input.update, `address_${key}`)) {
      addressFields[key] = value ?? null;
    }
  }

  const contactValueChanged = (field: 'email' | 'phone_number'): boolean => {
    if (!Object.prototype.hasOwnProperty.call(sensitiveValues, field)) {
      return false;
    }
    const next = sensitiveValues[field];
    const previous = current[field];
    if (typeof next !== 'string' || typeof previous !== 'string') {
      return true;
    }
    return field === 'email' ? next !== previous.trim().toLowerCase() : next !== previous;
  };

  const emailChanged = contactValueChanged('email');
  const phoneChanged = contactValueChanged('phone_number');
  const nextEmail = typeof sensitiveValues.email === 'string' ? sensitiveValues.email : null;
  const nextPhone =
    typeof sensitiveValues.phone_number === 'string' ? sensitiveValues.phone_number : null;

  if (emailChanged && nextEmail !== null && input.verifiedTargets?.email !== nextEmail) {
    return noStoreJson(
      {
        error: 'invalid_request',
        code: 'contact_verification_required',
        field: 'input.email',
        error_description:
          'Changing email requires ownership verification of the new email address.',
      },
      400
    );
  }
  if (phoneChanged && nextPhone !== null && input.verifiedTargets?.phone_number !== nextPhone) {
    return noStoreJson(
      {
        error: 'invalid_request',
        code: 'contact_verification_required',
        field: 'input.phone_number',
        error_description:
          'Changing phone_number requires ownership verification of the new phone number.',
      },
      400
    );
  }

  await runtimeUsers.syncUser({
    userId: input.subjectUserId,
    email: current.email,
    name: current.name,
    active: current.active === 1,
    emailVerified: emailChanged ? nextEmail !== null : Boolean(current.email_verified),
    phoneNumberVerified: phoneChanged ? nextPhone !== null : Boolean(current.phone_number_verified),
    userType: current.account_type === 'admin' ? 'admin' : 'end_user',
    piiFields,
    sensitiveValues,
    addressJson: clearsAddress
      ? null
      : hasAddressUpdate
        ? JSON.stringify(addressFields)
        : undefined,
  });
  return loadProtectedCustomerProfileFromEnv({
    c: input.c,
    tenantId: input.tenantId,
    userId: input.subjectUserId,
  });
}

function stepUpFlowErrorToResponse(error: StepUpFlowError): Response {
  if (!error.detailCode) {
    return noStoreJson(
      {
        error: error.error,
        error_description: error.message,
      },
      error.httpStatus
    );
  }
  return createStepUpErrorResponse(
    {
      error: error.error,
      error_description: error.message,
      code: error.detailCode,
      ...(error.statusObject ? { status: error.statusObject } : {}),
      ...(error.inputState ? { input_state: error.inputState } : {}),
      ...(error.stepUp ? { step_up: error.stepUp } : {}),
      ...(error.nextAction ? { next_action: error.nextAction } : {}),
    },
    error.httpStatus === 404 ? 400 : error.httpStatus
  );
}

function maskEmail(email: string | null): string | null {
  if (!email) {
    return null;
  }
  const [localPart, domain] = email.split('@');
  if (!localPart || !domain) {
    return '***';
  }
  const visibleLocal = localPart.slice(0, 2);
  return `${visibleLocal}${'*'.repeat(Math.max(1, localPart.length - visibleLocal.length))}@${domain}`;
}

function maskPhone(phoneNumber: string | null): string | null {
  if (!phoneNumber) {
    return null;
  }
  const trimmed = phoneNumber.trim();
  if (trimmed.length <= 4) {
    return '*'.repeat(trimmed.length);
  }
  return `${'*'.repeat(trimmed.length - 4)}${trimmed.slice(-4)}`;
}

function maskDisplayName(name: string | null): string | null {
  if (!name) {
    return null;
  }
  const chars = Array.from(name.trim());
  if (chars.length <= 1) {
    return '*';
  }
  return `${chars[0]}${'*'.repeat(Math.max(1, chars.length - 1))}`;
}

function buildSummaryProfile(
  resource: ProtectedCustomerProfileResource
): ProtectedCustomerProfileSummaryView {
  return {
    sub: resource.id,
    tenant_id: resource.tenantId,
    email_verified: resource.emailVerified,
    phone_number_verified: resource.phoneNumberVerified,
    updated_at: resource.updatedAt,
  };
}

function buildMaskedProfile(
  resource: ProtectedCustomerProfileResource
): ProtectedCustomerProfileMaskedView {
  return {
    ...buildSummaryProfile(resource),
    name: maskDisplayName(resource.name),
    given_name: maskDisplayName(resource.givenName),
    family_name: maskDisplayName(resource.familyName),
    preferred_username: maskDisplayName(resource.preferredUsername),
    email: maskEmail(resource.email),
    phone_number: maskPhone(resource.phoneNumber),
    locale: resource.locale,
    zoneinfo: resource.zoneinfo,
    address: resource.address
      ? {
          locality: resource.address.locality,
          region: resource.address.region,
          country: resource.address.country,
        }
      : null,
  };
}

function buildRawProfile(
  resource: ProtectedCustomerProfileResource
): ProtectedCustomerProfileRawView {
  return {
    ...buildSummaryProfile(resource),
    name: resource.name,
    family_name: resource.familyName,
    given_name: resource.givenName,
    middle_name: resource.middleName,
    nickname: resource.nickname,
    preferred_username: resource.preferredUsername,
    picture: resource.picture,
    profile: resource.profile,
    website: resource.website,
    gender: resource.gender,
    birthdate: resource.birthdate,
    zoneinfo: resource.zoneinfo,
    locale: resource.locale,
    email: resource.email,
    phone_number: resource.phoneNumber,
    address: resource.address,
  };
}

const protectedCustomerProfileProjector: DownstreamGrantProtectedResourceProjector<
  ProtectedCustomerProfileResource,
  ProtectedCustomerProfileSummaryView,
  ProtectedCustomerProfileMaskedView,
  ProtectedCustomerProfileRawView
> = {
  summary: buildSummaryProfile,
  masked: buildMaskedProfile,
  raw: buildRawProfile,
};

async function verifyProtectedCustomerProfileToken(input: {
  token: string;
  c: Context<{ Bindings: Env }>;
  audience: string;
}): Promise<Record<string, unknown>> {
  const tenantId = getTenantIdFromContext(input.c);
  const header = decodeJwtHeader(input.token);
  const kid = header?.kid;
  if (!kid) {
    throw new Error('Missing token kid');
  }

  const publicKey = await getPublicKeyByKid(input.c.env, tenantId, kid);
  if (!publicKey) {
    throw new Error('No public key for downstream grant token');
  }

  const issuer = buildRequestIssuerUrl(input.c.req.raw, input.c.env, tenantId);
  const payload = await verifyToken(input.token, publicKey, issuer, {
    audience: input.audience,
  });
  const clientId = payload.client_id ?? payload.azp;
  // JWT bearer issuers need not have an OAuth client registration; a disabled one is refused.
  if (
    typeof clientId !== 'string' ||
    (await getClientCached(input.c, input.c.env, clientId, { includeDisabled: true }))?.enabled ===
      false
  )
    throw new Error('Invalid token client');
  await admitProtectedCustomerProfileGrant(input.c.env, tenantId, payload);
  return payload;
}

/**
 * A0 (§4.3): a marked account token is admitted against its account's revocation epoch, also when
 * its elevation policy allows offline verification. Read from the header and payload verifyToken
 * parsed; an unmarked token takes no read. A refusal or an unreadable state throws, which the
 * downstream grant middleware treats as no offline decision (the online check, when configured,
 * applies the same admission; otherwise the request is denied).
 */
async function admitProtectedCustomerProfileGrant(
  env: Env,
  tenantId: string,
  payload: Record<string, unknown>
): Promise<void> {
  const verifiedHeader = verifiedProtectedHeader(payload);
  if (verifiedHeader === undefined) return;
  const header: Readonly<Record<string, unknown>> = verifiedHeader;
  if (grantBoundMs(header, payload) === 'unmarked') return;
  // The account the token names: its sealed reference opened when it carries one, else its sub
  // (as the shared introspector resolves it).
  let accountUserId: string | null = typeof payload.sub === 'string' ? payload.sub : null;
  if (
    payload[SUBJECT_REFERENCE_CLAIM] !== undefined &&
    classifyGrantSubject(payload).class === 'account'
  ) {
    const account = await openGrantSubjectAccount(env, tenantId, payload);
    if (account.kind === 'unavailable') throw new Error('grant_admission_unavailable');
    if (account.kind === 'deny') throw new Error('grant_subject_invalid');
    accountUserId = account.userId;
  }
  const admission = await admitPresentedAccessToken(env, {
    tenantId,
    header,
    payload,
    account: presentedAccountFromUserId(accountUserId),
  });
  if (admission.outcome === 'unavailable') throw new Error('grant_admission_unavailable');
  if (admission.outcome === 'deny') throw new Error(`grant_admission_${admission.reason}`);
}

async function introspectProtectedCustomerProfileToken(input: {
  token: string;
  c: Context<{ Bindings: Env }>;
}): Promise<IntrospectionResponse> {
  const introspectionClient = resolveProtectedCustomerProfileIntrospectionClient(input.c.env);
  if (!introspectionClient) {
    throw new Error('Introspection client is not configured');
  }

  const tenantId = getTenantIdFromContext(input.c);
  const issuer = buildRequestIssuerUrl(input.c.req.raw, input.c.env, tenantId);
  const response = await fetch(`${issuer}/introspect`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${btoa(
        `${introspectionClient.clientId}:${introspectionClient.clientSecret}`
      )}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({
      token: input.token,
      token_type_hint: 'access_token',
    }).toString(),
    signal: AbortSignal.timeout(5000),
  });

  if (!response.ok) {
    throw new Error(`Introspection failed with status ${response.status}`);
  }

  return JSON.parse(await readResponseTextWithLimit(response, 16 * 1024)) as IntrospectionResponse;
}

export function createProtectedCustomerProfileAuthorizer(
  expectedAudience: string
): DownstreamGrantServiceAuthorizer {
  return createDownstreamGrantServiceAuthorizer({
    expectedAudience,
    requiredResourceClass: USERINFO_CUSTOMER_PROFILE_RESOURCE_CLASS,
    requiredDetailClasses: [USERINFO_CUSTOMER_PROFILE_DETAIL_CLASS],
    requireFullAccess: false,
  });
}

export function createProtectedCustomerProfileRouter(
  options: ProtectedCustomerProfileRouteOptions = {}
) {
  const router = new Hono<{ Bindings: Env }>();

  router.use('/users/:userId', async (c, next) => {
    if (c.req.method !== 'PATCH') {
      return next();
    }
    const subjectUserId = c.req.param('userId');
    const actorResult = options.validateDelegatedWriteActor
      ? await options.validateDelegatedWriteActor({
          c,
          subjectUserId,
        })
      : await validateDelegatedWriteActorFromContext({
          c,
          audience: options.audience,
        });
    if (actorResult instanceof Response) {
      return actorResult;
    }
    const elevationRejection = rejectProductElevationToken(actorResult);
    if (elevationRejection) {
      return elevationRejection;
    }
    const subjectRejection = authorizeCustomerProfileWriteSubject(actorResult, subjectUserId);
    if (subjectRejection) {
      return subjectRejection;
    }
    (c as any).set('delegatedWriteActor', actorResult);
    (c as any).set('adminAuth', { userId: actorResult.actorId });
    return next();
  });

  router.patch(
    '/users/:userId',
    // Reserve the key before the handler runs: a step_up_required answer leaves the key retryable
    // (bound to the body), and only the reservation keeps two retries from both writing.
    requiredIdempotencyMiddleware({
      ttlSeconds: 300,
      redactFields: [],
      reserveBeforeExecution: true,
      failClosedOnStorageError: true,
    }),
    async (c) => {
      const actor = (c as any).get('delegatedWriteActor') as DelegatedWriteActorContext | undefined;
      if (!actor) {
        return noStoreJson(
          {
            error: 'server_error',
            error_description: 'Delegated write actor context is unavailable.',
          },
          500
        );
      }

      const subjectUserId = c.req.param('userId');
      const subjectRejection = authorizeCustomerProfileWriteSubject(actor, subjectUserId);
      if (subjectRejection) {
        return subjectRejection;
      }
      const body: unknown = await c.req.json<unknown>().catch(() => null);
      let envelope;
      try {
        envelope = parseDelegatedWriteEnvelope(body);
      } catch (error) {
        if (error instanceof DelegatedWriteEnvelopeError) {
          return createDelegatedWriteEnvelopeErrorResponse(error);
        }
        return invalidDelegatedWriteRequest('Delegated write body is invalid');
      }

      const update = normalizeCustomerProfileUpdateInput(envelope.input);
      if (update instanceof Response) {
        return update;
      }

      const idempotencyKey = c.req.header('Idempotency-Key') ?? undefined;
      const operationHash = await createStepUpOperationHash(
        createCustomerProfileDelegatedWriteOperation({
          subjectUserId,
          input: envelope.input,
          audit: envelope.audit,
        })
      );
      const tenantId = getTenantIdFromContext(c);
      const targetEmail =
        typeof update.email === 'string' && update.email.trim().length > 0
          ? update.email.trim().toLowerCase()
          : undefined;
      const targetPhone =
        typeof update.phone_number === 'string' && update.phone_number.trim().length > 0
          ? update.phone_number.trim()
          : undefined;

      const receipt = c.req.header('Authrim-Step-Up-Receipt');
      if (!receipt) {
        let emailRequiresVerification = targetEmail !== undefined;
        let phoneRequiresVerification = targetPhone !== undefined;
        if (targetEmail !== undefined || targetPhone !== undefined) {
          const profileLoader =
            options.loadProfile ??
            (options.updateProfile ? undefined : loadProtectedCustomerProfileFromEnv);
          if (profileLoader) {
            const currentProfile = await profileLoader({
              c,
              tenantId,
              userId: subjectUserId,
            });
            if (currentProfile) {
              emailRequiresVerification =
                targetEmail !== undefined &&
                targetEmail !== (currentProfile.email?.trim().toLowerCase() ?? null);
              phoneRequiresVerification =
                targetPhone !== undefined &&
                targetPhone !== (currentProfile.phoneNumber?.trim() ?? null);
            }
          }
        }

        if (emailRequiresVerification && phoneRequiresVerification) {
          markIdempotentResponseRetryable(c);
          return noStoreJson(
            {
              error: 'invalid_request',
              code: 'multiple_contact_changes_not_supported',
              error_description:
                'Changing both email and phone_number in a single request is not supported; update and verify each contact separately.',
            },
            400
          );
        }

        const verificationTargets: StepUpVerificationTargets | undefined = emailRequiresVerification
          ? { email: targetEmail }
          : phoneRequiresVerification
            ? { phone_number: targetPhone }
            : undefined;
        const acceptableMethods = {
          methods: emailRequiresVerification
            ? ['email_otp']
            : phoneRequiresVerification
              ? ['sms_otp']
              : ['reauth', 'email_otp'],
        };

        const stepUp = await issueStepUpToken(c.env, {
          tenantId,
          actorId: actor.actorId,
          subjectId: subjectUserId,
          operationHash,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          acceptableMethods,
          ...(verificationTargets ? { verificationTargets } : {}),
        });
        // Nothing was written: the client completes step-up and retries with this
        // Idempotency-Key, so the idempotency middleware must not replay this response to it.
        markIdempotentResponseRetryable(c);
        return createStepUpErrorResponse(
          {
            error: 'step_up_required',
            error_description: 'Step-up is required for this delegated write.',
            code: 'step_up_required',
            step_up: stepUp,
          },
          403
        );
      }

      let consumedReceipt;
      try {
        consumedReceipt = await consumeStepUpReceipt(c.env, {
          tenantId,
          actorId: actor.actorId,
          subjectId: subjectUserId,
          operationHash,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          receipt,
        });
      } catch (error) {
        // A refused receipt writes nothing either; a later retry with a valid one must run.
        markIdempotentResponseRetryable(c);
        if (error instanceof StepUpFlowError) {
          return stepUpFlowErrorToResponse(error);
        }
        return createStepUpErrorResponse(
          {
            error: 'step_up_required',
            error_description: 'Step-up receipt is invalid or expired.',
            code: 'step_up_required',
          },
          403
        );
      }

      if (consumedReceipt?.method === 'portal_confirm') {
        markIdempotentResponseRetryable(c);
        return createStepUpErrorResponse(
          {
            error: 'step_up_required',
            error_description:
              'Self-asserted portal confirmation is not accepted for customer profile updates.',
            code: 'step_up_required',
          },
          403
        );
      }

      const updater = options.updateProfile ?? updateProtectedCustomerProfileFromEnv;
      const updated = await updater({
        c,
        tenantId,
        subjectUserId,
        actor,
        update,
        audit: envelope.audit,
        verifiedTargets: consumedReceipt?.verified_targets,
      });
      if (updated instanceof Response) {
        // A pre-write refusal (for example, contact_verification_required) writes nothing; keep
        // the Idempotency-Key retryable so a subsequent target-verified receipt can apply the write.
        markIdempotentResponseRetryable(c);
        return updated;
      }
      if (!updated) {
        return noStoreJson(
          {
            error: 'not_found',
            error_description: 'Customer profile was not found.',
          },
          404
        );
      }

      const include = new Set(
        (c.req.query('include') ?? '')
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean)
      );

      c.header('Cache-Control', 'no-store');
      c.header('Pragma', 'no-cache');
      return c.json({
        customer_profile: buildRawProfile(updated),
        ...(include.has('actor') ? { actor: { id: actor.actorId } } : {}),
        ...(include.has('subject') ? { subject: { id: subjectUserId } } : {}),
        ...(include.has('audit') && envelope.audit ? { audit: envelope.audit } : {}),
      });
    }
  );

  router.use('/:userId', async (c, next) => {
    const env = c.env as Env | undefined;
    const expectedAudience = resolveProtectedCustomerProfileAudience(env, options.audience);
    const authorizer = createProtectedCustomerProfileAuthorizer(expectedAudience);
    const verifyTokenImpl =
      options.verifyToken ??
      (async ({ token, c: context }: { token: string; c: Context<{ Bindings: Env }> }) =>
        verifyProtectedCustomerProfileToken({
          token,
          c: context,
          audience: expectedAudience,
        }));
    const introspectTokenImpl =
      options.introspectToken ??
      (resolveProtectedCustomerProfileIntrospectionClient(env)
        ? async ({ token, c: context }: { token: string; c: Context<{ Bindings: Env }> }) =>
            introspectProtectedCustomerProfileToken({ token, c: context })
        : undefined);

    const middleware =
      createDownstreamGrantProtectedResourceMiddleware<ProtectedCustomerProfileResource>({
        authorizer,
        verifyToken: verifyTokenImpl,
        introspectToken: introspectTokenImpl,
        resolveResourceId(context) {
          return context.req.param('userId')!;
        },
        async loadResource({ c: context, resourceId }) {
          const tenantId = getTenantIdFromContext(context);
          const loader = options.loadProfile ?? loadProtectedCustomerProfileFromEnv;
          return loader({
            c: context,
            tenantId,
            userId: resourceId,
          });
        },
        async resolveRequiredResourceIds({ resourceId }) {
          return [resourceId];
        },
        async resolveRequiredDetailClasses() {
          return [USERINFO_CUSTOMER_PROFILE_DETAIL_CLASS];
        },
        async resolveLocalAuthorization({ decision, resourceId, resource }) {
          return {
            allowed:
              decision.context.targetSubjectId === resource.id &&
              decision.context.targetSubjectId === resourceId,
            reasonCode: 'subject_mismatch',
          };
        },
      });

    return middleware(c, next);
  });

  router.get('/:userId', (c) => {
    const context = getDownstreamGrantProtectedResourceContext<ProtectedCustomerProfileResource>(c);
    if (!context || !context.resource) {
      return c.json(
        {
          error: 'missing_context',
          error_description: 'Protected resource authorization context is unavailable.',
        },
        500
      );
    }

    const redactionLevel = getDownstreamGrantRedactionLevel({
      authorization: context.authorization,
      decision: context.decision,
      fallback: 'masked',
    });
    const profile = projectDownstreamGrantProtectedResource(
      {
        resource: context.resource,
        redactionLevel,
      },
      protectedCustomerProfileProjector
    );

    return c.json({
      profile,
      correlation_id: context.authorization.correlationId,
      redaction_level: redactionLevel satisfies ApprovalRedactionLevel,
      requires_online_check: context.authorization.requiresOnlineCheck,
      fail_closed: context.authorization.failClosed,
    });
  });

  return router;
}
