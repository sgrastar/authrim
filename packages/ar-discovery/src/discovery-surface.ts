/**
 * Narrows a discovery document to the protocol surface a runtime mounts.
 *
 * The filter only removes members or intersects their lists with what the surface mounts. It never
 * adds a member the unfiltered document lacks, so a runtime cannot advertise more than the
 * handler would have produced without a surface.
 */

import type { OIDCProviderMetadata, OidcProtocolSurface } from '@authrim/ar-lib-core';

type Metadata = Record<string, unknown>;

/** Discovery members that point at one endpoint of the surface. */
const ENDPOINT_MEMBERS: Readonly<Record<string, OidcProtocolSurface['endpoints'][number]>> = {
  jwks_uri: 'jwks',
  authorization_endpoint: 'authorization',
  token_endpoint: 'token',
  userinfo_endpoint: 'userinfo',
  registration_endpoint: 'registration',
  introspection_endpoint: 'introspection',
  revocation_endpoint: 'revocation',
  pushed_authorization_request_endpoint: 'par',
  device_authorization_endpoint: 'device_authorization',
  backchannel_authentication_endpoint: 'backchannel_authentication',
  end_session_endpoint: 'end_session',
  check_session_iframe: 'check_session',
};

/** Members that describe the backchannel authentication (CIBA) endpoint. */
const BACKCHANNEL_AUTHENTICATION_MEMBERS = [
  'backchannel_token_delivery_modes_supported',
  'backchannel_authentication_request_signing_alg_values_supported',
  'backchannel_user_code_parameter_supported',
];

/** Members that exist only for an encryption feature. */
const REQUEST_OBJECT_ENCRYPTION_MEMBERS = [
  'request_object_encryption_alg_values_supported',
  'request_object_encryption_enc_values_supported',
];
const TOKEN_ENCRYPTION_MEMBERS = [
  'authorization_encryption_alg_values_supported',
  'authorization_encryption_enc_values_supported',
  'id_token_encryption_alg_values_supported',
  'id_token_encryption_enc_values_supported',
  'userinfo_encryption_alg_values_supported',
  'userinfo_encryption_enc_values_supported',
];

/** The claims-parameter syntax extensions (selective abort/omit, transformed claims). */
const CLAIMS_SYNTAX_MEMBERS = [
  'claims_parameter_supported',
  'selective_abort_omit_supported',
  'selective_abort_omit_schema_supported',
  'transformed_claims_functions_supported',
  'transformed_claims_predefined',
  'transformed_claims_max_depth',
  'transformed_claims_max_count',
];

const ID_JAG_MEMBERS = [
  'identity_chaining_requested_token_types_supported',
  'id_jag_subject_token_types_supported',
];

const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';

function remove(metadata: Metadata, members: readonly string[]): void {
  for (const member of members) delete metadata[member];
}

/**
 * Keeps the members of a list that the surface mounts. A member the document has stays even when
 * nothing is left (`[]`): removing it would make a client assume the protocol default.
 */
function intersect(metadata: Metadata, member: string, mounted: readonly string[]): void {
  const value = metadata[member];
  if (!Array.isArray(value)) return;
  const kept = (value as unknown[]).filter(
    (entry) => typeof entry === 'string' && mounted.includes(entry)
  );
  metadata[member] = kept;
}

/**
 * The discovery document narrowed to `surface`. The input is not modified.
 */
export function applySurfaceToDiscovery(
  metadata: OIDCProviderMetadata,
  surface: OidcProtocolSurface
): OIDCProviderMetadata {
  const result: Metadata = { ...(metadata as unknown as Metadata) };
  const hasEndpoint = (endpoint: OidcProtocolSurface['endpoints'][number]) =>
    surface.endpoints.includes(endpoint);
  const hasFeature = (feature: OidcProtocolSurface['features'][number]) =>
    surface.features.includes(feature);

  for (const [member, endpoint] of Object.entries(ENDPOINT_MEMBERS)) {
    if (!hasEndpoint(endpoint)) delete result[member];
  }
  if (!hasEndpoint('par')) delete result.require_pushed_authorization_requests;
  if (!hasEndpoint('authorization')) {
    remove(result, [
      'authorization_response_iss_parameter_supported',
      'code_challenge_methods_supported',
      'acr_values_supported',
      'prompt_values_supported',
    ]);
  }
  if (!hasEndpoint('backchannel_authentication')) {
    remove(result, BACKCHANNEL_AUTHENTICATION_MEMBERS);
  }
  if (!hasFeature('mtls')) delete result.tls_client_certificate_bound_access_tokens;

  // Lists the surface declares.
  intersect(result, 'grant_types_supported', surface.grantTypes);
  // offline_access asks for a refresh token: not advertised where no refresh grant is mounted.
  const scopes = result.scopes_supported;
  if (Array.isArray(scopes) && !surface.grantTypes.includes('refresh_token')) {
    result.scopes_supported = (scopes as unknown[]).filter((scope) => scope !== 'offline_access');
  }
  if (!hasFeature('token_exchange')) {
    const grants = result.grant_types_supported;
    if (Array.isArray(grants)) {
      const kept = (grants as string[]).filter((grant) => grant !== TOKEN_EXCHANGE_GRANT);
      result.grant_types_supported = kept;
    }
  }
  intersect(result, 'response_types_supported', surface.responseTypes);
  intersect(result, 'response_modes_supported', surface.responseModes);
  intersect(result, 'subject_types_supported', surface.subjectTypes);
  intersect(result, 'token_endpoint_auth_methods_supported', surface.tokenEndpointAuthMethods);
  // A runtime with a surface authenticates the client at revocation and introspection with the
  // registered method only, and never with client_secret_jwt there (only a hash of the secret is
  // kept, which cannot verify that assertion). Introspection admits no public client either.
  const managementMethods = surface.tokenEndpointAuthMethods.filter(
    (method) => method !== 'client_secret_jwt'
  );
  if (hasEndpoint('introspection')) {
    intersect(
      result,
      'introspection_endpoint_auth_methods_supported',
      managementMethods.filter((method) => method !== 'none')
    );
  } else {
    delete result.introspection_endpoint_auth_methods_supported;
    delete result.introspection_endpoint_auth_signing_alg_values_supported;
  }
  if (hasEndpoint('revocation')) {
    intersect(result, 'revocation_endpoint_auth_methods_supported', managementMethods);
  } else {
    delete result.revocation_endpoint_auth_methods_supported;
    delete result.revocation_endpoint_auth_signing_alg_values_supported;
  }

  const authMethods = Array.isArray(result.token_endpoint_auth_methods_supported)
    ? (result.token_endpoint_auth_methods_supported as string[])
    : [];
  if (
    !authMethods.some((method) => method === 'private_key_jwt' || method === 'client_secret_jwt')
  ) {
    delete result.token_endpoint_auth_signing_alg_values_supported;
  }
  if (!authMethods.includes('attest_jwt_client_auth')) {
    remove(result, [
      'client_attestation_signing_alg_values_supported',
      'client_attestation_pop_signing_alg_values_supported',
    ]);
  }

  // Request objects.
  result.request_parameter_supported = surface.requestObjects.byValue;
  result.request_uri_parameter_supported = hasFeature('request_uri_https') || hasFeature('par');
  if (!surface.requestObjects.byValue && !hasFeature('request_uri_https') && !hasFeature('par')) {
    delete result.request_object_signing_alg_values_supported;
  }
  if (!hasFeature('request_object_encryption')) {
    remove(result, REQUEST_OBJECT_ENCRYPTION_MEMBERS);
  }

  // Encryption, JARM and the userinfo response.
  if (!hasFeature('token_encryption')) remove(result, TOKEN_ENCRYPTION_MEMBERS);
  const modes = result.response_modes_supported;
  const jarmMounted =
    Array.isArray(modes) &&
    (modes as string[]).some((mode) => mode.split('.').includes('jwt') || mode === 'jwt');
  if (!jarmMounted) delete result.authorization_signing_alg_values_supported;
  if (!hasEndpoint('userinfo')) delete result.userinfo_signing_alg_values_supported;

  // Logout propagation.
  if (!surface.logout.includes('frontchannel')) {
    remove(result, ['frontchannel_logout_supported', 'frontchannel_logout_session_supported']);
  }
  if (!surface.logout.includes('backchannel')) {
    remove(result, ['backchannel_logout_supported', 'backchannel_logout_session_supported']);
  }

  // Other features.
  if (!hasFeature('dpop')) delete result.dpop_signing_alg_values_supported;
  if (!hasFeature('claims_parameter')) remove(result, CLAIMS_SYNTAX_MEMBERS);
  if (!hasFeature('native_sso')) delete result.native_sso_supported;
  if (!hasFeature('rar')) delete result.authorization_details_types_supported;
  if (!hasFeature('id_jag')) remove(result, ID_JAG_MEMBERS);
  const prompts = result.prompt_values_supported;
  if (Array.isArray(prompts) && !hasFeature('prompt_create')) {
    result.prompt_values_supported = (prompts as string[]).filter((value) => value !== 'create');
  }

  return result as unknown as OIDCProviderMetadata;
}
