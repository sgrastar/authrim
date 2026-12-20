/**
 * VP Response Route
 *
 * Receives the VP token from the wallet via direct_post.
 * Verifies the VP and extracts claims.
 *
 * Uses region-aware sharding for Durable Object routing:
 * - Request ID format: g{gen}:{region}:{shard}:vp_{uuid}
 * - Self-routing: shard info embedded in ID, no external lookup needed
 * - Region-aware DO placement with locationHint
 */

import { isConfiguredShard } from '../../utils/configured-shard';
import type { Context } from 'hono';
import type { Env, VPRequestState } from '../../types';
import {
  createErrorResponse,
  AR_ERROR_CODES,
  getLogger,
  getTenantIdFromContext,
  base64UrlToBytes,
} from '@authrim/ar-lib-core';
import { calculateJwkThumbprint, type JWK } from 'jose';
import { verifyVPToken } from '../services/vp-verifier';
import { getVPRequestStoreById } from '../../utils/vp-request-sharding';
import { sha256Base64url } from '../../utils/crypto';
import { decryptHaipLoginResponse } from '../haip-login/haip-login-protocol';

interface VPResponseRequest {
  /** VP token (SD-JWT VC string or OID4VP 1.0 DCQL object mapping query ID to token(s)) */
  vp_token?: unknown;

  /** Encrypted JWE response for direct_post.jwt */
  response?: string;

  /** State parameter (echoed from authorization request) */
  state?: string;

  /** Presentation submission */
  presentation_submission?: object;
}

/** Extract a single SD-JWT VC string from either a string vp_token or an OID4VP 1.0 DCQL map. */
function extractSingleVpTokenString(
  rawVpToken: unknown,
  dcqlQuery?: VPRequestState['dcqlQuery']
): string | null {
  if (typeof rawVpToken === 'string') {
    const trimmed = rawVpToken.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (rawVpToken && typeof rawVpToken === 'object' && !Array.isArray(rawVpToken)) {
    const map = rawVpToken as Record<string, unknown>;
    const expectedId = (dcqlQuery as { credentials?: Array<{ id?: string }> } | undefined)
      ?.credentials?.[0]?.id;
    const entry = expectedId !== undefined ? map[expectedId] : Object.values(map)[0];
    if (typeof entry === 'string' && entry.trim().length > 0) return entry.trim();
    if (Array.isArray(entry) && entry.length === 1 && typeof entry[0] === 'string') {
      const trimmed = entry[0].trim();
      return trimmed.length > 0 ? trimmed : null;
    }
  }
  return null;
}

type ExtractedMdocClaimsResult =
  | {
      ok: true;
      value?: {
        claims: Array<{
          id?: string;
          namespace: string;
          elementIdentifier: string;
          values?: unknown[];
        }>;
        claimSets?: string[][];
      };
    }
  | { ok: false; error: string };

/**
 * Extract requested (namespace, elementIdentifier) claims and optional claim_sets from an
 * mso_mdoc DCQL query. Rejects malformed claim paths or claim_sets instead of silently dropping them.
 */
export function extractRequestedMdocClaims(
  dcqlQuery?: VPRequestState['dcqlQuery']
): ExtractedMdocClaimsResult {
  if (dcqlQuery === undefined) return { ok: true };
  if (!dcqlQuery || typeof dcqlQuery !== 'object' || Array.isArray(dcqlQuery)) {
    return { ok: false, error: 'Malformed DCQL query object' };
  }
  if (!Object.keys(dcqlQuery).every((k) => k === 'credentials')) {
    return { ok: false, error: 'Unsupported top-level DCQL query property' };
  }
  const creds = dcqlQuery.credentials;
  if (!Array.isArray(creds) || creds.length !== 1) {
    return {
      ok: false,
      error: 'Only single-credential DCQL queries are supported',
    };
  }
  const cred = creds[0];
  if (!cred || typeof cred !== 'object' || Array.isArray(cred)) {
    return { ok: false, error: 'Malformed DCQL credential query' };
  }
  const allowedCredentialKeys =
    cred.format === 'mso_mdoc'
      ? new Set(['id', 'format', 'meta', 'claims', 'claim_sets', 'trusted_authorities'])
      : new Set(['id', 'format', 'meta', 'claims', 'trusted_authorities']);
  if (!Object.keys(cred).every((k) => allowedCredentialKeys.has(k))) {
    return { ok: false, error: 'Unsupported DCQL credential query property' };
  }
  const dcqlIdPattern = /^[A-Za-z0-9_-]+$/u;
  const auths = (cred as { trusted_authorities?: unknown }).trusted_authorities;
  if (auths !== undefined) {
    if (!Array.isArray(auths) || auths.length !== 1) {
      return { ok: false, error: 'Malformed DCQL trusted_authorities (expected single aki entry)' };
    }
    const entry = auths[0] as unknown;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: 'Malformed DCQL trusted_authorities entry' };
    }
    const entryObj = entry as Record<string, unknown>;
    if (
      entryObj.type !== 'aki' ||
      !Object.keys(entryObj).every((k) => k === 'type' || k === 'values')
    ) {
      return { ok: false, error: 'Unsupported DCQL trusted_authorities entry (expected aki)' };
    }
    const isCanonicalBase64Url = (v: unknown): v is string => {
      if (typeof v !== 'string' || v.length === 0 || v.length % 4 === 1) return false;
      if (!/^[A-Za-z0-9_-]+$/u.test(v)) return false;
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
      const lastVal = alphabet.indexOf(v[v.length - 1]);
      if (v.length % 4 === 2 && (lastVal & 0x0f) !== 0) return false;
      if (v.length % 4 === 3 && (lastVal & 0x03) !== 0) return false;
      return true;
    };
    if (
      !Array.isArray(entryObj.values) ||
      entryObj.values.length === 0 ||
      !entryObj.values.every(isCanonicalBase64Url)
    ) {
      return {
        ok: false,
        error: 'DCQL trusted_authorities requires non-empty canonical base64url AKI values',
      };
    }
  }
  if (cred.format !== 'mso_mdoc') {
    if (cred.format !== 'dc+sd-jwt') {
      return {
        ok: false,
        error: 'Unsupported DCQL credential format (expected dc+sd-jwt or mso_mdoc)',
      };
    }
    if (typeof cred.id !== 'string' || !dcqlIdPattern.test(cred.id)) {
      return {
        ok: false,
        error: 'dc+sd-jwt DCQL credential query requires a valid id ([A-Za-z0-9_-]+)',
      };
    }
    if (cred.meta !== undefined) {
      if (
        !cred.meta ||
        typeof cred.meta !== 'object' ||
        Array.isArray(cred.meta) ||
        !Object.keys(cred.meta).every((k) => k === 'vct_values')
      ) {
        return { ok: false, error: 'Malformed dc+sd-jwt DCQL meta object' };
      }
      if (cred.meta.vct_values !== undefined) {
        if (
          !Array.isArray(cred.meta.vct_values) ||
          cred.meta.vct_values.length === 0 ||
          !cred.meta.vct_values.every((v) => typeof v === 'string' && v.length > 0)
        ) {
          return { ok: false, error: 'Malformed dc+sd-jwt DCQL meta.vct_values' };
        }
      }
    }
    if (cred.claim_sets !== undefined) {
      return { ok: false, error: 'DCQL claim_sets is only supported for mso_mdoc credentials' };
    }
    if (cred.claims !== undefined) {
      if (!Array.isArray(cred.claims) || cred.claims.length === 0) {
        return { ok: false, error: 'Malformed or empty DCQL claims array for dc+sd-jwt' };
      }
      const sdJwtClaimIds = new Set<string>();
      for (const cl of cred.claims) {
        if (!cl || typeof cl !== 'object' || Array.isArray(cl)) {
          return { ok: false, error: 'Malformed DCQL claim entry for dc+sd-jwt' };
        }
        if ((cl as { values?: unknown }).values !== undefined) {
          return {
            ok: false,
            error: 'DCQL claim values is only supported for mso_mdoc credentials',
          };
        }
        if (!Object.keys(cl).every((k) => k === 'id' || k === 'path')) {
          return { ok: false, error: 'Unsupported DCQL claim property for dc+sd-jwt' };
        }
        if (
          !Array.isArray(cl.path) ||
          cl.path.length === 0 ||
          typeof cl.path[0] !== 'string' ||
          cl.path[0].length === 0 ||
          !cl.path
            .slice(1)
            .every(
              (seg) =>
                (typeof seg === 'string' && seg.length > 0) ||
                (typeof seg === 'number' && Number.isSafeInteger(seg) && seg >= 0) ||
                seg === null
            )
        ) {
          return { ok: false, error: 'Malformed dc+sd-jwt DCQL claim path' };
        }
        if (cl.id !== undefined) {
          if (typeof cl.id !== 'string' || !dcqlIdPattern.test(cl.id)) {
            return { ok: false, error: 'Malformed DCQL claim ID for dc+sd-jwt' };
          }
          if (sdJwtClaimIds.has(cl.id)) {
            return { ok: false, error: 'Duplicate DCQL claim ID for dc+sd-jwt' };
          }
          sdJwtClaimIds.add(cl.id);
        }
      }
    }
    return { ok: true };
  }
  if (typeof cred.id !== 'string' || !dcqlIdPattern.test(cred.id)) {
    return {
      ok: false,
      error: 'mso_mdoc DCQL credential query requires a valid id ([A-Za-z0-9_-]+)',
    };
  }
  if (
    !cred.meta ||
    typeof cred.meta !== 'object' ||
    Array.isArray(cred.meta) ||
    !Object.keys(cred.meta).every((k) => k === 'doctype_value') ||
    typeof cred.meta.doctype_value !== 'string' ||
    cred.meta.doctype_value.length === 0
  ) {
    return { ok: false, error: 'mso_mdoc DCQL credential query requires meta.doctype_value' };
  }
  if (cred.claims === undefined) {
    if (cred.claim_sets !== undefined) {
      return { ok: false, error: 'DCQL claim_sets requires claims to be present' };
    }
    return { ok: true };
  }
  if (!Array.isArray(cred.claims) || cred.claims.length === 0) {
    return { ok: false, error: 'Malformed or empty DCQL claims array for mso_mdoc' };
  }
  const claims: Array<{
    id?: string;
    namespace: string;
    elementIdentifier: string;
    values?: unknown[];
  }> = [];
  const claimIds = new Set<string>();
  let allClaimsHaveIds = true;
  const isPermittedDcqlScalar = (v: unknown): boolean =>
    typeof v === 'string' ||
    (typeof v === 'number' && Number.isSafeInteger(v)) ||
    typeof v === 'boolean';
  const mdocSegmentPattern = /^[A-Za-z0-9_.:-]{1,128}$/u;
  const allowedMdocClaimKeys = new Set(['id', 'path', 'values', 'intent_to_retain']);
  for (const claim of cred.claims) {
    if (!claim || typeof claim !== 'object' || Array.isArray(claim)) {
      return { ok: false, error: 'Malformed DCQL claim entry for mso_mdoc' };
    }
    if (!Object.keys(claim).every((k) => allowedMdocClaimKeys.has(k))) {
      return { ok: false, error: 'Unsupported DCQL claim property for mso_mdoc' };
    }
    const intentToRetain = (claim as { intent_to_retain?: unknown }).intent_to_retain;
    if (intentToRetain !== undefined && typeof intentToRetain !== 'boolean') {
      return { ok: false, error: 'Malformed DCQL intent_to_retain for mso_mdoc' };
    }
    if (
      !Array.isArray(claim.path) ||
      claim.path.length !== 2 ||
      typeof claim.path[0] !== 'string' ||
      !mdocSegmentPattern.test(claim.path[0]) ||
      typeof claim.path[1] !== 'string' ||
      !mdocSegmentPattern.test(claim.path[1])
    ) {
      return {
        ok: false,
        error: 'Malformed mso_mdoc DCQL claim path (expected [namespace, element])',
      };
    }
    if (claim.id !== undefined) {
      if (typeof claim.id !== 'string' || !dcqlIdPattern.test(claim.id)) {
        return { ok: false, error: 'Malformed DCQL claim ID for mso_mdoc' };
      }
      if (claimIds.has(claim.id)) {
        return { ok: false, error: 'Duplicate DCQL claim ID for mso_mdoc' };
      }
      claimIds.add(claim.id);
    } else {
      allClaimsHaveIds = false;
    }
    if (claim.values !== undefined) {
      if (
        !Array.isArray(claim.values) ||
        claim.values.length === 0 ||
        !claim.values.every(isPermittedDcqlScalar)
      ) {
        return { ok: false, error: 'Malformed DCQL values constraint for mso_mdoc' };
      }
    }
    claims.push({
      ...(typeof claim.id === 'string' ? { id: claim.id } : {}),
      namespace: claim.path[0],
      elementIdentifier: claim.path[1],
      ...(claim.values !== undefined ? { values: claim.values } : {}),
    });
  }
  // Reject queries whose flattened claim names collide (e.g. ['a','x'], ['b','x'], ['c','a.x']).
  const elemNamespaces = new Map<string, Set<string>>();
  for (const c of claims) {
    let nsSet = elemNamespaces.get(c.elementIdentifier);
    if (!nsSet) {
      nsSet = new Set<string>();
      elemNamespaces.set(c.elementIdentifier, nsSet);
    }
    nsSet.add(c.namespace);
  }
  const flattenedKeys = new Set<string>();
  const seenPairs = new Set<string>();
  for (const c of claims) {
    const pairKey = `${c.namespace}\0${c.elementIdentifier}`;
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    const flatKey =
      (elemNamespaces.get(c.elementIdentifier)?.size ?? 0) > 1
        ? `${c.namespace}.${c.elementIdentifier}`
        : c.elementIdentifier;
    if (!/^[A-Za-z0-9_.:-]{1,128}$/u.test(flatKey)) {
      return { ok: false, error: 'Unsupported mso_mdoc DCQL claim name characters or length' };
    }
    if (flattenedKeys.has(flatKey)) {
      return { ok: false, error: 'Ambiguous mso_mdoc DCQL claim names after namespace flattening' };
    }
    flattenedKeys.add(flatKey);
  }
  let claimSets: string[][] | undefined;
  if (cred.claim_sets !== undefined) {
    if (!allClaimsHaveIds) {
      return { ok: false, error: 'Every DCQL claim must have an id when claim_sets is present' };
    }
    if (!Array.isArray(cred.claim_sets) || cred.claim_sets.length === 0) {
      return { ok: false, error: 'Malformed DCQL claim_sets for mso_mdoc' };
    }
    const parsedSets: string[][] = [];
    for (const set of cred.claim_sets) {
      if (
        !Array.isArray(set) ||
        set.length === 0 ||
        !set.every((item): item is string => typeof item === 'string' && claimIds.has(item)) ||
        new Set(set).size !== set.length
      ) {
        return {
          ok: false,
          error: 'DCQL claim_sets references missing, duplicate, or invalid claim ID',
        };
      }
      parsedSets.push(set);
    }
    claimSets = parsedSets;
  }
  return {
    ok: true,
    value: {
      claims,
      ...(claimSets ? { claimSets } : {}),
    },
  };
}

/** Extract expected VCT values from the request's DCQL query, if any. */
function extractExpectedVcts(dcqlQuery?: VPRequestState['dcqlQuery']): string[] | undefined {
  const vcts = (
    dcqlQuery as { credentials?: Array<{ meta?: { vct_values?: unknown } }> } | undefined
  )?.credentials?.[0]?.meta?.vct_values;
  if (!Array.isArray(vcts)) return undefined;
  const strings = vcts.filter((v): v is string => typeof v === 'string' && v.length > 0);
  return strings.length > 0 ? strings : undefined;
}

/** Extract expected ISO/IEC 18013-5 doctype from the request's DCQL query, if any. */
function extractExpectedDocType(dcqlQuery?: VPRequestState['dcqlQuery']): string | undefined {
  const cred = (
    dcqlQuery as
      | { credentials?: Array<{ format?: unknown; meta?: { doctype_value?: unknown } }> }
      | undefined
  )?.credentials?.[0];
  if (cred?.format !== 'mso_mdoc') return undefined;
  const doctype = cred.meta?.doctype_value;
  return typeof doctype === 'string' && doctype.length > 0 ? doctype : undefined;
}

function extractExpectedAuthorityKeyIds(
  dcqlQuery?: VPRequestState['dcqlQuery']
): string[] | undefined {
  const cred = dcqlQuery?.credentials?.[0] as
    | { trusted_authorities?: Array<{ type?: unknown; values?: unknown }> }
    | undefined;
  const entry = cred?.trusted_authorities?.[0];
  if (
    entry?.type === 'aki' &&
    Array.isArray(entry.values) &&
    entry.values.length > 0 &&
    entry.values.every((v): v is string => typeof v === 'string' && v.length > 0)
  ) {
    return entry.values;
  }
  return undefined;
}

function extractRequestedSdJwtClaimPaths(
  dcqlQuery?: VPRequestState['dcqlQuery']
): Array<Array<string | number | null>> | undefined {
  const cred = dcqlQuery?.credentials?.[0];
  if (
    !cred ||
    cred.format !== 'dc+sd-jwt' ||
    !Array.isArray(cred.claims) ||
    cred.claims.length === 0
  ) {
    return undefined;
  }
  const paths: Array<Array<string | number | null>> = [];
  for (const cl of cred.claims) {
    if (cl && typeof cl === 'object' && Array.isArray(cl.path) && cl.path.length > 0) {
      paths.push(cl.path);
    }
  }
  return paths.length > 0 ? paths : undefined;
}

async function computeEncryptionKeyThumbprintBytes(privateJwk?: JWK): Promise<Uint8Array | null> {
  if (!privateJwk) return null;
  try {
    const thumbprint = await calculateJwkThumbprint(privateJwk, 'sha256');
    return base64UrlToBytes(thumbprint);
  } catch {
    return null;
  }
}

/**
 * POST /vp/response
 *
 * Receives the VP token from the wallet.
 * Verifies the SD-JWT VC and Key Binding JWT.
 */
export async function vpResponseRoute(c: Context<{ Bindings: Env }>): Promise<Response> {
  const log = getLogger(c).module('VC-VERIFIER');
  let reservation:
    | { stub: DurableObjectStub; id: string; tenantId: string; reservationId: string }
    | undefined;
  try {
    // Parse form data or JSON
    let body: VPResponseRequest;
    const contentType = c.req.header('Content-Type') || '';

    if (contentType.includes('application/x-www-form-urlencoded')) {
      const formData = await c.req.parseBody();

      // SECURITY: Safely parse presentation_submission JSON
      let presentationSubmission: object | undefined;
      if (formData['presentation_submission']) {
        try {
          presentationSubmission = JSON.parse(
            formData['presentation_submission'] as string
          ) as object;
        } catch {
          return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
        }
      }

      let parsedVpToken: unknown = formData['vp_token'];
      if (typeof parsedVpToken === 'string' && parsedVpToken.trim().startsWith('{')) {
        try {
          parsedVpToken = JSON.parse(parsedVpToken);
        } catch {
          // Keep raw string if not valid JSON
        }
      }

      body = {
        vp_token: parsedVpToken,
        response: typeof formData['response'] === 'string' ? formData['response'] : undefined,
        state: typeof formData['state'] === 'string' ? formData['state'] : undefined,
        presentation_submission: presentationSubmission,
      };
    } else {
      body = await c.req.json<VPResponseRequest>();
    }

    const isEncryptedResponse =
      typeof body.response === 'string' && body.response.trim().length > 0;
    const pathRequestId = typeof c.req.param === 'function' ? c.req.param('id') : undefined;

    if (!isEncryptedResponse) {
      // Validate vp_token (non-empty string or non-empty DCQL map)
      if (extractSingleVpTokenString(body.vp_token) === null) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
          variables: { field: 'vp_token' },
        });
      }
    }

    // Look up the VP request by path :id (direct_post.jwt) or state (direct_post)
    const requestId = isEncryptedResponse ? pathRequestId : body.state;
    if (!requestId) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'state' },
      });
    }

    // Get the DO stub using region-aware sharding (self-routing from ID)
    const tenantId = getTenantIdFromContext(c);
    const { stub, resolution } = getVPRequestStoreById(c.env, requestId, tenantId);
    if (!(await isConfiguredShard(c.env, tenantId, resolution))) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
    const fingerprintSource = isEncryptedResponse
      ? (body.response ?? '')
      : typeof body.vp_token === 'string'
        ? body.vp_token
        : JSON.stringify(body.vp_token);
    const reserveResponse = await stub.fetch(
      new Request('https://internal/reserve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: requestId,
          tenantId,
          responseFingerprint: await sha256Base64url(fingerprintSource),
          now: Date.now(),
        }),
      })
    );
    const reserveResult = reserveResponse.ok
      ? ((await reserveResponse.json()) as {
          reserved: boolean;
          reservationId?: string;
          request?: VPRequestState;
        })
      : null;
    if (!reserveResult?.reserved || !reserveResult.reservationId || !reserveResult.request) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
    const vpRequest = reserveResult.request;
    reservation = { stub, id: requestId, tenantId, reservationId: reserveResult.reservationId };

    let rawVpToken: unknown = body.vp_token;
    if (vpRequest.responseMode === 'direct_post.jwt') {
      if (!isEncryptedResponse || !vpRequest.encryptionPrivateJwk || !vpRequest.encryptionKeyId) {
        await stub.fetch(
          new Request('https://internal/fail', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: requestId,
              tenantId,
              reservationId: reservation.reservationId,
              errorCode: 'invalid_response',
              errorDescription: 'Encrypted response is required for direct_post.jwt',
            }),
          })
        );
        reservation = undefined;
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
      }
      try {
        rawVpToken = await decryptHaipLoginResponse(
          body.response,
          JSON.stringify(vpRequest.encryptionPrivateJwk),
          { state: vpRequest.id, encryptionKid: vpRequest.encryptionKeyId }
        );
      } catch (err) {
        await stub.fetch(
          new Request('https://internal/fail', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: requestId,
              tenantId,
              reservationId: reservation.reservationId,
              errorCode: 'invalid_response',
              errorDescription: err instanceof Error ? err.message : 'Decryption failed',
            }),
          })
        );
        reservation = undefined;
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
      }
    }

    const vpTokenString = extractSingleVpTokenString(rawVpToken, vpRequest.dcqlQuery);
    if (!vpTokenString) {
      await stub.fetch(
        new Request('https://internal/fail', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: requestId,
            tenantId,
            reservationId: reservation.reservationId,
            errorCode: 'invalid_vp_token',
            errorDescription: 'VP token missing or unsupported format',
          }),
        })
      );
      reservation = undefined;
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // Verify the VP token
    const expectedDocType = extractExpectedDocType(vpRequest.dcqlQuery);
    const extractedMdocClaims = expectedDocType
      ? extractRequestedMdocClaims(vpRequest.dcqlQuery)
      : { ok: true as const };
    if (!extractedMdocClaims.ok) {
      const failResponse = await stub.fetch(
        new Request('https://internal/fail', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: requestId,
            tenantId,
            reservationId: reservation.reservationId,
            errorCode: 'invalid_dcql_query',
            errorDescription: extractedMdocClaims.error,
          }),
        })
      );
      const failed = failResponse.ok
        ? ((await failResponse.json()) as { failed?: boolean }).failed
        : false;
      if (!failed) throw new Error('vp_response_failure_transition_failed');
      reservation = undefined;
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
    const requestedMdocClaims = extractedMdocClaims.value;
    const requestedSdJwtClaimPaths = !expectedDocType
      ? extractRequestedSdJwtClaimPaths(vpRequest.dcqlQuery)
      : undefined;
    const expectedAuthorityKeyIds = extractExpectedAuthorityKeyIds(vpRequest.dcqlQuery);
    const jwkThumbprintBytes = expectedDocType
      ? await computeEncryptionKeyThumbprintBytes(vpRequest.encryptionPrivateJwk as JWK | undefined)
      : null;
    const verificationResult = await verifyVPToken(c.env, vpTokenString, {
      nonce: vpRequest.nonce,
      audience: vpRequest.clientId,
      tenantId: vpRequest.tenantId,
      expectedVcts: extractExpectedVcts(vpRequest.dcqlQuery),
      ...(expectedAuthorityKeyIds ? { expectedAuthorityKeyIds } : {}),
      ...(requestedSdJwtClaimPaths ? { requestedSdJwtClaimPaths } : {}),
      usedRequestObject: Boolean(vpRequest.signedRequestObject),
      clientIdScheme: vpRequest.clientId.startsWith('x509_hash:')
        ? 'x509_hash'
        : vpRequest.clientId.startsWith('did:')
          ? 'did'
          : 'pre-registered',
      ...(expectedDocType
        ? {
            expectedDocType,
            responseUri: vpRequest.responseUri,
            jwkThumbprintBytes,
            ...(requestedMdocClaims
              ? {
                  requestedMdocClaims: requestedMdocClaims.claims,
                  ...(requestedMdocClaims.claimSets
                    ? { requestedMdocClaimSets: requestedMdocClaims.claimSets }
                    : {}),
                }
              : {}),
          }
        : {}),
    });

    // Update the request with the result
    if (verificationResult.verified) {
      const completeResponse = await stub.fetch(
        new Request('https://internal/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: requestId,
            tenantId,
            reservationId: reservation.reservationId,
            verifiedClaimNames: Object.keys(verificationResult.disclosedClaims ?? {}),
          }),
        })
      );
      const completed = completeResponse.ok
        ? ((await completeResponse.json()) as { completed?: boolean }).completed
        : false;
      if (!completed) throw new Error('vp_response_completion_failed');
      reservation = undefined;

      if (vpRequest.responseMode === 'direct_post.jwt') {
        const redirectOrigin = new URL(vpRequest.responseUri).origin;
        return c.json({
          redirect_uri: `${redirectOrigin}/vp/complete?request_id=${encodeURIComponent(requestId)}`,
        });
      }

      return c.json({
        success: true,
        request_id: requestId,
        verified_claim_names: Object.keys(verificationResult.disclosedClaims ?? {}),
        haip_compliant: verificationResult.haipCompliant,
      });
    } else {
      const failResponse = await stub.fetch(
        new Request('https://internal/fail', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: requestId,
            tenantId,
            reservationId: reservation.reservationId,
            errorCode: 'verification_failed',
            errorDescription: verificationResult.errors.join('; '),
          }),
        })
      );
      const failed = failResponse.ok
        ? ((await failResponse.json()) as { failed?: boolean }).failed
        : false;
      if (!failed) throw new Error('vp_response_failure_transition_failed');
      reservation = undefined;

      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
  } catch (error) {
    if (reservation) {
      await reservation.stub
        .fetch(
          new Request('https://internal/release', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: reservation.id,
              tenantId: reservation.tenantId,
              reservationId: reservation.reservationId,
            }),
          })
        )
        .catch(() => undefined);
    }
    log.error('VP response processing failed', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}
