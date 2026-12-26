/**
 * Status List Endpoint
 *
 * Serves status lists for credential revocation/suspension:
 * - Token Status List (`ietf_tsl_v1`, draft-14) as a `statuslist+jwt` token, the format of all
 *   new lists;
 * - the legacy Bitstring Status List JWT for lists created before.
 *
 * Features:
 * - ETag from the list version and the token's iat window, so a re-signed token never answers 304
 *   with an expired one (Cache-Control: public, max-age = ttl = 300)
 * - If-None-Match support for 304 responses
 *
 * @see https://datatracker.ietf.org/doc/draft-ietf-oauth-status-list/
 * @see https://w3c-ccg.github.io/vc-status-list-2021/
 */

import { ensureVcSigningCertificate, type VcCertificateKeyManager } from '../services/issuer-ca';
import type { Context } from 'hono';
import type { JWTPayload } from 'jose';
import type { Env } from '../../types';
import {
  ensureDatabaseAdapter,
  getLogger,
  getTenantIdFromContext,
  resolveTenantMetadataContext,
  loadWalletAllowlist,
  base64UrlToBytes,
  bytesToBase64Url,
  cborEncode,
  type Env as CoreEnv,
} from '@authrim/ar-lib-core';
import { getRequestIssuerUrl } from '../../request-identifiers';
import { vciError } from '../oauth-errors';

/** The Wallet Allowlist could not be read, so whether HAIP applies is unknown: nothing is signed. */
class AllowlistUnavailableError extends Error {}

/**
 * Status List Credential response format
 */
interface StatusListCredentialPayload extends JWTPayload {
  iss: string;
  iat: number;
  exp: number;
  sub: string;
  vc: {
    '@context': string[];
    type: string[];
    credentialSubject: {
      id: string;
      type: 'BitstringStatusList';
      statusPurpose: 'revocation' | 'suspension';
      encodedList: string;
    };
  };
}

/**
 * Mock repository for development/testing
 * In production, this would use D1 database
 */
interface StatusListData {
  id: string;
  tenant_id: string;
  purpose: 'revocation' | 'suspension';
  encoded_list: string;
  updated_at: string;
  format: string;
  bits: number;
  version: number;
  /** 1 once a HAIP credential has referenced the list (core migration 010) */
  haip_signing_required?: number | string | null;
}

/** Token Status List refresh hint and the window `iat` is aligned to, seconds */
const TOKEN_TTL_SECONDS = 300;
const TOKEN_LIFETIME_SECONDS = 86400;

function isTokenStatusList(listData: StatusListData): boolean {
  return listData.format === 'ietf_tsl_v1';
}

/** `iat` aligned to a 5-minute window: identical tokens within a window, a fresh one after */
function alignedIssuedAt(nowSeconds: number): number {
  return Math.floor(nowSeconds / TOKEN_TTL_SECONDS) * TOKEN_TTL_SECONDS;
}

/**
 * Calculate ETag from list data
 */
async function calculateETag(
  listId: string,
  encodedList: string,
  updatedAt: string
): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(`${listId}:${encodedList}:${updatedAt}`);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const hashHex = hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  return `"${hashHex.substring(0, 16)}"`;
}

/**
 * Get status list from database
 */
async function getStatusList(
  env: Env,
  tenantId: string,
  listId: string
): Promise<StatusListData | null> {
  const tenantMetadata = await resolveTenantMetadataContext(env as unknown as CoreEnv, tenantId);
  const adapter = ensureDatabaseAdapter(tenantMetadata.coreDb, 'vc-status-list');
  return adapter.queryOne<StatusListData>(
    `SELECT public_id AS id, tenant_id, purpose, encoded_list, updated_at, format, bits, version,
            haip_signing_required
     FROM status_lists
     WHERE tenant_id = ? AND public_id = ?`,
    [tenantId, listId]
  );
}

/**
 * Generate a Token Status List token (draft-14): `iss` is the credential issuer, `sub` the list URI
 */
async function generateTokenStatusListJWT(
  env: Env,
  listData: StatusListData,
  issuerUrl: string,
  iat: number,
  requireX5c: boolean
): Promise<string> {
  const keyManagerId = env.KEY_MANAGER.idFromName(`${listData.tenant_id}-v3`);
  const keyManager = env.KEY_MANAGER.get(keyManagerId);

  const payload = {
    iss: issuerUrl,
    sub: `${issuerUrl}/vci/status-lists/${listData.id}`,
    iat,
    exp: iat + TOKEN_LIFETIME_SECONDS,
    ttl: TOKEN_TTL_SECONDS,
    status_list: { bits: listData.bits, lst: listData.encoded_list },
  };

  const signingStub = keyManager as unknown as VcCertificateKeyManager & {
    signStatusListCredentialRpc(
      input: JWTPayload,
      options?: { requireX5c: boolean }
    ): Promise<{ token: string }>;
  };
  // HAIP `x5c` on the Token Status List: give the signing key its issuer certificate first.
  await ensureVcSigningCertificate(
    env,
    signingStub,
    issuerUrl,
    listData.tenant_id,
    Date.now(),
    payload.exp * 1000
  );
  // A fresh stub: if the certificate calls broke the first one, the signing must not share its fate.
  const signer = env.KEY_MANAGER.get(keyManagerId) as unknown as typeof signingStub;
  return (
    await (requireX5c
      ? signer.signStatusListCredentialRpc(payload, { requireX5c: true })
      : signer.signStatusListCredentialRpc(payload))
  ).token;
}

/**
 * Downsample a zlib-compressed status bitstring to 1-bit entries (ISO/IEC 18013-5 §12.3.6.5).
 */
async function convertStatusListTo1Bit(
  compressed: Uint8Array,
  sourceBits: number
): Promise<Uint8Array> {
  if (sourceBits === 1) return compressed;
  const decompressed = new Uint8Array(
    await new Response(
      new Blob([new Uint8Array(compressed)])
        .stream()
        .pipeThrough(new DecompressionStream('deflate'))
    ).arrayBuffer()
  );
  const entriesPerSourceByte = 8 / sourceBits;
  const totalEntries = decompressed.length * entriesPerSourceByte;
  const out = new Uint8Array(Math.ceil(totalEntries / 8));
  const mask = (1 << sourceBits) - 1;
  for (let i = 0; i < totalEntries; i++) {
    const srcByte = decompressed[Math.floor(i / entriesPerSourceByte)]!;
    const srcShift = (i % entriesPerSourceByte) * sourceBits;
    const status = (srcByte >> srcShift) & mask;
    if (status !== 0) {
      out[Math.floor(i / 8)]! |= 1 << (i % 8);
    }
  }
  return new Uint8Array(
    await new Response(
      new Blob([out]).stream().pipeThrough(new CompressionStream('deflate'))
    ).arrayBuffer()
  );
}

/**
 * Generate an IETF Token Status List CWT (`application/statuslist+cwt`, draft-ietf-oauth-status-list §5.2).
 * ISO/IEC 18013-5 §12.3.6.5 requires `bits: 1` for mdoc revocation lists.
 */
async function generateTokenStatusListCWT(
  env: Env,
  listData: StatusListData,
  issuerUrl: string,
  iat: number,
  requireX5c: boolean
): Promise<Uint8Array> {
  const keyManagerId = env.KEY_MANAGER.idFromName(`${listData.tenant_id}-v3`);
  const exp = iat + TOKEN_LIFETIME_SECONDS;
  const statusListUri = `${issuerUrl}/vci/status-lists/${listData.id}`;
  const lst = await convertStatusListTo1Bit(base64UrlToBytes(listData.encoded_list), listData.bits);
  const cwtClaims = new Map<number, unknown>([
    [2, statusListUri], // sub
    [6, iat], // iat
    [4, exp], // exp
    [65534, TOKEN_TTL_SECONDS], // ttl
    [
      65533,
      {
        bits: 1,
        lst,
      },
    ], // status_list
  ]);
  const stub = env.KEY_MANAGER.get(keyManagerId) as unknown as VcCertificateKeyManager & {
    signStatusListCwtRpc(
      input: { payloadBase64Url: string; iss: string; exp?: number },
      options?: { requireX5c: boolean }
    ): Promise<{ cwtBase64Url: string }>;
  };
  await ensureVcSigningCertificate(
    env,
    stub,
    issuerUrl,
    listData.tenant_id,
    Date.now(),
    exp * 1000,
    'mdoc_status'
  );
  const signer = env.KEY_MANAGER.get(keyManagerId) as unknown as typeof stub;
  const input = {
    payloadBase64Url: bytesToBase64Url(cborEncode(cwtClaims)),
    iss: issuerUrl,
    exp,
  };
  const { cwtBase64Url } = await (requireX5c
    ? signer.signStatusListCwtRpc(input, { requireX5c: true })
    : signer.signStatusListCwtRpc(input));
  return base64UrlToBytes(cwtBase64Url);
}

/**
 * A tenant that issues over HAIP signs its lists with an `x5c` chain or not at all: HAIP
 * credentials reference these lists (HAIP 1.0 section 6.1). A list that has held a HAIP
 * credential keeps x5c even after the allowlist changes.
 */
async function tokenListRequiresX5c(env: Env, listData: StatusListData): Promise<boolean> {
  return (
    Number(listData.haip_signing_required) === 1 ||
    (await servesHaipWallets(env, listData.tenant_id))
  );
}

/** Whether the tenant has a wallet that can obtain HAIP credentials (key attestation roots set). */
async function servesHaipWallets(env: Env, tenantId: string): Promise<boolean> {
  try {
    return (await loadWalletAllowlist(env as unknown as CoreEnv, tenantId)).entries.some(
      (entry) => entry.enabled && entry.keyAttestationRoots.length > 0
    );
  } catch (err) {
    // "No allowlist configured" comes back as an empty list, not as an error. A read error leaves
    // it unknown whether HAIP applies: signing without x5c could serve a list a HAIP credential
    // refers to without its certificate chain, so refuse instead of relaxing the requirement.
    throw new AllowlistUnavailableError('wallet allowlist unreadable', { cause: err });
  }
}

/**
 * Generate Status List Credential JWT (legacy Bitstring Status List)
 */
async function generateStatusListCredentialJWT(
  env: Env,
  listData: StatusListData,
  issuerUrl: string
): Promise<string> {
  // Get signing key from KeyManager
  const keyManagerId = env.KEY_MANAGER.idFromName(`${listData.tenant_id}-v3`);
  const keyManager = env.KEY_MANAGER.get(keyManagerId);

  const now = Math.floor(Date.now() / 1000);
  const statusListUri = `${issuerUrl}/vci/status-lists/${listData.id}`;

  const payload: StatusListCredentialPayload = {
    iss: `did:web:${new URL(issuerUrl).hostname}`,
    iat: now,
    exp: now + 86400, // 24 hours
    sub: statusListUri,
    vc: {
      '@context': [
        'https://www.w3.org/2018/credentials/v1',
        'https://w3id.org/vc/status-list/2021/v1',
      ],
      type: ['VerifiableCredential', 'BitstringStatusListCredential'],
      credentialSubject: {
        id: `${statusListUri}#list`,
        type: 'BitstringStatusList',
        statusPurpose: listData.purpose,
        encodedList: listData.encoded_list,
      },
    },
  };

  const signingStub = keyManager as unknown as {
    signStatusListCredentialRpc(input: JWTPayload): Promise<{ token: string }>;
  };
  return (await signingStub.signStatusListCredentialRpc(payload)).token;
}

/**
 * GET /vci/status-lists/:listId
 *
 * Returns a Status List Credential in JWT format.
 * Supports ETag-based caching for efficient status checks.
 */
export async function statusListRoute(c: Context<{ Bindings: Env }>): Promise<Response> {
  const log = getLogger(c).module('VC-ISSUER');
  const listId = c.req.param('listId');

  if (!listId) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'Missing list ID',
      },
      400
    );
  }

  const tenantId = getTenantIdFromContext(c);
  // Get status list from database
  const listData = await getStatusList(c.env, tenantId, listId);

  if (!listData) {
    // SECURITY: Do not expose status list ID in error message to prevent enumeration
    return c.json(
      {
        error: 'not_found',
        error_description: 'Status list not found',
      },
      404
    );
  }

  const tokenList = isTokenStatusList(listData);
  const iat = alignedIssuedAt(Math.floor(Date.now() / 1000));

  const issuerUrl = getRequestIssuerUrl(c);

  try {
    const wantsCwt =
      tokenList &&
      (c.req.header('Accept') ?? '').toLowerCase().includes('application/statuslist+cwt');
    // Decided before the ETag: a token signed without x5c is never answered 304 once the list
    // needs x5c (a HAIP credential joined it, or the tenant now serves HAIP wallets).
    const requireX5c = tokenList ? await tokenListRequiresX5c(c.env, listData) : false;
    // Calculate ETag: Token Status Lists key it on the version, the iat window, x5c, and format
    const etag = tokenList
      ? await calculateETag(
          listData.id,
          `v${listData.version}${requireX5c ? '-x5c' : ''}${wantsCwt ? '-cwt' : ''}`,
          String(iat)
        )
      : await calculateETag(listData.id, listData.encoded_list, listData.updated_at);

    // A token without x5c is revalidated on every use: the list may be marked for HAIP at any time
    // (a HAIP credential joins it), and its new ETag must then reach the verifier at once. A token
    // with x5c never loses it, so it may be cached for its window.
    const cacheControl = tokenList && !requireX5c ? 'no-cache' : 'public, max-age=300';

    // Check If-None-Match header
    const ifNoneMatch = c.req.header('If-None-Match');
    if (ifNoneMatch === etag) {
      return c.body(null, 304, {
        ETag: etag,
        'Cache-Control': cacheControl,
        Vary: 'Accept',
      });
    }

    if (wantsCwt) {
      const cwtBytes = await generateTokenStatusListCWT(
        c.env,
        listData,
        issuerUrl,
        iat,
        requireX5c
      );
      return new Response(new Uint8Array(cwtBytes), {
        status: 200,
        headers: {
          'Content-Type': 'application/statuslist+cwt',
          'Cache-Control': cacheControl,
          ETag: etag,
          Vary: 'Accept',
        },
      });
    }

    // Generate JWT credential
    const jwt = tokenList
      ? await generateTokenStatusListJWT(c.env, listData, issuerUrl, iat, requireX5c)
      : await generateStatusListCredentialJWT(c.env, listData, issuerUrl);

    return c.text(jwt, 200, {
      'Content-Type': 'application/statuslist+jwt',
      'Cache-Control': cacheControl,
      ETag: etag,
      Vary: 'Accept',
    });
  } catch (err) {
    // Allowlist unreadable: retry later; nothing was signed. The log tells a failed read (transient)
    // from stored data that cannot be parsed (persistent) without echoing the stored content.
    if (err instanceof AllowlistUnavailableError) {
      const cause = err.cause;
      log.error(
        'Failed to generate status list credential: wallet allowlist unreadable',
        { cause_name: cause instanceof Error ? cause.name : typeof cause },
        err
      );
      return vciError(c, 503, 'temporarily_unavailable');
    }
    log.error('Failed to generate status list credential', {}, err as Error);
    // No certificate chain for a list a HAIP credential refers to: retry later (below 500, as the
    // signing refused before anything was signed).
    if (err instanceof Error && err.message.includes('x5c_required')) {
      return c.json({ error: 'temporarily_unavailable' }, 424);
    }
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to generate status list credential',
      },
      500
    );
  }
}

/**
 * GET /vci/status-lists/:listId/json
 *
 * Returns status list data in JSON format (for debugging/admin).
 */
export async function statusListJsonRoute(c: Context<{ Bindings: Env }>): Promise<Response> {
  const listId = c.req.param('listId');

  if (!listId) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'Missing list ID',
      },
      400
    );
  }

  const tenantId = getTenantIdFromContext(c);
  const listData = await getStatusList(c.env, tenantId, listId);

  if (!listData) {
    // SECURITY: Do not expose status list ID in error message to prevent enumeration
    return c.json(
      {
        error: 'not_found',
        error_description: 'Status list not found',
      },
      404
    );
  }

  return c.json({
    id: listData.id,
    tenant_id: listData.tenant_id,
    purpose: listData.purpose,
    format: listData.format,
    bits: listData.bits,
    version: listData.version,
    encoded_list: listData.encoded_list,
    updated_at: listData.updated_at,
  });
}
