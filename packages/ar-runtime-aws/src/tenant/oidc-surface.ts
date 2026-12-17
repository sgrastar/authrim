/**
 * The OIDC protocol surface the AWS tenant runtime declares (`Env.OIDC_PROTOCOL_SURFACE`), per
 * runtime stage. Discovery advertises only what is listed, and every early check refuses what is
 * not. A stage without a row here has no surface yet: asking for it throws, so a deployment that
 * names such a stage cannot start serving.
 */
import type { OidcProtocolSurface } from '@authrim/ar-lib-core/types/oidc-protocol-surface';
import { AWS_RUNTIME_STAGE, type AwsRuntimeStage } from '../stage';

export const OIDC_PROTOCOL_SURFACE_INVALID = 'oidc_protocol_surface_invalid';

function frozen(surface: OidcProtocolSurface): OidcProtocolSurface {
  return Object.freeze({
    version: surface.version,
    endpoints: Object.freeze([...surface.endpoints]),
    grantTypes: Object.freeze([...surface.grantTypes]),
    responseTypes: Object.freeze([...surface.responseTypes]),
    responseModes: Object.freeze([...surface.responseModes]),
    subjectTypes: Object.freeze([...surface.subjectTypes]),
    tokenEndpointAuthMethods: Object.freeze([...surface.tokenEndpointAuthMethods]),
    requestObjects: Object.freeze({ byValue: surface.requestObjects.byValue }),
    logout: Object.freeze([...surface.logout]),
    features: Object.freeze([...surface.features]),
  });
}

/** Metadata and keys only: no authorization, token or logout endpoint, no optional feature. */
const METADATA_ONLY = frozen({
  version: 2,
  endpoints: ['discovery', 'jwks', 'webfinger'],
  grantTypes: [],
  responseTypes: [],
  responseModes: [],
  subjectTypes: ['public'],
  tokenEndpointAuthMethods: [],
  requestObjects: { byValue: false },
  logout: [],
  features: [],
});

export const AWS_OIDC_SURFACE_BY_STAGE: Readonly<
  Partial<Record<AwsRuntimeStage, OidcProtocolSurface>>
> = Object.freeze({
  A: METADATA_ONLY,
  // The login UI's public reads served from this stage are not protocol endpoints: the surface
  // stays metadata only until sign-in itself is served.
  B1: METADATA_ONLY,
  // Passkey enrolment through an administrator's link is not a protocol endpoint either.
  B2: METADATA_ONLY,
});

/** The surface of `stage` (default: the stage this build serves); throws when it has none. */
export function awsOidcSurface(stage: AwsRuntimeStage = AWS_RUNTIME_STAGE): OidcProtocolSurface {
  const surface = AWS_OIDC_SURFACE_BY_STAGE[stage];
  if (!surface) throw new Error(OIDC_PROTOCOL_SURFACE_INVALID);
  return surface;
}
