import { runSamlDrCoveredOperation } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { WorkerEntrypoint } from 'cloudflare:workers';
import type {
  AdminPresentationRef,
  AdminPresentationResult,
  AdminPresentationStatus,
  CreateAdminPresentationInput,
  CreateAdminPresentationResult,
  CreateCredentialOfferServiceInput,
  CreateCredentialOfferServiceResult,
  CreateHaipLoginInput,
  CreateHaipLoginResult,
  HaipLoginRef,
  HaipLoginResult,
} from '@authrim/ar-lib-core';
import {
  HAIP_ONLY_CREDENTIAL_CONFIGURATION_IDS,
  isValidPersistedUserId,
  isValidTenantIdentifier,
} from '@authrim/ar-lib-core';
import { readPreAuthorizedGate } from '../issuer/pre-authorized-gate';
import {
  prepareEndUserCredentialConsent,
  type PrepareEndUserCredentialConsentResult,
} from '../issuer/services/end-user-grant';
import type { Env } from '../types';
import {
  consumeAdminPresentation,
  createAdminPresentationRequest,
  getAdminPresentationStatus,
  submitAdminPresentationResponse,
} from '../verifier/admin/admin-vp-service';
import {
  consumeHaipLoginResult,
  createHaipLoginRequest,
  getHaipLoginStatus,
} from '../verifier/haip-login/haip-login-service';
import type { CreateCredentialOfferInput } from '../issuer/durable-objects/CredentialOfferStore';
import {
  generatePreAuthorizedCode,
  getCredentialOfferStoreForNewOffer,
} from '../utils/credential-offer-sharding';
import { generateRandomString, hashTransactionCode, sha256Base64url } from '../utils/crypto';

const DEFAULT_EXPIRY_SECONDS = 300;
const MIN_EXPIRY_SECONDS = 60;
const MAX_EXPIRY_SECONDS = 900;
const MAX_CLAIMS_BYTES = 32 * 1024;
const MAX_CLAIMS = 128;
const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const SNAPSHOT_HASH = /^[A-Za-z0-9_-]{32,128}$/;

type CredentialOfferStoreRpcStub = {
  createOfferRpc(input: CreateCredentialOfferInput): Promise<unknown>;
};

function requireIdentifier(value: string, field: string): string {
  const normalized = value?.trim();
  if (!normalized || !SAFE_IDENTIFIER.test(normalized)) {
    throw new Error(`invalid_${field}`);
  }
  return normalized;
}

function normalizeIssuer(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('invalid_credential_issuer');
  }
  url.pathname = url.pathname.replace(/\/$/, '');
  return url.toString().replace(/\/$/, '');
}

function validateClaims(
  claims: Record<string, unknown>,
  manifest: string[]
): { claimsJson: string; manifest: string[] } {
  const normalizedManifest = [...new Set(manifest.map((name) => name.trim()))].sort();
  if (
    normalizedManifest.length === 0 ||
    normalizedManifest.length > MAX_CLAIMS ||
    normalizedManifest.some((name) => !SAFE_IDENTIFIER.test(name))
  ) {
    throw new Error('invalid_claim_manifest');
  }

  const claimNames = Object.keys(claims).sort();
  if (
    claimNames.length !== normalizedManifest.length ||
    claimNames.some((name, index) => name !== normalizedManifest[index])
  ) {
    throw new Error('claim_manifest_mismatch');
  }

  const claimsJson = JSON.stringify(claims);
  if (new TextEncoder().encode(claimsJson).byteLength > MAX_CLAIMS_BYTES) {
    throw new Error('claims_too_large');
  }
  return { claimsJson, manifest: normalizedManifest };
}

function generateNumericTransactionCode(): string {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return String((bytes[0] ?? 0) % 1_000_000).padStart(6, '0');
}

async function verifyProfileContract(
  env: Env,
  input: CreateCredentialOfferServiceInput,
  manifest: string[]
): Promise<boolean> {
  const secret = env.VC_PROFILE_CONTRACT_HMAC_SECRET;
  if (
    !secret ||
    secret.length < 32 ||
    !SNAPSHOT_HASH.test(input.credentialProfileContractSignature)
  ) {
    return false;
  }
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const encoded = input.credentialProfileContractSignature.replace(/-/g, '+').replace(/_/g, '/');
  const padded = encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=');
  const signature = Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
  return crypto.subtle.verify(
    'HMAC',
    key,
    signature,
    new TextEncoder().encode(
      JSON.stringify([
        input.tenantId,
        input.credentialProfileId,
        input.credentialProfileVersion,
        input.credentialProfileSnapshotHash,
        input.credentialConfigurationId,
        input.mappingVersionId,
        input.mappingSnapshotHash,
        manifest,
      ])
    )
  );
}

/** Same-device and cross-device offer by reference (OpenID4VCI §4.1.3). */
function toCredentialOfferQrValue(credentialOfferUri: string): string {
  return `openid-credential-offer://?credential_offer_uri=${encodeURIComponent(credentialOfferUri)}`;
}

/** RPC-only facade. It is not mounted on ar-vc's public Hono routes. */
export class VCIssuerEntrypoint extends WorkerEntrypoint<Env> {
  async createCredentialOffer(
    input: CreateCredentialOfferServiceInput
  ): Promise<CreateCredentialOfferServiceResult> {
    // Input checks have no side effect and run before the replication permit: an exception inside
    // the permit is kept as an unconfirmed write. Inside it, a refusal is returned as a value and
    // thrown only after the permit completed.
    if (!isValidTenantIdentifier(input.tenantId)) throw new Error('invalid_tenant_id');
    const userId = requireIdentifier(input.userId, 'user_id');
    const credentialProfileId = requireIdentifier(
      input.credentialProfileId,
      'credential_profile_id'
    );
    const credentialConfigurationId = requireIdentifier(
      input.credentialConfigurationId,
      'credential_configuration_id'
    );
    // Identity and administrator credentials are issued over HAIP only; Credential Profiles
    // cannot offer them. Decided on the normalised id that is stored.
    if (HAIP_ONLY_CREDENTIAL_CONFIGURATION_IDS.has(credentialConfigurationId)) {
      throw new Error('reserved_credential_configuration');
    }
    const mappingVersionId = requireIdentifier(input.mappingVersionId, 'mapping_version_id');
    if (
      !Number.isSafeInteger(input.credentialProfileVersion) ||
      input.credentialProfileVersion < 1
    ) {
      throw new Error('invalid_credential_profile_version');
    }
    if (!SNAPSHOT_HASH.test(input.mappingSnapshotHash)) {
      throw new Error('invalid_mapping_snapshot_hash');
    }
    if (!SNAPSHOT_HASH.test(input.credentialProfileSnapshotHash)) {
      throw new Error('invalid_credential_profile_snapshot_hash');
    }
    const credentialIssuer = normalizeIssuer(input.credentialIssuer);
    const validated = validateClaims(input.claims, input.claimManifest);
    if (!(await verifyProfileContract(this.env, input, validated.manifest))) {
      throw new Error('invalid_credential_profile_contract');
    }
    const claimManifestHash = await sha256Base64url(JSON.stringify(validated.manifest));
    const requestedExpiry = input.expiresInSeconds ?? DEFAULT_EXPIRY_SECONDS;
    if (!Number.isFinite(requestedExpiry)) {
      throw new Error('invalid_offer_expiry');
    }
    const expiresInSeconds = Math.min(
      Math.max(Math.trunc(requestedExpiry), MIN_EXPIRY_SECONDS),
      MAX_EXPIRY_SECONDS
    );

    // A permit that fails while the setting was being read (a failed read is an unconfirmed write)
    // created no offer, so the caller may retry; later failures are reported as they are.
    const progress: { stage: 'admission' | 'settings' | 'offer' } = { stage: 'admission' };
    let outcome: CreateCredentialOfferServiceResult | { refusal: string };
    try {
      outcome = await runSamlDrCoveredOperation(
        this.env,
        this.ctx,
        async (env): Promise<CreateCredentialOfferServiceResult | { refusal: string }> => {
          progress.stage = 'settings';
          const gate = await readPreAuthorizedGate(env, input.tenantId);
          if (gate === 'unavailable')
            return { refusal: 'credential_issuance_settings_unavailable' };
          if (gate === 'disabled') return { refusal: 'pre_authorized_issuance_disabled' };
          progress.stage = 'offer';
          const createdAt = Date.now();
          const expiresAt = createdAt + expiresInSeconds * 1000;
          const { stub, offerId } = await getCredentialOfferStoreForNewOffer(
            env,
            input.tenantId,
            userId,
            crypto.randomUUID()
          );
          const preAuthorizedCode = generatePreAuthorizedCode(offerId, generateRandomString(32));
          const transactionCode = input.transactionCodeRequired
            ? generateNumericTransactionCode()
            : undefined;

          await (stub as unknown as CredentialOfferStoreRpcStub).createOfferRpc({
            id: offerId,
            tenantId: input.tenantId,
            userId,
            credentialProfileId,
            credentialProfileVersion: input.credentialProfileVersion,
            credentialProfileSnapshotHash: input.credentialProfileSnapshotHash,
            credentialConfigurationId,
            mappingVersionId,
            mappingSnapshotHash: input.mappingSnapshotHash,
            claimManifestHash,
            claims: JSON.parse(validated.claimsJson) as Record<string, unknown>,
            preAuthorizedCodeHash: await sha256Base64url(preAuthorizedCode),
            txCodeHash: transactionCode
              ? await hashTransactionCode(
                  env.VC_TRANSACTION_CODE_HMAC_SECRET,
                  input.tenantId,
                  offerId,
                  transactionCode
                )
              : undefined,
            createdAt,
            expiresAt,
          });

          const credentialOfferUri = `${credentialIssuer}/vci/offers/${encodeURIComponent(preAuthorizedCode)}`;
          return {
            offerId,
            credentialOfferUri,
            credentialOffer: toCredentialOfferQrValue(credentialOfferUri),
            expiresAt,
            claimManifestHash,
            ...(transactionCode ? { transactionCode } : {}),
          };
        }
      );
    } catch (error) {
      if (progress.stage === 'settings')
        throw new Error('credential_issuance_settings_unavailable');
      throw error;
    }
    if ('refusal' in outcome) throw new Error(outcome.refusal);
    return outcome;
  }

  /**
   * Whether the end user may be issued the identity credential and with which claims, for the
   * consent screen (Phase 1C): eligibility, the claim values and the keyed digest of the full
   * claim set. `{ available: false }` while end-user issuance is not available. Read-only. The
   * tenant comes from the call, which only ar-auth's service binding can make (the same trust
   * model as `createHaipLoginRequest`).
   */
  async prepareEndUserCredentialConsent(input: {
    tenantId: string;
    userId: string;
  }): Promise<PrepareEndUserCredentialConsentResult> {
    if (!isValidTenantIdentifier(input?.tenantId)) throw new Error('invalid_tenant_id');
    // The persisted user id shape (a NanoID may start with '-' or '_'), not the offer identifier one.
    const userId = input.userId;
    if (!isValidPersistedUserId(userId)) throw new Error('invalid_user_id');
    return runSamlDrCoveredOperation(this.env, this.ctx, (env) =>
      prepareEndUserCredentialConsent(env, { tenantId: input.tenantId, userId })
    );
  }

  /** Start a login by a HAIP presentation. */
  async createHaipLoginRequest(input: CreateHaipLoginInput): Promise<CreateHaipLoginResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, (env) =>
      createHaipLoginRequest(env, input)
    );
  }

  /** Null unless the request is of exactly this browser. */
  async getHaipLoginStatus(input: HaipLoginRef) {
    return runSamlDrCoveredOperation(this.env, this.ctx, (env) => getHaipLoginStatus(env, input));
  }

  /** The verified result, once, to the browser that started the request. */
  async consumeHaipLoginResult(
    input: HaipLoginRef & { responseCode?: string }
  ): Promise<HaipLoginResult | null> {
    return runSamlDrCoveredOperation(this.env, this.ctx, (env) =>
      consumeHaipLoginResult(env, input)
    );
  }

  /** Start an administrator presentation (second factor of a step-up, or its enrolment). */
  async createAdminPresentationRequest(
    input: CreateAdminPresentationInput
  ): Promise<CreateAdminPresentationResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, (env) =>
      createAdminPresentationRequest(env, input)
    );
  }

  /** Null unless the request is one of exactly this admin session. */
  async getAdminPresentationStatus(
    input: AdminPresentationRef
  ): Promise<{ status: AdminPresentationStatus; expiresAt: number; errorCode?: string } | null> {
    return runSamlDrCoveredOperation(this.env, this.ctx, (env) =>
      getAdminPresentationStatus(env, input)
    );
  }

  /** The verified result, once, to the admin session that asked for it. */
  async consumeAdminPresentation(
    input: AdminPresentationRef
  ): Promise<AdminPresentationResult | null> {
    return runSamlDrCoveredOperation(this.env, this.ctx, (env) =>
      consumeAdminPresentation(env, input)
    );
  }

  /** The browser's answer to a Digital Credentials API request, for the session that asked. */
  async submitAdminPresentationResponse(input: AdminPresentationRef & { data: unknown }): Promise<{
    outcome: 'verified' | 'refused' | 'unknown' | 'replayed' | 'unavailable';
    error?: string;
  }> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) => {
      const { data, ...ref } = input;
      const outcome = await submitAdminPresentationResponse(env, ref, data);
      return outcome.kind === 'refused'
        ? { outcome: 'refused', error: outcome.error }
        : { outcome: outcome.kind };
    });
  }
}

export const SAML_DR_WRITER_SURFACES = [
  'rpc:VCIssuerEntrypoint.consumeAdminPresentation',
  'rpc:VCIssuerEntrypoint.consumeHaipLoginResult',
  'rpc:VCIssuerEntrypoint.createAdminPresentationRequest',
  'rpc:VCIssuerEntrypoint.createCredentialOffer',
  'rpc:VCIssuerEntrypoint.createHaipLoginRequest',
  'rpc:VCIssuerEntrypoint.getAdminPresentationStatus',
  'rpc:VCIssuerEntrypoint.getHaipLoginStatus',
  'rpc:VCIssuerEntrypoint.prepareEndUserCredentialConsent',
  'rpc:VCIssuerEntrypoint.submitAdminPresentationResponse',
] as const;
