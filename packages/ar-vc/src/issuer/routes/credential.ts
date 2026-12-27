/**
 * Credential Issuance Route
 *
 * Issues credentials to the wallet.
 */

import { ensureVcSigningCertificate, type VcCertificateKeyManager } from '../services/issuer-ca';
import { isConfiguredShard, ShardConfigUnavailableError } from '../../utils/configured-shard';
import type { Context } from 'hono';
import type { Env } from '../../types';
import {
  createSDJWTVCWithSigner,
  type SDJWTVCCreateOptions,
  createMdocIssuerSigned,
  mdocFullDate,
  base64UrlToBytes,
  bytesToBase64Url,
  cborDecode,
  IssuedCredentialRepository,
  reserveCredentialStatusSlot,
  transitionCredentialStatus,
  getLogger,
  haipIssuanceAvailable,
  loadFeatureConfig,
  createCustomClaimSchemaResolver,
  SchemaLoader,
  ClaimNameResolver,
  ensureDatabaseAdapter,
  resolveCustomClaimRuntimeSourcesFromEnv,
  resolveTenantMetadataContext,
  getTenantIdFromContext,
  type DatabaseAdapter,
  type Env as CoreEnv,
  loadWalletAllowlist,
  recordReplayJti,
  validateDPoPProof,
  verifyKeyAttestation,
  walletGrantForConfigurationId,
  activateEndUserCredentialReplacing,
  keyStorageLevelSatisfies,
  resolveRequiredKeyStorage,
  type EndUserCredentialGrantPreparation,
  type KeyStorageLevel,
} from '@authrim/ar-lib-core';
import { extractBearerToken } from '../../utils/bearer';
import { readPreAuthorizedGateFor } from '../pre-authorized-gate';
import { sha256Base64url } from '../../utils/crypto';
import { calculateJwkThumbprint } from '../../utils/jwk-thumbprint';
import { createVCConfigManager } from '../../utils/vc-config';
import type { JWTPayload } from 'jose';
import {
  decodeVCIProofNonce,
  validateVCIAccessToken,
  validateProofOfPossession,
  type TokenValidationResult,
} from '../services/token-validation';
import {
  checkOpTokenRevocation,
  validateOpAccessToken,
  type OpTokenResult,
} from '../services/op-token-validation';
import { checkEndUserGrant } from '../services/end-user-grant';
import { getRequestIssuerUrl } from '../../request-identifiers';
import {
  getCredentialConfiguration,
  type CredentialSubjectKind,
} from '../credential-configurations';
import {
  invalidDpopTokenError,
  invalidTokenError,
  useDpopNonceError,
  vciError,
} from '../oauth-errors';
import {
  issueCredentialDpopNonce,
  readDpopProofNonce,
  verifyCredentialDpopNonce,
} from '../services/dpop-nonce';
import {
  getCredentialOfferStoreById,
  getCredentialOfferStoreByProofNonce,
} from '../../utils/credential-offer-sharding';

type CredentialIssuanceRecord = NonNullable<
  Parameters<typeof reserveCredentialStatusSlot>[1]['issuance']
>;

interface CredentialRequest {
  credential_configuration_id?: unknown;
  credential_identifier?: unknown;
  proofs?: {
    jwt?: unknown;
  };
  proof?: unknown;
}

interface CredentialResponse {
  credentials: Array<{ credential: string }>;
}

/**
 * Validate the credential response before it is returned (OpenID4VCI section 8.3.1): the one
 * credential is a non-empty SD-JWT whose issuer-signed part is a compact JWS.
 *
 * @throws Error if response format is invalid
 */
function validateCredentialResponse(
  response: CredentialResponse,
  format: 'dc+sd-jwt' | 'mso_mdoc' = 'dc+sd-jwt'
): void {
  for (const entry of response.credentials) {
    const credential = entry?.credential;
    if (typeof credential !== 'string' || credential.length === 0) {
      throw new Error('credentials entries must carry a non-empty credential string');
    }
    if (format === 'mso_mdoc') {
      if (!/^[A-Za-z0-9_-]+$/u.test(credential)) {
        throw new Error('Invalid base64url format in mso_mdoc credential');
      }
    } else if (credential.split('~')[0].split('.').length !== 3) {
      throw new Error('Invalid JWT format in credential');
    }
  }
}

/**
 * POST /vci/credential
 *
 * Issues a credential to the wallet.
 */
export async function credentialRoute(c: Context<{ Bindings: Env }>): Promise<Response> {
  const log = getLogger(c).module('VC-ISSUER');
  // The Credential Issuer identifier: credential `iss`, proof `aud` and token `aud`.
  const requestIssuerUrl = getRequestIssuerUrl(c);
  let nonceReservation:
    | { stub: DurableObjectStub; nonceId: string; tenantId: string; reservationId: string }
    | undefined;
  // Set once the offer's single issuance is claimed (D4 step 1) and cleared when it completes.
  let issuance:
    | { stub: DurableObjectStub; offerId: string; tenantId: string; accessTokenJti: string }
    | undefined;
  // The `issued_credentials` row recorded before signing; cleared once the credential is delivered.
  let pendingCredential: { adapter: DatabaseAdapter; tenantId: string; id: string } | undefined;

  /**
   * Ends a request that will not deliver a credential: releases the proof nonce, fails the
   * issuance (never back to claimable) and revokes a recorded credential. Best effort, in order of
   * importance for the offer: the issuance stays `issuing` only until its lease expires.
   */
  const abandon = async (): Promise<boolean> => {
    let compensated = true;
    if (nonceReservation) {
      const reservation = nonceReservation;
      nonceReservation = undefined;
      await reservation.stub
        .fetch(
          new Request('https://internal/nonce/release', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: reservation.nonceId,
              tenantId: reservation.tenantId,
              reservationId: reservation.reservationId,
            }),
          })
        )
        .then((released) => {
          if (!released.ok) compensated = false;
        })
        .catch(() => {
          compensated = false;
        });
    }
    if (pendingCredential) {
      const credential = pendingCredential;
      pendingCredential = undefined;
      // Through the one status write path, so the list entry is set together with the row.
      await transitionCredentialStatus(credential.adapter, {
        tenantId: credential.tenantId,
        credentialId: credential.id,
        from: ['pending', 'active'],
        to: 'revoked',
      })
        .then((result) => {
          // A concurrent writer won the row: it may still be pending.
          if (result?.outcome === 'conflict') compensated = false;
        })
        .catch(() => {
          compensated = false;
        });
    }
    if (issuance) {
      const claimed = issuance;
      issuance = undefined;
      await callOfferStore(claimed.stub, '/issuance/fail', {
        id: claimed.offerId,
        tenantId: claimed.tenantId,
        accessTokenJti: claimed.accessTokenJti,
        now: Date.now(),
      }).catch(() => {
        compensated = false;
      });
    }
    return compensated;
  };

  /**
   * A client-visible refusal after the request touched state. If a compensation did not complete,
   * the outcome is unknown and is answered 503 (the replication writer keeps its permit).
   */
  const refuse = async (respond: () => Response): Promise<Response> =>
    (await abandon()) ? respond() : vciError(c, 503, 'temporarily_unavailable');

  try {
    // Verify access token: a Bearer token of the pre-authorized Authorization Server, or a
    // DPoP-bound token of the Authrim OP (HAIP). The two never satisfy each other's path.
    const authHeader = c.req.header('Authorization');
    // RFC 9110 §11.1 / RFC 9449 §7.1: HTTP auth scheme names (DPoP) are case-insensitive.
    const dpopToken = authHeader?.match(/^DPoP (.+)$/iu)?.[1] ?? null;
    const isOpPath = dpopToken !== null;
    const bearerToken = extractBearerToken(authHeader);
    const accessToken = dpopToken ?? bearerToken;
    if (accessToken === null) {
      return invalidTokenError(c);
    }

    let opToken: Extract<OpTokenResult, { valid: true }> | undefined;
    let tokenResult: TokenValidationResult;
    if (isOpPath) {
      const validated = await validateOpAccessToken(c.env, accessToken, {
        issuer: requestIssuerUrl,
        tenantId: getTenantIdFromContext(c),
      });
      if (!validated.valid) return invalidDpopTokenError(c, 'invalid_token');
      // A0: an end-user grant is admitted against the account's revocation epoch before anything
      // else is read or written (revocation, DPoP nonce and replay records, the configuration). An
      // unreadable state is retried by the wallet, as an unknown revocation. Administrator grants
      // carry no verdict and take no part.
      if (validated.subjectType === 'end_user') {
        if (validated.grantAdmission === 'unavailable') {
          return vciError(c, 424, 'temporarily_unavailable');
        }
        if (validated.grantAdmission !== 'admitted') {
          return invalidDpopTokenError(c, 'invalid_token');
        }
      }
      const revocation = await checkOpTokenRevocation(c.env, validated.jti, validated.tenantId);
      if (revocation === 'revoked') return invalidDpopTokenError(c, 'invalid_token');
      // No state was written yet; the wallet retries. Below 500 so the outer writer settles.
      if (revocation === 'unknown') return vciError(c, 424, 'temporarily_unavailable');
      opToken = validated;
      // The proof is for this request and this token, made with the key the token is bound to.
      const proof = c.req.header('DPoP');
      // The server's DPoP nonce: a proof without a current one is sent back for a fresh nonce
      // (RFC 9449 section 8). Without a server secret there is none to give, which is a failure.
      const fresh = await issueCredentialDpopNonce(c.env, validated.tenantId);
      if (!fresh) return vciError(c, 424, 'temporarily_unavailable');
      if (
        proof &&
        !(await verifyCredentialDpopNonce(c.env, validated.tenantId, readDpopProofNonce(proof)))
      ) {
        return useDpopNonceError(c, fresh);
      }
      c.header('DPoP-Nonce', fresh);
      const dpop = proof
        ? await validateDPoPProof(
            proof,
            'POST',
            // The URL the wallet called, without query or fragment (RFC 9449 §4.3).
            c.req.url.split(/[?#]/u)[0],
            accessToken,
            c.env as unknown as CoreEnv,
            validated.clientId,
            validated.tenantId
          )
        : null;
      // The replay store failing is not a bad proof: the outcome of its write is unknown.
      if (dpop && !dpop.valid && dpop.error === 'server_error') {
        return vciError(c, 503, 'temporarily_unavailable');
      }
      if (!dpop?.valid || !dpop.jkt || dpop.jkt !== validated.jkt) {
        return invalidDpopTokenError(c, 'invalid_dpop_proof');
      }
      tokenResult = {
        valid: true,
        userId: validated.userId,
        tenantId: validated.tenantId,
        jti: validated.jti,
      };
    } else {
      // Validate access token and extract user/credential info
      tokenResult = await validateVCIAccessToken(
        c.env,
        accessToken,
        requestIssuerUrl,
        getTenantIdFromContext(c)
      );
      if (!tokenResult.valid) {
        return invalidTokenError(c);
      }
    }

    // SECURITY: tenantId comes from the signed access token, which was validated above.
    if (!tokenResult.userId || !tokenResult.tenantId || !tokenResult.jti) {
      return invalidTokenError(c);
    }
    const tenantId = tokenResult.tenantId;

    let body: CredentialRequest;
    try {
      body = await c.req.json<CredentialRequest>();
    } catch {
      return vciError(c, 400, 'invalid_credential_request', 'Request body must be JSON');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return vciError(c, 400, 'invalid_credential_request', 'Request body must be a JSON object');
    }

    // No credential_identifiers are issued (the token response carries no authorization_details).
    // Per OID4VCI 1.0 §8.3.1.2, an unrecognized credential_identifier returns
    // `unknown_credential_identifier` (mutually exclusive with credential_configuration_id).
    if (body.credential_identifier !== undefined) {
      if (
        body.credential_configuration_id !== undefined ||
        typeof body.credential_identifier !== 'string' ||
        body.credential_identifier.trim() === ''
      ) {
        return vciError(
          c,
          400,
          'invalid_credential_request',
          'credential_identifier is invalid or combined with credential_configuration_id'
        );
      }
      return vciError(c, 400, 'unknown_credential_identifier');
    }
    if (typeof body.credential_configuration_id !== 'string') {
      return vciError(
        c,
        400,
        'invalid_credential_request',
        'credential_configuration_id is required'
      );
    }
    const configuration = getCredentialConfiguration(body.credential_configuration_id);
    if (!configuration) {
      return vciError(c, 400, 'unknown_credential_configuration');
    }
    if (opToken) {
      // The OP flow issues the configurations that declare a HAIP key attestation, to the scope
      // the token was granted.
      // The grant claims must name the configuration's own combination; a token without them is
      // the older administrator token and is accepted for the administrator configuration only.
      const walletGrant = walletGrantForConfigurationId(configuration.id);
      const grantMatches =
        walletGrant !== undefined &&
        (opToken.purpose === undefined && opToken.subjectType === undefined
          ? walletGrant.purpose === 'admin_credential'
          : opToken.purpose === walletGrant.purpose &&
            opToken.subjectType === walletGrant.subjectType);
      if (
        !configuration.haipKeyAttestation ||
        !haipIssuanceAvailable(configuration.id) ||
        !opToken.scopes.includes(configuration.scope) ||
        !grantMatches ||
        // An end user's token carries what the consent covered; without it nothing is issued.
        (configuration.subjectKind === 'end_user' && !opToken.endUserGrant)
      ) {
        return vciError(
          c,
          400,
          'invalid_credential_request',
          'credential_configuration_id is not authorized by the access token'
        );
      }
    } else if (configuration.id !== tokenResult.credentialConfigurationId) {
      return vciError(
        c,
        400,
        'invalid_credential_request',
        'credential_configuration_id is not authorized by the access token'
      );
    } else {
      // Pre-authorized (Bearer) path: the tenant switch and the HAIP-only rule, also for a token
      // issued before either changed.
      const gate = await readPreAuthorizedGateFor(c.env, tenantId, configuration.id);
      if (gate === 'unavailable') return vciError(c, 503, 'temporarily_unavailable');
      if (gate === 'disabled') return invalidTokenError(c);
    }
    // The pre-Final single `proof` parameter is not accepted next to `proofs`.
    if (body.proof !== undefined) {
      return vciError(c, 400, 'invalid_credential_request', 'Use proofs instead of proof');
    }
    const proofJwts = body.proofs?.jwt;
    if (!Array.isArray(proofJwts) || proofJwts.length !== 1 || typeof proofJwts[0] !== 'string') {
      return vciError(c, 400, 'invalid_proof', 'Exactly one jwt proof is required');
    }
    const proofJwt = proofJwts[0];
    const expectedNonce = decodeVCIProofNonce(proofJwt);
    if (!expectedNonce) {
      return vciError(c, 400, 'invalid_nonce');
    }
    const expectedAudience = requestIssuerUrl;

    let holderBinding = tokenResult.holderBinding;
    const proofResult = await validateProofOfPossession(
      c.env,
      { proof_type: 'jwt', jwt: proofJwt },
      expectedNonce,
      expectedAudience
    );
    if (!proofResult.valid) {
      return vciError(c, 400, 'invalid_proof');
    }
    if (proofResult.holderPublicKey && !holderBinding) holderBinding = proofResult.holderPublicKey;

    // A proof that names a client names the wallet that obtained the token.
    if (opToken) {
      const proofIssuer = decodeProofIssuer(proofJwt);
      if (proofIssuer !== undefined && proofIssuer !== opToken.clientId) {
        return vciError(c, 400, 'invalid_proof');
      }
    }

    // End-user identity credential, first checks. Nothing has been written yet (no nonce, no token
    // burn), so a refusal here costs the wallet nothing and a retryable failure may be retried with
    // the same token: eligibility now, and whether the claims still digest to what the user
    // consented to (a changed, added or removed claim means consent again). The tenant's setting
    // read here also gives the key storage level the key attestation below must reach.
    let identityPreparation: EndUserCredentialGrantPreparation | undefined;
    if (opToken?.endUserGrant && configuration.subjectKind === 'end_user') {
      const early = await checkEndUserGrant(c.env, {
        tenantId,
        userId: tokenResult.userId,
        grant: opToken.endUserGrant,
      });
      if (early.kind === 'refused') {
        log.warn('End-user credential refused', { reason: early.reason, stage: 'early' });
        return vciError(c, 400, 'invalid_credential_request', early.description);
      }
      if (early.kind === 'unavailable') {
        log.warn('End-user credential not decidable now', { reason: early.reason, stage: 'early' });
        return vciError(c, 424, 'temporarily_unavailable');
      }
      identityPreparation = early.preparation;
    }

    // The wallet's label (its allowlist entry) and the level its key was attested at.
    let walletLabel: string | undefined;
    let attestedKeyStorage: KeyStorageLevel | null = null;

    // HAIP: the holder key must be attested by a provider the wallet type's allowlist entry trusts,
    // bound to this request's nonce and strong enough for the configuration.
    if (opToken && configuration.haipKeyAttestation) {
      const attestation = decodeKeyAttestationHeader(proofJwt);
      let anchors: Awaited<
        ReturnType<typeof loadWalletAllowlist>
      >['entries'][number]['keyAttestationRoots'] = [];
      try {
        // Read now, not copied into the token: a wallet type removed since the token was issued
        // can no longer obtain a credential.
        const entry = (
          await loadWalletAllowlist(c.env as unknown as CoreEnv, tenantId)
        ).entries.find((candidate) => candidate.enabled && candidate.clientId === opToken.clientId);
        anchors = entry?.keyAttestationRoots ?? [];
        walletLabel = entry?.label;
      } catch {
        return vciError(c, 424, 'temporarily_unavailable');
      }
      const attested =
        attestation && proofResult.holderPublicKey
          ? await verifyKeyAttestation({
              jwt: attestation,
              anchors,
              now: Math.floor(Date.now() / 1000),
              expectedNonce,
              expectedAudience: requestIssuerUrl,
              proofKey: proofResult.holderPublicKey,
              // The identity credential takes the tenant's level; every other configuration
              // (the administrator's included) its own, whatever the tenant setting says.
              requiredKeyStorage: resolveRequiredKeyStorage(
                {
                  id: configuration.id,
                  haipKeyAttestation: configuration.haipKeyAttestation,
                },
                identityPreparation
                  ? { minimumKeyStorage: identityPreparation.minimumKeyStorage }
                  : null
              ),
            })
          : null;
      if (!attested?.ok) {
        log.warn('Key attestation refused', { reason: attested?.error ?? 'missing' });
        return vciError(c, 400, 'invalid_proof');
      }
      attestedKeyStorage = attested.keyStorage;
    }

    let nonceStore: ReturnType<typeof getCredentialOfferStoreByProofNonce>;
    try {
      nonceStore = getCredentialOfferStoreByProofNonce(c.env, expectedNonce, tokenResult.tenantId);
    } catch {
      return vciError(c, 400, 'invalid_nonce');
    }
    if (!(await isConfiguredShard(c.env, tokenResult.tenantId, nonceStore.resolution))) {
      return vciError(c, 400, 'invalid_nonce');
    }
    const reserveResponse = await nonceStore.stub.fetch(
      new Request('https://internal/nonce/reserve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: nonceStore.nonceId,
          tenantId: tokenResult.tenantId,
          nonceHash: await sha256Base64url(expectedNonce),
          proofFingerprint: await sha256Base64url(proofJwt),
          accessTokenJti: tokenResult.jti,
          now: Date.now(),
        }),
      })
    );
    // A store that did not answer is an unknown outcome; only an explicit refusal is a bad nonce.
    if (!reserveResponse.ok) return vciError(c, 503, 'temporarily_unavailable');
    const reserveResult = (await reserveResponse.json()) as {
      reserved: boolean;
      reservationId?: string;
    };
    if (!reserveResult?.reserved || !reserveResult.reservationId) {
      return vciError(c, 400, 'invalid_nonce');
    }
    nonceReservation = {
      stub: nonceStore.stub,
      nonceId: nonceStore.nonceId,
      tenantId: tokenResult.tenantId,
      reservationId: reserveResult.reservationId,
    };

    const isAdminCredential = configuration.subjectKind === 'admin';
    const vcConfig = createVCConfigManager(c.env);
    // A credential of the OP flow (administrator or end user) is always holder-bound (design D3),
    // whatever the tenant configures.
    if (
      (isAdminCredential || opToken !== undefined || (await vcConfig.isHolderBindingRequired())) &&
      !holderBinding
    ) {
      return refuse(() => vciError(c, 400, 'invalid_proof'));
    }

    // The grant behind the issuance. A pre-authorized token names an offer, which is claimed in the
    // offer store; an OP token has no offer, and its single issuance is the first use of its jti.
    let offerStore: DurableObjectStub | undefined;
    let offerId: string | undefined;
    let offer: { claims: Record<string, unknown>; subjectKind: CredentialSubjectKind };
    if (opToken) {
      // From the token's grant (the older administrator token has none and is an administrator).
      offer = {
        claims: {},
        subjectKind: opToken.subjectType === 'end_user' ? 'end_user' : 'admin',
      };
    } else {
      if (!tokenResult.offerId) throw new Error('vci_access_token_missing_offer_id');
      offerId = tokenResult.offerId;
      const offerShard = getCredentialOfferStoreById(c.env, offerId, tenantId);
      // The offer ID is signed, but its shard may no longer be configured (a jurisdiction change
      // refuses earlier offers): the token is no longer usable.
      if (!(await isConfiguredShard(c.env, tenantId, offerShard.resolution))) {
        return refuse(() => invalidTokenError(c));
      }
      offerStore = offerShard.stub;
      offer = await loadOffer(offerStore, {
        offerId,
        tenantId,
        userId: tokenResult.userId,
        credentialConfigurationId: configuration.id,
      });
    }
    // An end-user offer can never yield an admin credential, nor an admin offer an end-user one.
    if (offer.subjectKind !== configuration.subjectKind) {
      return refuse(() => vciError(c, 400, 'invalid_credential_request'));
    }

    // D4 step 1: exactly one issuance per grant. A concurrent, repeated or later request —
    // including one with the same access token — loses here and gets no credential.
    if (offerStore && offerId) {
      const claimResult = await callOfferStore<{ claimed: boolean }>(
        offerStore,
        '/issuance/claim',
        { id: offerId, tenantId, accessTokenJti: tokenResult.jti, now: Date.now() }
      );
      if (!claimResult.claimed) {
        return refuse(() => vciError(c, 400, 'invalid_credential_request'));
      }
      issuance = { stub: offerStore, offerId, tenantId, accessTokenJti: tokenResult.jti };
    } else if (opToken && isAdminCredential) {
      // Kept until the token expires; a failed issuance burns the admin token, and the wallet signs
      // in again for a new one. End-user identity credential grants allow additional requests on
      // the same short-lived DPoP-bound token (OID4VCI 1.0 / FAPI 2.0), with single-use c_nonce,
      // single-use DPoP proof jti, and live eligibility/claims checks enforced on every call.
      const outcome = await recordReplayJti(c.env as unknown as CoreEnv, {
        tenantId,
        shardKey: opToken.jti,
        jti: `vci-op-token:${opToken.jti}`,
        issuedAt: Math.floor(Date.now() / 1000),
        // Past the last moment the token is accepted (its expiry plus the validator's tolerance).
        ttlSeconds: Math.max(120, opToken.expiresAt - Math.floor(Date.now() / 1000) + 120),
      });
      if (outcome !== 'recorded') {
        return refuse(() => vciError(c, 400, 'invalid_credential_request'));
      }
    }

    // D4 step 2: admin credentials never resolve end-user custom claims; theirs are built below
    // from the eligibility result. The same holds for every credential of the OP flow: the end
    // user's four claims come from the late check, and custom claims are never merged.
    let claims: Record<string, unknown> = isAdminCredential ? {} : { ...offer.claims };

    // Custom Claim Schema: merge is_vc_claim=1 claims + collect PII names for SD-JWT
    let vcPiiClaimNames: string[] = [];
    if (!opToken && !isAdminCredential) {
      try {
        const ccFeatureConfig = await loadFeatureConfig(
          c.env as unknown as CoreEnv,
          tokenResult.tenantId
        );
        if (ccFeatureConfig.enabled && tokenResult.userId) {
          const runtimeSources = await resolveCustomClaimRuntimeSourcesFromEnv(
            c.env as unknown as CoreEnv,
            tokenResult.tenantId,
            { accountId: `account:${tokenResult.userId}` }
          );
          const ccResolver = createCustomClaimSchemaResolver(
            runtimeSources.schemaDb,
            runtimeSources.piiDb,
            c.env.AUTHRIM_CONFIG || null,
            ccFeatureConfig
          );
          const vcResult = await ccResolver.resolveClaimsForTarget(
            tokenResult.tenantId,
            tokenResult.userId,
            [],
            'vc'
          );
          Object.assign(claims, vcResult.claims);

          // Collect PII claim names for SD-JWT selective disclosure
          if (vcResult.pii_accessed) {
            const schemaLoader = new SchemaLoader(
              runtimeSources.schemaDb,
              c.env.AUTHRIM_CONFIG || null
            );
            const allSchemas = await schemaLoader.loadActiveSchemas(tokenResult.tenantId);
            const nameResolver = new ClaimNameResolver();
            vcPiiClaimNames = allSchemas
              .filter((s) => s.is_vc_claim === 1 && s.is_pii === 1)
              .map((s) => nameResolver.resolve(s))
              .filter((name) => name in vcResult.claims);
          }
        }
      } catch (ccError) {
        log.error('Failed to resolve VC custom claims', {}, ccError as Error);
      }
    }

    const vct = configuration.vct;

    // Initialize repositories
    const tenantMetadata = await resolveTenantMetadataContext(
      c.env as unknown as CoreEnv,
      tokenResult.tenantId
    );
    const adapter = ensureDatabaseAdapter(tenantMetadata.coreDb, 'vc-issuer-core');
    const issuedCredentialRepo = new IssuedCredentialRepository(adapter);
    const holderJkt = holderBinding ? await calculateJwkThumbprint(holderBinding) : null;

    // Round issuance timestamps to the 5-minute UTC boundary (RFC 9901 §10.1 unlinkability,
    // staying within KeyManager's 300s iat skew bound).
    const issuedAt = Math.floor(Date.now() / 300_000) * 300;
    // The signed `exp`, recorded with the credential so a list entry's lifetime is known.
    const expiresAt = issuedAt + configuration.validitySeconds;

    // OP path: a subject that is not an eligible administrator is refused before a status list
    // slot is spent (the check below stays: eligibility may change while the credential is made).
    if (opToken && isAdminCredential) {
      const early = await c.env.ADMIN_CREDENTIAL_ELIGIBILITY?.checkAdminCredentialEligibility({
        tenantId,
        adminUserId: tokenResult.userId,
      });
      if (!early?.eligible) {
        return refuse(() => vciError(c, 400, 'invalid_credential_request'));
      }
    }

    // How the credential was issued. The end user's record carries the consent, the digest and
    // the re-evaluation time (`reevaluateAt` is what gives the credential its daily review).
    // Everything the record states was just read by the early check, and the late check below
    // confirms the digest; a state that moved in between can only make the record older than the
    // truth (a lifecycle version before a suspension, an earlier re-check), never newer.
    let issuanceRecord: CredentialIssuanceRecord | undefined;
    if (opToken && isAdminCredential) {
      issuanceRecord = {
        credentialConfigurationId: configuration.id,
        issuanceMode: 'admin_haip',
      };
    } else if (opToken) {
      if (!opToken.endUserGrant || !identityPreparation?.includedClaims) {
        // Unreachable: the gate and the early check both require them. Never issue without.
        return refuse(() => vciError(c, 400, 'invalid_credential_request'));
      }
      issuanceRecord = {
        credentialConfigurationId: configuration.id,
        issuanceMode: 'end_user_haip',
        walletClientId: opToken.clientId,
        walletInstanceKeyThumbprint: opToken.endUserGrant.walletInstanceKeyThumbprint,
        walletLabel: walletLabel ?? null,
        includedClaims: identityPreparation.includedClaims,
        claimsDigest: opToken.endUserGrant.claimsDigest,
        claimsDigestKeyGeneration: opToken.endUserGrant.claimsDigestKeyGeneration,
        policyRevision: identityPreparation.policyRevision,
        consentId: opToken.endUserGrant.consentId,
        accountLifecycleVersion: identityPreparation.accountLifecycleVersion ?? null,
        reevaluateAt: identityPreparation.reevaluateAt,
      };
    } else {
      issuanceRecord = {
        credentialConfigurationId: configuration.id,
        issuanceMode: 'pre_authorized',
      };
    }

    const credentialFormat = configuration.format ?? 'dc+sd-jwt';

    // D4 step 3: reserve an unpredictable status list slot and record the credential as `pending`
    // before anything is signed, so a revocation can always find it.
    const reserved = await reserveCredentialStatusSlot(adapter, {
      tenantId,
      userId: tokenResult.userId,
      credentialType: vct,
      format: credentialFormat,
      holderBinding,
      expiresAt,
      // Every new row records how it was issued (NULL stays for legacy rows). The administrator
      // and end-user HAIP records also mark the status list for x5c.
      ...(issuanceRecord ? { issuance: issuanceRecord } : {}),
    });
    pendingCredential = { adapter, tenantId, id: reserved.credentialId };

    // D4 step 4 (admin): the administrator must still be eligible right now. A missing binding
    // counts as ineligible, so admin credentials are never issued without the check.
    if (isAdminCredential) {
      const eligibility = await c.env.ADMIN_CREDENTIAL_ELIGIBILITY?.checkAdminCredentialEligibility(
        {
          tenantId,
          adminUserId: tokenResult.userId,
        }
      );
      if (!eligibility?.eligible) {
        return refuse(() => vciError(c, 400, 'invalid_credential_request'));
      }
      claims = {
        sub: tokenResult.userId,
        tenant_id: tenantId,
        ...(typeof eligibility.email === 'string' && eligibility.email
          ? { email: eligibility.email }
          : {}),
        ...(typeof eligibility.name === 'string' && eligibility.name
          ? { name: eligibility.name }
          : {}),
      };
    }

    // D4 step 4 (end user): eligibility and the consented claim set once more, now that the slot
    // is reserved. Every refusal compensates the pending row and the nonce (`refuse`).
    if (opToken && !isAdminCredential) {
      const late = await checkEndUserGrant(c.env, {
        tenantId,
        userId: tokenResult.userId,
        grant: opToken.endUserGrant!,
      });
      if (late.kind === 'refused') {
        log.warn('End-user credential refused', { reason: late.reason, stage: 'late' });
        return refuse(() => vciError(c, 400, 'invalid_credential_request', late.description));
      }
      if (late.kind === 'unavailable') {
        log.warn('End-user credential not decidable now', { reason: late.reason, stage: 'late' });
        return refuse(() => vciError(c, 424, 'temporarily_unavailable'));
      }
      // The setting may have raised the level since the key was attested.
      const requiredNow = resolveRequiredKeyStorage(
        { id: configuration.id, haipKeyAttestation: configuration.haipKeyAttestation! },
        { minimumKeyStorage: late.preparation.minimumKeyStorage }
      );
      if (!attestedKeyStorage || !keyStorageLevelSatisfies(attestedKeyStorage, requiredNow)) {
        log.warn('End-user credential refused', {
          reason: 'key_storage_insufficient',
          stage: 'late',
        });
        return refuse(() =>
          vciError(c, 400, 'invalid_credential_request', 'key_storage_insufficient')
        );
      }
      // Exactly the consented claims: no `sub`, no tenant or internal id, no custom claims.
      claims = { ...late.preparation.claims };
    }

    // Token Status List reference (SD-JWT VC `status.status_list`)
    const status = {
      status_list: {
        idx: reserved.index,
        uri: `${requestIssuerUrl}/vci/status-lists/${reserved.listId}`,
      },
    };

    // Create SD-JWT VC with the status reference
    const options: SDJWTVCCreateOptions = {
      vct,
      selectiveDisclosureClaims: [
        ...new Set([...configuration.selectivelyDisclosableClaims, ...vcPiiClaimNames]),
      ],
      holderBinding,
      issuedAt,
      expiresAt,
      status,
    };

    // D4 step 5: sign.
    let credentialValue: string;
    if (credentialFormat === 'mso_mdoc') {
      if (!holderBinding) {
        return refuse(() =>
          vciError(c, 400, 'invalid_proof', 'Holder key binding is required for mso_mdoc')
        );
      }
      const nowDate = new Date(issuedAt * 1000);
      const expiryDate = new Date(expiresAt * 1000);
      const formatDateOnly = (d: Date): string => d.toISOString().slice(0, 10);
      const birthDateRaw =
        typeof claims.birthdate === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(claims.birthdate)
          ? claims.birthdate
          : '1990-01-01';
      const mdlNamespace: Record<string, unknown> = {
        family_name:
          typeof claims.family_name === 'string' && claims.family_name.length > 0
            ? claims.family_name
            : 'User',
        given_name:
          typeof claims.given_name === 'string' && claims.given_name.length > 0
            ? claims.given_name
            : 'Authrim',
        birth_date: mdocFullDate(birthDateRaw),
        issue_date: mdocFullDate(formatDateOnly(nowDate)),
        expiry_date: mdocFullDate(formatDateOnly(expiryDate)),
        issuing_country: 'JP',
        issuing_authority: 'Authrim',
        document_number: reserved.listId.slice(0, 24) + '-' + String(reserved.index),
        // Minimal valid 1x1 JPEG placeholder when no user portrait bytes are available (ISO 18013-5 mandatory element).
        portrait: base64UrlToBytes(
          '_9j_4AAQSkZJRgABAQEASABIAAD_2wBDAP______________________________________________________________________________________wgALCAABAAEBAREA_8QAFBABAAAAAAAAAAAAAAAAAAAAAP_aAAgBAQABPxA'
        ),
        driving_privileges: [],
        un_distinguishing_sign: 'J',
      };
      const issuedMdoc = await createMdocIssuerSigned({
        docType: configuration.doctype ?? vct,
        namespaces: { 'org.iso.18013.5.1': mdlNamespace },
        devicePublicJwk: holderBinding,
        signedAt: nowDate,
        validFrom: nowDate,
        validUntil: expiryDate,
        status: {
          status_list: {
            idx: status.status_list.idx,
            uri: status.status_list.uri,
          },
        },
        signMso: (msoBytes: Uint8Array) =>
          signMdocIssuer(
            c.env,
            tenantId,
            msoBytes,
            requestIssuerUrl,
            expiresAt,
            opToken ? { requireX5c: true } : undefined
          ),
      });
      credentialValue = issuedMdoc.credential;
    } else {
      const sdjwtvc = await createSDJWTVCWithSigner(
        claims,
        requestIssuerUrl,
        (payload) =>
          signSDJWTIssuer(c.env, tenantId, payload, opToken ? { requireX5c: true } : undefined),
        options
      );
      credentialValue = sdjwtvc.combined;
    }

    const response: CredentialResponse = {
      credentials: [{ credential: credentialValue }],
    };

    // Validate response format before returning
    validateCredentialResponse(response, credentialFormat);

    // D4 step 6: `pending → active` only if the row is still `pending`. A revocation that
    // happened while signing leaves no credential behind.
    if (opToken && !isAdminCredential) {
      // One unit: this row becomes active and the user's earlier credential for the same wallet
      // instance is revoked as replaced (or neither changes).
      const activation = await activateEndUserCredentialReplacing(adapter, {
        tenantId,
        credentialId: reserved.credentialId,
      });
      if (activation.outcome === 'conflict') {
        // Nothing was committed (the earlier credential is untouched); the pending row is
        // compensated and the wallet may start over.
        return refuse(() => vciError(c, 424, 'temporarily_unavailable'));
      }
      if (activation.outcome !== 'activated') {
        return refuse(() => vciError(c, 400, 'invalid_credential_request'));
      }
    } else {
      const activated = await issuedCredentialRepo.updateStatusIfCurrent(
        tenantId,
        reserved.credentialId,
        'pending',
        'active'
      );
      if (!activated) {
        return refuse(() => vciError(c, 400, 'invalid_credential_request'));
      }
    }

    const completeResponse = await nonceReservation.stub.fetch(
      new Request('https://internal/nonce/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: nonceReservation.nonceId,
          tenantId: nonceReservation.tenantId,
          reservationId: nonceReservation.reservationId,
        }),
      })
    );
    const completion = completeResponse.ok
      ? ((await completeResponse.json()) as { completed: boolean })
      : null;
    if (!completion?.completed) throw new Error('vci_nonce_completion_failed');
    nonceReservation = undefined;

    // D4 step 7: `issuing → issued`, remembering the holder key for the console's confirmation.
    if (offerStore && offerId) {
      const issued = await callOfferStore<{ completed: boolean }>(
        offerStore,
        '/issuance/complete',
        {
          id: offerId,
          tenantId,
          accessTokenJti: tokenResult.jti,
          holderJkt,
          now: Date.now(),
        }
      );
      if (!issued.completed) throw new Error('vci_issuance_completion_failed');
    }
    issuance = undefined;
    pendingCredential = undefined;
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    return c.json(response);
  } catch (error) {
    const compensated = await abandon();
    log.error('Credential issuance failed', {}, error as Error);
    // Refusals known before anything was signed. When every compensation completed they are
    // answered below 500, so the replication writer settles its permit; otherwise the outcome is
    // unknown and stays 5xx.
    const known =
      error instanceof ShardConfigUnavailableError ||
      (error instanceof Error &&
        (error.message.includes('x5c_required') ||
          error.message.includes('vc_issuer_key_retention_cap_reached')));
    if (known) {
      return compensated
        ? vciError(c, 424, 'temporarily_unavailable')
        : vciError(c, 503, 'temporarily_unavailable');
    }
    return vciError(c, 500, 'server_error');
  }
}

/** The `iss` of a proof JWT (not verified here): undefined when absent, null when unreadable. */
function decodeProofIssuer(proofJwt: string): string | undefined | null {
  try {
    const part = proofJwt.split('.')[1] ?? '';
    const padded = part.replace(/-/gu, '+').replace(/_/gu, '/');
    const payload = JSON.parse(atob(padded + '='.repeat((4 - (padded.length % 4)) % 4))) as {
      iss?: unknown;
    };
    if (payload.iss === undefined) return undefined;
    return typeof payload.iss === 'string' ? payload.iss : null;
  } catch {
    return null;
  }
}

/** The `key_attestation` header of a proof JWT (not verified here). */
function decodeKeyAttestationHeader(proofJwt: string): string | null {
  try {
    const part = proofJwt.split('.')[0] ?? '';
    const padded = part.replace(/-/gu, '+').replace(/_/gu, '/');
    const header = JSON.parse(atob(padded + '='.repeat((4 - (padded.length % 4)) % 4))) as {
      key_attestation?: unknown;
    };
    return typeof header.key_attestation === 'string' ? header.key_attestation : null;
  } catch {
    return null;
  }
}

async function callOfferStore<T>(
  stub: DurableObjectStub,
  path: string,
  body: Record<string, unknown>
): Promise<T> {
  const response = await stub.fetch(
    new Request(`https://internal${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
  if (!response.ok) throw new Error(`vci_offer_store_${path.replace(/\W+/g, '_')}_failed`);
  return (await response.json()) as T;
}

async function loadOffer(
  stub: DurableObjectStub,
  input: {
    offerId: string;
    tenantId: string;
    userId: string;
    credentialConfigurationId: string;
  }
): Promise<{ claims: Record<string, unknown>; subjectKind: CredentialSubjectKind }> {
  const response = await stub.fetch(
    new Request(
      `https://internal/get?id=${encodeURIComponent(input.offerId)}&tenant_id=${encodeURIComponent(input.tenantId)}`
    )
  );
  if (!response.ok) throw new Error('vci_offer_not_found');
  const offer = (await response.json()) as {
    userId: string;
    credentialConfigurationId: string;
    claims: Record<string, unknown>;
    // Absent only on a store that predates the issuance upgrade: those offers are end-user.
    subjectKind?: CredentialSubjectKind;
    status: string;
    expiresAt: number;
  };
  if (
    offer.status !== 'consumed' ||
    offer.expiresAt <= Date.now() ||
    offer.userId !== input.userId ||
    offer.credentialConfigurationId !== input.credentialConfigurationId
  ) {
    throw new Error('vci_offer_binding_mismatch');
  }
  return { claims: { ...offer.claims }, subjectKind: offer.subjectKind ?? 'end_user' };
}

/**
 * Sign within KeyManager so private key material never crosses the DO boundary.
 */
async function signSDJWTIssuer(
  env: Env,
  tenantId: string,
  payload: JWTPayload,
  options?: { requireX5c: boolean }
): Promise<string> {
  const doId = env.KEY_MANAGER.idFromName(`${tenantId}-v3`);
  const stub = env.KEY_MANAGER.get(doId) as unknown as VcCertificateKeyManager & {
    signSDJWTIssuerRpc(
      input: JWTPayload,
      options?: { requireX5c: boolean }
    ): Promise<{ token: string }>;
  };
  // HAIP `x5c`: give the signing key its issuer certificate first. Never blocks the issuance.
  if (typeof payload.iss === 'string') {
    await ensureVcSigningCertificate(
      env,
      stub,
      payload.iss,
      tenantId,
      Date.now(),
      typeof payload.exp === 'number' ? payload.exp * 1000 : undefined
    );
  }
  // A fresh stub: if the certificate calls broke the first one, the signing must not share its fate.
  const signer = env.KEY_MANAGER.get(doId) as unknown as typeof stub;
  return (
    await (options
      ? signer.signSDJWTIssuerRpc(payload, options)
      : signer.signSDJWTIssuerRpc(payload))
  ).token;
}

/**
 * Sign an ISO/IEC 18013-5 MSO inside KeyManager so private key material never crosses the DO boundary.
 */
async function signMdocIssuer(
  env: Env,
  tenantId: string,
  msoBytes: Uint8Array,
  issuer: string,
  expiresAtSec: number,
  options?: { requireX5c: boolean }
): Promise<unknown[]> {
  const doId = env.KEY_MANAGER.idFromName(`${tenantId}-v3`);
  const stub = env.KEY_MANAGER.get(doId) as unknown as VcCertificateKeyManager & {
    signMdocIssuerRpc(
      input: { msoBytesBase64Url: string; iss: string; exp?: number },
      options?: { requireX5c: boolean }
    ): Promise<{ issuerAuthBase64Url: string }>;
  };
  await ensureVcSigningCertificate(
    env,
    stub,
    issuer,
    tenantId,
    Date.now(),
    expiresAtSec * 1000,
    'mdoc'
  );
  const signer = env.KEY_MANAGER.get(doId) as unknown as typeof stub;
  const input = {
    msoBytesBase64Url: bytesToBase64Url(msoBytes),
    iss: issuer,
    exp: expiresAtSec,
  };
  const { issuerAuthBase64Url } = await (options
    ? signer.signMdocIssuerRpc(input, options)
    : signer.signMdocIssuerRpc(input));
  const decoded = cborDecode(base64UrlToBytes(issuerAuthBase64Url));
  if (!Array.isArray(decoded) || decoded.length !== 4) {
    throw new Error('Invalid COSE_Sign1 returned by KeyManager');
  }
  return decoded as unknown[];
}
