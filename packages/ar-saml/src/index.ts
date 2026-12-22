import {
  runSamlDrCoveredFetch,
  runSamlDrCoveredOperation,
} from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
/**
 * Authrim SAML 2.0 Worker
 *
 * Implements SAML 2.0 Identity Provider (IdP) and Service Provider (SP) functionality.
 *
 * IdP Endpoints:
 * - GET  /saml/idp/metadata - IdP metadata
 * - GET  /saml/idp/sso      - SSO (HTTP-Redirect Binding)
 * - POST /saml/idp/sso      - SSO (HTTP-POST Binding)
 * - GET  /idp/profile/SAML2/Redirect/SSO - GakuNin/Shibboleth SAML2 SSO alias
 * - POST /idp/profile/SAML2/POST/SSO     - GakuNin/Shibboleth SAML2 SSO alias
 * - GET  /saml/idp/init     - IdP-initiated SSO
 * - POST /saml/idp/slo      - Single Logout
 * - GET  /idp/profile/SAML2/Redirect/SLO - GakuNin/Shibboleth SAML2 SLO alias
 * - POST /idp/profile/SAML2/POST/SLO     - GakuNin/Shibboleth SAML2 SLO alias
 *
 * SP Endpoints:
 * - GET  /saml/sp/metadata  - SP metadata
 * - GET  /saml/sp/login     - Initiate login (SP-initiated)
 * - POST /saml/sp/acs       - Assertion Consumer Service
 * - POST /saml/sp/slo       - Single Logout
 *
 * The IdP and SP endpoints (and the metadata) answer 403 while the tenant has SAML turned off
 * (federation.saml_enabled); /saml/health and the admin API below are not affected.
 *
 * Admin Endpoints:
 * - GET    /api/admin/saml-providers     - List SAML providers
 * - POST   /api/admin/saml-providers     - Create SAML provider
 * - GET    /api/admin/saml-providers/:id - Get SAML provider
 * - PUT    /api/admin/saml-providers/:id - Update SAML provider
 * - DELETE /api/admin/saml-providers/:id - Delete SAML provider
 * - GET    /api/admin/saml-attribute-presets - List SAML attribute presets
 * - POST   /api/admin/saml-attribute-presets - Create custom SAML attribute preset
 * - DELETE /api/admin/saml-attribute-presets/:id - Delete custom SAML attribute preset
 * - POST   /api/admin/saml-metadata/preview - Fetch and parse metadata before registration
 * - POST   /api/admin/saml-providers/:id/import-metadata - Import metadata
 * - POST   /api/admin/saml-providers/:id/refresh-metadata - Refresh metadata URL
 * - POST   /api/admin/saml-providers/:id/signing-rollover/publish-next - Publish next signing certificate
 * - POST   /api/admin/saml-providers/:id/signing-rollover/promote-next - Promote next signing certificate
 * - POST   /api/admin/saml-providers/:id/signing-rollover/retire-backup - Retire backup signing certificate
 */

import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { cors } from 'hono/cors';
import type { Env } from '@authrim/ar-lib-core';
import {
  adminAuthMiddleware,
  adminWriteRateLimitMiddleware,
  adminApiReadOnlyMiddleware,
  createReleaseRolloutMutationFenceMiddleware,
  rateLimitMiddleware,
  getRateLimitProfileAsync,
  requestContextMiddleware,
  pluginContextMiddleware,
  diagnosticLoggingMiddleware,
  createErrorResponse,
  AR_ERROR_CODES,
  SAML_LOGIN_CANCEL_PATH,
  getLogger,
} from '@authrim/ar-lib-core';

// Import handlers (to be implemented)
import { handleIdPMetadata } from './idp/metadata';
import { handleIdPSSO } from './idp/sso';
import { handleIdPLoginCancel } from './idp/login-cancel';
import { handleIdPInitiated } from './idp/idp-initiated';
import { handleIdPSLO } from './idp/slo';
import { handleSPMetadata } from './sp/metadata';
import { handleSPLogin } from './sp/login';
import { handleFederationIdPSearch } from './sp/federation-search';
import { handleSPACS } from './sp/acs';
import { handleSPSLO } from './sp/slo';
import {
  handleListProviders,
  handleCreateProvider,
  handleGetProvider,
  handleUpdateProvider,
  handleDeleteProvider,
  handleGetSAMLSettings,
  handleUpdateSAMLSettings,
  handleUpdateSAMLLocalSigning,
  handleExportSAMLLocalSigningDRBundle,
  handleImportSAMLLocalSigningDRBundle,
  handleListAttributePresets,
  handleCreateAttributePreset,
  handleDeleteAttributePreset,
  handlePreviewMetadata,
  handleImportMetadata,
  handleRefreshMetadata,
  handleRefreshFederationMetadataSource,
  handleMaterializeFederationEntity,
  handlePreviewFederationTrustCertificate,
  handleListAggregatePreviewEntities,
  handleStartAggregateBatchCreate,
  handleGetAggregateBatchStatus,
  handlePublishSigningNext,
  handlePromoteSigningNext,
  handleRetireSigningBackup,
} from './admin/providers';
import { handleScheduled } from './scheduled';
import { samlEnabledMiddleware } from './common/saml-enabled';
import {
  GAKUNIN_SHIBBOLETH_SAML2_IDP_SLO_POST_PATH,
  GAKUNIN_SHIBBOLETH_SAML2_IDP_SLO_REDIRECT_PATH,
  GAKUNIN_SHIBBOLETH_SAML2_IDP_SSO_POST_PATH,
  GAKUNIN_SHIBBOLETH_SAML2_IDP_SSO_REDIRECT_PATH,
} from './idp/shibboleth-compat';

// Create Hono app with Cloudflare Workers bindings
const app = new Hono<{ Bindings: Env }>();

// CORS middleware
app.use(
  '*',
  cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
    maxAge: 86400,
  })
);

app.use('*', requestContextMiddleware());
app.use(
  '*',
  diagnosticLoggingMiddleware({
    excludePatterns: [/^\/saml\/health/, /^\/api\/health/, /^\/health\//],
  })
);
app.use('*', pluginContextMiddleware());

// The tenant's SAML switch (federation.saml_enabled). It decides on the request path, so it covers
// every protocol endpoint below, the Shibboleth aliases and anything added later under /saml/;
// the health check and the admin API stay available.
app.use('*', samlEnabledMiddleware());

// Health check
app.get('/saml/health', (c) => {
  return c.json({
    status: 'ok',
    service: 'ar-saml',
    version: '0.1.0',
    timestamp: new Date().toISOString(),
  });
});

// ============================================================================
// IdP Endpoints
// ============================================================================

/**
 * IdP Metadata
 * Returns SAML 2.0 IdP metadata XML document
 */
app.get('/saml/idp/metadata', handleIdPMetadata);

/**
 * SSO Endpoint (HTTP-Redirect Binding)
 * Receives SAML AuthnRequest via URL parameters
 */
app.get('/saml/idp/sso', handleIdPSSO);
app.get(GAKUNIN_SHIBBOLETH_SAML2_IDP_SSO_REDIRECT_PATH, handleIdPSSO);

/**
 * SSO Endpoint (HTTP-POST Binding)
 * Receives SAML AuthnRequest via POST body
 */
app.post('/saml/idp/sso', handleIdPSSO);
app.post(GAKUNIN_SHIBBOLETH_SAML2_IDP_SSO_POST_PATH, handleIdPSSO);

/**
 * Attribute release consent callback
 * Handles the user decision for SAML Attribute release before responding to the SP.
 */

/**
 * A sign-in the person stopped at the Login UI: answers the SP with a failure Response (once, for
 * the interaction that was cancelled for the request; see idp/login-cancel.ts).
 */
app.get(SAML_LOGIN_CANCEL_PATH, handleIdPLoginCancel);

/**
 * IdP-Initiated SSO
 * Generates SAML Response without AuthnRequest
 */
app.get('/saml/idp/init', handleIdPInitiated);

/**
 * Single Logout (IdP) - POST Binding
 */
app.post('/saml/idp/slo', handleIdPSLO);
app.post(GAKUNIN_SHIBBOLETH_SAML2_IDP_SLO_POST_PATH, handleIdPSLO);

/**
 * Single Logout (IdP) - Redirect Binding
 */
app.get('/saml/idp/slo', handleIdPSLO);
app.get(GAKUNIN_SHIBBOLETH_SAML2_IDP_SLO_REDIRECT_PATH, handleIdPSLO);

// ============================================================================
// SP Endpoints
// ============================================================================

/**
 * SP Metadata
 * Returns SAML 2.0 SP metadata XML document
 */
app.get('/saml/metadata', handleSPMetadata);
app.get('/saml/sp/metadata', handleSPMetadata);

/**
 * SP Login Initiation
 * Starts SP-initiated SSO flow
 */
app.get('/saml/sp/login', handleSPLogin);

/**
 * Institution picker search for a federation source (public, rate limited like the other
 * public reads). The Login UI calls it while the user types.
 */
const federationSearchRateLimit = async (c: Context<{ Bindings: Env }>, next: Next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'publicRead', c.executionCtx);
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/saml/sp/federation'],
    endpointClass: 'publicRead',
    nonBlockingRead: true,
  })(c, next);
};
app.use('/saml/sp/federation/*', federationSearchRateLimit);
app.get('/saml/sp/federation/:sourceId/idps', handleFederationIdPSearch);

/**
 * Assertion Consumer Service (ACS)
 * Receives and validates SAML Response from IdP
 */
app.post('/saml/sp/acs', handleSPACS);

/**
 * Single Logout (SP) - POST Binding
 */
app.post('/saml/sp/slo', handleSPSLO);

/**
 * Single Logout (SP) - Redirect Binding
 */
app.get('/saml/sp/slo', handleSPSLO);

// ============================================================================
// Admin Endpoints
// ============================================================================

// A read-only deployment (ADMIN_API_MODE=read_only) refuses every change before any credential is
// read. Ordinary deployments pass straight through.
app.use('/api/admin/*', adminApiReadOnlyMiddleware());
app.use('/api/admin/*', adminAuthMiddleware({ plane: 'tenant' }));
app.use(
  '/api/admin/*',
  createReleaseRolloutMutationFenceMiddleware({
    shouldBypassBeforeStatusCheck: (c) =>
      // Certificate preview parses or inspects a trust certificate in memory and persists nothing.
      c.req.method === 'POST' && c.req.path === '/api/admin/saml-metadata/certificate-preview',
  })
);
// The same Admin API write limit (rate_limit.admin_write, per authenticated principal and tenant)
// ar-management applies: ar-router sends these routes here directly. Same class, same counter.
app.use('/api/admin/*', adminWriteRateLimitMiddleware());

app.get('/api/admin/saml-settings', handleGetSAMLSettings);
app.put('/api/admin/saml-settings', handleUpdateSAMLSettings);
app.post('/api/admin/saml-settings/local-signing', handleUpdateSAMLLocalSigning);
app.post('/api/admin/saml-settings/local-signing/dr-bundle', handleExportSAMLLocalSigningDRBundle);
app.post(
  '/api/admin/saml-settings/local-signing/dr-bundle/import',
  handleImportSAMLLocalSigningDRBundle
);

/**
 * List SAML Providers
 */
app.get('/api/admin/saml-providers', handleListProviders);

/**
 * Create SAML Provider
 */
app.post('/api/admin/saml-providers', handleCreateProvider);

/**
 * Get SAML Provider
 */
app.get('/api/admin/saml-providers/:id', handleGetProvider);

/**
 * Update SAML Provider
 */
app.put('/api/admin/saml-providers/:id', handleUpdateProvider);

/**
 * Delete SAML Provider
 */
app.delete('/api/admin/saml-providers/:id', handleDeleteProvider);

/**
 * List SAML Attribute Presets
 */
app.get('/api/admin/saml-attribute-presets', handleListAttributePresets);

/**
 * Create custom SAML Attribute Preset
 */
app.post('/api/admin/saml-attribute-presets', handleCreateAttributePreset);

/**
 * Delete custom SAML Attribute Preset
 */
app.delete('/api/admin/saml-attribute-presets/:id', handleDeleteAttributePreset);

/**
 * Preview Metadata
 */
app.post('/api/admin/saml-metadata/preview', handlePreviewMetadata);

function samlAggregateReadRateLimit(endpoint: string, endpointClass: string) {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    if (c.req.method !== 'GET') return next();
    const profile = await getRateLimitProfileAsync(c.env, 'moderate');
    return rateLimitMiddleware({
      ...profile,
      endpoints: [endpoint],
      endpointClass,
    })(c, next);
  };
}

app.use(
  '/api/admin/saml-metadata/previews/*',
  samlAggregateReadRateLimit('/api/admin/saml-metadata/previews', 'saml_aggregate_preview_read')
);
app.use(
  '/api/admin/saml-metadata/batches/*',
  samlAggregateReadRateLimit('/api/admin/saml-metadata/batches', 'saml_aggregate_batch_read')
);

app.get(
  '/api/admin/saml-metadata/previews/:previewId/entities',
  handleListAggregatePreviewEntities
);
app.post(
  '/api/admin/saml-metadata/previews/:previewId/batch-create',
  handleStartAggregateBatchCreate
);
app.get('/api/admin/saml-metadata/batches/:batchId', handleGetAggregateBatchStatus);
app.post('/api/admin/saml-metadata/certificate-preview', handlePreviewFederationTrustCertificate);

/**
 * Import Metadata
 */
app.post('/api/admin/saml-providers/:id/import-metadata', handleImportMetadata);

/**
 * Refresh Metadata
 */
app.post('/api/admin/saml-providers/:id/refresh-metadata', handleRefreshMetadata);
app.post(
  '/api/admin/saml-federation-sources/:id/refresh-metadata',
  handleRefreshFederationMetadataSource
);
app.post(
  '/api/admin/saml-federation-sources/:id/entities/materialize',
  handleMaterializeFederationEntity
);

/**
 * Signing Rollover Operations
 */
app.post('/api/admin/saml-providers/:id/signing-rollover/publish-next', handlePublishSigningNext);
app.post('/api/admin/saml-providers/:id/signing-rollover/promote-next', handlePromoteSigningNext);
app.post('/api/admin/saml-providers/:id/signing-rollover/retire-backup', handleRetireSigningBackup);

// 404 handler
app.notFound((c) => {
  return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
});

// Error handler
app.onError((err, c) => {
  const log = getLogger(c).module('SAML');
  log.error('SAML Worker Error', {}, err);
  return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
});

export { app, handleScheduled };

export default {
  fetch(request: Request, env?: Env, ctx?: ExecutionContext): Promise<Response> {
    return runSamlDrCoveredFetch(env, ctx, (coveredEnv, coveredContext) =>
      Promise.resolve(app.fetch(request, coveredEnv, coveredContext))
    );
  },
  scheduled(controller: Parameters<typeof handleScheduled>[0], env: Env, ctx: ExecutionContext) {
    return runSamlDrCoveredOperation(env, ctx, (coveredEnv, coveredContext) =>
      handleScheduled(controller, coveredEnv, coveredContext ?? ctx)
    );
  },
};
export { RuntimeSmokeEntrypoint } from '@authrim/ar-lib-core';
