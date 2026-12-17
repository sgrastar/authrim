/**
 * What an ID token carries for an app, whichever endpoint issues it: the token endpoint (code,
 * refresh, device, CIBA) and the authorization endpoint (implicit and hybrid flows, where the ID
 * token is returned from the front channel). One rule for both, so the sub an app sees for a user
 * is the same on every path:
 *
 *  1. the app's identity mapping (sub, claim mapping, Destination Profile consent filter,
 *     protocol and grant claims left alone, reserved sub refused),
 *  2. the information release approval the grant carries (information-release-consent.ts): the
 *     claims about the person it does not approve are left out, a required one stops the release,
 *  3. the grant claims: the consent generation, and the sealed account reference when the sub is
 *     not the user's id.
 *
 * The access token keeps the user's id as its sub on every path; only the ID token is mapped.
 */

import type { DatabaseAdapter } from '../db/adapter';
import type { ClientMetadata } from '../types/oidc';
import type { Env } from '../types/env';
import type { Logger } from '../utils/logger';
import {
  applyOIDCIdentityMapping,
  deriveOIDCSubject,
  OIDCIdentityMappingRuntimeError,
} from './oidc-identity-mapping';
import {
  scheduleIdentityMappingFailure,
  type IdentityMappingFailureContext,
} from './identity-mapping-failures';
import { applyReleaseApproval, RELEASE_APPROVAL_CLAIM } from './information-release-consent';
import { accessTokenConsentClaims } from './oauth-client-consent-revocation';
import {
  isSubjectReferenceAvailableForTenant,
  SUBJECT_ACCOUNT_CLAIM,
  SUBJECT_REFERENCE_CLAIM,
  sealSubjectReference,
} from './subject-reference';

/** The user × client grant an ID token is issued under. */
export interface IDTokenGrant {
  /** The user's id (the ID token's sub may be a pairwise or persistent identifier for it). */
  userId: string;
  /** The consent generation the grant was checked against. */
  consentGeneration: number;
  /**
   * The claim names this grant's information release was approved for (null: none, so no
   * information about the person is released).
   */
  releaseApproval: readonly string[] | null;
}

/** Why an ID token's claims could not be released, as an OAuth error the endpoint answers with. */
export interface IDTokenReleaseFailure {
  kind:
    | 'invalid_mapping'
    | 'mapping_failed'
    | 'consent_required'
    | 'consent_check_failed'
    | 'subject_reference_unavailable';
  error: 'invalid_client' | 'consent_required' | 'server_error';
  description: string;
  status: 400 | 500;
  /** An invalid_mapping whose cause is the infrastructure (a salt, key or lookup), not the mapping. */
  infrastructure?: boolean;
}

export type IDTokenReleaseResult =
  | { ok: true; claims: Record<string, unknown> }
  | { ok: false; failure: IDTokenReleaseFailure };

/** A mapped ID token, with the optional fields of the app's Destination Profile among its claims. */
export type MappedIDTokenResult =
  | { ok: true; claims: Record<string, unknown>; optional: Set<string> }
  | { ok: false; failure: IDTokenReleaseFailure };

export interface IDTokenReleaseContext {
  env: Env;
  /** The adapter the identity mapping reads the user's data through. */
  adapter: DatabaseAdapter;
  tenantId: string;
  clientId: string;
  clientMetadata: ClientMetadata;
  /** The request-bound lifetime for the optional failure counter write. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /**
   * The user's attributes an identity mapping reads, loaded for the user the ID token is for.
   * Called only when the mapping reads attributes the ID token's claims lack, with their names
   * (custom attributes among them): the loader reads just the standard attributes named
   * (standardUserAttributeNames), and nothing, so no profile or contact value is looked up, when
   * none is. Every path supplies it, so the same user is mapped the same way whatever scope or
   * response type the ID token was issued for.
   */
  loadUserAttributes: (
    userId: string,
    names: readonly string[]
  ) => Promise<Record<string, unknown> | null>;
  /** The endpoint's own module logger. */
  log: Pick<Logger, 'warn' | 'error'>;
}

/**
 * What the endpoint has already decided about the claims it hands over, when it assembles the
 * ID token's claims itself. The token endpoint's ID token carries only the protocol claims (the
 * scope claims are UserInfo's) and leaves this unset.
 */
export interface IDTokenClaimsCarried {
  /**
   * The standard claims in `claims` were authorized against the request (scopes, claims
   * parameter, client policy), so the app's Destination Profile does not ask them for their scope
   * again.
   */
  authorizedByRequest?: boolean;
  /**
   * Of the standard-or-scoped claims in `claims`, only these were authorized against the request
   * (when `authorizedByRequest` is not set, which covers all of them).
   */
  authorizedClaimNames?: readonly string[];
  /**
   * The ID token is the only carrier of the claims (response_type=id_token): the claims the
   * profile lists for UserInfo are released in it.
   */
  userInfoClaims?: boolean;
}

/**
 * Apply the app's identity mapping to an ID token's claims (its sub is the user's id). The mapping
 * reads the user's attributes, not only the claims this ID token happens to carry.
 */
export async function mapIDTokenClaims(
  ctx: IDTokenReleaseContext,
  claims: Record<string, unknown>,
  grantedScopes?: string[],
  carries?: IDTokenClaimsCarried
): Promise<MappedIDTokenResult> {
  const { clientId } = ctx;
  const userId = typeof claims.sub === 'string' ? claims.sub : '';
  const failureContext: IdentityMappingFailureContext = {};
  const optional = new Set<string>();
  try {
    const mapped = await applyOIDCIdentityMapping({
      adapter: ctx.adapter,
      env: ctx.env,
      tenantId: ctx.tenantId,
      clientId,
      failureContext,
      subjectType: ctx.clientMetadata.subject_type ?? 'public',
      sectorIdentifier: ctx.clientMetadata.sector_identifier_uri,
      redirectUris: ctx.clientMetadata.redirect_uris,
      selector: ctx.clientMetadata.identity_mapping,
      destinationSurface: 'id_token',
      grantedScopes,
      ...(carries?.authorizedByRequest ? { claimsAuthorizedByRequest: true } : {}),
      ...(carries?.authorizedClaimNames
        ? { authorizedClaimNames: carries.authorizedClaimNames }
        : {}),
      ...(carries?.userInfoClaims ? { userInfoClaimsInIdToken: true } : {}),
      claims,
      releaseOptionalOut: optional,
      ...(userId ? { sourceAttributes: (names) => ctx.loadUserAttributes(userId, names) } : {}),
    });
    return { ok: true, claims: mapped.claims, optional };
  } catch (error) {
    return { ok: false, failure: idTokenMappingFailure(ctx, error, failureContext) };
  }
}

/**
 * The failure of an identity mapping for an app's tokens: the scalar failure is recorded (once)
 * and the request answered with the mapping's error (invalid_client for a configuration that
 * cannot be used, server_error otherwise).
 */
function idTokenMappingFailure(
  ctx: IDTokenReleaseContext,
  error: unknown,
  failureContext: IdentityMappingFailureContext
): IDTokenReleaseFailure {
  const { clientId } = ctx;
  failureContext.code ??=
    error instanceof OIDCIdentityMappingRuntimeError ? error.details.code : 'mapping_failed';
  try {
    scheduleIdentityMappingFailure({
      env: ctx.env,
      tenantId: ctx.tenantId,
      clientId,
      failure: failureContext,
      waitUntil: ctx.waitUntil,
    });
  } catch {
    // Recording a failure must preserve the issuance error even if scheduling itself throws.
  }
  ctx.log.error('Failed to apply OIDC identity mapping for ID token', { clientId }, error as Error);
  if (error instanceof OIDCIdentityMappingRuntimeError) {
    return {
      kind: 'invalid_mapping',
      error: 'invalid_client',
      description: 'Client identity mapping configuration is invalid',
      status: 400,
      ...(error.details.infrastructure ? { infrastructure: true } : {}),
    };
  }
  return {
    kind: 'mapping_failed',
    error: 'server_error',
    description: 'Failed to apply identity mapping',
    status: 500,
  };
}

/**
 * The sub this app's ID tokens carry for the user (their id, a pairwise sub, or what its identity
 * mapping issues), for checking a claims parameter's `sub` constraint before the ID token's claims
 * are made. Throws when it cannot be derived (the caller fails the request).
 */
export async function deriveIDTokenSubject(
  ctx: IDTokenReleaseContext,
  userId: string,
  failureContext?: IdentityMappingFailureContext
): Promise<string> {
  return deriveOIDCSubject({
    ...(failureContext ? { failureContext } : {}),
    adapter: ctx.adapter,
    env: ctx.env,
    tenantId: ctx.tenantId,
    clientId: ctx.clientId,
    subjectType: ctx.clientMetadata.subject_type ?? 'public',
    sectorIdentifier: ctx.clientMetadata.sector_identifier_uri,
    redirectUris: ctx.clientMetadata.redirect_uris,
    selector: ctx.clientMetadata.identity_mapping,
    destinationSurface: 'id_token',
    claims: { sub: userId },
    sourceAttributes: (names) => ctx.loadUserAttributes(userId, names),
  });
}

/**
 * Hold an ID token's claims to the information release approval its grant carries: claims about
 * the person it does not approve are left out; a required one it does not approve refuses the ID
 * token (`consent_required`, so the app asks for authorization again, where the person is asked).
 * The claims returned are the ones to put in the ID token.
 */
export function enforceIDTokenAttributeRelease(
  ctx: Pick<IDTokenReleaseContext, 'clientId' | 'log'>,
  approval: readonly string[] | null,
  claims: Record<string, unknown>,
  optional: ReadonlySet<string>
): IDTokenReleaseResult {
  const held = applyReleaseApproval(claims, optional, approval);
  if (held.ok) return { ok: true, claims: held.claims };
  ctx.log.warn('OIDC ID token claim release is not approved', {
    clientId: ctx.clientId,
    missing: held.missing.length,
  });
  return {
    ok: false,
    failure: {
      kind: 'consent_required',
      error: 'consent_required',
      description: 'User consent is required before releasing ID token claims',
      status: 400,
    },
  };
}

/**
 * Why an ID token whose sub is not the user's id could not be issued: the key to seal its account
 * reference is not available. Without the reference the sub would name whichever account has that
 * id, so the ID token is refused rather than issued without it.
 */
export class IDTokenSubjectReferenceUnavailableError extends Error {
  constructor() {
    super('subject_reference_key_unavailable');
    this.name = 'IDTokenSubjectReferenceUnavailableError';
  }
}

/**
 * The grant claims an ID token carries, so a Token Exchange of it is held to its consent like the
 * access tokens of the grant: the consent generation, and the account its sub names: the mark that
 * the sub is the user's id, or, when an identity mapping chose another sub, the sealed reference to
 * the user's account. Throws IDTokenSubjectReferenceUnavailableError when a reference is needed and
 * the key to seal it is not available.
 */
export async function idTokenGrantClaims(
  env: Env,
  tenantId: string,
  clientId: string,
  claims: Record<string, unknown>,
  grant: IDTokenGrant
): Promise<Record<string, unknown>> {
  const consentClaims = {
    ...accessTokenConsentClaims({
      generation: grant.consentGeneration,
      consentClientId: clientId,
      tokenClientId: clientId,
    }),
    // So a Token Exchange of this ID token by the same app keeps the same approval.
    [RELEASE_APPROVAL_CLAIM]: [...(grant.releaseApproval ?? [])],
  };
  if (claims.sub === grant.userId) return { ...consentClaims, [SUBJECT_ACCOUNT_CLAIM]: true };
  if (!(await isSubjectReferenceAvailableForTenant(env, tenantId))) {
    throw new IDTokenSubjectReferenceUnavailableError();
  }
  return {
    ...consentClaims,
    [SUBJECT_REFERENCE_CLAIM]: await sealSubjectReference(
      env,
      { tenantId, clientId },
      grant.userId
    ),
  };
}

/**
 * The subject claims of an access or refresh token the app receives: the sub its ID tokens carry
 * (`issuedSub`: pairwise, or what its identity mapping issues), and, when that is not the user's
 * id, the sealed reference to the account (the same one an ID token carries) so only this server
 * can tell which account the token is for. The reference is bound to the tenant and `clientId`
 * (the client whose consent the token is granted under). `{ sub: userId }` alone when the app is
 * given the user's id. Throws IDTokenSubjectReferenceUnavailableError when a reference is needed
 * and cannot be sealed: the token is not issued with the user's id in its place.
 */
export async function issuedSubjectClaims(
  env: Env,
  binding: { tenantId: string; clientId: string },
  issuedSub: string,
  accountUserId: string
): Promise<{ sub: string; authrim_subject_ref?: string }> {
  if (issuedSub === accountUserId) return { sub: accountUserId };
  if (!(await isSubjectReferenceAvailableForTenant(env, binding.tenantId))) {
    throw new IDTokenSubjectReferenceUnavailableError();
  }
  return {
    sub: issuedSub,
    [SUBJECT_REFERENCE_CLAIM]: await sealSubjectReference(env, binding, accountUserId),
  };
}

/**
 * Everything an ID token issued from the front channel carries beyond its protocol claims: the
 * identity mapping, the attribute release consent and the grant claims, in the token endpoint's
 * order. `claims` is the ID token as built from the grant (its sub is the user's id).
 */
export async function releaseIDTokenClaims(
  ctx: IDTokenReleaseContext,
  input: {
    claims: Record<string, unknown>;
    grantedScopes?: string[];
    grant: IDTokenGrant;
    carries?: IDTokenClaimsCarried;
  }
): Promise<IDTokenReleaseResult> {
  const mapped = await mapIDTokenClaims(ctx, input.claims, input.grantedScopes, input.carries);
  if (!mapped.ok) return mapped;
  const released = enforceIDTokenAttributeRelease(
    ctx,
    input.grant.releaseApproval,
    mapped.claims,
    mapped.optional
  );
  if (!released.ok) return released;
  let grantClaims: Record<string, unknown>;
  try {
    grantClaims = await idTokenGrantClaims(
      ctx.env,
      ctx.tenantId,
      ctx.clientId,
      released.claims,
      input.grant
    );
  } catch (error) {
    if (!(error instanceof IDTokenSubjectReferenceUnavailableError)) throw error;
    ctx.log.error('ID token sub is mapped but its account reference cannot be sealed', {
      clientId: ctx.clientId,
    });
    return {
      ok: false,
      failure: {
        kind: 'subject_reference_unavailable',
        error: 'server_error',
        description: 'Failed to issue the ID token',
        status: 500,
      },
    };
  }
  return { ok: true, claims: { ...released.claims, ...grantClaims } };
}

/**
 * The sub the app receives for the user in every token (no openid scope needed), derived once
 * before any token is signed. A failure is recorded as a mapping failure (once) and answered as
 * the ID token's mapping failures are; no token carries the user's id in its place.
 */
export async function deriveIssuedSubject(
  ctx: IDTokenReleaseContext,
  userId: string
): Promise<{ ok: true; sub: string } | { ok: false; failure: IDTokenReleaseFailure }> {
  const failureContext: IdentityMappingFailureContext = {};
  try {
    return { ok: true, sub: await deriveIDTokenSubject(ctx, userId, failureContext) };
  } catch (error) {
    return { ok: false, failure: idTokenMappingFailure(ctx, error, failureContext) };
  }
}

type AttributeRead = Promise<Record<string, unknown> | null>;
const attributeReads = new WeakMap<object, Map<string, AttributeRead>>();

/**
 * Reads of the user's attributes an identity mapping needs, made once for a request: the sub the
 * tokens carry is derived before they are signed and the ID token's mapping reads the same
 * attributes again. `requestKey` is the request object; `scope` tells the apps and users apart.
 */
export function readAttributesOncePerRequest(
  requestKey: object,
  scope: string,
  read: () => Promise<Record<string, unknown> | null>
): Promise<Record<string, unknown> | null> {
  const reads = attributeReads.get(requestKey) ?? new Map<string, AttributeRead>();
  attributeReads.set(requestKey, reads);
  const known = reads.get(scope);
  if (known) return known;
  const started = read();
  reads.set(scope, started);
  return started;
}
