import type { Context } from 'hono';
import { getTenantIdFromContext, resolveTenantLoginOrigin, type Env } from '@authrim/ar-lib-core';
import { hasIngressOriginEvidence } from './browser-csrf';

const AUTHORIZATION_REQUEST_STRING_FIELDS = [
  'response_type',
  'client_id',
  'redirect_uri',
  'scope',
  'state',
  'nonce',
  'resource',
  'audience',
  'code_challenge',
  'code_challenge_method',
  'claims',
  'dpop_jkt',
  'par_request_uri',
  'authorization_details',
  'response_mode',
  'max_age',
  'prompt',
  'id_token_hint',
  'acr_values',
  'display',
  'ui_locales',
  'login_hint',
  'handoff',
  'acting_as',
  'error_uri',
  'cancel_uri',
] as const;

export const CONSENT_CONFIRMATION_COOKIE_NAME = 'authrim_consent_confirmation';

type AuthorizationRequestStringField = (typeof AUTHORIZATION_REQUEST_STRING_FIELDS)[number];

export type AuthorizationRequestSource = 'frontchannel' | 'par';

export type AuthorizationRequestContinuation = {
  source: AuthorizationRequestSource;
  authorization_server: 'default';
  issuer?: string;
  integrity_protected: boolean;
  /** The request came in a request object the client signed (verified). */
  request_object_signed?: true;
  /** The request came in a request object encrypted to this tenant. */
  request_object_encrypted?: true;
} & Partial<Record<AuthorizationRequestStringField, string>>;

function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

export function createAuthorizationRequestContinuation(
  metadata: Record<string, unknown>,
  overrides: Partial<Record<AuthorizationRequestStringField, string | undefined>> = {}
): AuthorizationRequestContinuation {
  const result: AuthorizationRequestContinuation = {
    source: metadata.authorization_request_source === 'par' ? 'par' : 'frontchannel',
    authorization_server: 'default',
    issuer: readString(metadata, 'issuer'),
    integrity_protected: metadata.authorization_request_integrity_protected === true,
    ...(metadata.authorization_request_signed === true ? { request_object_signed: true } : {}),
    ...(metadata.authorization_request_encrypted === true
      ? { request_object_encrypted: true }
      : {}),
  };

  for (const key of AUTHORIZATION_REQUEST_STRING_FIELDS) {
    const value = Object.prototype.hasOwnProperty.call(overrides, key)
      ? overrides[key]
      : readString(metadata, key);
    if (value !== undefined) {
      result[key] = value;
    }
  }

  return result;
}

export function parseAuthorizationRequestContinuation(
  value: unknown
): AuthorizationRequestContinuation | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

  const record = value as Record<string, unknown>;
  if (
    (record.source !== 'frontchannel' && record.source !== 'par') ||
    record.authorization_server !== 'default' ||
    typeof record.integrity_protected !== 'boolean' ||
    (record.request_object_signed !== undefined && record.request_object_signed !== true) ||
    (record.request_object_encrypted !== undefined && record.request_object_encrypted !== true)
  ) {
    return null;
  }

  const result: AuthorizationRequestContinuation = {
    source: record.source,
    authorization_server: 'default',
    integrity_protected: record.integrity_protected,
    ...(record.request_object_signed === true ? { request_object_signed: true } : {}),
    ...(record.request_object_encrypted === true ? { request_object_encrypted: true } : {}),
  };
  const issuer = readString(record, 'issuer');
  if (issuer) result.issuer = issuer;

  for (const key of AUTHORIZATION_REQUEST_STRING_FIELDS) {
    const value = record[key];
    if (value !== undefined && typeof value !== 'string') return null;
    if (typeof value === 'string') result[key] = value;
  }

  if (!result.response_type || !result.client_id || !result.redirect_uri || !result.scope) {
    return null;
  }

  return result;
}

/**
 * `browserOrigin`: where the browser that is to follow the URL keeps its cookies, when that is not
 * the issuer's host (continuationBrowserOrigin). The confirmation is bound to a cookie set on that
 * host, so the continuation must be requested there.
 */
export function buildAuthorizeContinuationUrl(
  metadata: Record<string, unknown>,
  confirmationChallengeId: string,
  fallbackIssuer: string,
  confirmationParameter = '_confirmation_challenge',
  browserOrigin?: string
): string {
  const issuer = browserOrigin || readString(metadata, 'issuer') || fallbackIssuer;
  const authorizeUrl = new URL('/authorize', issuer);
  authorizeUrl.searchParams.set(confirmationParameter, confirmationChallengeId);
  return authorizeUrl.toString();
}

/**
 * The tenant's login origin, when the request came through the login UI on a host of its own: the
 * browser then calls the API on that host, so the cookies the continuation is bound to are there
 * and not on the issuer's host, and that host serves /authorize too. The origin is the tenant's
 * configured one, never one a header names. Undefined on a runtime without such an ingress
 * (a client could send the marker there), otherwise, or when it cannot be resolved
 * (the issuer's host is used then, as before).
 */
export async function continuationBrowserOrigin(
  c: Context<{ Bindings: Env }>
): Promise<string | undefined> {
  // The marker is trusted only where an ingress removes a client-sent one and sets its own.
  if (!hasIngressOriginEvidence(c.env)) return undefined;
  if (c.req.header('x-authrim-ui-proxy') !== 'login-ui') return undefined;
  try {
    return await resolveTenantLoginOrigin(c.env, getTenantIdFromContext(c));
  } catch {
    return undefined;
  }
}
