/**
 * Issuer Metadata Routes
 *
 * Credential Issuer metadata and the RFC 8414 metadata of the pre-authorized Authorization
 * Server that ar-vc runs at `<issuer>/vci`. The OIDC/FAPI discovery documents served by
 * ar-discovery are not involved.
 *
 * @see https://openid.net/specs/openid-4-verifiable-credential-issuance-1_0.html#section-12.2
 */

import type { Context } from 'hono';
import type { Env } from '../../types';
import {
  IDENTITY_CREDENTIAL_CONFIGURATION_ID,
  MDL_CREDENTIAL_CONFIGURATION_ID,
  ensureDatabaseAdapter,
  getTenantIdFromContext,
  loadEndUserIssuanceSetting,
  loadWalletAllowlist,
  haipIssuanceAvailable,
  preAuthorizedIssuanceAllowed,
  resolveRequiredKeyStorage,
  resolveTenantMetadataContext,
  type KeyStorageLevel,
} from '@authrim/ar-lib-core';
import { readPreAuthorizedGate } from '../pre-authorized-gate';
import type { Env as CoreEnv } from '@authrim/ar-lib-core';
import { getRequestIssuerUrl } from '../../request-identifiers';
import {
  getCredentialConfiguration,
  listCredentialConfigurations,
  toCredentialConfigurationMetadata,
} from '../credential-configurations';

export const PRE_AUTHORIZED_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:pre-authorized_code';

/** Identifier of the pre-authorized Authorization Server for a Credential Issuer. */
export function getVciAuthorizationServer(credentialIssuer: string): string {
  return `${credentialIssuer}/vci`;
}

/**
 * GET /.well-known/openid-credential-issuer
 */
export async function issuerMetadataRoute(c: Context<{ Bindings: Env }>): Promise<Response> {
  const baseUrl = getRequestIssuerUrl(c);

  // The Authrim OP is a second authorization server (authorization code flow with PAR and DPoP,
  // clients authenticated by wallet attestation) once the tenant has allowlisted a wallet. It
  // comes after the pre-authorized one, which wallets that read the first entry keep using.
  let opEnabled = false;
  try {
    opEnabled = (
      await loadWalletAllowlist(c.env as unknown as CoreEnv, getTenantIdFromContext(c as never))
    ).entries.some((entry) => entry.enabled && entry.keyAttestationRoots.length > 0);
  } catch {
    // An unreadable allowlist accepts no wallet, so the OP is not advertised.
  }

  // The pre-authorized authorization server exists only while the tenant has the `/vci` flow on.
  // An unreadable setting is treated as off.
  const preAuthorized =
    (await readPreAuthorizedGate(c.env, getTenantIdFromContext(c as never))) === 'enabled';

  // The end-user identity configuration is listed only while the tenant has enabled it (its saved
  // setting) and the switch for end-user issuance is on; the setting also gives the key storage
  // level the metadata lists. An unreadable setting counts as off. Nothing is read while the
  // switch is off, and the administrator configuration never depends on this setting.
  let identityKeyStorage: KeyStorageLevel | null = null;
  const identityConfiguration = getCredentialConfiguration(IDENTITY_CREDENTIAL_CONFIGURATION_ID);
  if (
    opEnabled &&
    identityConfiguration?.haipKeyAttestation &&
    haipIssuanceAvailable(IDENTITY_CREDENTIAL_CONFIGURATION_ID)
  ) {
    try {
      const tenantId = getTenantIdFromContext(c as never);
      const tenantMetadata = await resolveTenantMetadataContext(
        c.env as unknown as CoreEnv,
        tenantId
      );
      const setting = await loadEndUserIssuanceSetting(
        ensureDatabaseAdapter(tenantMetadata.coreDb, 'vc-issuer-metadata'),
        tenantId
      );
      if (setting.state === 'enabled') {
        identityKeyStorage = resolveRequiredKeyStorage(
          {
            id: identityConfiguration.id,
            haipKeyAttestation: identityConfiguration.haipKeyAttestation,
          },
          setting.document
        );
      }
    } catch {
      // Unreadable: not listed.
    }
  }

  const authorizationServers = [
    ...(preAuthorized ? [getVciAuthorizationServer(baseUrl)] : []),
    ...(opEnabled ? [baseUrl] : []),
  ];
  // Each configuration is listed only where some flow can issue it: the OP for configurations
  // with a HAIP key attestation, the pre-authorized server for the others.
  const isEndUserHaipConfig = (id: string): boolean =>
    id === IDENTITY_CREDENTIAL_CONFIGURATION_ID || id === MDL_CREDENTIAL_CONFIGURATION_ID;
  const available = listCredentialConfigurations().filter(
    (configuration) =>
      (opEnabled &&
        configuration.haipKeyAttestation !== undefined &&
        haipIssuanceAvailable(configuration.id) &&
        (!isEndUserHaipConfig(configuration.id) || identityKeyStorage !== null)) ||
      (preAuthorized && preAuthorizedIssuanceAllowed(configuration.id, true))
  );
  const metadata = {
    credential_issuer: baseUrl,
    ...(authorizationServers.length ? { authorization_servers: authorizationServers } : {}),
    credential_endpoint: `${baseUrl}/vci/credential`,
    nonce_endpoint: `${baseUrl}/vci/nonce`,
    ...(preAuthorized ? { deferred_credential_endpoint: `${baseUrl}/vci/deferred` } : {}),
    display: [{ name: 'Authrim', locale: 'en' }],
    credential_configurations_supported: Object.fromEntries(
      available.map((configuration) => [
        configuration.id,
        toCredentialConfigurationMetadata(configuration, {
          haip: opEnabled,
          ...(isEndUserHaipConfig(configuration.id) && identityKeyStorage
            ? { requiredKeyStorage: identityKeyStorage }
            : {}),
        }),
      ])
    ),
  };

  return c.json(metadata);
}

/**
 * GET /.well-known/oauth-authorization-server/vci
 *
 * Pre-authorized-only AS: no authorization endpoint, so `response_types_supported` is omitted
 * (RFC 8414 §3.2 forbids empty arrays; OpenID4VCI §12.2.4 allows the omission).
 */
export async function vciAuthorizationServerMetadataRoute(
  c: Context<{ Bindings: Env }>
): Promise<Response> {
  const baseUrl = getRequestIssuerUrl(c);
  // Not published while the tenant has pre-authorized issuance off (or it cannot be read).
  if ((await readPreAuthorizedGate(c.env, getTenantIdFromContext(c as never))) !== 'enabled') {
    return c.json({ error: 'not_found' }, 404);
  }
  return c.json({
    issuer: getVciAuthorizationServer(baseUrl),
    token_endpoint: `${baseUrl}/vci/token`,
    grant_types_supported: [PRE_AUTHORIZED_CODE_GRANT],
    token_endpoint_auth_methods_supported: ['none'],
    'pre-authorized_grant_anonymous_access_supported': true,
  });
}
