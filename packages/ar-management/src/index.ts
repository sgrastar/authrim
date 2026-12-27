import { adminTenantFlowPresetsHandler } from './tenant-service-flow-presets';
import {
  getConnectionInboundMapping,
  putConnectionInboundMapping,
  previewConnectionInboundMapping,
  inboundMappingIdempotency,
} from './connection-inbound-mapping';
import {
  adminMappingHashKeyGetHandler,
  adminMappingHashKeyRotateHandler,
} from './mapping-hash-key';
import {
  environmentReplicationGrantsRouter,
  environmentReplicationMachineRouter,
  isEnvironmentReplicationControlRequest,
} from './routes/replication-environments';
import {
  publicLoginUiAssetResourcePolicy,
  reconcileProfileRegistryProjection,
  expireFlowInteractions,
} from '@authrim/ar-lib-core';
import { processTenantBackupMaintenance } from './tenant-backup-services';
import { processTenantBackupOperations } from './tenant-backup-operation-dispatcher';
import { createProductionTenantBackupExportAdapter } from './tenant-backup-production-export';
import {
  runSamlDrCoveredFetch,
  runSamlDrCoveredOperation,
} from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import {
  serviceGroupRestart,
  serviceGroupRecover,
  serviceGroupsRead,
  serviceGroupWrite,
  serviceGroupValidate,
  serviceGroupSubject,
  serviceGroupMembers,
} from './service-groups';
import { processScheduledServiceGroups } from './dynamic-groups-runtime';
import { Hono, type Context, type Next } from 'hono';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { logger } from 'hono/logger';
import type { MessageBatch } from '@cloudflare/workers-types';
import type { Env } from '@authrim/ar-lib-core';
import {
  rateLimitMiddleware,
  adminWriteRateLimitMiddleware,
  adminApiReadOnlyMiddleware,
  RateLimitProfiles,
  getRateLimitProfileAsync,
  initialAccessTokenMiddleware,
  adminAuthMiddleware,
  hasGlobalMachinePermission,
  requestContextMiddleware,
  pluginContextMiddleware,
  createPluginLoader,
  idempotencyMiddleware,
  requiredIdempotencyMiddleware,
  EXPIRED_IDEMPOTENCY_KEYS_CONDITION,
  IDEMPOTENCY_RESERVATION_RETENTION_SECONDS,
  ensureDatabaseAdapter,
  resolveTenantMetadataContext,
  type DatabaseAdapter,
  createErrorResponse,
  createTenantPlacementWriteFenceResponse,
  AR_ERROR_CODES,
  requireSystemAdmin,
  requireAnyRole,
  requireAdminPermissions,
  // Native SSO device_secret cleanup
  DeviceSecretRepository,
  isNativeSSOEnabled,
  // Health Check
  createHealthCheckHandlers,
  // Logger
  getLogger,
  createLogger,
  processAuditQueue,
  processLoggingDeliveryQueue,
  type AuditQueueMessage,
  isAllowedOrigin,
  parseAllowedOrigins,
  csrfProtectionMiddleware,
  getTenantIdFromContext,
  getTenantSettingsDocument,
  listEnvironmentTenantDefaultStores,
  resolveTenantAssignedDatabaseSourcesFromRegistry,
  createCompatibilityErrorResponse,
  ADMIN_PERMISSIONS,
  hasAdminPermission,
  type AdminAuthContext,
  runTenantBackupCoveredEffect,
  isTenantBackupMutationDeferred,
  withTenantBackupBackgroundMutation,
  withTenantBackupMutationCoverage,
  type TenantBackupMutationCoverage,
  ADMIN_ROLE_GROUPS,
} from '@authrim/ar-lib-core';
import { runRetentionMaintenance } from './retention-maintenance';
import { processScheduledAdminNoticeRetention } from './admin-notice-retention';
import { processScheduledSamlCertificateNotices } from './admin-notice-saml-certificates';
import { processScheduledAdminNoticeDelivery } from './admin-notice-delivery';
import { runObjectArtifactCleanup } from './artifact-cleanup';
import { processLoggingStorageMaintenanceJobs } from './logging-storage-maintenance-jobs';
import {
  isInteractiveAdminJobCron,
  processInteractiveAdminJobQueues,
  processScheduledAdminJobQueues,
} from './scheduled-admin-jobs';
import { processPendingSessionEndLogoutJobs } from './admin-job-executor';
import { runLogIcebergScheduledMaintenance } from './log-iceberg-maintenance';
import {
  isTenantRuntimeRegistryRefreshCron,
  refreshTenantRuntimeRegistrySnapshots,
} from './tenant-runtime-registry-snapshot-jobs';
import { getAdminAuth, isTenantScopedAdminPath } from './admin-tenant-access';
import { LOG_READ_COST_HEADERS } from './log-read-adapter';
import { tenantAdminOpenDataContext } from './admin-tenant-open-context';
import { authenticateAgentDownscopeBearer } from './agent-downscope-auth';
import {
  isAgentElevationRecoveryCron,
  processScheduledAgentElevationRecovery,
} from './agent-elevation-recovery';
import { processScheduledAgentTokenRevocations } from './agent-token-revocation';
import { processScheduledAgentPayloadRetention } from './agent-payload-retention';
import { processControlPlaneDriftNotifications } from './control-plane-drift-notifications';
import {
  isDirectoryScheduledCron,
  processScheduledDirectoryJobs,
  processScheduledPasskeyRouteRecovery,
} from './directory-scheduled';
import { sweepExpiredBulkApplyRecords } from './routes/settings-v2/bulk-apply-idempotency';
import {
  isLookupScaleOutObservationDue,
  processNextLookupBucketMigration,
} from './lookup-bucket-migration-scheduled';
import {
  previewGuestRetentionHandler,
  applyGuestRetentionHandler,
  listGuestLifecycleHandler,
} from './admin-guest-retention';
import { processGuestLifecycleMaintenance } from './guest-lifecycle-scheduled';
import { processRegistrationPendingCleanup } from './registration-pending-cleanup';
import { processScheduledAccountWebhookOutbox } from './account-webhook-outbox';
import { processGuestDeletionAuditOutbox } from './guest-deletion-audit-outbox';
import { processScheduledIdentifierReplacements } from './identifier-replacement-scheduled';
import {
  getR2MaintenanceDashboard,
  processR2StorageMaintenance,
  R2_STORAGE_MAINTENANCE_CRON,
  runTrackedLoggingStorageMaintenance,
  runTrackedMaintenanceTask,
  runTrackedObjectArtifactCleanup,
} from './r2-storage-maintenance';
import type { AccountDirectoryRpcProps } from './account-directory-entrypoint';
import type { ExecutionContext } from '@cloudflare/workers-types';
import { MANAGEMENT_REQUEST_DIAGNOSTIC_CONTEXT_KEY } from './request-diagnostics';
import { releaseRolloutMutationFenceMiddleware } from './release-rollout-mutation-fence';
import { runTenantBackupCoveredMutation } from './tenant-backup-writer';

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

function requestUsesHttp(c: Context<{ Bindings: Env }>): boolean {
  const requestUrl = new URL(c.req.url);
  if (requestUrl.protocol === 'http:') {
    return true;
  }

  return (c.req.header('x-forwarded-proto') ?? '').toLowerCase() === 'http';
}

async function redirectExternalHttpToHttps(c: Context<{ Bindings: Env }>, next: Next) {
  const requestUrl = new URL(c.req.url);
  if (!requestUsesHttp(c) || isLoopbackHost(requestUrl.hostname)) {
    return next();
  }

  requestUrl.protocol = 'https:';
  return c.redirect(requestUrl.toString(), 308);
}

const DIAGNOSTIC_SESSION_ID_HEADER = 'X-Diagnostic-Session-Id';
const MAX_DIAGNOSTIC_SESSION_ID_LENGTH = 128;
const PHASE0C_MAIL_DIAGNOSTIC_SESSION = /^phase0c-mail-[0-9]{14}-[a-f0-9]{6}$/u;
const TEST_ENVIRONMENT_NAME = /^test(?:[-_][a-z0-9][a-z0-9_-]*)?$/u;
const MANAGEMENT_REQUEST_DIAGNOSTIC_PATHS = [
  '/api/auth/authentication-methods',
  '/api/admin/test/email-codes',
] as const;

interface MiddlewareDiagnosticSpan {
  name: string;
  durationMs: number;
}

interface MiddlewareDiagnosticState {
  sessionId: string;
  startedAt: number;
  lastMarkAt: number;
  spans: MiddlewareDiagnosticSpan[];
}

function sanitizeDiagnosticSessionId(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, MAX_DIAGNOSTIC_SESSION_ID_LENGTH);
}

function diagnosticFlagEnabled(env: Env): boolean {
  const value = env.AUTHRIM_DIAGNOSTIC_TIMING_ENABLED?.trim().toLowerCase();
  return value === 'true' || value === '1' || value === 'yes';
}

export function isManagementRequestDiagnosticTimingEnabled(
  env: Env,
  sessionId: string | null
): boolean {
  if (!sessionId) return false;
  return (
    diagnosticFlagEnabled(env) ||
    (TEST_ENVIRONMENT_NAME.test(env.AUTHRIM_ENVIRONMENT_NAME ?? '') &&
      PHASE0C_MAIL_DIAGNOSTIC_SESSION.test(sessionId))
  );
}

function roundDiagnosticDurationMs(durationMs: number): number {
  return Math.round(durationMs * 10) / 10;
}

function getMiddlewareDiagnosticState(
  c: Context<{ Bindings: Env }>
): MiddlewareDiagnosticState | null {
  return (
    ((c as unknown as { get(key: string): unknown }).get(
      MANAGEMENT_REQUEST_DIAGNOSTIC_CONTEXT_KEY
    ) as MiddlewareDiagnosticState | undefined) ?? null
  );
}

function setMiddlewareDiagnosticState(
  c: Context<{ Bindings: Env }>,
  state: MiddlewareDiagnosticState
): void {
  (c as unknown as { set(key: string, value: unknown): void }).set(
    MANAGEMENT_REQUEST_DIAGNOSTIC_CONTEXT_KEY,
    state
  );
}

function appendMiddlewareDiagnosticServerTiming(
  c: Context<{ Bindings: Env }>,
  spans: MiddlewareDiagnosticSpan[]
): void {
  if (spans.length === 0) return;
  const value = spans.map((span) => `${span.name};dur=${span.durationMs.toFixed(1)}`).join(', ');
  const existing = c.res.headers.get('Server-Timing');
  c.res.headers.set('Server-Timing', existing ? `${existing}, ${value}` : value);
}

function recordMiddlewareDiagnosticSpan(c: Context<{ Bindings: Env }>, name: string): void {
  const state = getMiddlewareDiagnosticState(c);
  if (!state) return;
  const now = performance.now();
  state.spans.push({
    name,
    durationMs: roundDiagnosticDurationMs(now - state.lastMarkAt),
  });
  state.lastMarkAt = now;
}

async function timeMiddlewareDiagnosticOperation<T>(
  c: Context<{ Bindings: Env }>,
  name: string,
  operation: () => Promise<T>
): Promise<T> {
  const state = getMiddlewareDiagnosticState(c);
  if (!state) {
    return operation();
  }
  const startedAt = performance.now();
  try {
    return await operation();
  } finally {
    const now = performance.now();
    state.spans.push({
      name,
      durationMs: roundDiagnosticDurationMs(now - startedAt),
    });
    state.lastMarkAt = now;
  }
}

function managementRequestDiagnosticStartMiddleware() {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    const sessionId = sanitizeDiagnosticSessionId(c.req.header(DIAGNOSTIC_SESSION_ID_HEADER));
    if (!sessionId || !isManagementRequestDiagnosticTimingEnabled(c.env, sessionId)) {
      return next();
    }

    const startedAt = performance.now();
    setMiddlewareDiagnosticState(c, {
      sessionId,
      startedAt,
      lastMarkAt: startedAt,
      spans: [],
    });

    try {
      await next();
    } finally {
      const state = getMiddlewareDiagnosticState(c);
      if (state) {
        recordMiddlewareDiagnosticSpan(c, 'mg_handler_downstream');
        state.spans.push({
          name: 'mg_total',
          durationMs: roundDiagnosticDurationMs(performance.now() - state.startedAt),
        });
        appendMiddlewareDiagnosticServerTiming(c, state.spans);
        c.res.headers.set('X-Authrim-Diagnostic-Session-Id', state.sessionId);
        getLogger(c)
          .module('MANAGEMENT-REQUEST-TIMING')
          .info('Management request middleware diagnostics', {
            diagnosticSessionId: state.sessionId,
            method: c.req.method,
            path: c.req.path,
            status: c.res.status,
            timingMs: Object.fromEntries(state.spans.map((span) => [span.name, span.durationMs])),
          });
      }
    }
  };
}

function managementRequestDiagnosticCheckpoint(name: string) {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    recordMiddlewareDiagnosticSpan(c, name);
    await next();
  };
}

// Import handlers
import { adminAgentRegisterHandler, registerHandler } from './register';
import {
  clientConfigGetHandler,
  clientConfigUpdateHandler,
  clientConfigDeleteHandler,
} from './client-config';
import { clientPublicConfigHandler } from './client-public-config';
import {
  adminSigningKeysStatusHandler,
  adminSigningKeysRotateHandler,
  adminSigningKeysEmergencyRotateHandler,
  adminVcIssuerKeyRevokeHandler,
} from './signing-keys';
import { introspectHandler } from './introspect';
import {
  adminConsentStatementsListHandler,
  adminConsentStatementCreateHandler,
  adminConsentStatementGetHandler,
  adminConsentStatementUpdateHandler,
  adminConsentStatementDeleteHandler,
  adminConsentVersionsListHandler,
  adminConsentVersionCreateHandler,
  adminConsentVersionGetHandler,
  adminConsentVersionUpdateHandler,
  adminConsentVersionActivateHandler,
  adminConsentVersionDeleteHandler,
  adminConsentLocalizationsListHandler,
  adminConsentLocalizationUpsertHandler,
  adminConsentLocalizationDeleteHandler,
  adminUserConsentRecordsListHandler,
  adminUserConsentHistoryHandler,
  adminUserConsentWithdrawHandler,
} from './admin-consent-statements';
import { adminConsentStatementUsageHandler } from './admin-consent-statement-usage';
import {
  adminClientTrustPoliciesListHandler,
  adminClientTrustPolicyUpsertHandler,
  adminSignInConfirmationPoliciesListHandler,
  adminSignInConfirmationPolicyUpsertHandler,
} from './admin-consent-policies';
import {
  adminWalletAllowlistGetHandler,
  adminWalletAllowlistPutHandler,
} from './wallet-allowlist-admin';
import {
  adminEndUserIssuanceGetHandler,
  adminEndUserIssuancePutHandler,
  adminPreAuthorizedIssuanceGetHandler,
  adminPreAuthorizedIssuancePutHandler,
} from './credential-issuance-admin';
import {
  adminEndUserRevokeByWalletHandler,
  adminEndUserWalletsListHandler,
} from './end-user-wallet-revocation-admin';
import { revokeHandler, batchRevokeHandler } from './revoke';
import {
  adminUserAssuranceEvidenceCreateHandler,
  adminUserAssuranceEvidenceRevokeHandler,
  adminUserAssuranceGetHandler,
} from './admin-user-assurance';
import {
  adminAccountLegalHoldCreateHandler,
  adminAccountLegalHoldReleaseHandler,
  adminAccountLegalHoldsListHandler,
  adminAccountSupportContextGetHandler,
  adminAccountSupportContextPutHandler,
} from './admin-account-governance';
import {
  serveAvatarHandler,
  adminStatsHandler,
  adminUsersListHandler,
  adminUserGetHandler,
  adminUserProfileHandler,
  adminUserCreateHandler,
  adminUserCreationOperationHandler,
  adminUserUpdateHandler,
  adminUserDeleteHandler,
  adminUserTotpResetHandler,
  adminUserRetryPiiHandler,
  adminUserDeletePiiHandler,
  adminUserIdentifierReplacementsHandler,
  adminUserIdentifierReplacementResumeHandler,
  adminClientsListHandler,
  adminClientCreateHandler,
  adminClientGetHandler,
  adminClientUpdateHandler,
  adminClientDeleteHandler,
  adminClientsBulkDeleteHandler,
  adminUserAvatarUploadHandler,
  adminUserAvatarDeleteHandler,
  adminSessionsListHandler,
  adminSessionGetHandler,
  adminSessionRevokeHandler,
  adminUserRevokeAllSessionsHandler,
  adminAuditLogListHandler,
  adminAuditLogGetHandler,
  adminTestSessionCreateHandler,
  adminSigningKeyGetHandler,
  adminTokenRegisterHandler,
  adminTestEmailCodeHandler,
  adminUserConsentsListHandler,
  adminUserConsentRevokeHandler,
  adminUserSuspendHandler,
  adminUserLockHandler,
  adminUserActivateHandler,
  adminUserAnonymizeHandler,
  adminClientRegenerateSecretHandler,
  adminClientUsageHandler,
  adminUserActivityLogHandler,
  adminUserSendEmailHandler,
} from './admin';
import {
  adminUserPasskeyEnrolmentLinkGetHandler,
  adminUserPasskeyEnrolmentLinkIssueHandler,
  adminUserPasskeyEnrolmentLinkRevokeHandler,
} from './admin-user-passkey-enrolment-links';
import { adminInvestigationSubjectStatusHandler } from './admin-investigations';
import scimApp from './scim';
import {
  adminScimTokensListHandler,
  adminScimTokenCreateHandler,
  adminScimTokenRevokeHandler,
} from './scim-tokens';
import { adminScimSettingsGetHandler, adminScimSettingsUpdateHandler } from './scim-settings';
import { adminIATListHandler, adminIATCreateHandler, adminIATRevokeHandler } from './iat-tokens';
import {
  adminExternalProvidersListHandler,
  adminExternalProvidersCreateHandler,
  adminExternalProvidersGetHandler,
  adminExternalProvidersUpdateHandler,
  adminExternalProvidersRegisterHandler,
  adminExternalProvidersDeleteHandler,
  adminExternalProvidersDiscoverOidcHandler,
  adminExternalTokenRefreshConfigGetHandler,
  adminExternalTokenRefreshConfigUpdateHandler,
  adminExternalTokenRefreshRunsListHandler,
  adminExternalTokenRefreshRunHandler,
} from './external-providers';
import { adminSessionStatusHandler, adminLogoutHandler } from './admin-session';
import { adminApiSurfaceHandler } from './admin-api-surface';
import {
  adminRolesListHandler,
  adminRoleGetHandler,
  adminRoleAssignmentsListHandler,
  adminRoleGroupAssignmentsListHandler,
  adminUserRolesListHandler,
  adminUserRoleAssignHandler,
  adminUserRoleRemoveHandler,
  adminUserRelationshipsListHandler,
  adminUserRelationshipCreateHandler,
  adminUserRelationshipDeleteHandler,
  adminUserEffectivePermissionsHandler,
  adminRoleCreateHandler,
  adminRoleUpdateHandler,
  adminRoleDeleteHandler,
} from './admin-rbac';
import {
  adminGroupCreateHandler,
  adminGroupDeleteHandler,
  adminGroupGetHandler,
  adminGroupMemberAddHandler,
  adminGroupMemberRemoveHandler,
  adminGroupMembersListHandler,
  adminGroupRoleAssignHandler,
  adminGroupRoleRemoveHandler,
  adminGroupRolesListHandler,
  adminGroupUpdateHandler,
  adminGroupsListHandler,
  adminUserGroupsListHandler,
} from './admin-groups';
import { registerAdminRbacPermissionMiddleware } from './admin-rbac-permissions';
import { adminAccessCheckHandler } from './admin-access-check';
import {
  requireClientManagementPermission,
  registerAdminResourcePermissionMiddleware,
} from './admin-resource-permissions';
import {
  enforceDeclaredAdminRouteAccess,
  registerDeclaredAdminRouteAccessMiddleware,
  tenantProvisioningRoutePermission,
} from './admin-route-access';
import { requireInternalVersionManagerAuthority } from './internal-version-access';
import {
  adminLoginUiPresetsListHandler,
  adminPublicAssetUploadHandler,
  servePresetAssetHandler,
  servePublicAssetHandler,
} from './admin-public-assets';
import {
  adminRelationDefinitionsListHandler,
  adminRelationDefinitionGetHandler,
  adminRelationDefinitionCreateHandler,
  adminRelationDefinitionUpdateHandler,
  adminRelationDefinitionDeleteHandler,
  adminRelationshipTuplesListHandler,
  adminRelationshipTupleCreateHandler,
  adminRelationshipTupleDeleteHandler,
  adminRelationshipCheckHandler,
  adminObjectTypesListHandler,
} from './admin-rebac';
import {
  adminAttributesListHandler,
  adminUserAttributesHandler,
  adminAttributeCreateHandler,
  adminAttributeUpdateHandler,
  adminAttributeDeleteHandler,
  adminVerificationsListHandler,
  adminAttributeStatsHandler,
  adminDeleteExpiredAttributesHandler,
  adminAttributeNamesHandler,
} from './admin-attributes';
import {
  adminCustomClaimsListHandler,
  adminCustomClaimCreateHandler,
  adminCustomClaimPresetsListHandler,
  adminCustomClaimPresetApplyHandler,
  adminCustomClaimsReservedNamesHandler,
  adminCustomClaimsStatsHandler,
  adminCustomClaimRequiredViolationsDetectHandler,
  adminCustomClaimGetHandler,
  adminCustomClaimUpdateHandler,
  adminCustomClaimDeleteHandler,
  adminCustomClaimRenameHandler,
  adminCustomClaimRetryHandler,
  adminCustomClaimHistoryListHandler,
  adminCustomClaimHistoryVersionHandler,
} from './admin-custom-claims';
import {
  adminPoliciesListHandler,
  adminPolicyGetHandler,
  adminPolicyCreateHandler,
  adminPolicyUpdateHandler,
  adminPolicyDeleteHandler,
  adminPolicySimulateHandler,
  adminPolicySimulationsHandler,
  adminConditionTypesHandler,
} from './admin-policies';
import {
  adminFlowsListHandler,
  adminFlowGetHandler,
  adminFlowCreateHandler,
  adminFlowProtectionHandler,
  adminFlowUpdateHandler,
  adminFlowDeleteHandler,
  adminFlowCopyHandler,
  adminFlowValidateHandler,
  adminFlowCompileHandler,
  adminFlowNodeTypesHandler,
  adminFlowPublishHandler,
  adminFlowVersionsHandler,
  adminFlowExportHandler,
  adminFlowImportHandler,
  adminFlowAssignmentsListHandler,
  adminFlowAssignmentUpsertHandler,
  adminRpServiceFlowGetHandler,
  adminRpServiceFlowPutHandler,
  adminFlowAssignmentDeleteHandler,
} from './admin-flows';
import {
  adminCredentialProfilesListHandler,
  adminCredentialProfileCreateHandler,
  adminCredentialProfileGetHandler,
  adminCredentialProfileUpdateHandler,
  adminCredentialProfileVersionCreateHandler,
  adminCredentialProfilePublishHandler,
  adminCredentialOfferCreateHandler,
  adminCredentialOfferIssuanceGate,
} from './admin-credential-profiles';
import {
  adminScreenCreateHandler,
  adminScreenDeleteHandler,
  adminScreenGetHandler,
  adminScreensListHandler,
  adminScreenUpdateHandler,
} from './admin-screens';
import { adminScreenResponsesHandler } from './admin-screen-responses';
import {
  adminLauncherCreateHandler,
  adminLauncherCustomizationDeleteHandler,
  adminLauncherDeleteHandler,
  adminLauncherGetHandler,
  adminLauncherOptionsHandler,
  adminLauncherOrderHandler,
  adminLaunchersListHandler,
  adminLauncherUpdateHandler,
  getAccountLaunchersHandler,
  launchAccountLauncherHandler,
  setAccountLauncherFavoriteHandler,
} from './launchers';
import {
  adminOidcScopeCreateHandler,
  adminOidcScopeDeleteHandler,
  adminOidcScopesListHandler,
  adminOidcScopeUpdateHandler,
} from './admin-oidc-scopes';
import {
  adminAccessTraceListHandler,
  adminAccessTraceGetHandler,
  adminAccessTraceStatsHandler,
  adminAccessTraceTimelineHandler,
} from './admin-access-trace';
import { adminAccessControlStatsHandler } from './admin-access-control-stats';
import {
  adminJobsListHandler,
  adminJobGetHandler,
  adminJobResultHandler,
  adminJobResultDownloadHandler,
  adminJobResultArtifactManifestHandler,
  adminJobResultArtifactDownloadHandler,
  adminJobResultArtifactChunkHandler,
  adminJobsImportUploadUrlHandler,
  adminJobsImportUploadHandler,
  adminJobsUsersImportHandler,
  adminJobsUsersBulkUpdateHandler,
  adminJobsReportsGenerateHandler,
  adminJobTypesHandler,
  registerAdminJobPermissionMiddleware,
} from './admin-jobs';
import { USER_IMPORT_MAX_UPLOAD_BYTES } from './user-import-jobs';
import {
  adminStatsTokensHandler,
  adminStatsAuthHandler,
  adminStatsTimelineHandler,
  adminStatsClientHandler,
  adminStatsGeographyHandler,
} from './admin-stats';
import {
  adminSecurityAlertsListHandler,
  adminSecurityAlertAcknowledgeHandler,
  adminSecuritySuspiciousActivitiesHandler,
  adminSecurityThreatsHandler,
  adminSecurityIpReputationHandler,
} from './admin-security';
import { adminComplianceStatusHandler } from './admin-compliance';
import {
  cancelAccessReview,
  completeAccessReview,
  createAccessReview,
  decideAccessReviewItems,
  getAccessReview,
  listAccessReviewItems,
  listAccessReviews,
} from './compliance/access-reviews';
import {
  createComplianceReport,
  downloadComplianceReport,
  getComplianceReport,
  listComplianceReports,
} from './compliance/report-routes';
import { adminTenantCloneHandler } from './admin-tenant-clone';
import {
  applyCertificationProfileHandler,
  listCertificationProfilesHandler,
} from './routes/certification-profiles';
import { adminTenantInfoHandler } from './admin-info';
import {
  adminRuntimeProfileDefaultsHandler,
  adminRuntimeProfileDefaultsUpdateHandler,
  adminRuntimeProfileDeleteHandler,
  adminRuntimeProfileGetHandler,
  adminRuntimeProfileListHandler,
  adminRuntimeProfileUpsertHandler,
  adminTenantRuntimeRegistryEmergencyPurgeHandler,
  adminTenantRuntimeProfilesHandler,
} from './runtime-profiles';
import {
  adminTenantsListHandler,
  adminTenantCreateHandler,
  adminTenantProvisioningStatusHandler,
  adminTenantGetHandler,
  adminTenantUpdateHandler,
  adminTenantDeleteHandler,
  adminTenantDeletionCancelHandler,
  adminTenantSetDefaultHandler,
  adminTenantProvisioningCleanupHandler,
  adminTenantProvisioningRetryHandler,
  adminTenantSuspendHandler,
  adminTenantResumeHandler,
  adminTenantFreezeHandler,
  adminTenantUnfreezeHandler,
  adminTenantRestoreValidateHandler,
  adminTenantLifecycleJobsHandler,
  adminTenantLifecycleJobRetryHandler,
  processNextTenantProvisioning,
} from './admin-tenants';
import { processNextTenantPlacementMigration } from './tenant-placement-migration-scheduled';
import { processDynamicPluginResourceFinalizations } from './plugin-resource-finalization';
import {
  adminTenantPlacementMigrationApprovePurgeHandler,
  adminTenantPlacementMigrationCancelHandler,
  adminTenantPlacementMigrationGetHandler,
  adminTenantPlacementMigrationLatestHandler,
  adminTenantPlacementMigrationStartHandler,
} from './admin-tenant-placement-migrations';
import {
  listTenantDomainMappingsHandler,
  createTenantDomainMappingHandler,
  getTenantDomainMappingHandler,
  updateTenantDomainMappingHandler,
  deleteTenantDomainMappingHandler,
  initiateTenantDomainVerificationHandler,
  confirmTenantDomainVerificationHandler,
} from './admin-tenant-domain-mappings';
import {
  createPlatformTenantVanityDomainHandler,
  createTenantVanityDomainHandler,
  deletePlatformTenantVanityDomainHandler,
  deleteTenantVanityDomainHandler,
  getPlatformTenantVanityDomainHandler,
  getTenantVanityDomainHandler,
  listPlatformTenantVanityDomainsHandler,
  listTenantVanityDomainsHandler,
  setPrimaryPlatformTenantVanityDomainHandler,
  setPrimaryTenantVanityDomainHandler,
  syncPlatformTenantVanityDomainHandler,
  syncTenantVanityDomainHandler,
  updateTenantVanityDomainHandler,
  verifyPlatformTenantVanityDomainHandler,
  verifyTenantVanityDomainHandler,
} from './admin-tenant-vanity-domains';
import {
  createTenantInvitationHandler,
  listTenantInvitationsHandler,
  cancelTenantInvitationHandler,
} from './admin-tenant-invitations';
import { requireSupportedTenantParam } from './single-tenant-guard';
import { requireTenantAdminForChanges } from './admin-role-gates';
import {
  adminCheckResourceTypesListHandler,
  adminCheckResourceTypeGetHandler,
  adminCheckResourceTypePutHandler,
  adminCheckResourceTypeDeleteHandler,
  adminCheckResourcesListHandler,
} from './admin-check-resources';
import { adminTenantPolicyMiddleware } from './admin-tenant-policy';
import { userConsentsListHandler, userConsentRevokeHandler } from './user-consents';
import { getAuthenticationMethodsHandler } from './authentication-methods';
import { tenantStatusHandler, tenantStatusRateLimit } from './tenant-status';
import {
  getDiscoveryConfigHandler,
  postDiscoveryGrantHandler,
  postDiscoveryGrantVerifyHandler,
  postDiscoveryHandler,
  postDiscoveryEmailStartHandler,
  postDiscoveryEmailVerifyHandler,
} from './discovery';
import {
  dataExportArtifactChunkHandler,
  dataExportArtifactDownloadHandler,
  dataExportArtifactManifestHandler,
  dataExportRequestHandler,
  dataExportStatusHandler,
  dataExportDownloadHandler,
} from './data-export';
import { getCodeShards, updateCodeShards } from './routes/settings/code-shards';
import {
  getRevocationShards,
  updateRevocationShards,
  resetRevocationShards,
} from './routes/settings/revocation-shards';
import {
  getRegionShards,
  updateRegionShards,
  deleteRegionShards,
  migrateRegionShards,
  validateRegionShardsConfig,
} from './routes/settings/region-shards';
import { getSessionShards, updateSessionShards } from './routes/settings/session-shards';
import { getChallengeShards, updateChallengeShards } from './routes/settings/challenge-shards';
import { approvalArtifactsRouter } from './routes/approval-artifacts';
import { approvalReceiptsRouter } from './routes/approval-receipts';
import {
  replicationBackupMachineRouter,
  isReplicationBackupControlRequest,
} from './routes/replication-backups';
import { stepUpRouter } from './routes/step-up';
import {
  getPartitionSettings,
  updatePartitionSettings,
  testPartitionRouting,
  getPartitionStats,
  getPlatformPartitionStats,
  deletePartitionSettings,
} from './routes/settings/pii-partitions';
import {
  getRefreshTokenShardingConfig,
  updateRefreshTokenShardingConfig,
  getRefreshTokenShardingStats,
  cleanupRefreshTokenGeneration,
  revokeAllUserRefreshTokens,
} from './routes/settings/refresh-token-sharding';
import {
  listGuestUsers,
  getGuestUser,
  getGuestUserUpgrades,
  deleteGuestUser,
  cleanupExpiredGuestUsers,
} from './routes/guest-users';
import {
  getProfileOverride,
  setProfileOverride,
  clearProfileOverride,
} from './routes/rate-limit-override';
import {
  getPlatformCacheModeHandler,
  setPlatformCacheModeHandler,
  getClientCacheModeHandler,
  setClientCacheModeHandler,
  getCacheModeInfoHandler,
} from './routes/settings/cache-mode';
import {
  listTombstones,
  listPlatformTombstones,
  getTombstone,
  getPlatformTombstone,
  getTombstoneStats,
  getPlatformTombstoneStats,
  cleanupTombstones,
  cleanupPlatformTombstones,
  deleteTombstone,
  deletePlatformTombstone,
  checkTombstoneEmail,
} from './routes/settings/tombstones';
import {
  getIpSecurityConfig,
  updateIpSecurityConfig,
  clearIpSecurityConfig,
} from './routes/settings/ip-security';
import {
  createRoleAssignmentRule,
  listRoleAssignmentRules,
  getRoleAssignmentRule,
  updateRoleAssignmentRule,
  deleteRoleAssignmentRule,
  testRoleAssignmentRule,
  evaluateRoleAssignmentRules,
} from './routes/settings/role-assignment-rules';
import { supportOpsRouter } from './support-ops';
import {
  getDomainHashKeysConfig,
  rotateDomainHashKey,
  completeDomainHashKeyRotation,
  getDomainHashKeyStatus,
  deleteDomainHashKeyVersion,
} from './routes/settings/domain-hash-keys';
import {
  createTokenClaimRule,
  listTokenClaimRules,
  getTokenClaimRule,
  updateTokenClaimRule,
  deleteTokenClaimRule,
  testTokenClaimRuleHandler,
  evaluateTokenClaimRules,
} from './routes/settings/token-claim-rules';
import {
  createResourcePermission,
  listResourcePermissions,
  deleteResourcePermission,
  getPermissionsBySubject,
  getPermissionsByResource,
  checkResourcePermission,
} from './routes/settings/resource-permissions';
import {
  createCheckApiKey,
  listCheckApiKeys,
  getCheckApiKey,
  deleteCheckApiKey,
  rotateCheckApiKey,
} from './routes/settings/check-api-keys';
import {
  listLogoutFailures,
  getLogoutFailure,
  clearLogoutFailure,
  clearAllLogoutFailures,
} from './routes/logout-failures';
import { getEncryptionStatus } from './routes/settings/encryption-config';
import settingsV2 from './routes/settings-v2';
import { processLegacySettingsImport } from './legacy-settings-import';
import policyRouter from './routes/policy';
import adminManagementRouter from './routes/admin-management';
import { createPlatformProfilesRouter } from './routes/platform-profiles';
import { createPlatformLaunchersRouter } from './routes/platform-launchers';
import diagnosticLoggingRouter from './routes/diagnostic-logging';
import diagnosticLogIngestRouter from './routes/diagnostic-logging/ingest';
import {
  revokeCredentialHandler,
  suspendCredentialHandler,
  activateCredentialHandler,
  listStatusListsHandler,
  getStatusListHandler,
  getStatusListStatsHandler,
} from './routes/vc/credential-status';
import {
  listPluginsHandler,
  getPluginHandler,
  getPluginConfigHandler,
  updatePluginConfigHandler,
  resetPluginConfigHandler,
  enablePluginHandler,
  disablePluginHandler,
  uninstallPluginHandler,
  sendPluginTestEmailHandler,
  getPluginHealthHandler,
  getPluginSchemaHandler,
  ensureBuiltinPluginsRegistered,
  platformPluginScopeMiddleware,
  getProviderReprojectionStatusHandler,
  rolloutDynamicPluginBatchHandler,
} from './routes/settings/plugins';
import { processProviderReprojectionJobs } from './provider-reprojection-jobs';
import {
  adminConsentReferenceAuditHandler,
  processStatementConsentReferenceAuditJobs,
} from './statement-consent-reference-audit';
import { schedulerErrorMeta } from './scheduler-error-meta';
import {
  processScheduledEndUserCredentialRevocation,
  pruneScheduledEndUserCredentialRevocationEvents,
} from './end-user-credential-revocation-outbox';
import { listEndUserRevocationTenantPage } from './end-user-revocation-tenants';
import {
  listAccountWalletCredentialsHandler,
  revokeAccountWalletCredentialHandler,
} from './account-wallet-credentials';
import {
  adminEndUserEventRequeueHandler,
  adminEndUserEventsListHandler,
  adminEndUserReevaluateHandler,
} from './end-user-credential-events-admin';
import { noRetryDatabaseAdapter } from './account-store-resolver';
import { processStatementConsentProjectionJobs } from './statement-consent-projection-jobs';
import { processTenantDisasterRecoveryLookupReprojection } from './tenant-disaster-recovery-lookup';
import { processTenantDisasterRecoveryDeletionReassert } from './tenant-disaster-recovery-reassert';
import {
  getNativeSSOSettingsConfig,
  updateNativeSSOConfig,
  clearNativeSSOConfig,
} from './routes/settings/native-sso';
import {
  listUserDeviceSecrets,
  getDeviceSecret,
  revokeDeviceSecret,
  revokeAllUserDeviceSecrets,
  cleanupExpiredDeviceSecrets,
} from './routes/device-secrets';
import {
  listMyDevicesHandler,
  updateMyDeviceHandler,
  deleteMyDeviceHandler,
} from './self-service-devices';
import {
  getAccountProfileHandler,
  updateAccountProfileHandler,
  getAccountReauthStatusHandler,
} from './account-page';
import { getAccountCapabilitiesHandler } from './account-capabilities';
import {
  listAccountConsentsHandler,
  withdrawAccountOAuthClientConsentHandler,
  withdrawAccountSamlConsentHandler,
  withdrawAccountStatementConsentHandler,
} from './account-consents';
import { listAccountOperationsHandler } from './account-operations';
import { listAccountSessionsHandler, deleteAccountSessionHandler } from './account-sessions';
import {
  completeAccountEmailCodeReauthHandler,
  createAccountPasskeyReauthOptionsHandler,
  createAccountPasskeyOptionsHandler,
  completeAccountPasskeyReauthHandler,
  completeAccountPasskeyRegistrationHandler,
  sendAccountEmailCodeReauthHandler,
  listAccountPasskeysHandler,
  updateAccountPasskeyHandler,
  deleteAccountPasskeyHandler,
} from './account-passkeys';
import {
  activateAccountTotpCredentialHandler,
  completeAccountTotpReauthHandler,
  createAccountTotpOptionsHandler,
  deleteAccountTotpCredentialHandler,
  listAccountTotpCredentialsHandler,
  regenerateAccountTotpBackupCodesHandler,
  updateAccountTotpCredentialHandler,
} from './account-totp';
import {
  getAccountGuestUpgradeHandler,
  startAccountGuestUpgradeHandler,
  completeAccountGuestUpgradeHandler,
} from './account-guest-upgrade';
import { createAccountReturnHandler, consumeAccountReturnHandler } from './account-return';
import {
  completeAccountIdentifierReplacementHandler,
  getAccountIdentifierReplacementHandler,
  startAccountIdentifierReplacementHandler,
} from './account-identifier-replacement';
import {
  createWebhook,
  listWebhooks,
  getWebhook,
  updateWebhook,
  deleteWebhook,
  testWebhook,
  listWebhookDeliveries,
  getWebhookDelivery,
  replayWebhookDelivery,
} from './routes/settings/webhooks';
import {
  adminCsvDryRunPreviewHandler,
  adminOidcReleasePreviewHandler,
  adminSamlReleasePreviewHandler,
} from './identity-mapping-preview';
import { adminIdentifierSaltPutHandler, adminIdentifierSaltsListHandler } from './identifier-salts';
import {
  adminIdentifierSourceImportHandler,
  adminIdentifierSourcesListHandler,
} from './identifier-sources';
import {
  adminIdentifierExceptionsImportHandler,
  adminIdentifierExceptionsListHandler,
} from './identifier-exceptions';
import {
  adminIdentifierStoreImportHandler,
  adminIdentifierStoresListHandler,
} from './identifier-stores';
import {
  adminIdentityMappingCatalogCreateHandler,
  adminIdentityMappingCatalogsListHandler,
  adminIdentityMappingExternalSchemaImportHandler,
  adminIdentityMappingExternalSchemasListHandler,
  adminIdentityMappingCsvSourceProfileParseHandler,
  adminIdentityMappingDestinationProfileActivateHandler,
  adminIdentityMappingDestinationProfileCreateHandler,
  adminIdentityMappingDestinationProfileDeleteHandler,
  adminIdentityMappingDestinationProfileReviewHandler,
  adminIdentityMappingDestinationProfileUpdateHandler,
  adminIdentityMappingDestinationProfilesListHandler,
  adminIdentityMappingEntitlementGrantHandler,
  adminIdentityMappingFederationMetadataDocumentCreateHandler,
  adminIdentityMappingFederationMetadataDocumentsListHandler,
  adminIdentityMappingFederationTrustSourceCreateHandler,
  adminIdentityMappingFederationTrustSourceDeleteHandler,
  adminIdentityMappingFederationTrustSourceGetHandler,
  adminIdentityMappingFederationTrustSourceEntitiesHandler,
  adminIdentityMappingFederationTrustSourceEntityKeywordsHandler,
  adminIdentityMappingFederationTrustSourceRequestedAttributesHandler,
  adminIdentityMappingFederationTrustSourceRefreshHistoryHandler,
  adminIdentityMappingFederationTrustSourceUpdateHandler,
  adminIdentityMappingKeyAccessRecordHandler,
  adminIdentityMappingKeyRegistriesListHandler,
  adminIdentityMappingKeyRegistryCreateHandler,
  adminIdentityMappingKeyRegistryRotateHandler,
  adminIdentityMappingLifecycleSignalRecordHandler,
  adminIdentityMappingAttributeFieldCreateHandler,
  adminIdentityMappingAttributeFieldsListHandler,
  adminIdentityMappingAttributeGroupCreateHandler,
  adminIdentityMappingAttributeGroupsListHandler,
  adminIdentityMappingSourceProfileActivateHandler,
  adminIdentityMappingSourceProfileCreateHandler,
  adminIdentityMappingSourceProfileDeleteHandler,
  adminIdentityMappingSourceProfileReviewHandler,
  adminIdentityMappingSourceProfileUpdateHandler,
  adminIdentityMappingSourceProfilesListHandler,
  adminIdentityMappingProtocolSchemaCreateHandler,
  adminIdentityMappingProtocolSchemasListHandler,
  adminIdentityMappingOperationalNotificationAcknowledgeHandler,
  adminIdentityMappingOperationalNotificationCreateHandler,
  adminIdentityMappingOperationalNotificationResolveHandler,
  adminIdentityMappingProvisioningAssignmentRuleCreateHandler,
  adminIdentityMappingProvisioningAssignmentRuleEvaluateHandler,
  adminIdentityMappingReviewTaskCreateHandler,
  adminIdentityMappingReviewTaskGroupCreateHandler,
  adminIdentityMappingReviewTasksListHandler,
  adminIdentityMappingReviewTaskTransitionHandler,
  adminIdentityMappingSchemaReadinessHandler,
  adminIdentityMappingSourceAuthorityContractCreateHandler,
  adminIdentityMappingSourceAuthorityContractsListHandler,
  adminIdentityMappingSourceAuthorityEvaluateHandler,
  adminIdentityMappingFederationTrustSourcesListHandler,
  adminIdentityMappingTemplateCreateHandler,
  adminIdentityMappingTemplatesListHandler,
} from './identity-mapping-control-plane';
import { adminBodyLimitMiddleware, publicBodyLimitMiddleware } from './admin-body-limit';
import { adminIdentityMappingEffectiveHandler } from './identity-mapping-effective';
import {
  adminIdentityMappingSetCreateHandler,
  adminIdentityMappingSetDeleteHandler,
  adminIdentityMappingSetGetHandler,
  adminIdentityMappingSetPutHandler,
  adminIdentityMappingSetsListHandler,
  mappingSetSaveIdempotency,
  sweepExpiredMappingSetSaveRecords,
} from './identity-mapping-set-facade';
import { adminIdentityMappingUsageHandler } from './identity-mapping-usage';
import { adminIdentityMappingFailuresHandler } from './identity-mapping-failures';
import { adminPlatformIdentityMappingTenantsHandler } from './identity-mapping-tenants';
import { adminPlatformIdentityMappingPreviewDefaultHandler } from './identity-mapping-platform-preview';
import { adminIdentityMappingExplainHandler } from './identity-mapping-explain';
import {
  adminIdentityMappingCompareSetsHandler,
  adminIdentityMappingPreviewEffectiveHandler,
} from './identity-mapping-preview-effective';
import { adminIdentityMappingSetChangePreviewHandler } from './identity-mapping-set-change-preview';
import {
  adminIdentityMappingHistoryHandler,
  adminIdentityMappingHistoryRestoreHandler,
} from './identity-mapping-history';
import {
  adminIdentityMappingTestUsersListHandler,
  adminIdentityMappingTestUsersReplaceHandler,
} from './identity-mapping-test-users';
import {
  getLoggingConfig,
  updateLoggingConfig,
  resetLoggingConfig,
  getTenantLoggingConfig,
  updateTenantLoggingConfig,
  resetTenantLoggingConfig,
  listTenantLoggingOverrides,
} from './routes/settings/logging-config';
import {
  getTenantPIIConfig,
  updateTenantPIIConfig,
  resetTenantPIIConfig,
  applyGDPRPreset,
  applyMinimalPreset,
  listAllTenantPIIConfigs,
} from './routes/settings/audit-pii-config';
import {
  getAuditStorageConfig,
  updateAuditStorageConfig,
  getRetentionConfig,
  updateRetentionConfig,
  getRoutingRules,
  updateRoutingRules,
  addRoutingRule,
  deleteRoutingRule,
  triggerRetentionCleanup,
  getStorageStats,
} from './routes/settings/audit-storage';
import {
  getDataRetentionEstimate,
  getDataRetentionStatus,
  updateCategoryRetention,
  listRetentionCategories,
} from './routes/settings/data-retention';
import {
  getTenantEmailSettingsHandler,
  updateTenantEmailSettingsHandler,
} from './routes/email-settings';
import {
  adminEmailDeliveriesListHandler,
  adminUserEmailDeliveriesHandler,
} from './admin-email-deliveries';
import {
  checkDirectoryConnectorHealthHandler,
  getDirectoryConnectorsHandler,
  issueDirectoryConnectorSecretHandler,
  listDirectoryConnectorFleetHandler,
  listDirectoryConnectorRelayEventsHandler,
  listDirectoryPendingUsersHandler,
  rotateDirectoryConnectorSecretHandler,
  updateDirectoryConnectorsHandler,
  updateDirectoryConnectorFleetInstanceHandler,
  updateDirectoryPendingUserHandler,
} from './routes/directory-connectors';
import { awsAdminUserUpdateRestrictions } from './aws-admin-user-update-restrictions';
import {
  createDirectoryAuthEvidenceExportHandler,
  createDirectoryAuthMigrationCampaignHandler,
  createDirectoryAuthSupportBundleHandler,
  downloadDirectoryAuthEvidenceExportHandler,
  downloadDirectoryAuthSupportBundleHandler,
  getDirectoryAuthOverviewHandler,
  getDirectoryAuthRetentionPolicyHandler,
  getDirectoryAuthTenantPolicyHandler,
  listDirectoryAuthAdvisoriesHandler,
  listDirectoryAuthConfigHistoryHandler,
  listDirectoryAuthEvidenceExportsHandler,
  listDirectoryAuthManagedConnectorsHandler,
  listDirectoryAuthMigrationCampaignsHandler,
  listDirectoryAuthMigrationUserStatesHandler,
  listDirectoryAuthSupportBundlesHandler,
  resetDirectoryAuthMigrationUserStateHandler,
  runDirectoryAuthMaintenanceCleanupHandler,
  updateDirectoryAuthMigrationCampaignHandler,
  updateDirectoryAuthRetentionPolicyHandler,
  updateDirectoryAuthTenantPolicyHandler,
} from './routes/directory-auth';

// Create Hono app with Cloudflare Workers types
export const app = new Hono<{ Bindings: Env }>();

const loadAuthBootstrapPlugins = createPluginLoader([]);

const authBootstrapPluginContextMiddleware = pluginContextMiddleware({
  scope: 'auth-bootstrap',
  failurePolicy: 'fail_open',
  loadPlugins: loadAuthBootstrapPlugins,
});

// Middleware
for (const path of MANAGEMENT_REQUEST_DIAGNOSTIC_PATHS) {
  app.use(path, managementRequestDiagnosticStartMiddleware());
}
app.use('*', redirectExternalHttpToHttps);
for (const path of MANAGEMENT_REQUEST_DIAGNOSTIC_PATHS) {
  app.use(path, managementRequestDiagnosticCheckpoint('mg_redirect_https'));
}
app.use('*', logger());
for (const path of MANAGEMENT_REQUEST_DIAGNOSTIC_PATHS) {
  app.use(path, managementRequestDiagnosticCheckpoint('mg_logger'));
}
// Tenant status is answered before the request context: it must work on the host of a tenant that
// no longer resolves, and it reads nothing but the platform record of a deletion. Its rate limit is
// keyed by client alone, so trying many host names shares one budget.
app.use('/api/auth/tenant-status', tenantStatusRateLimit);
app.get('/api/auth/tenant-status', tenantStatusHandler);

app.use('*', requestContextMiddleware());
for (const path of MANAGEMENT_REQUEST_DIAGNOSTIC_PATHS) {
  app.use(path, managementRequestDiagnosticCheckpoint('mg_request_context'));
}
app.use('/api/auth/authentication-methods', authBootstrapPluginContextMiddleware);
app.use(
  '/api/auth/authentication-methods',
  managementRequestDiagnosticCheckpoint('mg_auth_bootstrap_plugin')
);
app.use('/api/auth/discovery', authBootstrapPluginContextMiddleware);
app.use('/api/auth/discovery/*', authBootstrapPluginContextMiddleware);

// Public Login UI images may be shown by other origins (the admin console served apart from the
// API, vanity domains). Registered before the security headers so it has the last word on CORP.
app.use('/api/assets/*', publicLoginUiAssetResourcePolicy());

// Enhanced security headers
app.use(
  '*',
  secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'"],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      mediaSrc: ["'self'"],
      frameSrc: ["'none'"],
    },
    strictTransportSecurity: 'max-age=63072000; includeSubDomains; preload',
    xFrameOptions: 'DENY',
    xContentTypeOptions: 'nosniff',
    referrerPolicy: 'strict-origin-when-cross-origin',
  })
);
for (const path of MANAGEMENT_REQUEST_DIAGNOSTIC_PATHS) {
  app.use(path, managementRequestDiagnosticCheckpoint('mg_secure_headers'));
}

/**
 * CORS configuration with dynamic origin validation
 *
 * Security considerations for Management API:
 * - Per CORS spec, when credentials: true, origin cannot be '*'
 * - If ALLOWED_ORIGINS is set, validates against whitelist with credentials enabled
 * - If not set, uses '*' with credentials disabled (safe default)
 * - Admin endpoints (/api/admin/*) should have ALLOWED_ORIGINS configured in production
 */
app.use('*', async (c, next) => {
  let allowedOriginsStr: string | null = null;

  // 1. Try to get from KV (tenant-aware settings)
  const tenantSettings = await getTenantSettingsDocument(
    c.env,
    getTenantIdFromContext(c),
    'tenant'
  );
  if (tenantSettings) {
    const kvValue = tenantSettings['tenant.allowed_origins'];
    if (typeof kvValue === 'string' && kvValue.length > 0) {
      allowedOriginsStr = kvValue;
    }
  }

  // 2. Merge with environment variable (do not override tenant settings)
  if (c.env.ALLOWED_ORIGINS) {
    allowedOriginsStr = allowedOriginsStr
      ? `${allowedOriginsStr},${c.env.ALLOWED_ORIGINS}`
      : c.env.ALLOWED_ORIGINS;
  }

  // 3. Parse allowed origins (supports wildcards)
  const allowedOrigins = allowedOriginsStr ? parseAllowedOrigins(allowedOriginsStr) : null;

  // Only allow credentials when specific origins are configured
  const allowCredentials = !!allowedOrigins && allowedOrigins.length > 0;

  // Origin validation function (supports wildcards)
  const validateOrigin = (origin: string): string | undefined | null => {
    if (!allowedOrigins || allowedOrigins.length === 0) {
      // No whitelist configured: allow all origins but without credentials
      return origin;
    }
    // Check against whitelist with wildcard support
    if (isAllowedOrigin(origin, allowedOrigins)) {
      return origin;
    }
    // Origin not in whitelist
    return null;
  };

  return cors({
    origin: validateOrigin,
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: [
      'Content-Type',
      'Authorization',
      'DPoP',
      'If-Match',
      'If-None-Match',
      'X-Tenant-Id',
      'X-Diagnostic-Session-Id',
    ],
    exposeHeaders: [
      'X-Authrim-Log-Consistency',
      'X-Authrim-Log-Pending-Deliveries',
      'X-Authrim-Log-Complete',
      ...LOG_READ_COST_HEADERS,
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
      'Retry-After',
      'ETag',
      'Location',
      // The server's clock, which the console sets its countdowns by (an approval's time left).
      'Date',
    ],
    maxAge: 86400,
    credentials: allowCredentials,
  })(c, next);
});
for (const path of MANAGEMENT_REQUEST_DIAGNOSTIC_PATHS) {
  app.use(path, managementRequestDiagnosticCheckpoint('mg_cors'));
}

// Rate limiting for registration endpoint
// Configurable via KV (rate_limit_{profile}_max_requests, rate_limit_{profile}_window_seconds)
app.use('/register', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/register'],
  })(c, next);
});

// Initial Access Token validation for Dynamic Client Registration (RFC 7591)
// Can be disabled by setting ENABLE_OPEN_REGISTRATION=true in environment variables
app.use('/register', initialAccessTokenMiddleware());

// Dedicated restricted public-client registration for interactive Admin Agent connections.
// It is gated by the tenant Agent Access flag and never accepts an Initial Access Token bypass.
app.use('/oauth/admin-agent/register', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/oauth/admin-agent/register'],
    endpointClass: 'admin_agent_register',
    requireAtomic: true,
  })(c, next);
});

// Rate limiting for introspect endpoint
// Configurable via KV (rate_limit_{profile}_max_requests, rate_limit_{profile}_window_seconds)
app.use('/introspect', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/introspect'],
  })(c, next);
});

// RFC 7662 Section 4: Token introspection responses MUST NOT be cached
app.use('/introspect', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
});

// Rate limiting for revoke endpoint
// Configurable via KV (rate_limit_{profile}_max_requests, rate_limit_{profile}_window_seconds)
// or RATE_LIMIT_PROFILE env var for profile selection
app.use('/revoke', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/revoke'],
  })(c, next);
});

// RFC 7009: Token revocation responses should not be cached
app.use('/revoke', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
});

// Rate limiting for batch revoke endpoint (more restrictive due to batch nature)
app.use('/revoke/batch', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/revoke/batch'],
  })(c, next);
});

// Batch revocation responses should not be cached
app.use('/revoke/batch', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
});

// Health check endpoints - rate limited with lenient profile
// These are public endpoints that should be protected from abuse
app.use('/api/admin/*', adminTenantPolicyMiddleware);
app.use(
  '/api/admin/test/email-codes',
  managementRequestDiagnosticCheckpoint('mg_admin_tenant_policy')
);

app.use('/api/health', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'lenient');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/health'],
  })(c, next);
});
app.get('/api/health', (c) => {
  return c.json({
    status: 'ok',
    service: 'ar-management',
    timestamp: new Date().toISOString(),
  });
});

// Kubernetes health probes
const healthHandlers = createHealthCheckHandlers({
  serviceName: 'ar-management',
  version: '0.1.0',
  checkDatabase: true,
  checkKV: true,
  checkKeyManager: true,
});
app.get('/health/live', healthHandlers.liveness);
app.get('/health/ready', healthHandlers.readiness);

// Authentication Methods API - public endpoint for Login UI
// Returns enabled authentication methods (passkey, emailCode, external providers) and UI config
app.use('/api/auth/authentication-methods', async (c, next) => {
  const profile = await timeMiddlewareDiagnosticOperation(c, 'mg_rate_limit_profile', () =>
    getRateLimitProfileAsync(c.env, 'publicRead', c.executionCtx)
  );
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/auth/authentication-methods'],
    endpointClass: 'publicRead',
    nonBlockingRead: true,
  })(c, next);
});
app.use('/api/auth/authentication-methods', managementRequestDiagnosticCheckpoint('mg_rate_limit'));
app.get('/api/auth/authentication-methods', getAuthenticationMethodsHandler);
app.get('/api/assets/presets/login-ui/backgrounds/:category/:filename', servePresetAssetHandler);
app.get('/api/assets/:tenantId/login-ui/:kind/:filename', servePublicAssetHandler);
app.get('/api/avatars/:filename', serveAvatarHandler);
app.use('/api/auth/discovery', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'publicRead', c.executionCtx);
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/auth/discovery'],
    endpointClass: 'publicRead',
    nonBlockingRead: true,
  })(c, next);
});
app.use('/api/auth/discovery/grant', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'lenient');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/auth/discovery/grant'],
  })(c, next);
});
app.use('/api/auth/discovery/grant/verify', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'lenient');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/auth/discovery/grant/verify'],
  })(c, next);
});
app.get('/api/auth/discovery', getDiscoveryConfigHandler);
app.post('/api/auth/discovery', postDiscoveryHandler);
app.post('/api/auth/discovery/email/start', postDiscoveryEmailStartHandler);
app.post('/api/auth/discovery/email/verify', postDiscoveryEmailVerifyHandler);
app.post('/api/auth/discovery/grant', postDiscoveryGrantHandler);
app.post('/api/auth/discovery/grant/verify', postDiscoveryGrantVerifyHandler);

// Dynamic Client Registration endpoint - RFC 7591
app.use('/register', publicBodyLimitMiddleware());
app.use('/oauth/admin-agent/register', publicBodyLimitMiddleware());
app.post('/register', registerHandler);
app.post('/oauth/admin-agent/register', adminAgentRegisterHandler);

// Client Configuration Endpoint - RFC 7592
// Rate limit: moderate (sensitive but not auth-critical)
app.use('/clients/*', publicBodyLimitMiddleware());
app.get(
  '/clients/:client_id',
  rateLimitMiddleware(RateLimitProfiles.moderate),
  clientConfigGetHandler
);
app.put(
  '/clients/:client_id',
  rateLimitMiddleware(RateLimitProfiles.moderate),
  clientConfigUpdateHandler
);
app.delete(
  '/clients/:client_id',
  rateLimitMiddleware(RateLimitProfiles.moderate),
  clientConfigDeleteHandler
);

// Public Client Configuration endpoint (no authentication required)
// Read-only SDK bootstrap, so it uses the shared public-read bucket (600 per minute: many users
// behind one school or office address) and does not spend the RFC 7592 / token endpoint bucket.
app.get(
  '/clients/:client_id/config',
  rateLimitMiddleware({ ...RateLimitProfiles.publicRead, endpointClass: 'publicRead' }),
  clientPublicConfigHandler
);

// Token Introspection endpoint - RFC 7662
app.post('/introspect', publicBodyLimitMiddleware(), introspectHandler);

// Token Revocation endpoint - RFC 7009
app.post('/revoke', publicBodyLimitMiddleware(), revokeHandler);

// Batch Token Revocation endpoint (RFC 7009 extension)
// Aligned with AWS token-management entry limit (1MB) so full 100+ JWT batches fit while bounding DoS payloads.
app.post('/revoke/batch', publicBodyLimitMiddleware(1024 * 1024, '1MB'), batchRevokeHandler);

// Self-service device inventory
for (const devicePath of ['/me/devices', '/me/devices/*']) {
  app.use(devicePath, async (c: Context<{ Bindings: Env }>, next: Next) => {
    const profile = await getRateLimitProfileAsync(c.env, 'moderate');
    return rateLimitMiddleware({
      ...profile,
      endpoints: [devicePath],
      endpointClass: 'mgmt_me_devices',
    })(c, next);
  });
}
app.use('/me/devices/*', publicBodyLimitMiddleware());
app.get('/me/devices', listMyDevicesHandler);
app.patch('/me/devices/:id', updateMyDeviceHandler);
app.delete('/me/devices/:id', deleteMyDeviceHandler);

// Account Page API
app.use('/api/account/*', publicBodyLimitMiddleware());
app.use('/api/account/*', csrfProtectionMiddleware({ skipForBearerToken: false }));
app.use('/api/account/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/account/*'],
    endpointClass: 'mgmt_account',
  })(c, next);
});
app.get('/api/account/guest-upgrade', getAccountGuestUpgradeHandler);
app.post(
  '/api/account/guest-upgrade/start',
  rateLimitMiddleware({ ...RateLimitProfiles.strict, endpointClass: 'mgmt_account_guest_upgrade' }),
  startAccountGuestUpgradeHandler
);
app.post(
  '/api/account/guest-upgrade/complete',
  rateLimitMiddleware({ ...RateLimitProfiles.strict, endpointClass: 'mgmt_account_guest_upgrade' }),
  completeAccountGuestUpgradeHandler
);
app.get('/api/account/profile', getAccountProfileHandler);
app.patch('/api/account/profile', updateAccountProfileHandler);
app.post('/api/account/return', createAccountReturnHandler);
app.post('/api/account/return/:id/consume', consumeAccountReturnHandler);
app.get('/api/account/capabilities', getAccountCapabilitiesHandler);
app.get('/api/account/launchers', getAccountLaunchersHandler);
app.get('/api/account/launchers/:id/launch', launchAccountLauncherHandler);
app.put('/api/account/launchers/:id/favorite', setAccountLauncherFavoriteHandler);
app.get('/api/account/reauth/status', getAccountReauthStatusHandler);
app.post('/api/account/reauth/passkey/options', createAccountPasskeyReauthOptionsHandler);
app.post('/api/account/reauth/passkey/complete', completeAccountPasskeyReauthHandler);
app.post('/api/account/reauth/email-code/send', sendAccountEmailCodeReauthHandler);
app.post('/api/account/reauth/email-code/complete', completeAccountEmailCodeReauthHandler);
app.post('/api/account/reauth/totp/complete', completeAccountTotpReauthHandler);
app.post('/api/account/identifier-replacements/start', startAccountIdentifierReplacementHandler);
app.post(
  '/api/account/identifier-replacements/complete',
  completeAccountIdentifierReplacementHandler
);
app.get('/api/account/identifier-replacements/:id', getAccountIdentifierReplacementHandler);
app.get('/api/account/consents', listAccountConsentsHandler);
app.delete('/api/account/consents/saml-sp', withdrawAccountSamlConsentHandler);
app.delete('/api/account/consents/oauth-client', withdrawAccountOAuthClientConsentHandler);
app.delete('/api/account/consents/statements/:statementId', withdrawAccountStatementConsentHandler);
app.get('/api/account/operations', listAccountOperationsHandler);
app.get('/api/account/sessions', listAccountSessionsHandler);
app.delete('/api/account/sessions/:id', deleteAccountSessionHandler);
app.get('/api/account/passkeys', listAccountPasskeysHandler);
app.post('/api/account/passkeys/options', createAccountPasskeyOptionsHandler);
app.post('/api/account/passkeys/complete', completeAccountPasskeyRegistrationHandler);
app.patch('/api/account/passkeys/:id', updateAccountPasskeyHandler);
app.delete('/api/account/passkeys/:id', deleteAccountPasskeyHandler);
app.get('/api/account/totp', listAccountTotpCredentialsHandler);
app.post('/api/account/totp/options', createAccountTotpOptionsHandler);
app.post('/api/account/totp/activate', activateAccountTotpCredentialHandler);
app.post('/api/account/totp/backup-codes/regenerate', regenerateAccountTotpBackupCodesHandler);
app.patch('/api/account/totp/:id', updateAccountTotpCredentialHandler);
app.delete('/api/account/totp/:id', deleteAccountTotpCredentialHandler);
app.get('/api/account/wallet-credentials', listAccountWalletCredentialsHandler);
app.post('/api/account/wallet-credentials/:id/revoke', revokeAccountWalletCredentialHandler);
app.get('/api/account/devices', listMyDevicesHandler);
app.patch('/api/account/devices/:id', updateMyDeviceHandler);
app.delete('/api/account/devices/:id', deleteMyDeviceHandler);

// A read-only deployment (ADMIN_API_MODE=read_only) refuses every change before any credential is
// read. Ordinary deployments pass straight through.
app.use('/api/admin/*', adminApiReadOnlyMiddleware());

// Removed Admin API endpoint compatibility surface
app.get('/api/admin/sessions/me', () =>
  createCompatibilityErrorResponse('legacy_endpoint_not_supported', 404)
);

// CSRF protection for Admin API - validates Origin/Referer on state-changing requests
// Applied before auth to reject CSRF attempts early (defense-in-depth with SameSite cookies + CORS)
// Skips Bearer token requests (server-to-server API calls are not vulnerable to CSRF)
app.use('/api/admin/*', csrfProtectionMiddleware());
app.use('/api/admin/test/email-codes', managementRequestDiagnosticCheckpoint('mg_admin_csrf'));

// Admin authentication middleware - applies to ALL /api/admin/* routes
// Supports both Bearer token (for headless/API usage) and session-based auth (for UI)
// Note: /api/admin/auth/* routes are handled by ar-auth via ar-router
app.use(
  '/api/admin/*',
  adminAuthMiddleware({ plane: 'tenant', authenticateBearer: authenticateAgentDownscopeBearer })
);
app.use('/api/admin/test/email-codes', managementRequestDiagnosticCheckpoint('mg_admin_auth'));
app.use('/api/admin/*', releaseRolloutMutationFenceMiddleware());

// Body size limit for Admin API - prevents DoS attacks via large payloads
// 100KB is sufficient for policy/settings updates while blocking malicious large payloads
app.use('/api/admin/*', adminBodyLimitMiddleware(USER_IMPORT_MAX_UPLOAD_BYTES));
app.use(
  '/api/admin/test/email-codes',
  managementRequestDiagnosticCheckpoint('mg_admin_body_limit')
);

// Admin API endpoints
registerDeclaredAdminRouteAccessMiddleware(app);
registerAdminResourcePermissionMiddleware(app);
// One bound on Admin API writes per authenticated principal and tenant (rate_limit.admin_write).
// After authentication and the declared route gate, so refused requests are not counted; the
// per-route (IP-keyed) limiters below still apply.
app.use('/api/admin/*', adminWriteRateLimitMiddleware());

app.get('/api/admin/stats', adminStatsHandler);
app.post('/api/admin/assets/login-ui', adminPublicAssetUploadHandler);
app.get('/api/admin/assets/login-ui/presets', adminLoginUiPresetsListHandler);
app.get('/api/admin/users', adminUsersListHandler);
app.get('/api/admin/users/operations/:operationId', adminUserCreationOperationHandler);
app.get('/api/admin/users/:id', adminUserGetHandler);
app.get('/api/admin/users/:id/profile', adminUserProfileHandler);
app.get(
  '/api/admin/investigations/subjects/:handle/status',
  adminInvestigationSubjectStatusHandler
);
app.get('/api/admin/users/:id/support-context', adminAccountSupportContextGetHandler);
app.put('/api/admin/users/:id/support-context', adminAccountSupportContextPutHandler);
app.get('/api/admin/users/:id/legal-holds', adminAccountLegalHoldsListHandler);
app.post('/api/admin/users/:id/legal-holds', adminAccountLegalHoldCreateHandler);
app.post('/api/admin/users/:id/legal-holds/:holdId/release', adminAccountLegalHoldReleaseHandler);
app.get('/api/admin/users/:id/assurance', adminUserAssuranceGetHandler);
app.post('/api/admin/users/:id/assurance/evidence', adminUserAssuranceEvidenceCreateHandler);
app.post(
  '/api/admin/users/:id/assurance/evidence/:evidenceId/revoke',
  adminUserAssuranceEvidenceRevokeHandler
);
app.get('/api/admin/users/:id/email-deliveries', adminUserEmailDeliveriesHandler);
app.get('/api/admin/users/:id/identifier-replacements', adminUserIdentifierReplacementsHandler);
app.post(
  '/api/admin/users/:id/identifier-replacements/:operationId/resume',
  adminUserIdentifierReplacementResumeHandler
);
app.post('/api/admin/users', adminUserCreateHandler);
// AWS (`m5_users`) only: refusals that need the stored account; nothing on Cloudflare.
app.put('/api/admin/users/:id', awsAdminUserUpdateRestrictions, adminUserUpdateHandler);
app.delete('/api/admin/users/:id', adminUserDeleteHandler);
app.post('/api/admin/users/:id/totp/reset', adminUserTotpResetHandler);
app.post('/api/admin/users/:id/avatar', adminUserAvatarUploadHandler);
app.delete('/api/admin/users/:id/avatar', adminUserAvatarDeleteHandler);
app.post('/api/admin/users/:id/retry-pii', adminUserRetryPiiHandler);
app.delete('/api/admin/users/:id/pii', adminUserDeletePiiHandler);
app.use('/api/admin/clients', requireClientManagementPermission());
app.use('/api/admin/clients/*', requireClientManagementPermission());
app.get('/api/admin/clients', adminClientsListHandler);
app.post(
  '/api/admin/clients',
  requiredIdempotencyMiddleware({
    ttlSeconds: 900,
    failClosedOnStorageError: true,
    reserveBeforeExecution: true,
    redactFields: ['client_secret'],
  }),
  adminClientCreateHandler
);
app.delete('/api/admin/clients/bulk', adminClientsBulkDeleteHandler); // Must be before :id route

// Rate limiting for sensitive client operations (strict profile)
// regenerate-secret: Credential regeneration is a sensitive operation
app.use('/api/admin/clients/:id/regenerate-secret', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/clients/:id/regenerate-secret'],
    endpointClass: 'mgmt_admin_client_regenerate_secret',
  })(c, next);
});
// Idempotency support for regenerate-secret (prevents duplicate credential regeneration)
app.use(
  '/api/admin/clients/:id/regenerate-secret',
  idempotencyMiddleware({ reserveBeforeExecution: true })
);
app.post('/api/admin/clients/:id/regenerate-secret', adminClientRegenerateSecretHandler);
app.get('/api/admin/clients/:id/usage', adminClientUsageHandler);
// Note: Routes with additional path segments (e.g., /usage, /regenerate-secret) must be before :id routes
app.use('/api/admin/clients/:id/service-flow', requireTenantAdminForChanges());
app.get('/api/admin/clients/:id/service-flow', adminRpServiceFlowGetHandler);
app.put('/api/admin/clients/:id/service-flow', adminRpServiceFlowPutHandler);
app.get('/api/admin/clients/:id', adminClientGetHandler);
app.put('/api/admin/clients/:id', adminClientUpdateHandler);
app.delete('/api/admin/clients/:id', adminClientDeleteHandler);

// Admin UI Session endpoints (Phase 1 - Authentication)
// - GET /api/admin/me/session - Check current session status with role validation (401/403/200)
// - POST /api/admin/logout - Admin logout with Origin check (CSRF protection)
// Note: me/session must be registered BEFORE sessions/:id to avoid route conflict
app.get('/api/admin/me/session', adminSessionStatusHandler);
app.get('/api/admin/me/api-surface', adminApiSurfaceHandler);
app.post('/api/admin/logout', adminLogoutHandler);

// Admin Session Management endpoints (RESTful naming)
app.get('/api/admin/sessions', adminSessionsListHandler);
app.get('/api/admin/sessions/:id', adminSessionGetHandler);
app.delete('/api/admin/sessions/:id', adminSessionRevokeHandler); // RESTful: DELETE instead of POST
app.delete('/api/admin/users/:id/sessions', adminUserRevokeAllSessionsHandler); // RESTful: /sessions instead of /revoke-all-sessions

// Admin User Suspend/Lock endpoints (sensitive operation - with audit logs)
// Rate limiting with strict profile (10 req/min) to prevent abuse
app.use('/api/admin/users/:id/suspend', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/users/:id/suspend'],
    endpointClass: 'mgmt_admin_user_suspend',
  })(c, next);
});
app.use('/api/admin/users/:id/lock', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/users/:id/lock'],
    endpointClass: 'mgmt_admin_user_lock',
  })(c, next);
});
// RBAC: Require ar_tenant_admin or higher for suspend/lock operations
app.use('/api/admin/users/:id/suspend', requireAnyRole(ADMIN_ROLE_GROUPS.tenantAdmin));
app.use('/api/admin/users/:id/lock', requireAnyRole(ADMIN_ROLE_GROUPS.tenantAdmin));
// Idempotency support for suspend/lock/activate (prevents duplicate status changes on retry)
app.use('/api/admin/users/:id/suspend', idempotencyMiddleware());
app.use('/api/admin/users/:id/lock', idempotencyMiddleware());
app.use('/api/admin/users/:id/activate', idempotencyMiddleware());
app.post('/api/admin/users/:id/suspend', adminUserSuspendHandler);
app.post('/api/admin/users/:id/lock', adminUserLockHandler);
// Admin User Activate endpoint (restore suspended/locked users)
app.use('/api/admin/users/:id/activate', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/users/:id/activate'],
    endpointClass: 'mgmt_admin_user_activate',
  })(c, next);
});
app.use('/api/admin/users/:id/activate', requireAnyRole(ADMIN_ROLE_GROUPS.tenantAdmin));
app.post('/api/admin/users/:id/activate', adminUserActivateHandler);
// Passkey enrolment links: an administrator issues a single-use link for an existing user.
// Strict rate limit like suspend/lock. No idempotency middleware: it stores response bodies, and
// the issuing response carries the link.
for (const path of [
  '/api/admin/users/:id/passkey-enrolment-links',
  '/api/admin/users/:id/passkey-enrolment-links/current',
]) {
  // Typed as the middleware takes it: the loop's `path` is a plain string, not a route literal.
  app.use(path, async (c: Context<{ Bindings: Env }>, next: Next) => {
    const profile = await getRateLimitProfileAsync(c.env, 'strict');
    return rateLimitMiddleware({
      ...profile,
      endpoints: [path],
      endpointClass: 'mgmt_admin_user_passkey_enrolment_link',
    })(c, next);
  });
  app.use(path, requireAnyRole(ADMIN_ROLE_GROUPS.tenantAdmin));
}
app.post('/api/admin/users/:id/passkey-enrolment-links', adminUserPasskeyEnrolmentLinkIssueHandler);
app.get(
  '/api/admin/users/:id/passkey-enrolment-links/current',
  adminUserPasskeyEnrolmentLinkGetHandler
);
app.delete(
  '/api/admin/users/:id/passkey-enrolment-links/current',
  adminUserPasskeyEnrolmentLinkRevokeHandler
);
app.use('/api/admin/users/:id/anonymize', idempotencyMiddleware());
app.post('/api/admin/users/:id/anonymize', adminUserAnonymizeHandler);
// Phase 3: User activity log and send-email
app.get('/api/admin/users/:id/activity-log', adminUserActivityLogHandler);
app.post('/api/admin/users/:id/send-email', adminUserSendEmailHandler);

// Admin Audit Log endpoints
app.get('/api/admin/audit-logs', adminAuditLogListHandler);
app.get('/api/admin/audit-logs/:id', adminAuditLogGetHandler);
app.get('/api/admin/email-deliveries', adminEmailDeliveriesListHandler);

// Admin Settings endpoints (legacy - will be deprecated)
app.get('/api/admin/account-lifecycle/guests', listGuestLifecycleHandler);
app.post('/api/admin/account-lifecycle/guest-retention/preview', previewGuestRetentionHandler);
app.post('/api/admin/account-lifecycle/guest-retention/apply', applyGuestRetentionHandler);

// Runtime Profile Registry API
// - GET    /api/admin/runtime-profiles                 - List runtime profiles
// - GET    /api/admin/runtime-profiles/defaults        - Get environment default profiles
// - PUT    /api/admin/runtime-profiles/defaults        - Update environment default profiles
// - GET    /api/admin/runtime-profiles/:kind/:id       - Get runtime profile
// - PUT    /api/admin/runtime-profiles/:kind/:id       - Create/update runtime profile
// - DELETE /api/admin/runtime-profiles/:kind/:id       - Delete runtime profile
app.get('/api/admin/runtime-profiles', requireSystemAdmin(), adminRuntimeProfileListHandler);
app.get(
  '/api/admin/runtime-profiles/defaults',
  requireSystemAdmin(),
  adminRuntimeProfileDefaultsHandler
);
app.put(
  '/api/admin/runtime-profiles/defaults',
  requireSystemAdmin(),
  adminRuntimeProfileDefaultsUpdateHandler
);
app.get(
  '/api/admin/runtime-profiles/:kind/:id',
  requireSystemAdmin(),
  adminRuntimeProfileGetHandler
);
app.put(
  '/api/admin/runtime-profiles/:kind/:id',
  requireSystemAdmin(),
  adminRuntimeProfileUpsertHandler
);
app.delete(
  '/api/admin/runtime-profiles/:kind/:id',
  requireSystemAdmin(),
  adminRuntimeProfileDeleteHandler
);

// Tenant Management API
// - GET    /api/admin/tenants          - List all tenants
// - POST   /api/admin/tenants          - Create tenant
// - GET    /api/admin/tenants/:id      - Get tenant
// - PATCH  /api/admin/tenants/:id      - Update tenant
// - DELETE /api/admin/tenants/:id      - Delete tenant (default not allowed)
// - POST   /api/admin/tenants/:id/deletion/cancel - Cancel a failed deletion (before its point of no return)
// - POST   /api/admin/tenants/:id/set-default - Set as default tenant
// - POST   /api/admin/tenants/:id/clone       - Clone tenant settings
// Note: /set-default and /clone must be registered BEFORE :id routes to avoid conflicts
const tenantManagementSystemAdminGuard = requireSystemAdmin();
// The seven provisioning, read, deletion and deletion-cancel routes also admit a machine token with a global scope that
// holds the route's own permission (`admin:tenants:provision` / `admin:tenants:delete`). Humans and
// every other route under /api/admin/tenants keep the system-admin guard. The route is told by the
// router's own path (`c.req.path`) against the declared rule table, never by the raw URL.
const tenantManagementGuard = async (c: Context<{ Bindings: Env }>, next: Next) => {
  const permission = tenantProvisioningRoutePermission(c.req.method, c.req.path);
  if (permission && hasGlobalMachinePermission(getAdminAuth(c), permission)) {
    return next();
  }
  return tenantManagementSystemAdminGuard(c, next);
};
app.use('/api/admin/tenants', tenantManagementGuard);
app.use('/api/admin/tenants/*', async (c, next) => {
  // The router's own path, as the route table and the request context read it (not the raw URL).
  if (isTenantScopedAdminPath(c.req.path)) {
    await next();
    return;
  }
  return tenantManagementGuard(c, next);
});
// After authentication and the guard above, before any route-level middleware (idempotency).
app.use('/api/admin/tenants/*', tenantAdminOpenDataContext);
app.use('/api/admin/tenants/:id', requireSupportedTenantParam('id'));
app.use('/api/admin/tenants/:id/*', requireSupportedTenantParam('id'));
app.use('/api/admin/tenants/:tenantId', requireSupportedTenantParam('tenantId'));
app.use('/api/admin/tenants/:tenantId/*', requireSupportedTenantParam('tenantId'));
app.get('/api/admin/tenants', adminTenantsListHandler);
app.post('/api/admin/tenants', adminTenantCreateHandler);
app.get('/api/admin/tenant-flow-presets', adminTenantFlowPresetsHandler);
app.get('/api/admin/tenants/:id/provisioning', adminTenantProvisioningStatusHandler);
app.get(
  '/api/admin/tenants/:id/placement-migrations/latest',
  adminTenantPlacementMigrationLatestHandler
);
app.post(
  '/api/admin/tenants/:id/placement-migrations',
  async (c, next) => {
    const profile = await getRateLimitProfileAsync(c.env, 'strict');
    return rateLimitMiddleware(profile)(c, next);
  },
  requiredIdempotencyMiddleware({
    ttlSeconds: 900,
    failClosedOnStorageError: true,
    reserveBeforeExecution: true,
    redactFields: [],
  }),
  adminTenantPlacementMigrationStartHandler
);
app.get(
  '/api/admin/tenants/:id/placement-migrations/:operationId',
  adminTenantPlacementMigrationGetHandler
);
app.post(
  '/api/admin/tenants/:id/placement-migrations/:operationId/cancel',
  requiredIdempotencyMiddleware({
    ttlSeconds: 900,
    failClosedOnStorageError: true,
    reserveBeforeExecution: true,
    redactFields: [],
  }),
  adminTenantPlacementMigrationCancelHandler
);
app.post(
  '/api/admin/tenants/:id/placement-migrations/:operationId/approve-purge',
  requiredIdempotencyMiddleware({
    ttlSeconds: 900,
    failClosedOnStorageError: true,
    reserveBeforeExecution: true,
    redactFields: [],
  }),
  adminTenantPlacementMigrationApprovePurgeHandler
);
app.post('/api/admin/tenants/:id/set-default', adminTenantSetDefaultHandler);
app.post(
  '/api/admin/tenants/:id/clone',
  async (c, next) => {
    const profile = await getRateLimitProfileAsync(c.env, 'strict');
    return rateLimitMiddleware(profile)(c, next);
  },
  requiredIdempotencyMiddleware({
    ttlSeconds: 900,
    failClosedOnStorageError: true,
    reserveBeforeExecution: true,
    redactFields: [],
  }),
  adminTenantCloneHandler
);
app.post('/api/admin/tenants/:id/provisioning/retry', adminTenantProvisioningRetryHandler);
app.post('/api/admin/tenants/:id/provisioning/cleanup', adminTenantProvisioningCleanupHandler);
app.post(
  '/api/admin/tenants/:id/lifecycle/suspend',
  requireAdminPermissions([ADMIN_PERMISSIONS.TENANT_LIFECYCLE_STANDARD]),
  adminTenantSuspendHandler
);
app.post(
  '/api/admin/tenants/:id/lifecycle/resume',
  requireAdminPermissions([ADMIN_PERMISSIONS.TENANT_LIFECYCLE_STANDARD]),
  adminTenantResumeHandler
);
app.post(
  '/api/admin/tenants/:id/lifecycle/freeze',
  requireAdminPermissions([ADMIN_PERMISSIONS.TENANT_LIFECYCLE_STANDARD]),
  adminTenantFreezeHandler
);
app.post(
  '/api/admin/tenants/:id/lifecycle/unfreeze',
  requireAdminPermissions([ADMIN_PERMISSIONS.TENANT_LIFECYCLE_RECOVERY]),
  adminTenantUnfreezeHandler
);
app.post(
  '/api/admin/tenants/:id/lifecycle/restore-validate',
  requireAdminPermissions([ADMIN_PERMISSIONS.TENANT_LIFECYCLE_RECOVERY]),
  adminTenantRestoreValidateHandler
);
app.get(
  '/api/admin/tenants/:id/lifecycle/jobs',
  requireAdminPermissions([ADMIN_PERMISSIONS.TENANT_LIFECYCLE_RECOVERY]),
  adminTenantLifecycleJobsHandler
);
app.post(
  '/api/admin/tenants/:id/lifecycle/jobs/:jobId/retry',
  requireAdminPermissions([ADMIN_PERMISSIONS.TENANT_LIFECYCLE_RECOVERY]),
  adminTenantLifecycleJobRetryHandler
);
app.get('/api/admin/tenants/:id/info', adminTenantInfoHandler);
app.get('/api/admin/tenants/:id/runtime-profiles', adminTenantRuntimeProfilesHandler);
app.post(
  '/api/admin/tenants/:id/runtime-registry/emergency-purge',
  requireSystemAdmin(),
  adminTenantRuntimeRegistryEmergencyPurgeHandler
);
app.get('/api/admin/tenants/:id', adminTenantGetHandler);
app.patch('/api/admin/tenants/:id', adminTenantUpdateHandler);
app.delete('/api/admin/tenants/:id', adminTenantDeleteHandler);
app.post('/api/admin/tenants/:id/deletion/cancel', adminTenantDeletionCancelHandler);

// Tenant Invitations API
// - POST   /api/admin/tenants/:id/invitations          - Create invitation
// - GET    /api/admin/tenants/:id/invitations          - List invitations
// - DELETE /api/admin/tenants/:id/invitations/:inv_id  - Cancel invitation
app.post(
  '/api/admin/tenants/:id/invitations',
  requiredIdempotencyMiddleware({
    ttlSeconds: 900,
    failClosedOnStorageError: true,
    reserveBeforeExecution: true,
    redactFields: ['token'],
  }),
  createTenantInvitationHandler
);
app.get('/api/admin/tenants/:id/invitations', listTenantInvitationsHandler);
app.delete('/api/admin/tenants/:id/invitations/:inv_id', cancelTenantInvitationHandler);
app.get('/api/admin/tenants/:tenantId/email-settings', getTenantEmailSettingsHandler);
app.patch('/api/admin/tenants/:tenantId/email-settings', updateTenantEmailSettingsHandler);
app.get('/api/admin/tenants/:tenantId/directory-connectors', getDirectoryConnectorsHandler);
app.put('/api/admin/tenants/:tenantId/directory-connectors', updateDirectoryConnectorsHandler);
app.get('/api/admin/tenants/:tenantId/directory-auth/overview', getDirectoryAuthOverviewHandler);
app.get('/api/admin/tenants/:tenantId/directory-auth/policy', getDirectoryAuthTenantPolicyHandler);
app.put(
  '/api/admin/tenants/:tenantId/directory-auth/policy',
  updateDirectoryAuthTenantPolicyHandler
);
app.get(
  '/api/admin/tenants/:tenantId/directory-auth/migration/campaigns',
  listDirectoryAuthMigrationCampaignsHandler
);
app.post(
  '/api/admin/tenants/:tenantId/directory-auth/migration/campaigns',
  createDirectoryAuthMigrationCampaignHandler
);
app.patch(
  '/api/admin/tenants/:tenantId/directory-auth/migration/campaigns/:campaignId',
  updateDirectoryAuthMigrationCampaignHandler
);
app.get(
  '/api/admin/tenants/:tenantId/directory-auth/migration/user-states',
  listDirectoryAuthMigrationUserStatesHandler
);
app.post(
  '/api/admin/tenants/:tenantId/directory-auth/migration/user-states/:stateId/reset',
  resetDirectoryAuthMigrationUserStateHandler
);
app.get(
  '/api/admin/tenants/:tenantId/directory-auth/compliance/retention',
  getDirectoryAuthRetentionPolicyHandler
);
app.put(
  '/api/admin/tenants/:tenantId/directory-auth/compliance/retention',
  updateDirectoryAuthRetentionPolicyHandler
);
app.get(
  '/api/admin/tenants/:tenantId/directory-auth/compliance/config-history',
  listDirectoryAuthConfigHistoryHandler
);
app.get(
  '/api/admin/tenants/:tenantId/directory-auth/compliance/evidence-exports',
  listDirectoryAuthEvidenceExportsHandler
);
app.post(
  '/api/admin/tenants/:tenantId/directory-auth/compliance/evidence-exports',
  createDirectoryAuthEvidenceExportHandler
);
app.get(
  '/api/admin/tenants/:tenantId/directory-auth/compliance/evidence-exports/:exportId/download',
  downloadDirectoryAuthEvidenceExportHandler
);
app.get(
  '/api/admin/tenants/:tenantId/directory-auth/support/bundles',
  listDirectoryAuthSupportBundlesHandler
);
app.post(
  '/api/admin/tenants/:tenantId/directory-auth/support/bundles',
  createDirectoryAuthSupportBundleHandler
);
app.get(
  '/api/admin/tenants/:tenantId/directory-auth/support/bundles/:bundleId/download',
  downloadDirectoryAuthSupportBundleHandler
);
app.get(
  '/api/admin/tenants/:tenantId/directory-auth/managed/advisories',
  listDirectoryAuthAdvisoriesHandler
);
app.post(
  '/api/admin/tenants/:tenantId/directory-auth/maintenance/cleanup',
  runDirectoryAuthMaintenanceCleanupHandler
);
app.get(
  '/api/admin/tenants/:tenantId/directory-auth/managed/connectors',
  listDirectoryAuthManagedConnectorsHandler
);
app.get(
  '/api/admin/tenants/:tenantId/directory-connectors/pending-users',
  listDirectoryPendingUsersHandler
);
app.post(
  '/api/admin/tenants/:tenantId/directory-connectors/pending-users/:pendingId',
  updateDirectoryPendingUserHandler
);
app.get(
  '/api/admin/tenants/:tenantId/directory-connectors/fleet',
  listDirectoryConnectorFleetHandler
);
app.post(
  '/api/admin/tenants/:tenantId/directory-connectors/fleet/:instanceId',
  updateDirectoryConnectorFleetInstanceHandler
);
app.post(
  '/api/admin/tenants/:tenantId/directory-connectors/:connectorId/secret',
  issueDirectoryConnectorSecretHandler
);
app.post(
  '/api/admin/tenants/:tenantId/directory-connectors/:connectorId/secret/rotate',
  rotateDirectoryConnectorSecretHandler
);
app.post(
  '/api/admin/tenants/:tenantId/directory-connectors/:connectorId/health',
  checkDirectoryConnectorHealthHandler
);
app.get(
  '/api/admin/tenants/:tenantId/directory-connectors/:connectorId/events',
  listDirectoryConnectorRelayEventsHandler
);

// Platform Tenant Domain Mappings API (ar_super_admin only)
// - GET    /api/admin/platform/tenant-domain-mappings        - List mappings
// - POST   /api/admin/platform/tenant-domain-mappings        - Create mapping
// - POST   /api/admin/platform/tenant-domain-mappings/verify          - Initiate DNS verification
// - POST   /api/admin/platform/tenant-domain-mappings/verify/confirm  - Confirm DNS verification
// - GET    /api/admin/platform/tenant-domain-mappings/:id    - Get mapping
// - PUT    /api/admin/platform/tenant-domain-mappings/:id    - Update mapping
// - DELETE /api/admin/platform/tenant-domain-mappings/:id    - Delete mapping
// Note: /verify and /verify/confirm must be before /:id to avoid route conflicts
app.get(
  '/api/admin/platform/tenant-domain-mappings',
  requireSystemAdmin(),
  listTenantDomainMappingsHandler
);
app.post(
  '/api/admin/platform/tenant-domain-mappings',
  requireSystemAdmin(),
  createTenantDomainMappingHandler
);
app.post(
  '/api/admin/platform/tenant-domain-mappings/verify',
  requireSystemAdmin(),
  initiateTenantDomainVerificationHandler
);
app.post(
  '/api/admin/platform/tenant-domain-mappings/verify/confirm',
  requireSystemAdmin(),
  confirmTenantDomainVerificationHandler
);
app.get(
  '/api/admin/platform/tenant-domain-mappings/:id',
  requireSystemAdmin(),
  getTenantDomainMappingHandler
);
app.put(
  '/api/admin/platform/tenant-domain-mappings/:id',
  requireSystemAdmin(),
  updateTenantDomainMappingHandler
);
app.delete(
  '/api/admin/platform/tenant-domain-mappings/:id',
  requireSystemAdmin(),
  deleteTenantDomainMappingHandler
);

// Tenant Vanity Domains API
// Tenant-scoped endpoints require admin:tenant_domains:* permission. Platform endpoints are
// system-admin only and operate across tenants.
app.get('/api/admin/tenant-vanity-domains', listTenantVanityDomainsHandler);
app.post(
  '/api/admin/tenant-vanity-domains',
  requiredIdempotencyMiddleware({
    ttlSeconds: 900,
    failClosedOnStorageError: true,
    reserveBeforeExecution: true,
    redactFields: [],
  }),
  createTenantVanityDomainHandler
);
app.get('/api/admin/tenant-vanity-domains/:id', getTenantVanityDomainHandler);
app.patch(
  '/api/admin/tenant-vanity-domains/:id',
  requiredIdempotencyMiddleware({
    ttlSeconds: 900,
    failClosedOnStorageError: true,
    reserveBeforeExecution: true,
    redactFields: [],
  }),
  updateTenantVanityDomainHandler
);
app.post('/api/admin/tenant-vanity-domains/:id/primary', setPrimaryTenantVanityDomainHandler);
app.post('/api/admin/tenant-vanity-domains/:id/sync', syncTenantVanityDomainHandler);
app.post('/api/admin/tenant-vanity-domains/:id/verify', verifyTenantVanityDomainHandler);
app.delete('/api/admin/tenant-vanity-domains/:id', deleteTenantVanityDomainHandler);

app.get('/api/admin/platform/tenant-vanity-domains', listPlatformTenantVanityDomainsHandler);
app.post(
  '/api/admin/platform/tenant-vanity-domains',
  requiredIdempotencyMiddleware({
    ttlSeconds: 900,
    failClosedOnStorageError: true,
    reserveBeforeExecution: true,
    redactFields: [],
  }),
  createPlatformTenantVanityDomainHandler
);
app.get('/api/admin/platform/tenant-vanity-domains/:id', getPlatformTenantVanityDomainHandler);
app.post(
  '/api/admin/platform/tenant-vanity-domains/:id/primary',
  setPrimaryPlatformTenantVanityDomainHandler
);
app.post(
  '/api/admin/platform/tenant-vanity-domains/:id/sync',
  syncPlatformTenantVanityDomainHandler
);
app.post(
  '/api/admin/platform/tenant-vanity-domains/:id/verify',
  verifyPlatformTenantVanityDomainHandler
);
app.delete(
  '/api/admin/platform/tenant-vanity-domains/:id',
  deletePlatformTenantVanityDomainHandler
);

// =============================================================================
// Settings API v2 (Unified Settings Management) - RECOMMENDED
// =============================================================================
// New unified settings API with:
// - Category-based endpoints (oauth, session, security, etc.)
// - Optimistic locking (version/ifMatch)
// - Audit logging
// - env > KV > default priority
//
// Routes:
// - GET/PATCH /api/admin/tenants/:tenantId/settings/:category
// - GET/PATCH /api/admin/clients/:clientId/settings
// - GET /api/admin/platform/settings/:category (read-only)
// - GET /api/admin/settings/meta/:category
// - GET /api/admin/settings/meta (list all categories)
//
// Migration: Legacy endpoints below will be deprecated in favor of settings-v2
// =============================================================================
app.route('/api/admin', settingsV2);

// =============================================================================
// Policy API (Contract Hierarchy - Tenant Policy / Client Profile / Effective Policy)
// =============================================================================
// Routes:
// - GET/PUT /api/admin/tenant-policy
// - GET /api/admin/tenant-policy/presets
// - POST /api/admin/tenant-policy/apply-preset
// - GET /api/admin/tenant-policy/validate
// - GET/PUT /api/admin/clients/:clientId/profile
// - GET /api/admin/client-profile-presets
// - POST /api/admin/clients/:clientId/apply-preset
// - GET /api/admin/clients/:clientId/profile/validate
// - GET /api/admin/effective-policy?client_id=xxx
// - GET /api/admin/effective-policy/options?client_id=xxx
app.route('/api/admin', policyRouter);

// =============================================================================
// Admin Management API (Admin/EndUser Separation - DB_ADMIN)
// =============================================================================
// Routes:
// - GET /api/admin/admins - Admin user list (POST requires the invitation API)
// - GET/PATCH/DELETE /api/admin/admins/:id - Admin user CRUD
// - POST /api/admin/admins/:id/suspend|activate|unlock
// - POST/DELETE /api/admin/admins/:id/roles - Role assignment
// - GET/POST /api/admin/admin-roles - Admin role list/create
// - GET/PATCH/DELETE /api/admin/admin-roles/:id - Admin role CRUD
// - GET/POST /api/admin/ip-allowlist - IP restriction list/create
// - GET/PATCH/DELETE /api/admin/ip-allowlist/:id - IP entry CRUD
// - GET /api/admin/admin-audit-log - Admin audit log viewing
// The platform's method and session profiles (every tenant may use them).
app.route(
  '/api/admin/platform/authentication-method-profiles',
  createPlatformProfilesRouter('method')
);
app.route('/api/admin/platform/session-profiles', createPlatformProfilesRouter('session'));
app.route('/api/admin/platform/launchers', createPlatformLaunchersRouter());
app.route('/api/admin', adminManagementRouter);
app.use('/api/approval-artifacts/*', publicBodyLimitMiddleware());
app.use('/api/approval-artifacts/*', async (c: Context<{ Bindings: Env }>, next: Next) => {
  const tier =
    c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS'
      ? 'moderate'
      : 'strict';
  const profile = await getRateLimitProfileAsync(c.env, tier);
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/approval-artifacts/*'],
    endpointClass: 'mgmt_approval_artifacts',
  })(c, next);
});
app.use('/api/approval-receipts/*', async (c: Context<{ Bindings: Env }>, next: Next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/approval-receipts/*'],
    endpointClass: 'mgmt_approval_receipts',
  })(c, next);
});
app.use('/auth/step-up/*', publicBodyLimitMiddleware());
app.use('/auth/step-up/*', async (c: Context<{ Bindings: Env }>, next: Next) => {
  const tier =
    c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS'
      ? 'moderate'
      : 'strict';
  const profile = await getRateLimitProfileAsync(c.env, tier);
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/auth/step-up/*'],
    endpointClass: 'mgmt_step_up',
  })(c, next);
});
app.route('/api/approval-artifacts', approvalArtifactsRouter);
app.route('/api/approval-receipts', approvalReceiptsRouter);
app.route('/api/replication-backups', replicationBackupMachineRouter);
app.route('/api/admin/replication-environments', environmentReplicationGrantsRouter);
app.route('/api/replication-environments', environmentReplicationMachineRouter);
app.route('/auth/step-up', stepUpRouter);

// =============================================================================
// Diagnostic Logging API (Debugging, Troubleshooting, OIDF Conformance)
// =============================================================================
// Admin routes:
// - POST /api/admin/diagnostic-logging/test-connection - Test R2 connectivity
// - GET /api/admin/diagnostic-logging/export - Export diagnostic logs
app.route('/api/admin/diagnostic-logging', diagnosticLoggingRouter);

// Public API routes:
// - POST /api/v1/diagnostic-logs/ingest - Ingest logs from SDK (public API with client auth)
// Anonymous: a public client_id is enough, and each request writes up to 100 KB to R2. Per IP and
// tenant, on its own counter.
app.use('/api/v1/diagnostic-logs/ingest', async (c: Context<{ Bindings: Env }>, next: Next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/v1/diagnostic-logs/ingest'],
    endpointClass: 'diagnostic_log_ingest',
  })(c, next);
});
app.route('/api/v1/diagnostic-logs/ingest', diagnosticLogIngestRouter);

// Certification profiles (OpenID certification test plans): predefined protocol settings
app.get('/api/admin/certification-profiles', listCertificationProfilesHandler);
app.post('/api/admin/certification-profiles/:id/apply', applyCertificationProfileHandler);

// =============================================================================
// Legacy Settings Endpoints (DEPRECATED - Use settings-v2)
// =============================================================================
// These endpoints will be deprecated. Use the unified settings-v2 API instead:
// - Infrastructure settings → GET/PATCH /api/admin/platform/settings/infrastructure
// - OAuth settings → GET/PATCH /api/admin/tenants/:tenantId/settings/oauth
// - Security settings → GET/PATCH /api/admin/tenants/:tenantId/settings/security
// - Token settings → GET/PATCH /api/admin/tenants/:tenantId/settings/tokens
// - Session settings → GET/PATCH /api/admin/tenants/:tenantId/settings/session
// =============================================================================

// [DEPRECATED] Admin Code Shards Configuration
// → Migrate to: /api/admin/platform/settings/infrastructure
app.get('/api/admin/settings/code-shards', requireSystemAdmin(), getCodeShards);
app.put('/api/admin/settings/code-shards', requireSystemAdmin(), updateCodeShards);

// [DEPRECATED] Admin Token Revocation Shards Configuration
// → Migrate to: /api/admin/platform/settings/infrastructure
// NOTE: Has reset operation - complex functionality, keep until migration complete
app.get('/api/admin/settings/revocation-shards', requireSystemAdmin(), getRevocationShards);
app.put('/api/admin/settings/revocation-shards', requireSystemAdmin(), updateRevocationShards);
app.delete('/api/admin/settings/revocation-shards', requireSystemAdmin(), resetRevocationShards);

// [DEPRECATED] Admin Region Sharding
// → Migrate to: /api/admin/platform/settings/infrastructure
// NOTE: Has migrate/validate operations - keep until settings-v2 supports operations
app.get('/api/admin/settings/region-shards', requireSystemAdmin(), getRegionShards);
app.put('/api/admin/settings/region-shards', requireSystemAdmin(), updateRegionShards);
app.delete('/api/admin/settings/region-shards', requireSystemAdmin(), deleteRegionShards);
app.post('/api/admin/settings/region-shards/migrate', requireSystemAdmin(), migrateRegionShards);
app.get(
  '/api/admin/settings/region-shards/validate',
  requireSystemAdmin(),
  validateRegionShardsConfig
);

// Admin Session Shards Configuration
// Session Store DO sharding (default: 4 shards)
app.get('/api/admin/settings/session-shards', requireSystemAdmin(), getSessionShards);
app.put('/api/admin/settings/session-shards', requireSystemAdmin(), updateSessionShards);

// Admin Challenge Shards Configuration
// Challenge Store DO sharding (default: 4 shards)
app.get('/api/admin/settings/challenge-shards', requireSystemAdmin(), getChallengeShards);
app.put('/api/admin/settings/challenge-shards', requireSystemAdmin(), updateChallengeShards);

// [DEPRECATED] Admin PII Partition
// → Migrate to: /api/admin/platform/settings/infrastructure
// NOTE: Has test/stats operations - keep until settings-v2 supports operations
app.get('/api/admin/settings/pii-partitions', requireSystemAdmin(), getPartitionSettings);
app.put('/api/admin/settings/pii-partitions', requireSystemAdmin(), updatePartitionSettings);
app.post('/api/admin/settings/pii-partitions/test', requireSystemAdmin(), testPartitionRouting);
app.get('/api/admin/settings/pii-partitions/stats', requireSystemAdmin(), getPartitionStats);
app.get(
  '/api/admin/platform/settings/pii-partitions/stats',
  requireSystemAdmin(),
  getPlatformPartitionStats
);
app.delete('/api/admin/settings/pii-partitions', requireSystemAdmin(), deletePartitionSettings);

// Admin Tombstone Management endpoints (GDPR Art.17 deletion tracking)
app.get('/api/admin/tombstones', listTombstones);
app.get('/api/admin/tombstones/stats', getTombstoneStats); // Must be before :id
app.post('/api/admin/tombstones/cleanup', cleanupTombstones);
app.post('/api/admin/tombstones/email-check', checkTombstoneEmail);
app.get('/api/admin/tombstones/:id', getTombstone);
app.delete('/api/admin/tombstones/:id', deleteTombstone);
app.get('/api/admin/platform/tombstones', requireSystemAdmin(), listPlatformTombstones);
app.get('/api/admin/platform/tombstones/stats', requireSystemAdmin(), getPlatformTombstoneStats);
app.post('/api/admin/platform/tombstones/cleanup', requireSystemAdmin(), cleanupPlatformTombstones);
app.get('/api/admin/platform/tombstones/:id', requireSystemAdmin(), getPlatformTombstone);
app.delete('/api/admin/platform/tombstones/:id', requireSystemAdmin(), deletePlatformTombstone);

// Browser guest account administration.
app.get('/api/admin/guest-users', listGuestUsers);
app.get('/api/admin/guest-users/:id', getGuestUser);
app.get('/api/admin/guest-users/:id/upgrades', getGuestUserUpgrades);
app.delete('/api/admin/guest-users/:id', deleteGuestUser);
app.post('/api/admin/guest-users/cleanup', cleanupExpiredGuestUsers);

// [DEPRECATED] Admin PII Encryption Configuration
// → Migrate to: /api/admin/platform/settings/encryption
app.get('/api/admin/settings/encryption/status', requireSystemAdmin(), getEncryptionStatus);

// Rate limit profile override (an operation: a loadTest override always expires). The profiles'
// limits are Settings API values: /api/admin/platform/settings/rate-limit.
app.get('/api/admin/rate-limits/profile-override', requireSystemAdmin(), getProfileOverride);
app.put('/api/admin/rate-limits/profile-override', requireSystemAdmin(), setProfileOverride);
app.delete('/api/admin/rate-limits/profile-override', requireSystemAdmin(), clearProfileOverride);

// Admin Cache Mode Configuration (P0 KV Cache Optimization)
// Platform-level cache mode (maintenance/fixed)
app.get('/api/admin/settings/cache-mode', requireSystemAdmin(), getPlatformCacheModeHandler);
app.post('/api/admin/settings/cache-mode', requireSystemAdmin(), setPlatformCacheModeHandler);
app.get('/api/admin/settings/cache-mode/info', requireSystemAdmin(), getCacheModeInfoHandler);
// Client-specific cache mode overrides. The mode is kept per tenant and client, and the handlers
// check the client belongs to the request's tenant, so a tenant administrator sets its own.
app.get('/api/admin/clients/:clientId/cache-mode', getClientCacheModeHandler);
app.post('/api/admin/clients/:clientId/cache-mode', setClientCacheModeHandler);

// [DEPRECATED] Admin IP Security Configuration
// → Migrate to: /api/admin/tenants/:tenantId/settings/security
// Security: Requires ar_super_admin role
app.get('/api/admin/settings/ip-security', requireSystemAdmin(), getIpSecurityConfig);
app.put('/api/admin/settings/ip-security', requireSystemAdmin(), updateIpSecurityConfig);
app.delete('/api/admin/settings/ip-security', requireSystemAdmin(), clearIpSecurityConfig);

// [DEPRECATED] Admin Refresh Token Sharding Configuration
// → Migrate to: /api/admin/platform/settings/infrastructure
// NOTE: Has stats/cleanup operations
app.get(
  '/api/admin/settings/refresh-token-sharding',
  requireSystemAdmin(),
  getRefreshTokenShardingConfig
);
app.put(
  '/api/admin/settings/refresh-token-sharding',
  requireSystemAdmin(),
  updateRefreshTokenShardingConfig
);
app.get(
  '/api/admin/settings/refresh-token-sharding/stats',
  requireSystemAdmin(),
  getRefreshTokenShardingStats
);
app.delete(
  '/api/admin/settings/refresh-token-sharding/cleanup',
  requireSystemAdmin(),
  cleanupRefreshTokenGeneration
);

// User Refresh Token Revocation (all tokens for a user)
app.delete('/api/admin/users/:userId/refresh-tokens', revokeAllUserRefreshTokens);

// Admin Signing Keys Management endpoints
app.get('/api/admin/signing-keys/status', adminSigningKeysStatusHandler);
app.post('/api/admin/signing-keys/rotate', adminSigningKeysRotateHandler);
app.post('/api/admin/signing-keys/emergency-rotate', adminSigningKeysEmergencyRotateHandler);
app.post('/api/admin/signing-keys/vc/:kid/revoke', adminVcIssuerKeyRevokeHandler);

// Admin SCIM Token Management endpoints
app.get('/api/admin/scim-tokens', adminScimTokensListHandler);
app.post('/api/admin/scim-tokens', adminScimTokenCreateHandler);
app.delete('/api/admin/scim-tokens/:tokenHash', adminScimTokenRevokeHandler);
app.get('/api/admin/scim-settings', adminScimSettingsGetHandler);
app.put('/api/admin/scim-settings', adminScimSettingsUpdateHandler);

// Admin Initial Access Token (IAT) Management endpoints
// RFC 7591 Dynamic Client Registration requires Initial Access Token
// Tokens are stored with SHA-256 hash as key (iat:${hash}) - same pattern as SCIM tokens
// Initial Access Tokens are kept in one KV namespace without a tenant, and any registration
// endpoint accepts one, so they are managed by the platform.
app.get('/api/admin/iat-tokens', requireSystemAdmin(), adminIATListHandler);
app.post('/api/admin/iat-tokens', requireSystemAdmin(), adminIATCreateHandler);
app.delete('/api/admin/iat-tokens/:tokenHash', requireSystemAdmin(), adminIATRevokeHandler);

// Admin External IdP Provider Management endpoints (proxy to ar-bridge)
// Enables Admin UI to manage external identity providers (Google, GitHub, etc.)
// Incoming connection graphs have their own DTO and never enter the release facade.
app.get('/api/admin/identity-mapping/inbound/op/:id', getConnectionInboundMapping);
app.put(
  '/api/admin/identity-mapping/inbound/op/:id',
  inboundMappingIdempotency,
  putConnectionInboundMapping
);
app.post('/api/admin/identity-mapping/inbound/op/:id/preview', previewConnectionInboundMapping);
app.get('/api/admin/identity-mapping/inbound/idp/:id', getConnectionInboundMapping);
app.put(
  '/api/admin/identity-mapping/inbound/idp/:id',
  inboundMappingIdempotency,
  putConnectionInboundMapping
);
app.post('/api/admin/identity-mapping/inbound/idp/:id/preview', previewConnectionInboundMapping);

app.get('/api/admin/external-providers', adminExternalProvidersListHandler);
app.post('/api/admin/external-providers', adminExternalProvidersCreateHandler);

// Rate limiting for OIDC discovery proxy (strict profile)
// This endpoint fetches external URLs, so strict rate limiting prevents abuse as DDoS amplifier
app.use('/api/admin/external-providers/discover-oidc', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/external-providers/discover-oidc'],
  })(c, next);
});

// OIDC Discovery proxy (must be before :id route to avoid conflict)
app.post('/api/admin/external-providers/discover-oidc', adminExternalProvidersDiscoverOidcHandler);
app.post('/api/admin/external-providers/:id/register', adminExternalProvidersRegisterHandler);
app.get('/api/admin/external-providers/:id', adminExternalProvidersGetHandler);
app.put('/api/admin/external-providers/:id', adminExternalProvidersUpdateHandler);
app.delete('/api/admin/external-providers/:id', adminExternalProvidersDeleteHandler);

// Admin External IdP token refresh endpoints (proxy to ar-bridge)
// The config is one shared document for every tenant, so it is the platform's to read and change.
app.get(
  '/api/admin/external-token-refresh/config',
  requireSystemAdmin(),
  adminExternalTokenRefreshConfigGetHandler
);
app.put(
  '/api/admin/external-token-refresh/config',
  requireSystemAdmin(),
  adminExternalTokenRefreshConfigUpdateHandler
);
app.get('/api/admin/external-token-refresh/runs', adminExternalTokenRefreshRunsListHandler);
app.post('/api/admin/external-token-refresh/run', adminExternalTokenRefreshRunHandler);

// Admin RBAC endpoints - Phase 1
registerAdminRbacPermissionMiddleware(app);

// Role management (read-only for system roles, custom roles can be created/edited/deleted)
app.use('/api/admin/service-groups', async (c, next) =>
  requireAdminPermissions([
    c.req.method === 'GET' ? ADMIN_PERMISSIONS.USERS_READ : ADMIN_PERMISSIONS.USERS_WRITE,
  ])(c, next)
);
app.use('/api/admin/service-groups/*', async (c, next) =>
  requireAdminPermissions([
    c.req.method === 'GET' ? ADMIN_PERMISSIONS.USERS_READ : ADMIN_PERMISSIONS.USERS_WRITE,
  ])(c, next)
);
app.get('/api/admin/service-groups', serviceGroupsRead);
app.post('/api/admin/service-groups', serviceGroupWrite);
app.post('/api/admin/service-groups/validate', serviceGroupValidate);
app.post('/api/admin/service-groups/reconcile', serviceGroupRestart);
app.get('/api/admin/service-groups/subjects/:userId', serviceGroupSubject);
app.post('/api/admin/service-groups/subjects/:userId/reconcile', serviceGroupSubject);
app.post('/api/admin/service-groups/subjects/:userId/recover', serviceGroupRecover);
app.put('/api/admin/service-groups/:id', serviceGroupWrite);
app.delete('/api/admin/service-groups/:id', serviceGroupWrite);
app.get('/api/admin/service-groups/:id/members', serviceGroupMembers);

app.get('/api/admin/roles', adminRolesListHandler);
app.get('/api/admin/roles/:id', adminRoleGetHandler);
app.get('/api/admin/roles/:id/assignments', adminRoleAssignmentsListHandler);
app.get('/api/admin/roles/:id/group-assignments', adminRoleGroupAssignmentsListHandler);
app.post('/api/admin/roles', adminRoleCreateHandler);
app.patch('/api/admin/roles/:id', adminRoleUpdateHandler);
app.delete('/api/admin/roles/:id', adminRoleDeleteHandler);

// End-user groups: definitions, members and the roles granted to a group
const groupsRead = requireAdminPermissions([ADMIN_PERMISSIONS.GROUPS_READ]);
const groupsWrite = requireAdminPermissions([ADMIN_PERMISSIONS.GROUPS_WRITE]);
app.get('/api/admin/groups', groupsRead, adminGroupsListHandler);
app.post('/api/admin/groups', groupsWrite, adminGroupCreateHandler);
app.get('/api/admin/groups/:id', groupsRead, adminGroupGetHandler);
app.put('/api/admin/groups/:id', groupsWrite, adminGroupUpdateHandler);
app.delete('/api/admin/groups/:id', groupsWrite, adminGroupDeleteHandler);
app.get('/api/admin/groups/:id/members', groupsRead, adminGroupMembersListHandler);
app.post('/api/admin/groups/:id/members', groupsWrite, adminGroupMemberAddHandler);
app.delete('/api/admin/groups/:id/members/:subjectId', groupsWrite, adminGroupMemberRemoveHandler);
app.get('/api/admin/groups/:id/roles', groupsRead, adminGroupRolesListHandler);
app.post('/api/admin/groups/:id/roles', groupsWrite, adminGroupRoleAssignHandler);
app.delete('/api/admin/groups/:id/roles/:roleId', groupsWrite, adminGroupRoleRemoveHandler);
app.get('/api/admin/users/:id/groups', groupsRead, adminUserGroupsListHandler);

// User role assignment management
app.get('/api/admin/users/:id/roles', adminUserRolesListHandler);
app.post('/api/admin/users/:id/roles', adminUserRoleAssignHandler);
app.delete('/api/admin/users/:id/roles/:assignmentId', adminUserRoleRemoveHandler);

// User relationship management
app.get('/api/admin/users/:id/relationships', adminUserRelationshipsListHandler);
app.post('/api/admin/users/:id/relationships', adminUserRelationshipCreateHandler);
app.delete(
  '/api/admin/users/:id/relationships/:relationshipId',
  adminUserRelationshipDeleteHandler
);

// User effective permissions (aggregated from all sources)
app.get('/api/admin/users/:id/effective-permissions', adminUserEffectivePermissionsHandler);

// =============================================================================
// ReBAC Management (Relationship-Based Access Control)
// =============================================================================
// Manages relation definitions (Zanzibar-style DSL) and relationship tuples.
// RBAC: Reads need the permission the access table declares; changes need ar_tenant_admin or
// higher (the handlers keep every read and write inside the caller's tenant).
app.use('/api/admin/rebac', requireTenantAdminForChanges());
app.use('/api/admin/rebac/*', requireTenantAdminForChanges());

// The resource registry of self-contract Check API requests: resource types (an action's
// relation) are kept here; registered resources are read only (application servers write them
// through /api/check/resources). Reads need the declared read permission; changes also need
// ar_tenant_admin or higher.
app.use('/api/admin/check-resource-types', requireTenantAdminForChanges());
app.use('/api/admin/check-resource-types/*', requireTenantAdminForChanges());
app.get('/api/admin/check-resource-types', adminCheckResourceTypesListHandler);
app.get('/api/admin/check-resource-types/:type', adminCheckResourceTypeGetHandler);
app.put('/api/admin/check-resource-types/:type', adminCheckResourceTypePutHandler);
app.delete('/api/admin/check-resource-types/:type', adminCheckResourceTypeDeleteHandler);
app.get('/api/admin/check-resources', adminCheckResourcesListHandler);

// Relation definitions management
app.get('/api/admin/rebac/relation-definitions', adminRelationDefinitionsListHandler);
app.get('/api/admin/rebac/relation-definitions/:id', adminRelationDefinitionGetHandler);
app.post('/api/admin/rebac/relation-definitions', adminRelationDefinitionCreateHandler);
app.put('/api/admin/rebac/relation-definitions/:id', adminRelationDefinitionUpdateHandler);
app.delete('/api/admin/rebac/relation-definitions/:id', adminRelationDefinitionDeleteHandler);

// Relationship tuples management
app.get('/api/admin/rebac/tuples', adminRelationshipTuplesListHandler);
app.post('/api/admin/rebac/tuples', adminRelationshipTupleCreateHandler);
app.delete('/api/admin/rebac/tuples/:id', adminRelationshipTupleDeleteHandler);

// Permission check simulation
app.post('/api/admin/rebac/check', adminRelationshipCheckHandler);

// Object types summary
app.get('/api/admin/rebac/object-types', adminObjectTypesListHandler);

// =============================================================================
// ABAC (Attribute-Based Access Control)
// =============================================================================
// Manages user attributes for ABAC policy evaluation.
// Attributes can come from VCs, SAML, or manual assignment.
app.use('/api/admin/attributes', requireTenantAdminForChanges());
app.use('/api/admin/attributes/*', requireTenantAdminForChanges());

// Attribute management
app.get('/api/admin/attributes', adminAttributesListHandler);
app.get('/api/admin/attributes/stats', adminAttributeStatsHandler);
app.get('/api/admin/attributes/names', adminAttributeNamesHandler);
app.get('/api/admin/attributes/verifications', adminVerificationsListHandler);
app.get('/api/admin/attributes/users/:userId', adminUserAttributesHandler);
app.post('/api/admin/attributes', adminAttributeCreateHandler);
app.put('/api/admin/attributes/:id', adminAttributeUpdateHandler);
app.delete('/api/admin/attributes/:id', adminAttributeDeleteHandler);
app.delete('/api/admin/attributes/expired', adminDeleteExpiredAttributesHandler);

// =============================================================================
// Custom Claim Schemas Management
// =============================================================================
// Defines and manages custom claim field schemas.
// Controls field types, validation rules, PII classification,
// and OIDC token/endpoint inclusion settings.
// Reads need the read permission the access table declares; changes need ar_tenant_admin or higher.

app.use('/api/admin/custom-claims', requireTenantAdminForChanges());
app.use('/api/admin/custom-claims/*', requireTenantAdminForChanges());

app.get('/api/admin/custom-claims', adminCustomClaimsListHandler);
app.post('/api/admin/custom-claims', adminCustomClaimCreateHandler);
app.get('/api/admin/custom-claims/presets', adminCustomClaimPresetsListHandler);
app.post('/api/admin/custom-claims/presets/apply', adminCustomClaimPresetApplyHandler);
app.get('/api/admin/custom-claims/reserved-names', adminCustomClaimsReservedNamesHandler);
app.get('/api/admin/custom-claims/stats', adminCustomClaimsStatsHandler);
app.post(
  '/api/admin/custom-claims/required-violations/detect',
  adminCustomClaimRequiredViolationsDetectHandler
);
app.get('/api/admin/custom-claims/:id', adminCustomClaimGetHandler);
app.put('/api/admin/custom-claims/:id', adminCustomClaimUpdateHandler);
app.delete('/api/admin/custom-claims/:id', adminCustomClaimDeleteHandler);
app.patch('/api/admin/custom-claims/:id/rename', adminCustomClaimRenameHandler);
app.post('/api/admin/custom-claims/:id/retry', adminCustomClaimRetryHandler);
app.get('/api/admin/custom-claims/:schemaId/history', adminCustomClaimHistoryListHandler);
app.get(
  '/api/admin/custom-claims/:schemaId/history/:version',
  adminCustomClaimHistoryVersionHandler
);

// =============================================================================
// Policy Rules Management (Visual Policy Builder)
// =============================================================================
// Manages custom policy rules for fine-grained access control.
// Supports RBAC, ABAC, time-based, geo, and rate conditions.
// RBAC: Protected by registerAdminRbacPermissionMiddleware().

// Policy rules CRUD
app.get('/api/admin/policies', adminPoliciesListHandler);
app.post('/api/admin/policies', adminPolicyCreateHandler);
app.get('/api/admin/policies/condition-types', adminConditionTypesHandler);
app.get('/api/admin/policies/simulations', adminPolicySimulationsHandler);
app.post('/api/admin/policies/simulate', adminPolicySimulateHandler);

// "May this user do this?" for administrators: the unified check (server contract, debug),
// evaluated in-process (admin-access-check.ts). Access: admin:roles:read or admin:groups:read.
app.post('/api/admin/access-check', adminAccessCheckHandler);
app.get('/api/admin/policies/:id', adminPolicyGetHandler);
app.put('/api/admin/policies/:id', adminPolicyUpdateHandler);
app.delete('/api/admin/policies/:id', adminPolicyDeleteHandler);

// =============================================================================
// Flow Management (Flow Engine Admin UI)
// =============================================================================
// Manages authentication/authorization flows per tenant/client.
// Flows define the steps and capabilities required for different auth scenarios.
// Reads need the read permission the access table declares; changes need ar_tenant_admin or higher.

app.use('/api/admin/flows', requireTenantAdminForChanges());
app.use('/api/admin/flows/*', requireTenantAdminForChanges());
app.use('/api/admin/flow-assignments', requireTenantAdminForChanges());

// Flow CRUD endpoints
app.get('/api/admin/flows', adminFlowsListHandler);
app.post('/api/admin/flows', adminFlowCreateHandler);
app.get('/api/admin/flows/node-types', adminFlowNodeTypesHandler);
app.post('/api/admin/flows/import', adminFlowImportHandler);
app.get('/api/admin/flows/:id', adminFlowGetHandler);
app.put('/api/admin/flows/:id', adminFlowUpdateHandler);
app.patch('/api/admin/flows/:id', adminFlowUpdateHandler);
app.delete('/api/admin/flows/:id', adminFlowDeleteHandler);
app.post('/api/admin/flows/:id/copy', adminFlowCopyHandler);
app.post('/api/admin/flows/:id/validate', adminFlowValidateHandler);
app.post('/api/admin/flows/:id/compile', adminFlowCompileHandler);
app.post('/api/admin/flows/:id/publish', adminFlowPublishHandler);
app.patch('/api/admin/flows/:id/protection', adminFlowProtectionHandler);
app.get('/api/admin/flows/:id/versions', adminFlowVersionsHandler);
app.get('/api/admin/flows/:id/export', adminFlowExportHandler);
app.get('/api/admin/flow-assignments', adminFlowAssignmentsListHandler);
app.put('/api/admin/flow-assignments', adminFlowAssignmentUpsertHandler);
app.delete('/api/admin/flow-assignments', adminFlowAssignmentDeleteHandler);

// Credential Profile control plane. Offer creation is idempotent because it
// materializes a one-time bearer capability and must not be duplicated on retry.
app.get('/api/admin/credential-profiles', adminCredentialProfilesListHandler);
app.post('/api/admin/credential-profiles', adminCredentialProfileCreateHandler);
app.get('/api/admin/credential-profiles/:id', adminCredentialProfileGetHandler);
app.patch('/api/admin/credential-profiles/:id', adminCredentialProfileUpdateHandler);
app.post('/api/admin/credential-profiles/:id/versions', adminCredentialProfileVersionCreateHandler);
app.post(
  '/api/admin/credential-profiles/:id/versions/:versionId/publish',
  adminCredentialProfilePublishHandler
);
app.post(
  '/api/admin/credential-profiles/:id/offers',
  adminCredentialOfferIssuanceGate,
  requiredIdempotencyMiddleware({ ttlSeconds: 900 }),
  adminCredentialOfferCreateHandler
);

// Application launcher management.
app.get(
  '/api/admin/launchers/options',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminLauncherOptionsHandler
);
app.get(
  '/api/admin/launchers',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminLaunchersListHandler
);
app.post(
  '/api/admin/launchers',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminLauncherCreateHandler
);
app.put(
  '/api/admin/launchers/order',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminLauncherOrderHandler
);
app.get(
  '/api/admin/launchers/:id',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminLauncherGetHandler
);
app.put(
  '/api/admin/launchers/:id',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminLauncherUpdateHandler
);
app.delete(
  '/api/admin/launchers/:id',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminLauncherDeleteHandler
);
app.delete(
  '/api/admin/launchers/:id/customization',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminLauncherCustomizationDeleteHandler
);

app.get(
  '/api/admin/screens',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminScreensListHandler
);
app.post(
  '/api/admin/screens',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminScreenCreateHandler
);
app.get(
  '/api/admin/screens/:id',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminScreenGetHandler
);
// What people answered is their personal data: read with the permission to read users.
app.get(
  '/api/admin/screens/:id/responses',
  requireAdminPermissions([ADMIN_PERMISSIONS.USERS_READ]),
  adminScreenResponsesHandler
);
app.put(
  '/api/admin/screens/:id',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminScreenUpdateHandler
);
app.delete(
  '/api/admin/screens/:id',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminScreenDeleteHandler
);

// =============================================================================
// Access Trace (Permission Check Audit Logs)
// =============================================================================
// Real-time access decision logs for debugging and monitoring.
// Shows which rules allowed/denied access and why.
// Reads need the read permission the access table declares; changes need ar_tenant_admin or higher.

app.use('/api/admin/access-trace', requireTenantAdminForChanges());
app.use('/api/admin/access-trace/*', requireTenantAdminForChanges());

// Access trace endpoints
app.get('/api/admin/access-trace', adminAccessTraceListHandler);
app.get('/api/admin/access-trace/stats', adminAccessTraceStatsHandler);
app.get('/api/admin/access-trace/timeline', adminAccessTraceTimelineHandler);
app.get('/api/admin/access-trace/:id', adminAccessTraceGetHandler);

// =============================================================================
// Access Control Hub (Aggregated Statistics)
// =============================================================================
// Provides aggregated statistics for RBAC, ABAC, ReBAC, and Policies.
// Used by the Access Control Hub dashboard.

// Rate limiting for Access Control stats
app.use('/api/admin/access-control/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/access-control'],
  })(c, next);
});

// RBAC: Reads need the permission the access table declares (the stats are read-only)
app.use('/api/admin/access-control/*', requireTenantAdminForChanges());

// Access Control Hub endpoints
app.get('/api/admin/access-control/stats', adminAccessControlStatsHandler);

// =============================================================================
// Policy ↔ Identity Integration (Phase 8.1)
// =============================================================================

// Role Assignment Rules endpoints
app.post('/api/admin/role-assignment-rules', createRoleAssignmentRule);
app.get('/api/admin/role-assignment-rules', listRoleAssignmentRules);
app.post('/api/admin/role-assignment-rules/evaluate', evaluateRoleAssignmentRules);
app.get('/api/admin/role-assignment-rules/:id', getRoleAssignmentRule);
app.put('/api/admin/role-assignment-rules/:id', updateRoleAssignmentRule);
app.delete('/api/admin/role-assignment-rules/:id', deleteRoleAssignmentRule);
app.post('/api/admin/role-assignment-rules/:id/test', testRoleAssignmentRule);

// [DEPRECATED] Domain Hash Key Rotation
// → Migrate to: /api/admin/platform/settings/encryption
// NOTE: Has rotate/complete lifecycle operations - keep for key management
app.get('/api/admin/settings/domain-hash-keys', requireSystemAdmin(), getDomainHashKeysConfig);
app.post('/api/admin/settings/domain-hash-keys/rotate', requireSystemAdmin(), rotateDomainHashKey);
app.put(
  '/api/admin/settings/domain-hash-keys/complete',
  requireSystemAdmin(),
  completeDomainHashKeyRotation
);
app.get(
  '/api/admin/settings/domain-hash-keys/status',
  requireSystemAdmin(),
  getDomainHashKeyStatus
);
app.delete(
  '/api/admin/settings/domain-hash-keys/:version',
  requireSystemAdmin(),
  deleteDomainHashKeyVersion
);

// =============================================================================
// Token Embedding Model (Phase 8.2)
// =============================================================================

// Token Claim Rules endpoints
app.post('/api/admin/token-claim-rules', createTokenClaimRule);
app.get('/api/admin/token-claim-rules', listTokenClaimRules);
app.post('/api/admin/token-claim-rules/evaluate', evaluateTokenClaimRules);
app.get('/api/admin/token-claim-rules/:id', getTokenClaimRule);
app.put('/api/admin/token-claim-rules/:id', updateTokenClaimRule);
app.delete('/api/admin/token-claim-rules/:id', deleteTokenClaimRule);
app.post('/api/admin/token-claim-rules/:id/test', testTokenClaimRuleHandler);

// Resource Permissions endpoints (ID-level permissions)
app.post('/api/admin/resource-permissions', createResourcePermission);
app.get('/api/admin/resource-permissions', listResourcePermissions);
app.post('/api/admin/resource-permissions/check', checkResourcePermission);
app.get('/api/admin/resource-permissions/subject/:id', getPermissionsBySubject);
app.get('/api/admin/resource-permissions/resource/:type/:id', getPermissionsByResource);
app.delete('/api/admin/resource-permissions/:id', deleteResourcePermission);

// Logout notification failures (Phase A-6). The logout settings are the Settings API
// `session.*` keys: /api/admin/tenants/:tenantId/settings/session.
// The failure records are keyed by client ID alone, across every tenant: the platform's to read.
app.get('/api/admin/logout-failures', requireSystemAdmin(), listLogoutFailures);
app.get('/api/admin/logout-failures/:clientId', requireSystemAdmin(), getLogoutFailure);
app.delete('/api/admin/logout-failures/:clientId', requireSystemAdmin(), clearLogoutFailure);
app.delete('/api/admin/logout-failures', requireSystemAdmin(), clearAllLogoutFailures);

// Check API Key Management endpoints (Phase 8.3)
app.post('/api/admin/check-api-keys', createCheckApiKey);
app.get('/api/admin/check-api-keys', listCheckApiKeys);
app.get('/api/admin/check-api-keys/:id', getCheckApiKey);
app.delete('/api/admin/check-api-keys/:id', deleteCheckApiKey);
app.post('/api/admin/check-api-keys/:id/rotate', rotateCheckApiKey);

// =============================================================================
// VC Credential Status Management (Phase 9)
// =============================================================================

// Credential status management endpoints
app.post('/api/admin/vc/credentials/:id/revoke', revokeCredentialHandler);
app.post('/api/admin/vc/credentials/:id/suspend', suspendCredentialHandler);
app.post('/api/admin/vc/credentials/:id/activate', activateCredentialHandler);

// Status list management endpoints
app.get('/api/admin/vc/status-lists', listStatusListsHandler);
app.get('/api/admin/vc/status-lists/stats', getStatusListStatsHandler); // Must be before :id
app.get('/api/admin/vc/status-lists/:id', getStatusListHandler);

// =============================================================================
// Plugin Management (Phase 9 - Plugin Architecture)
// =============================================================================

// Platform/global plugin management. System admins may manage global defaults or
// target a tenant explicitly with tenant_id/X-Tenant-Id.
app.use('/api/admin/platform/plugins/*', requireSystemAdmin(), platformPluginScopeMiddleware);
app.use('/api/admin/platform/plugins', requireSystemAdmin(), platformPluginScopeMiddleware);
app.get('/api/admin/platform/plugins', listPluginsHandler);
app.get(
  '/api/admin/platform/plugins/provider-projection/status',
  getProviderReprojectionStatusHandler
);
app.get('/api/admin/platform/plugins/:id', getPluginHandler);
app.get('/api/admin/platform/plugins/:id/config', getPluginConfigHandler);
app.put('/api/admin/platform/plugins/:id/config', updatePluginConfigHandler);
app.post('/api/admin/platform/plugins/:id/test-email', sendPluginTestEmailHandler);
app.post('/api/admin/platform/plugins/:id/rollout', rolloutDynamicPluginBatchHandler);
app.put('/api/admin/platform/plugins/:id/enable', enablePluginHandler);
app.put('/api/admin/platform/plugins/:id/disable', disablePluginHandler);
app.get('/api/admin/platform/plugins/:id/health', getPluginHealthHandler);
app.get('/api/admin/platform/plugins/:id/schema', getPluginSchemaHandler);

// Plugin listing and details
app.get('/api/admin/plugins', listPluginsHandler);
app.get('/api/admin/plugins/:id', getPluginHandler);

// Plugin configuration
app.get('/api/admin/plugins/:id/config', getPluginConfigHandler);
app.put('/api/admin/plugins/:id/config', updatePluginConfigHandler);
app.delete('/api/admin/plugins/:id/config', resetPluginConfigHandler);
app.post('/api/admin/plugins/:id/test-email', sendPluginTestEmailHandler);

// Plugin enable/disable
app.put('/api/admin/plugins/:id/enable', enablePluginHandler);
app.put('/api/admin/plugins/:id/disable', disablePluginHandler);
app.post('/api/admin/plugins/:id/uninstall', uninstallPluginHandler);

// Plugin health and schema
app.get('/api/admin/plugins/:id/health', getPluginHealthHandler);
app.get('/api/admin/plugins/:id/schema', getPluginSchemaHandler);

// =============================================================================
// Native SSO Settings (OIDC Native SSO 1.0)
// =============================================================================
// Settings for Native SSO feature (device_secret, ds_hash, Token Exchange)
// - GET: Retrieve current settings with value sources
// - PUT: Update settings (partial update supported)
// - DELETE: Reset to defaults
app.get('/api/admin/settings/native-sso', requireSystemAdmin(), getNativeSSOSettingsConfig);
app.put('/api/admin/settings/native-sso', requireSystemAdmin(), updateNativeSSOConfig);
app.delete('/api/admin/settings/native-sso', requireSystemAdmin(), clearNativeSSOConfig);

// Device Secret Management (Native SSO)
// - List user's device secrets (with pagination and summary)
// - Get, revoke individual device secrets
// - Bulk revoke all device secrets for a user
// - Cleanup expired device secrets
app.get('/api/admin/users/:userId/device-secrets', listUserDeviceSecrets);
app.delete('/api/admin/users/:userId/device-secrets', revokeAllUserDeviceSecrets);
app.post('/api/admin/device-secrets/cleanup', cleanupExpiredDeviceSecrets); // Must be before :id
app.get('/api/admin/device-secrets/:id', getDeviceSecret);
app.delete('/api/admin/device-secrets/:id', revokeDeviceSecret);

// =============================================================================
// Webhook Management (Unified Event System)
// =============================================================================
// CRUD operations for webhook configurations.
// Webhooks can be tenant-level (receive all events) or client-level (receive specific client events).
// RBAC: Requires ar_tenant_admin or higher role.
// Rate limit: lenient profile.

// Rate limiting for Webhook endpoints
app.use('/api/admin/webhooks', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'lenient');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/webhooks'],
    endpointClass: 'mgmt_admin_webhooks',
  })(c, next);
});
app.use('/api/admin/webhooks/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'lenient');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/webhooks/*'],
    endpointClass: 'mgmt_admin_webhooks',
  })(c, next);
});

app.post(
  '/api/admin/webhooks',
  requireAdminPermissions([ADMIN_PERMISSIONS.WEBHOOKS_WRITE]),
  createWebhook
);
app.get(
  '/api/admin/webhooks',
  requireAdminPermissions([ADMIN_PERMISSIONS.WEBHOOKS_READ]),
  listWebhooks
);
app.get(
  '/api/admin/webhooks/:id',
  requireAdminPermissions([ADMIN_PERMISSIONS.WEBHOOKS_READ]),
  getWebhook
);
app.put(
  '/api/admin/webhooks/:id',
  requireAdminPermissions([ADMIN_PERMISSIONS.WEBHOOKS_WRITE]),
  updateWebhook
);
app.delete(
  '/api/admin/webhooks/:id',
  requireAdminPermissions([ADMIN_PERMISSIONS.WEBHOOKS_DELETE]),
  deleteWebhook
);
app.post(
  '/api/admin/webhooks/:id/test',
  requireAdminPermissions([ADMIN_PERMISSIONS.WEBHOOKS_WRITE]),
  testWebhook
);
app.get(
  '/api/admin/webhooks/:id/deliveries',
  requireAdminPermissions([ADMIN_PERMISSIONS.WEBHOOKS_READ]),
  listWebhookDeliveries
);
app.get(
  '/api/admin/webhooks/:id/deliveries/:deliveryId',
  requireAdminPermissions([
    ADMIN_PERMISSIONS.WEBHOOKS_READ,
    ADMIN_PERMISSIONS.WEBHOOKS_PAYLOAD_READ,
  ]),
  getWebhookDelivery
);
app.post(
  '/api/admin/webhooks/:id/replay',
  requireAdminPermissions([
    ADMIN_PERMISSIONS.WEBHOOKS_WRITE,
    ADMIN_PERMISSIONS.WEBHOOKS_PAYLOAD_READ,
  ]),
  replayWebhookDelivery
);

// =============================================================================
// Field Mapping Preview API
// =============================================================================
// Dry-run only. Does not persist CSV rows or canonical identity values.
app.post(
  '/api/admin/identity-mapping/preview/csv',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminCsvDryRunPreviewHandler
);
app.post(
  '/api/admin/identity-mapping/preview/saml',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminSamlReleasePreviewHandler
);
app.post(
  '/api/admin/identity-mapping/preview/oidc',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminOidcReleasePreviewHandler
);
app.get(
  '/api/admin/identity-mapping/oidc-scopes',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminOidcScopesListHandler
);
app.post(
  '/api/admin/identity-mapping/oidc-scopes',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminOidcScopeCreateHandler
);
app.put(
  '/api/admin/identity-mapping/oidc-scopes/:id',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminOidcScopeUpdateHandler
);
app.delete(
  '/api/admin/identity-mapping/oidc-scopes/:id',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminOidcScopeDeleteHandler
);
app.get(
  '/api/admin/identifiers/stores',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentifierStoresListHandler
);
app.post(
  '/api/admin/identifiers/stores/:name/import',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentifierStoreImportHandler
);
app.get(
  '/api/admin/identifiers/sources',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentifierSourcesListHandler
);
app.post(
  '/api/admin/identifiers/sources/:name/import',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentifierSourceImportHandler
);
app.get(
  '/api/admin/identifiers/exceptions',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentifierExceptionsListHandler
);
app.post(
  '/api/admin/identifiers/exceptions/:name/import',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentifierExceptionsImportHandler
);
app.get(
  '/api/admin/identifiers/hash-key',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminMappingHashKeyGetHandler
);
app.post(
  '/api/admin/identifiers/hash-key/rotate',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminMappingHashKeyRotateHandler
);
app.get(
  '/api/admin/identifiers/salts',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentifierSaltsListHandler
);
app.put(
  '/api/admin/identifiers/salts/:name',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentifierSaltPutHandler
);
app.get(
  '/api/admin/identity-mapping/catalogs',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingCatalogsListHandler
);
app.post(
  '/api/admin/identity-mapping/catalogs',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingCatalogCreateHandler
);
app.get(
  '/api/admin/identity-mapping/protocol-schemas',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingProtocolSchemasListHandler
);
app.post(
  '/api/admin/identity-mapping/protocol-schemas',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingProtocolSchemaCreateHandler
);
app.get(
  '/api/admin/identity-mapping/external-schemas',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingExternalSchemasListHandler
);
app.post(
  '/api/admin/identity-mapping/external-schemas',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingExternalSchemaImportHandler
);
app.get(
  '/api/admin/identity-mapping/source-profiles',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingSourceProfilesListHandler
);
app.post(
  '/api/admin/identity-mapping/source-profiles/csv/parse',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingCsvSourceProfileParseHandler
);
app.post(
  '/api/admin/identity-mapping/source-profiles',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingSourceProfileCreateHandler
);
app.put(
  '/api/admin/identity-mapping/source-profiles/:sourceProfileId',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingSourceProfileUpdateHandler
);
app.post(
  '/api/admin/identity-mapping/source-profiles/:sourceProfileId/versions/:sourceProfileVersionId/review',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingSourceProfileReviewHandler
);
app.post(
  '/api/admin/identity-mapping/source-profiles/:sourceProfileId/versions/:sourceProfileVersionId/activate',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingSourceProfileActivateHandler
);
app.delete(
  '/api/admin/identity-mapping/source-profiles/:sourceProfileId',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingSourceProfileDeleteHandler
);
app.get(
  '/api/admin/identity-mapping/destination-profiles',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingDestinationProfilesListHandler
);
app.post(
  '/api/admin/identity-mapping/destination-profiles',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingDestinationProfileCreateHandler
);
app.put(
  '/api/admin/identity-mapping/destination-profiles/:destinationProfileId',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingDestinationProfileUpdateHandler
);
app.post(
  '/api/admin/identity-mapping/destination-profiles/:destinationProfileId/versions/:destinationProfileVersionId/review',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingDestinationProfileReviewHandler
);
app.post(
  '/api/admin/identity-mapping/destination-profiles/:destinationProfileId/versions/:destinationProfileVersionId/activate',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingDestinationProfileActivateHandler
);
app.delete(
  '/api/admin/identity-mapping/destination-profiles/:destinationProfileId',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingDestinationProfileDeleteHandler
);
app.get(
  '/api/admin/identity-mapping/attribute-groups',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingAttributeGroupsListHandler
);
app.post(
  '/api/admin/identity-mapping/attribute-groups',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingAttributeGroupCreateHandler
);
app.get(
  '/api/admin/identity-mapping/attribute-fields',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingAttributeFieldsListHandler
);
app.post(
  '/api/admin/identity-mapping/attribute-fields',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingAttributeFieldCreateHandler
);
app.get(
  '/api/admin/identity-mapping/templates',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingTemplatesListHandler
);
app.post(
  '/api/admin/identity-mapping/templates',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingTemplateCreateHandler
);
// The search reads the databases of the tenants (one read each for a platform set), so it is
// rate limited like the other admin endpoints that fan out (strict profile).
app.use('/api/admin/identity-mapping/usage', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/identity-mapping/usage'],
  })(c, next);
});
app.get(
  '/api/admin/identity-mapping/usage',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingUsageHandler
);
// One app row, the settings (cached by the isolate) and one Admin database read, for one app or
// the tenant: a standard read, so the moderate profile (the strict one of the usage route is for
// its fan-out over the tenants' databases).
app.use('/api/admin/identity-mapping/effective', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/identity-mapping/effective'],
  })(c, next);
});
app.get(
  '/api/admin/identity-mapping/effective',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingEffectiveHandler
);
// The test users and the explanation of the release for one of them. The explanation runs the
// release (settings, the app, the set and its profile), so the strict profile.
app.use('/api/admin/identity-mapping/test-users', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/identity-mapping/test-users'],
  })(c, next);
});
app.get(
  '/api/admin/identity-mapping/test-users',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingTestUsersListHandler
);
app.put(
  '/api/admin/identity-mapping/test-users',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingTestUsersReplaceHandler
);
// A trial of a choice and a comparison of two sets: the settings, an app row and the sets' rows.
for (const path of [
  '/api/admin/identity-mapping/preview-effective',
  '/api/admin/identity-mapping/sets/compare',
]) {
  app.use(path, async (c: Context<{ Bindings: Env }>, next: Next) => {
    const profile = await getRateLimitProfileAsync(c.env, 'moderate');
    return rateLimitMiddleware({ ...profile, endpoints: [path] })(c, next);
  });
}
app.post(
  '/api/admin/identity-mapping/preview-effective',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingPreviewEffectiveHandler
);
app.get(
  '/api/admin/identity-mapping/sets/compare',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingCompareSetsHandler
);
app.use(
  '/api/admin/identity-mapping/history',
  async (c: Context<{ Bindings: Env }>, next: Next) => {
    const profile = await getRateLimitProfileAsync(c.env, 'moderate');
    return rateLimitMiddleware({
      ...profile,
      endpoints: ['/api/admin/identity-mapping/history'],
    })(c, next);
  }
);
app.get(
  '/api/admin/identity-mapping/history',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingHistoryHandler
);
app.use(
  '/api/admin/identity-mapping/history/:id/restore',
  async (c: Context<{ Bindings: Env }>, next: Next) => {
    const profile = await getRateLimitProfileAsync(c.env, 'strict');
    return rateLimitMiddleware({
      ...profile,
      endpoints: ['/api/admin/identity-mapping/history/:id/restore'],
    })(c, next);
  }
);
// The handler checks the permission for the entry's exact level, including preview requests.
app.post(
  '/api/admin/identity-mapping/history/:id/restore',
  adminIdentityMappingHistoryRestoreHandler
);
app.use(
  '/api/admin/identity-mapping/failures',
  async (c: Context<{ Bindings: Env }>, next: Next) => {
    const profile = await getRateLimitProfileAsync(c.env, 'moderate');
    return rateLimitMiddleware({ ...profile, endpoints: ['/api/admin/identity-mapping/failures'] })(
      c,
      next
    );
  }
);
app.get('/api/admin/identity-mapping/failures', adminIdentityMappingFailuresHandler);
app.use('/api/admin/identity-mapping/explain', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/identity-mapping/explain'],
  })(c, next);
});
app.post(
  '/api/admin/identity-mapping/explain',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ, ADMIN_PERMISSIONS.CLIENTS_READ]),
  adminIdentityMappingExplainHandler
);
// Every tenant's source and app counts: a settings read and a Core database query per tenant of
// the page, so the strict profile, as the usage search's fan-out.
app.use('/api/admin/platform/identity-mapping/tenants', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/platform/identity-mapping/tenants'],
  })(c, next);
});
app.get(
  '/api/admin/platform/identity-mapping/tenants',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminPlatformIdentityMappingTenantsHandler
);
// The Mapping Set facade. A save runs the validation of the content, the compile and the checks
// of what names the set, and one of the references search per call, so every route is rate
// limited with the strict profile. The writes need an Idempotency-Key (a preview does not).
app.use(
  '/api/admin/platform/identity-mapping/preview-default',
  async (c: Context<{ Bindings: Env }>, next: Next) => {
    const profile = await getRateLimitProfileAsync(c.env, 'strict');
    return rateLimitMiddleware({
      ...profile,
      endpoints: ['/api/admin/platform/identity-mapping/preview-default'],
    })(c, next);
  }
);
app.post(
  '/api/admin/platform/identity-mapping/preview-default',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminPlatformIdentityMappingPreviewDefaultHandler
);
// The reads (the list, one set) are what a screen makes each time it opens, several at once: the
// moderate profile. The writes and the change preview search every place that names the set: the
// strict one. Each has a counter of its own, so opening screens does not spend the writes' limit
// (without a class, every limited route of a caller shares one counter).
app.use('/api/admin/identity-mapping/sets/*', async (c, next) => {
  const read = c.req.method === 'GET' || c.req.method === 'HEAD';
  const profile = await getRateLimitProfileAsync(c.env, read ? 'moderate' : 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/identity-mapping/sets'],
    endpointClass: read ? 'mgmt_mapping_sets_read' : 'mgmt_mapping_sets_write',
  })(c, next);
});
app.get(
  '/api/admin/identity-mapping/sets',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingSetsListHandler
);
app.post(
  '/api/admin/identity-mapping/sets',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  mappingSetSaveIdempotency,
  adminIdentityMappingSetCreateHandler
);
app.get(
  '/api/admin/identity-mapping/sets/:id',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingSetGetHandler
);
app.put(
  '/api/admin/identity-mapping/sets/:id',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  mappingSetSaveIdempotency,
  adminIdentityMappingSetPutHandler
);
app.post(
  '/api/admin/identity-mapping/sets/:id/preview-change',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ, ADMIN_PERMISSIONS.CLIENTS_READ]),
  adminIdentityMappingSetChangePreviewHandler
);
app.delete(
  '/api/admin/identity-mapping/sets/:id',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  mappingSetSaveIdempotency,
  adminIdentityMappingSetDeleteHandler
);
app.get(
  '/api/admin/identity-mapping/source-authority-contracts',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingSourceAuthorityContractsListHandler
);
app.post(
  '/api/admin/identity-mapping/source-authority-contracts',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingSourceAuthorityContractCreateHandler
);
app.post(
  '/api/admin/identity-mapping/source-authority-contracts/evaluate',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingSourceAuthorityEvaluateHandler
);
app.get(
  '/api/admin/identity-mapping/schema-readiness',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingSchemaReadinessHandler
);
app.get(
  '/api/admin/identity-mapping/review-tasks',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingReviewTasksListHandler
);
app.post(
  '/api/admin/identity-mapping/review-tasks',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingReviewTaskCreateHandler
);
app.post(
  '/api/admin/identity-mapping/review-tasks/:reviewTaskId/transition',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingReviewTaskTransitionHandler
);
app.post(
  '/api/admin/identity-mapping/review-task-groups',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingReviewTaskGroupCreateHandler
);
app.post(
  '/api/admin/identity-mapping/operational-notifications',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingOperationalNotificationCreateHandler
);
app.post(
  '/api/admin/identity-mapping/operational-notification-states/:stateId/acknowledge',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingOperationalNotificationAcknowledgeHandler
);
app.post(
  '/api/admin/identity-mapping/operational-notification-states/:stateId/resolve',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingOperationalNotificationResolveHandler
);
app.post(
  '/api/admin/identity-mapping/entitlements',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingEntitlementGrantHandler
);
app.post(
  '/api/admin/identity-mapping/provisioning-assignment-rules',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingProvisioningAssignmentRuleCreateHandler
);
app.post(
  '/api/admin/identity-mapping/provisioning-assignment-rules/:ruleId/evaluate',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingProvisioningAssignmentRuleEvaluateHandler
);
app.post(
  '/api/admin/identity-mapping/lifecycle-signals',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingLifecycleSignalRecordHandler
);
app.post(
  '/api/admin/identifiers/key-registries',
  requireAdminPermissions([
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.ADMIN_AUDIT_DETAIL_READ,
  ]),
  adminIdentityMappingKeyRegistryCreateHandler
);
app.get(
  '/api/admin/identifiers/key-registries',
  requireAdminPermissions([
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.ADMIN_AUDIT_DETAIL_READ,
  ]),
  adminIdentityMappingKeyRegistriesListHandler
);
app.post(
  '/api/admin/identifiers/key-registries/:keyRegistryId/rotate',
  requireAdminPermissions([
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.ADMIN_AUDIT_DETAIL_READ,
  ]),
  adminIdentityMappingKeyRegistryRotateHandler
);
app.post(
  '/api/admin/identifiers/key-registries/:keyRegistryId/access-events',
  requireAdminPermissions([
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.ADMIN_AUDIT_DETAIL_READ,
  ]),
  adminIdentityMappingKeyAccessRecordHandler
);
app.post(
  '/api/admin/federation/trust-sources',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingFederationTrustSourceCreateHandler
);
app.get(
  '/api/admin/federation/trust-sources',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingFederationTrustSourcesListHandler
);
app.put(
  '/api/admin/federation/trust-sources/:trustSourceId',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingFederationTrustSourceUpdateHandler
);
app.delete(
  '/api/admin/federation/trust-sources/:trustSourceId',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingFederationTrustSourceDeleteHandler
);
app.get(
  '/api/admin/federation/trust-sources/:trustSourceId/metadata-documents',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingFederationMetadataDocumentsListHandler
);
app.get(
  '/api/admin/federation/trust-sources/:trustSourceId',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingFederationTrustSourceGetHandler
);
app.get(
  '/api/admin/federation/trust-sources/:trustSourceId/entities',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingFederationTrustSourceEntitiesHandler
);
app.get(
  '/api/admin/federation/trust-sources/:trustSourceId/entity-keywords',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingFederationTrustSourceEntityKeywordsHandler
);
app.get(
  '/api/admin/federation/trust-sources/:trustSourceId/requested-attributes',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingFederationTrustSourceRequestedAttributesHandler
);
app.get(
  '/api/admin/federation/trust-sources/:trustSourceId/refresh-history',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_READ]),
  adminIdentityMappingFederationTrustSourceRefreshHistoryHandler
);
app.post(
  '/api/admin/federation/metadata-documents',
  requireAdminPermissions([ADMIN_PERMISSIONS.SETTINGS_WRITE]),
  adminIdentityMappingFederationMetadataDocumentCreateHandler
);

// =============================================================================
// Logging Configuration API
// =============================================================================
// Manage logging settings dynamically via KV.
// Supports global settings and per-tenant overrides.
// RBAC: Requires ar_super_admin role for global settings.
// Rate limit: moderate profile.

// Rate limiting for Logging config endpoints
app.use('/api/admin/settings/logging', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/settings/logging'],
    endpointClass: 'mgmt_admin_logging',
  })(c, next);
});
app.use('/api/admin/settings/logging/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/settings/logging/*'],
    endpointClass: 'mgmt_admin_logging',
  })(c, next);
});

// Global logging config (ar_super_admin only)
app.get('/api/admin/settings/logging', requireSystemAdmin(), getLoggingConfig);
app.put('/api/admin/settings/logging', requireSystemAdmin(), updateLoggingConfig);
app.delete('/api/admin/settings/logging', requireSystemAdmin(), resetLoggingConfig);

// Tenant-specific logging overrides
app.get('/api/admin/settings/logging/tenants', requireSystemAdmin(), listTenantLoggingOverrides);
app.get(
  '/api/admin/settings/logging/tenant/:tenantId',
  requireSystemAdmin(),
  getTenantLoggingConfig
);
app.put(
  '/api/admin/settings/logging/tenant/:tenantId',
  requireSystemAdmin(),
  updateTenantLoggingConfig
);
app.delete(
  '/api/admin/settings/logging/tenant/:tenantId',
  requireSystemAdmin(),
  resetTenantLoggingConfig
);

// =============================================================================
// Audit PII Configuration API
// =============================================================================
// Per-tenant PII configuration for audit logging.
// Determines which fields are PII, encryption settings, retention periods.
// RBAC: Requires ar_tenant_admin or higher.
// Rate limit: moderate profile.

// Rate limiting for Audit PII config endpoints
app.use('/api/admin/tenants/:tenantId/audit/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/tenants/:tenantId/audit/*'],
    endpointClass: 'mgmt_admin_audit',
  })(c, next);
});

// RBAC for PII config
app.use('/api/admin/tenants/:tenantId/audit/*', requireAnyRole(ADMIN_ROLE_GROUPS.tenantAdmin));

app.get('/api/admin/tenants/:tenantId/audit/pii-config', getTenantPIIConfig);
app.put('/api/admin/tenants/:tenantId/audit/pii-config', updateTenantPIIConfig);
app.delete('/api/admin/tenants/:tenantId/audit/pii-config', resetTenantPIIConfig);
app.post('/api/admin/tenants/:tenantId/audit/pii-config/preset/gdpr', applyGDPRPreset);
app.post('/api/admin/tenants/:tenantId/audit/pii-config/preset/minimal', applyMinimalPreset);

// List all tenant PII configs (ar_super_admin only)
app.get('/api/admin/settings/audit/pii-config', requireSystemAdmin(), listAllTenantPIIConfigs);

// =============================================================================
// Audit Storage Configuration API
// =============================================================================
// Manage audit log storage backends, routing rules, and retention policies.
// RBAC: Requires ar_super_admin role (infrastructure-level settings).
// Rate limit: moderate profile.

// Rate limiting for Audit Storage config endpoints
app.use('/api/admin/settings/audit-storage', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/settings/audit-storage'],
    endpointClass: 'mgmt_admin_audit_storage',
  })(c, next);
});
app.use('/api/admin/settings/audit-storage/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/settings/audit-storage/*'],
    endpointClass: 'mgmt_admin_audit_storage',
  })(c, next);
});

// Storage config (ar_super_admin only)
app.get('/api/admin/settings/audit-storage', requireSystemAdmin(), getAuditStorageConfig);
app.put('/api/admin/settings/audit-storage', requireSystemAdmin(), updateAuditStorageConfig);

// Retention config
app.get('/api/admin/settings/audit-storage/retention', requireSystemAdmin(), getRetentionConfig);
app.put('/api/admin/settings/audit-storage/retention', requireSystemAdmin(), updateRetentionConfig);

// Routing rules
app.get('/api/admin/settings/audit-storage/routing-rules', requireSystemAdmin(), getRoutingRules);
app.put(
  '/api/admin/settings/audit-storage/routing-rules',
  requireSystemAdmin(),
  updateRoutingRules
);
app.post('/api/admin/settings/audit-storage/routing-rules', requireSystemAdmin(), addRoutingRule);
app.delete(
  '/api/admin/settings/audit-storage/routing-rules/:name',
  requireSystemAdmin(),
  deleteRoutingRule
);

// Maintenance operations
app.post(
  '/api/admin/settings/audit-storage/cleanup',
  requireSystemAdmin(),
  triggerRetentionCleanup
);
app.get('/api/admin/settings/audit-storage/stats', requireSystemAdmin(), getStorageStats);

// =============================================================================
// Admin Jobs Management (Async Job Tracking)
// =============================================================================
// Endpoints for tracking async job execution status and results.
// Used for bulk imports, exports, and other long-running operations.
// RBAC: Requires ar_tenant_admin or higher role.
// Rate limit: moderate profile.

// Rate limiting for Jobs endpoints
app.use('/api/admin/jobs', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/jobs'],
    endpointClass: 'mgmt_admin_jobs',
  })(c, next);
});
app.use('/api/admin/jobs/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/jobs/*'],
    endpointClass: 'mgmt_admin_jobs',
  })(c, next);
});

registerAdminJobPermissionMiddleware(app);

app.get('/api/admin/jobs', adminJobsListHandler);
// Job creation endpoints (must be before :id routes)
app.post('/api/admin/jobs/users/import/upload-url', adminJobsImportUploadUrlHandler);
app.put('/api/admin/jobs/users/import/upload/:upload_id', adminJobsImportUploadHandler);
app.post('/api/admin/jobs/users/import', adminJobsUsersImportHandler);
app.post('/api/admin/jobs/users/bulk-update', adminJobsUsersBulkUpdateHandler);
app.post('/api/admin/jobs/reports/generate', adminJobsReportsGenerateHandler);
// Job status endpoints
app.get('/api/admin/jobs/types', adminJobTypesHandler);
app.get('/api/admin/jobs/schedules', async (c) => c.json(await getR2MaintenanceDashboard(c.env)));
app.get('/api/admin/jobs/artifacts/:artifactId', adminJobResultArtifactManifestHandler);
app.get('/api/admin/jobs/artifacts/:artifactId/download', adminJobResultArtifactDownloadHandler);
app.get('/api/admin/jobs/artifacts/:artifactId/chunks/:index', adminJobResultArtifactChunkHandler);
app.get('/api/admin/jobs/:id/result', adminJobResultHandler); // Must be before :id
app.get('/api/admin/jobs/:id/result/download', adminJobResultDownloadHandler);
app.get('/api/admin/jobs/:id', adminJobGetHandler);

// =============================================================================
// Privacy-Preserving Support Operations
// =============================================================================
app.route('/api/admin/support-ops', supportOpsRouter);

// =============================================================================
// Admin Statistics API (Dashboard Analytics)
// =============================================================================
// Time-series and aggregate statistics for administrative dashboards.
// Supports date range filtering, interval selection, and timezone output.
// Reads need the read permission the access table declares; changes need ar_tenant_admin or higher.
// Rate limit: moderate profile.

// Rate limiting for Stats endpoints
app.use('/api/admin/stats/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/stats/*'],
    endpointClass: 'mgmt_admin_stats',
  })(c, next);
});

// RBAC: Reads need the permission the access table declares; changes need ar_tenant_admin or higher
app.use('/api/admin/stats/*', requireTenantAdminForChanges());

app.get('/api/admin/stats/tokens', adminStatsTokensHandler);
app.get('/api/admin/stats/auth', adminStatsAuthHandler);
app.get('/api/admin/stats/timeline', adminStatsTimelineHandler);
app.get('/api/admin/stats/geography', adminStatsGeographyHandler);
app.get('/api/admin/stats/clients/:id', adminStatsClientHandler);

// =============================================================================
// Security Alerts API
// =============================================================================
// Security monitoring and alert management endpoints.
// Routes:
// - GET  /api/admin/security/alerts - List security alerts
// - POST /api/admin/security/alerts/:id/acknowledge - Acknowledge alert
//
// Security:
// - RBAC: reads need the declared permission; changes need ar_tenant_admin or higher
// - Rate limit: moderate profile
// - Tenant isolation: All queries scoped by tenant_id
// =============================================================================

// Rate limiting for Security endpoints (moderate profile: 60 req/min)
app.use('/api/admin/security/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/security/*'],
    endpointClass: 'mgmt_admin_security',
  })(c, next);
});

// RBAC: Reads need the declared permission; changes need ar_tenant_admin or higher
app.use('/api/admin/security/*', requireTenantAdminForChanges());

app.get('/api/admin/security/alerts', adminSecurityAlertsListHandler);
app.post('/api/admin/security/alerts/:id/acknowledge', adminSecurityAlertAcknowledgeHandler);
app.get('/api/admin/security/suspicious-activities', adminSecuritySuspiciousActivitiesHandler);
app.get('/api/admin/security/threats', adminSecurityThreatsHandler);
app.post('/api/admin/security/ip-reputation', adminSecurityIpReputationHandler);

// =============================================================================
// Compliance API
// =============================================================================
// Compliance status, access reviews and reports.
// Routes:
// - GET /api/admin/compliance/status - Compliance checks and the facts behind them
// - /api/admin/compliance/access-reviews[/:id[/items|/decisions|/complete|/cancel]]
// - /api/admin/compliance/reports[/:id[/download]]
//
// Security:
// - RBAC: reads need the declared permission (the report file itself needs ar_tenant_admin or
//   higher); changes need ar_tenant_admin or higher
// - Tenant isolation: All data scoped by tenant_id
// =============================================================================
app.use('/api/admin/compliance/*', requireTenantAdminForChanges());

app.get('/api/admin/compliance/status', adminComplianceStatusHandler);
app.get('/api/admin/compliance/access-reviews', listAccessReviews);
app.post('/api/admin/compliance/access-reviews', createAccessReview);
app.get('/api/admin/compliance/access-reviews/:id', getAccessReview);
app.get('/api/admin/compliance/access-reviews/:id/items', listAccessReviewItems);
app.post('/api/admin/compliance/access-reviews/:id/decisions', decideAccessReviewItems);
app.post('/api/admin/compliance/access-reviews/:id/complete', completeAccessReview);
app.post('/api/admin/compliance/access-reviews/:id/cancel', cancelAccessReview);
app.get('/api/admin/compliance/reports', listComplianceReports);
app.post('/api/admin/compliance/reports', createComplianceReport);
app.get('/api/admin/compliance/reports/:id', getComplianceReport);
// The file is an export of the tenant's records, so it stays with the tenant administrators.
app.get(
  '/api/admin/compliance/reports/:id/download',
  requireAnyRole(ADMIN_ROLE_GROUPS.tenantAdmin),
  downloadComplianceReport
);

// =============================================================================
// Data Retention API (Phase 3)
// =============================================================================
// How long each kind of data is kept, what decides it and what deletes it (the scheduled
// retention tasks and expiry; there is no on-request cleanup).
// Routes:
// - GET /api/admin/data-retention/status - Every category with record counts
// - GET /api/admin/data-retention/categories - Every category
// - GET /api/admin/data-retention/estimate - Records past their retention
// - PUT /api/admin/data-retention/categories/:category - The lookup directory only
//
// Security:
// - RBAC: ar_tenant_admin or higher required
// - Tenant isolation: All data scoped by tenant_id
// =============================================================================
// Reads stay with the tenant administrators too: the status and categories answers carry the state
// of the installation-wide maintenance tasks, the data `GET /api/admin/jobs/schedules` keeps for the
// platform roles.
app.use('/api/admin/data-retention/*', requireAnyRole(ADMIN_ROLE_GROUPS.tenantAdmin));
app.get('/api/admin/data-retention/status', getDataRetentionStatus);
app.get('/api/admin/data-retention/estimate', getDataRetentionEstimate);
app.get('/api/admin/data-retention/categories', listRetentionCategories);
app.put('/api/admin/data-retention/categories/:category', updateCategoryRetention);

// =============================================================================
// User Consent Management API (GDPR Article 7 - User Rights)
// =============================================================================
// User-facing endpoints for viewing and revoking consents.
// Supports both access token (Bearer) and session-based authentication.
// Rate limit: moderate profile.

// CSRF protection for User API - validates Origin/Referer on state-changing requests
app.use('/api/user/*', csrfProtectionMiddleware());

// Rate limiting for User consent endpoints
app.use('/api/user/consents', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/user/consents'],
    endpointClass: 'mgmt_user_consents',
  })(c, next);
});
app.use('/api/user/consents/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/user/consents/*'],
    endpointClass: 'mgmt_user_consents',
  })(c, next);
});

// User consent routes - authentication is handled inside handlers (token or session)
app.get('/api/user/consents', userConsentsListHandler);
app.delete('/api/user/consents/:clientId', userConsentRevokeHandler);

// =============================================================================
// Data Portability API (GDPR Article 20 - Right to Data Portability)
// =============================================================================
// User-facing endpoints for exporting personal data.
// Supports both access token (Bearer) and session-based authentication.
// Implements hybrid processing: sync for small data, async for large data.
// Rate limit: lenient profile (export is expensive).

// Rate limiting for Data export endpoints
app.use('/api/user/data-export', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'lenient');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/user/data-export'],
    endpointClass: 'mgmt_user_data_export',
  })(c, next);
});
app.use('/api/user/data-export/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'lenient');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/user/data-export/*'],
    endpointClass: 'mgmt_user_data_export',
  })(c, next);
});

// Data export routes
app.post('/api/user/data-export', dataExportRequestHandler);
app.get('/api/user/data-export/artifacts/:artifactId', dataExportArtifactManifestHandler);
app.get('/api/user/data-export/artifacts/:artifactId/download', dataExportArtifactDownloadHandler);
app.get(
  '/api/user/data-export/artifacts/:artifactId/chunks/:index',
  dataExportArtifactChunkHandler
);
app.get('/api/user/data-export/:id', dataExportStatusHandler);
app.get('/api/user/data-export/:id/download', dataExportDownloadHandler);

// =============================================================================
// Admin Consent Management API (GDPR Article 7 - Admin Oversight)
// =============================================================================
// Admin endpoints for viewing and managing user consents.
// Protected by adminAuthMiddleware (from /api/admin/*).

app.get('/api/admin/users/:userId/consents', adminUserConsentsListHandler);
app.delete('/api/admin/users/:userId/consents/:clientId', adminUserConsentRevokeHandler);

// =============================================================================
// Admin Consent Statement Management API
// =============================================================================
// Rate limiting for consent management endpoints (moderate profile)
app.use('/api/admin/consent-statements/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware(profile)(c, next);
});
app.use('/api/admin/client-trust-policies/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware(profile)(c, next);
});
app.use('/api/admin/sign-in-confirmation-policies/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware(profile)(c, next);
});
app.use('/api/admin/users/:userId/consent-records/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware(profile)(c, next);
});

// Consent items CRUD
app.get('/api/admin/consent-statements', adminConsentStatementsListHandler);
app.post('/api/admin/consent-statements', adminConsentStatementCreateHandler);
app.get('/api/admin/consent-statements/reference-audit', adminConsentReferenceAuditHandler);
app.get('/api/admin/consent-statements/usage', adminConsentStatementUsageHandler);
app.get('/api/admin/consent-statements/:id', adminConsentStatementGetHandler);
app.put('/api/admin/consent-statements/:id', adminConsentStatementUpdateHandler);
app.delete('/api/admin/consent-statements/:id', adminConsentStatementDeleteHandler);

// Version management
app.get('/api/admin/consent-statements/:sid/versions', adminConsentVersionsListHandler);
app.post('/api/admin/consent-statements/:sid/versions', adminConsentVersionCreateHandler);
app.get('/api/admin/consent-statements/:sid/versions/:vid', adminConsentVersionGetHandler);
app.put('/api/admin/consent-statements/:sid/versions/:vid', adminConsentVersionUpdateHandler);
app.post(
  '/api/admin/consent-statements/:sid/versions/:vid/activate',
  adminConsentVersionActivateHandler
);
app.delete('/api/admin/consent-statements/:sid/versions/:vid', adminConsentVersionDeleteHandler);

// Client/SP trust and sign-in confirmation
app.get('/api/admin/wallet-attestation-allowlist', adminWalletAllowlistGetHandler);
app.put('/api/admin/wallet-attestation-allowlist', adminWalletAllowlistPutHandler);
app.get('/api/admin/credential-issuance/end-user', adminEndUserIssuanceGetHandler);
app.put('/api/admin/credential-issuance/end-user', adminEndUserIssuancePutHandler);
app.get('/api/admin/credential-issuance/end-user/wallets', adminEndUserWalletsListHandler);
app.post(
  '/api/admin/credential-issuance/end-user/revoke-by-wallet',
  adminEndUserRevokeByWalletHandler
);
app.get('/api/admin/credential-issuance/end-user/events', adminEndUserEventsListHandler);
app.post(
  '/api/admin/credential-issuance/end-user/events/:id/requeue',
  adminEndUserEventRequeueHandler
);
app.post('/api/admin/credential-issuance/end-user/reevaluate', adminEndUserReevaluateHandler);
app.get('/api/admin/credential-issuance/pre-authorized', adminPreAuthorizedIssuanceGetHandler);
app.put('/api/admin/credential-issuance/pre-authorized', adminPreAuthorizedIssuancePutHandler);
app.get('/api/admin/client-trust-policies', adminClientTrustPoliciesListHandler);
app.put('/api/admin/client-trust-policies', adminClientTrustPolicyUpsertHandler);
app.get('/api/admin/sign-in-confirmation-policies', adminSignInConfirmationPoliciesListHandler);
app.put('/api/admin/sign-in-confirmation-policies', adminSignInConfirmationPolicyUpsertHandler);

// Localizations
app.get(
  '/api/admin/consent-statements/:sid/versions/:vid/localizations',
  adminConsentLocalizationsListHandler
);
app.put(
  '/api/admin/consent-statements/:sid/versions/:vid/localizations/:lang',
  adminConsentLocalizationUpsertHandler
);
app.delete(
  '/api/admin/consent-statements/:sid/versions/:vid/localizations/:lang',
  adminConsentLocalizationDeleteHandler
);

// User consent records (admin view)
app.get('/api/admin/users/:userId/consent-records', adminUserConsentRecordsListHandler);
app.get(
  '/api/admin/users/:userId/consent-records/:statementId/history',
  adminUserConsentHistoryHandler
);
app.post(
  '/api/admin/users/:userId/consent-records/:statementId/withdraw',
  adminUserConsentWithdrawHandler
);

// SCIM 2.0 endpoints - RFC 7643, 7644
// Rate limited with moderate profile for standard operations, stricter for bulk
app.use('/scim/v2/*', async (c, next) => {
  // Use stricter rate limiting for bulk operations
  // c.req.path is the decoded path Hono routes on, so /scim/v2/%42ulk is classified as Bulk too.
  const isBulk = c.req.path === '/scim/v2/Bulk';
  const profile = await getRateLimitProfileAsync(c.env, isBulk ? 'strict' : 'moderate');
  // Separate counters: ordinary SCIM traffic must not use up the (much smaller) Bulk budget.
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/scim/v2/*'],
    endpointClass: isBulk ? 'mgmt_scim_bulk' : 'mgmt_scim',
  })(c, next);
});

app.route('/scim/v2', scimApp);

// =====================================================
// Test Endpoints - Load Testing / Conformance Testing Only
// Controlled by ENABLE_TEST_ENDPOINTS environment variable
// =====================================================

/**
 * Test endpoint guard middleware
 * Returns 404 when ENABLE_TEST_ENDPOINTS is not set to 'true'
 * This allows disabling all test endpoints in production with a single env var
 */
app.use('/api/admin/test/*', async (c, next) => {
  if (c.env.ENABLE_TEST_ENDPOINTS !== 'true') {
    return createErrorResponse(c, AR_ERROR_CODES.POLICY_FEATURE_DISABLED);
  }
  return next();
});
// These endpoints reach every tenant (session minting, signing keys, the scheduled maintenance
// run), so a tenant-level `admin:security:*` is not enough.
app.use('/api/admin/test/*', requireSystemAdmin());
app.use('/api/admin/test/email-codes', managementRequestDiagnosticCheckpoint('mg_test_guard'));

// Test endpoints (all protected by adminAuthMiddleware from /api/admin/* and test guard above)
app.post('/api/admin/test/sessions', adminTestSessionCreateHandler); // Create session without login
app.post('/api/admin/test/email-codes', adminTestEmailCodeHandler); // Generate OTP code without email
app.get('/api/admin/test/signing-key', adminSigningKeyGetHandler); // Get signing key with private key
app.post('/api/admin/test/tokens', adminTokenRegisterHandler); // Register pre-generated tokens
app.post('/api/admin/test/run-scheduled', async (c) => {
  await handleScheduled(
    {
      cron: '* * * * *',
      scheduledTime: Date.now(),
      type: 'scheduled',
      noRetry() {},
    } as ScheduledEvent,
    c.env
  );
  return c.json({ ok: true });
});

// =====================================================
// Internal API - Version Management
// Used by deploy scripts to register new versions
// =====================================================

/**
 * POST /api/internal/versions/:workerName
 * Register a new version for a specific Worker
 *
 * Request body:
 * {
 *   "uuid": "a1b2c3d4-e5f6-7890-abcd-ef0123456789",
 *   "deployTime": "2025-11-28T03:20:15Z"
 * }
 *
 * Requires: Global platform Admin or the Authrim setup machine with control-plane provision access.
 */
app.post(
  '/api/internal/versions/:workerName',
  csrfProtectionMiddleware(),
  adminAuthMiddleware({
    plane: 'platform',
    requireRoles: [...ADMIN_ROLE_GROUPS.platform],
  }),
  requireInternalVersionManagerAuthority(ADMIN_PERMISSIONS.CONTROL_PLANE_PROVISION),
  enforceDeclaredAdminRouteAccess(),
  // The same Admin API write limit, in the tenant-less scope of the principal.
  adminWriteRateLimitMiddleware(),
  async (c) => {
    const workerName = c.req.param('workerName')!;

    // Validate worker name (only allow known workers)
    const validWorkers = [
      'ar-auth',
      'ar-token',
      'ar-management',
      'ar-userinfo',
      'ar-async',
      'ar-discovery',
      'ar-policy',
      'ar-saml',
      'ar-bridge',
      'ar-vc',
    ];
    if (!validWorkers.includes(workerName)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    const body = (await c.req.json()) as { uuid: string; deployTime: string };

    if (!body.uuid || !body.deployTime) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'uuid, deployTime' },
      });
    }

    // Validate UUID format
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(body.uuid)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    try {
      const vmId = c.env.VERSION_MANAGER.idFromName('global');
      const vm = c.env.VERSION_MANAGER.get(vmId);
      await vm.registerVersionRpc(workerName, body.uuid, body.deployTime);

      const log = getLogger(c).module('VERSION-API');
      log.info('Registered version', {
        workerName,
        uuid: body.uuid.substring(0, 8) + '...',
        deployTime: body.deployTime,
      });

      return c.json({ success: true, workerName, uuid: body.uuid });
    } catch (error) {
      const log = getLogger(c).module('VERSION-API');
      log.error('Version registration error', {}, error as Error);
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }
  }
);

/**
 * GET /api/internal/version-manager/status
 * Get all registered versions
 *
 * Requires: Global platform Admin or the Authrim setup machine with control-plane read access.
 */
app.get(
  '/api/internal/version-manager/status',
  adminAuthMiddleware({
    plane: 'platform',
    requireRoles: [...ADMIN_ROLE_GROUPS.platform],
  }),
  requireInternalVersionManagerAuthority(ADMIN_PERMISSIONS.CONTROL_PLANE_READ),
  enforceDeclaredAdminRouteAccess(),
  async (c) => {
    try {
      const vmId = c.env.VERSION_MANAGER.idFromName('global');
      const vm = c.env.VERSION_MANAGER.get(vmId);
      const versions = await vm.getAllVersionsRpc();
      return c.json({
        versions,
        workerCount: Object.keys(versions).length,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      const log = getLogger(c).module('VERSION-API');
      log.error('Version status error', {}, error as Error);
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }
  }
);

// 404 handler
app.notFound((c) => {
  return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
});

// Error handler
app.onError((err, c) => {
  const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, err);
  if (writeFenceResponse) return writeFenceResponse;
  const log = getLogger(c).module('MANAGEMENT');
  log.error('Unhandled error', {}, err);
  return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
});

/** A tenant once, however many tenant_core shards its target lists. */
function endUserRevocationTenantIds(targets: Array<{ tenantId: string }>): string[] {
  return [...new Set(targets.map((target) => target.tenantId))];
}

/** The revocation data (setting, credentials, status lists, outbox) is in the tenant metadata DB. */
async function resolveEndUserRevocationMetadataAdapter(
  env: Env,
  tenantId: string
): Promise<DatabaseAdapter> {
  const context = await resolveTenantMetadataContext(env, tenantId);
  return noRetryDatabaseAdapter(context.coreDb, 'end-user-credential-revocation');
}

async function listMaintenanceTenantIds(
  env: Env,
  log: ReturnType<typeof createLogger>,
  cursorKey = 'jobs:scheduled-maintenance:tenant-cursor'
): Promise<{
  targets: Array<{
    tenantId: string;
    adapters: Array<{ adapter: DatabaseAdapter; bindingRef: string }>;
  }>;
  cursorKey: string;
  nextCursor: string;
}> {
  if (!env.AUTHRIM_CONFIG) throw new Error('maintenance_tenant_directory_unavailable');
  const afterTenantId = (await env.AUTHRIM_CONFIG.get(cursorKey))?.trim() || undefined;
  const tenants = await listEnvironmentTenantDefaultStores(env, {
    limit: 8,
    afterTenantId,
    concurrency: 4,
  });
  const targets = [];
  for (const tenant of tenants) {
    const stores = await resolveTenantAssignedDatabaseSourcesFromRegistry(env, {
      tenantId: tenant.tenantId,
      role: 'tenant_core',
      maxStores: 32,
      concurrency: 4,
    });
    targets.push({
      tenantId: tenant.tenantId,
      adapters: stores.map((store) => ({
        adapter: ensureDatabaseAdapter(store.source, `maintenance:${store.bindingRef}`),
        bindingRef: store.bindingRef,
      })),
    });
  }
  const nextCursor = tenants.length === 8 ? (tenants[tenants.length - 1]?.tenantId ?? '') : '';
  log.debug('Resolved scheduled maintenance tenant routes', {
    tenantCount: targets.length,
    shardRouteCount: targets.reduce((count, target) => count + target.adapters.length, 0),
  });
  return { targets, cursorKey, nextCursor };
}

async function deleteExpiredTenantRows(
  targets: Array<{
    tenantId: string;
    adapters: Array<{ adapter: DatabaseAdapter; bindingRef: string }>;
  }>,
  sql: string,
  getParams: (tenantId: string) => unknown[]
): Promise<number> {
  let deleted = 0;
  for (const target of targets) {
    for (const { adapter } of target.adapters) {
      const result = await adapter.execute(sql, getParams(target.tenantId));
      deleted += result.rowsAffected || 0;
    }
  }
  return deleted;
}

/**
 * Scheduled handler for D1 database cleanup and async job processing.
 * Provider reprojection runs on every configured schedule; each job is bounded and lease-fenced.
 * The remaining maintenance work runs on the schedule selected below.
 *
 * Cron configuration in wrangler.toml:
 * [triggers]
 * crons = ["0 * * * *"]  # Hourly
 */
/** Transitions one operation may take in a scheduled run. */
const TENANT_BACKUP_SCHEDULED_TRANSITION_LIMIT = 16;
/**
 * Transitions all operations of one scheduled run may take together. Each transition is bounded
 * in subrequests (a decode_input slice reads at most 256 frames, a row batch ~400 D1 queries), so
 * this bounds the invocation's subrequests too.
 */
const TENANT_BACKUP_SCHEDULED_TICK_TRANSITIONS = 16;
/**
 * Wall time after which a scheduled run starts no further backup transition. A cron invocation
 * on a sub-hourly schedule gets 30 s of CPU for everything it does, and one export or verify
 * transition can spend a few seconds, so stop early and leave room for the rest of this handler.
 */
const TENANT_BACKUP_SCHEDULED_BUDGET_MS = 15_000;

async function handleScheduled(event: ScheduledEvent, env: Env): Promise<void> {
  const log = createLogger().module('SCHEDULED');
  // Cron work asks for background permits: while a backup export has noticed a tenant, its writes
  // skip this run and the next run picks them up. The backup operations themselves are not
  // background work and keep using `env`.
  const background = withTenantBackupBackgroundMutation(env);
  try {
    if (event.cron === '* * * * *')
      await runSamlDrCoveredOperation(background, undefined, (covered) =>
        runTrackedMaintenanceTask(
          covered,
          'audit_retention',
          async () => ({ ...(await runLogIcebergScheduledMaintenance(event, covered)) }),
          log
        )
      );
  } catch (error) {
    log.warn('Log storage maintenance deferred', {
      ...schedulerErrorMeta(error),
    });
  }
  try {
    const backup = await runSamlDrCoveredOperation(env, undefined, (covered) =>
      processTenantBackupMaintenance(covered)
    );
    if (backup.keysRemoved > 0) log.info('Expired backup operation keys removed', backup);
  } catch {
    log.warn('Backup operation key maintenance failed', { errorType: 'BackupMaintenanceError' });
  }
  try {
    // The KV copy of the runtime profiles is a projection of D1: a projection that failed when a
    // profile was written (or deleted) is repaired here, so runtime does not keep the old one.
    const reconciled = await reconcileProfileRegistryProjection(env);
    if (reconciled.repaired > 0 || reconciled.failures > 0) {
      log.info('Runtime profile projection reconciled', reconciled);
    }
  } catch {
    log.warn('Runtime profile projection reconcile failed', {
      errorType: 'ProfileRegistryReconcileError',
    });
  }

  if (env.TENANT_BACKUP_WRAPPING_KEY && env.EXPORT_ARTIFACTS) {
    try {
      const startedAt = Date.now();
      const operations = await processTenantBackupOperations(
        env,
        (context, covered) => createProductionTenantBackupExportAdapter(covered, context),
        new AbortController().signal,
        Date.now,
        env.ENABLE_SAML_DR_EXPORT === 'true' ? ['export'] : ['export', 'import'],
        TENANT_BACKUP_SCHEDULED_TRANSITION_LIMIT,
        TENANT_BACKUP_SCHEDULED_BUDGET_MS,
        TENANT_BACKUP_SCHEDULED_TICK_TRANSITIONS
      );
      if (env.ENABLE_SAML_DR_EXPORT === 'true') {
        const remainingTime = TENANT_BACKUP_SCHEDULED_BUDGET_MS - (Date.now() - startedAt);
        // A failed batch may have spent its entire transition cap. Reserve it conservatively.
        const remainingTransitions =
          TENANT_BACKUP_SCHEDULED_TICK_TRANSITIONS -
          operations.advanced -
          operations.failures * TENANT_BACKUP_SCHEDULED_TRANSITION_LIMIT;
        if (remainingTime > 0 && remainingTransitions > 0) {
          // The durable coordinator owns lease/cursor bookkeeping. Effect handlers acquire
          // writer coverage individually; Guest activation installs its actual held fence.
          await processTenantBackupOperations(
            env,
            (context, covered) => createProductionTenantBackupExportAdapter(covered, context),
            new AbortController().signal,
            Date.now,
            ['import'],
            Math.min(TENANT_BACKUP_SCHEDULED_TRANSITION_LIMIT, remainingTransitions),
            remainingTime,
            remainingTransitions
          );
        }
      }
      if (operations.inspected > 0)
        log.info('Tenant backup operation scheduler completed', operations);
    } catch (error) {
      log.warn('Tenant backup operation scheduler failed', {
        ...schedulerErrorMeta(error),
      });
    }
  }

  try {
    await runSamlDrCoveredOperation(background, undefined, (covered) =>
      runTenantBackupCoveredEffect(covered, { environment: true }, () =>
        handleCoveredScheduled(event, covered, log)
      )
    );
  } catch (error) {
    if (isTenantBackupMutationDeferred(error))
      log.debug('Scheduled mutations wait for a tenant backup export');
    else
      log.warn('Scheduled mutations deferred by backup admission', {
        ...schedulerErrorMeta(error),
      });
  }
}

async function handleCoveredScheduled(
  event: ScheduledEvent,
  env: Env,
  log: ReturnType<typeof createLogger>
): Promise<void> {
  try {
    const finalized = await processDynamicPluginResourceFinalizations(env);
    if (finalized.inspected > 0) {
      log.info('Dynamic plugin resource finalization scheduler completed', finalized);
    }
  } catch (error) {
    log.warn('Dynamic plugin resource finalization scheduler failed', {
      ...schedulerErrorMeta(error),
    });
  }
  {
    try {
      // Before the Lookup reprojection: a recovery reaches it only after this stage completed.
      const reassert = await processTenantDisasterRecoveryDeletionReassert(env);
      if (reassert.processed) {
        log.info('Tenant disaster recovery deletion reassert advanced', {
          operationId: reassert.operationId,
          done: reassert.done,
        });
      }
    } catch (error) {
      log.warn('Tenant disaster recovery deletion reassert failed', {
        ...schedulerErrorMeta(error),
      });
    }
    try {
      const recovery = await processTenantDisasterRecoveryLookupReprojection(env);
      if (recovery.processed) {
        log.info('Tenant disaster recovery Lookup reprojection advanced', {
          operationId: recovery.operationId,
          stage: recovery.stage,
        });
      }
    } catch (error) {
      log.warn('Tenant disaster recovery Lookup reprojection failed', {
        ...schedulerErrorMeta(error),
      });
    }
    try {
      let processed = 0;
      while (processed < 5 && (await processNextTenantProvisioning(env))) {
        processed += 1;
      }
      if (processed > 0) {
        log.info('Tenant provisioning scheduler completed', { processed });
      }
    } catch (error) {
      log.warn('Tenant provisioning scheduler failed', {
        ...schedulerErrorMeta(error),
      });
    }
    try {
      let processed = 0;
      while (processed < 5 && (await processNextTenantPlacementMigration(env))) {
        processed += 1;
      }
      if (processed > 0) {
        log.info('Tenant placement migration scheduler completed', { processed });
      }
    } catch (error) {
      log.warn('Tenant placement migration scheduler failed', {
        ...schedulerErrorMeta(error),
      });
    }
  }
  try {
    // Until it has completed: one SETTINGS read per run afterwards.
    await processLegacySettingsImport(env);
  } catch (error) {
    log.warn('Settings import from the older stores did not complete', {
      ...schedulerErrorMeta(error),
    });
  }
  try {
    await processStatementConsentProjectionJobs(env, log.module('CONSENT-PROJECTION'));
  } catch (error) {
    log.warn('Statement consent projection scheduler failed', {
      ...schedulerErrorMeta(error),
    });
  }
  try {
    await processStatementConsentReferenceAuditJobs(env, log.module('CONSENT-REFERENCE-AUDIT'));
  } catch (error) {
    log.warn('Statement consent reference audit scheduler failed', {
      ...schedulerErrorMeta(error),
    });
  }
  try {
    await processProviderReprojectionJobs(env, log.module('PROVIDER-REPROJECTION'));
  } catch (error) {
    log.warn('Provider reprojection scheduler failed', {
      ...schedulerErrorMeta(error),
    });
  }
  if (isTenantRuntimeRegistryRefreshCron(event.cron)) {
    try {
      await refreshTenantRuntimeRegistrySnapshots(env, log);
    } catch (error) {
      log.error('Tenant runtime registry snapshot refresh failed', {}, error as Error);
    }
  }
  if (isDirectoryScheduledCron(event.cron)) {
    try {
      // Use the scheduled timestamp for cadence selection. Earlier scheduled work can delay this
      // callback past the ten-minute wall-clock boundary; using Date.now() here would then skip the
      // complete planning window. The snapshot still records its actual observation time.
      const observationDue = isLookupScaleOutObservationDue(Math.floor(event.scheduledTime / 1000));
      const migration = await processNextLookupBucketMigration(env, { observationDue });
      log.info('Lookup bucket migration scheduler completed', {
        status: migration.status,
        state: migration.state,
        processedRows: migration.processedRows,
      });
    } catch (error) {
      log.warn('Lookup bucket migration scheduler failed', {
        ...schedulerErrorMeta(error),
      });
    }
    try {
      await processScheduledIdentifierReplacements(env, log.module('IDENTIFIER-REPLACEMENT'));
    } catch (error) {
      log.warn('Identifier replacement scheduler failed', {
        ...schedulerErrorMeta(error),
      });
    }
    try {
      // The answers kept for replay hold many tenants' settings: they go as their time runs out.
      const removed = await sweepExpiredBulkApplyRecords(env);
      if (removed > 0) log.info('Expired bulk apply records removed', { removed });
    } catch (error) {
      log.warn('Bulk apply record sweep failed', {
        ...schedulerErrorMeta(error),
      });
    }
    try {
      // The answers kept for replay hold the definition of a Mapping Set: they go as their time runs out.
      const removed = await sweepExpiredMappingSetSaveRecords(env);
      if (removed > 0) log.info('Expired Mapping Set save records removed', { removed });
    } catch (error) {
      log.warn('Mapping Set save record sweep failed', {
        ...schedulerErrorMeta(error),
      });
    }
    try {
      // Passkey routes whose registration ended before publishing them.
      await processScheduledPasskeyRouteRecovery(env, log.module('PASSKEY-ROUTE-RECOVERY'), {
        scheduledTimeMs: event.scheduledTime,
      });
    } catch (error) {
      log.warn('Passkey route recovery failed', {
        ...schedulerErrorMeta(error),
      });
    }
    await processScheduledDirectoryJobs(env, log.module('DIRECTORY'));
    return;
  }
  if (isAgentElevationRecoveryCron(event.cron)) {
    await processScheduledAgentElevationRecovery(env, log);
    await processScheduledAgentTokenRevocations(env, log);
    await processScheduledAgentPayloadRetention(env, log);
    // Admin console notices to email and Slack (plans new ones, sends what is due).
    await processScheduledAdminNoticeDelivery(env, log.module('ADMIN-NOTICE-DELIVERY'));
    try {
      // Relying parties of sessions an admin action ended, not yet told (or to retry).
      await processPendingSessionEndLogoutJobs(env, log);
    } catch (error) {
      log.warn('Downstream logout job processing failed', {
        ...schedulerErrorMeta(error),
      });
    }
    return;
  }
  if (isInteractiveAdminJobCron(event.cron)) {
    try {
      if (!env.AUTHRIM_CONFIG) throw new Error('account_webhook_tenant_directory_unavailable');
      const page = await listMaintenanceTenantIds(env, log, 'jobs:account-webhooks:tenant-cursor');
      await processScheduledAccountWebhookOutbox(env, page.targets, log.module('ACCOUNT-WEBHOOKS'));
      await env.AUTHRIM_CONFIG.put(page.cursorKey, page.nextCursor);
    } catch (error) {
      log.warn('Account webhook scheduled delivery deferred', {
        ...schedulerErrorMeta(error),
      });
    }
    try {
      // Tenant ids only: one tenant's unavailable shard must not stop this job's page.
      const page = await listEndUserRevocationTenantPage(env);
      await processScheduledEndUserCredentialRevocation(
        env,
        page.tenantIds,
        (tenantId) => resolveEndUserRevocationMetadataAdapter(env, tenantId),
        log.module('END-USER-CREDENTIAL-REVOCATION')
      );
      await env.AUTHRIM_CONFIG!.put(page.cursorKey, page.nextCursor);
    } catch (error) {
      log.warn('End-user credential revocation deferred', {
        ...schedulerErrorMeta(error),
      });
    }
    try {
      const page = await listMaintenanceTenantIds(env, log, 'jobs:service-groups:tenant-cursor');
      await processScheduledServiceGroups(env, page.targets, log.module('SERVICE-GROUPS'));
      await env.AUTHRIM_CONFIG!.put(page.cursorKey, page.nextCursor);
    } catch (error) {
      log.warn('Service group reconciliation deferred', {
        ...schedulerErrorMeta(error),
      });
    }
    await processInteractiveAdminJobQueues(env, log);
    return;
  }
  if (event.cron !== R2_STORAGE_MAINTENANCE_CRON) {
    return;
  }

  const now = Math.floor(Date.now() / 1000); // Unix timestamp in seconds
  log.info('Scheduled maintenance job started', { timestamp: new Date().toISOString() });

  // Register builtin plugins (idempotent - skips if already registered)
  try {
    if (env.SETTINGS) {
      const pluginResult = await ensureBuiltinPluginsRegistered(env.SETTINGS);
      if (pluginResult && pluginResult.registered > 0) {
        log.info('Builtin plugins registered during scheduled job', {
          registered: pluginResult.registered,
        });
      }
    }
  } catch (pluginError) {
    log.warn('Builtin plugin registration failed', { error: (pluginError as Error).message });
  }

  try {
    const maintenancePage = await listMaintenanceTenantIds(env, log);
    const maintenanceTargets = maintenancePage.targets;
    const maintenanceTenantIds = maintenanceTargets.map((target) => target.tenantId);

    await processGuestLifecycleMaintenance(env, maintenanceTargets, log.module('GUEST-LIFECYCLE'));
    // The accounts of sign-ups never finished, once their time is up (never throws).
    await processRegistrationPendingCleanup(
      env,
      maintenanceTargets,
      log.module('REGISTRATION-CLEANUP')
    );
    try {
      await processGuestDeletionAuditOutbox(
        env,
        maintenanceTargets,
        log.module('GUEST-DELETION-AUDIT')
      );
    } catch (auditReconciliationError) {
      log.warn('Guest deletion audit reconciliation failed', {
        errorType:
          auditReconciliationError instanceof Error ? auditReconciliationError.name : 'Unknown',
      });
    }
    await processScheduledAccountWebhookOutbox(
      env,
      maintenanceTargets,
      log.module('ACCOUNT-WEBHOOKS')
    );

    // Session expiration is owned by SessionStore alarms and its authoritative DO state.

    // 1. Cleanup expired/used password reset tokens
    const passwordTokensDeleted = await deleteExpiredTenantRows(
      maintenanceTargets,
      'DELETE FROM password_reset_tokens WHERE tenant_id = ? AND (expires_at < ? OR used = 1)',
      (tenantId) => [tenantId, now]
    );
    log.debug('Deleted expired/used password reset tokens', {
      count: passwordTokensDeleted,
      tenantCount: maintenanceTenantIds.length,
    });

    // 3. Cleanup expired Native SSO device_secrets (if enabled)
    // This cleans up device secrets that have passed their expiration date
    let deviceSecretsDeleted = 0;
    try {
      const nativeSSOEnabled = await isNativeSSOEnabled(env);
      if (nativeSSOEnabled) {
        for (const target of maintenanceTargets) {
          for (const { adapter } of target.adapters) {
            const deviceSecretRepo = new DeviceSecretRepository(adapter, target.tenantId);
            deviceSecretsDeleted += await deviceSecretRepo.cleanupExpired();
          }
        }
        log.debug('Cleaned up expired device secrets', {
          count: deviceSecretsDeleted,
          tenantCount: maintenanceTenantIds.length,
        });
      }
    } catch (deviceSecretError) {
      // Log but don't fail the entire cleanup job
      log.error('Device secret cleanup failed', {}, deviceSecretError as Error);
    }

    // 6. Cleanup expired idempotency keys (24 hour TTL). An expired in-progress reservation is
    // kept longer: deleting it while its handler still runs would let a retry run it again.
    let idempotencyKeysDeleted = 0;
    try {
      idempotencyKeysDeleted = await deleteExpiredTenantRows(
        maintenanceTargets,
        `DELETE FROM idempotency_records WHERE tenant_id = ? AND ${EXPIRED_IDEMPOTENCY_KEYS_CONDITION}`,
        (tenantId) => [tenantId, now, now - IDEMPOTENCY_RESERVATION_RETENTION_SECONDS]
      );
      log.debug('Deleted expired idempotency keys', {
        count: idempotencyKeysDeleted,
        tenantCount: maintenanceTenantIds.length,
      });
    } catch (idempotencyError) {
      // Log but don't fail - table might not exist yet
      log.warn('Idempotency keys cleanup failed (table may not exist)', {
        error: (idempotencyError as Error).message,
      });
    }

    let flowInteractionsExpired = 0;
    const flowInteractionStepsDeleted = 0;
    try {
      for (const target of maintenanceTargets) {
        for (const { adapter } of target.adapters) {
          // Expired with their screen answers removed (steps are embedded in flow_interactions.steps_json).
          flowInteractionsExpired += await expireFlowInteractions(adapter, target.tenantId, now);
        }
      }
      log.debug('Cleaned up Flow runtime interactions', {
        expired: flowInteractionsExpired,
        deletedSteps: flowInteractionStepsDeleted,
        tenantCount: maintenanceTenantIds.length,
      });
    } catch (flowRuntimeCleanupError) {
      log.warn('Flow runtime cleanup failed (table may not exist)', {
        error: (flowRuntimeCleanupError as Error).message,
      });
    }

    // Audit logs, Check API decisions and deleted users' tombstones past their retention;
    // each task records its own run and, per tenant, when it last ran.
    await runRetentionMaintenance(env, maintenanceTargets, log.module('RETENTION-MAINTENANCE'));
    // Handled admin console notices past the platform's retention (every tenant at once).
    await processScheduledAdminNoticeRetention(env, log.module('ADMIN-NOTICE-RETENTION'));
    // Notices for SAML provider certificates that expire soon (the tenants of this run).
    await processScheduledSamlCertificateNotices(
      env,
      maintenanceTargets,
      log.module('SAML-CERTIFICATE-NOTICES')
    );

    // Completed end-user credential revocation events past their 30 days (tenant metadata DB).
    await pruneScheduledEndUserCredentialRevocationEvents(
      endUserRevocationTenantIds(maintenanceTargets),
      (tenantId) => resolveEndUserRevocationMetadataAdapter(env, tenantId),
      log.module('END-USER-CREDENTIAL-REVOCATION')
    );

    log.info('Scheduled maintenance cleanup completed', {
      passwordTokensDeleted,
      deviceSecretsDeleted,
      idempotencyKeysDeleted,
      flowInteractionsExpired,
      flowInteractionStepsDeleted,
    });
    await env.AUTHRIM_CONFIG!.put(maintenancePage.cursorKey, maintenancePage.nextCursor);
  } catch (error) {
    log.error('Scheduled maintenance job failed', {}, error as Error);
    // Don't throw - we don't want to mark the cron job as failed
    // Errors are logged for monitoring
  }

  await processScheduledAdminJobQueues(env, log, { skipLoggingStorageMaintenance: true });

  await runTrackedLoggingStorageMaintenance(
    env,
    async () => ({ ...(await processLoggingStorageMaintenanceJobs(env, log)) }),
    log.module('LOGGING-STORAGE-MAINTENANCE')
  );

  await processR2StorageMaintenance(env, log.module('R2-STORAGE-MAINTENANCE'));

  try {
    await processControlPlaneDriftNotifications(env, log.module('CONTROL-DRIFT-NOTIFICATIONS'));
  } catch (notificationError) {
    log.error('Control drift notification sync failed', {}, notificationError as Error);
  }

  await runTrackedObjectArtifactCleanup(
    env,
    async () => {
      await runObjectArtifactCleanup(env, log);
      return { completed: true };
    },
    log.module('OBJECT-ARTIFACT-CLEANUP')
  );
}

const LOGGING_DELIVERY_QUEUE_NAMES = new Set([
  'LOGGING_DELIVERY_CRITICAL_QUEUE',
  'LOGGING_DELIVERY_QUEUE',
  'LOGGING_DELIVERY_BULK_QUEUE',
]);

function parseConfiguredLoggingDeliveryQueueNames(env: Env): Set<string> {
  const raw = env.LOGGING_DELIVERY_QUEUE_NAMES;
  if (!raw) {
    return new Set();
  }
  return new Set(
    raw
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
  );
}

function isLoggingDeliveryQueueName(queueName: string, env: Env): boolean {
  return (
    LOGGING_DELIVERY_QUEUE_NAMES.has(queueName) ||
    parseConfiguredLoggingDeliveryQueueNames(env).has(queueName) ||
    /(?:^|-)logging-delivery-(?:critical-|bulk-)?queue$/.test(queueName)
  );
}

async function handleQueue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  const queueName = String((batch as { queue?: unknown }).queue ?? '');
  if (isLoggingDeliveryQueueName(queueName, env)) {
    await processLoggingDeliveryQueue(
      batch,
      env,
      createLogger().module('AR-MANAGEMENT-LOGGING-DELIVERY-QUEUE')
    );
    return;
  }

  await processAuditQueue(
    batch as MessageBatch<AuditQueueMessage>,
    env,
    createLogger().module('AR-MANAGEMENT-AUDIT-QUEUE')
  );
}

// Export for Cloudflare Workers with scheduled + queue handlers
interface ManagementInternalExports {
  AccountDirectoryEntrypoint(options: {
    props: AccountDirectoryRpcProps;
  }): NonNullable<Env['ACCOUNT_DIRECTORY']>;
}

export function attachInternalAccountDirectoryBinding(
  env: Env,
  executionContext: ExecutionContext
): Env {
  if (env.ACCOUNT_DIRECTORY) return env;
  const environmentId = env.AUTHRIM_ENVIRONMENT_NAME;
  const exports = (executionContext as unknown as { exports?: Partial<ManagementInternalExports> })
    .exports;
  if (
    typeof environmentId !== 'string' ||
    !environmentId ||
    typeof exports?.AccountDirectoryEntrypoint !== 'function'
  ) {
    return env;
  }
  return {
    ...env,
    ACCOUNT_DIRECTORY: exports.AccountDirectoryEntrypoint({
      props: {
        caller: 'ar-management',
        environmentId,
        audience: 'authrim-account-directory-v1',
      },
    }),
  };
}

export function createTrackedExecutionContext(executionContext: ExecutionContext | undefined): {
  context: ExecutionContext | undefined;
  drain(): Promise<void>;
} {
  if (!executionContext) return { context: undefined, drain: async () => {} };
  const pending = new Set<Promise<unknown>>();
  const context = new Proxy(executionContext, {
    get(target, property, receiver) {
      if (property === 'waitUntil') {
        return (effect: Promise<unknown>) => {
          const tracked = Promise.resolve(effect);
          pending.add(tracked);
          target.waitUntil(tracked);
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    context,
    async drain() {
      let firstError: unknown;
      let hasFirstError = false;
      while (pending.size > 0) {
        const batch = [...pending];
        const results = await Promise.allSettled(batch);
        for (let index = 0; index < batch.length; index += 1) {
          pending.delete(batch[index]);
          const result = results[index];
          if (result.status === 'rejected' && !hasFirstError) {
            firstError = result.reason;
            hasFirstError = true;
          }
        }
      }
      if (hasFirstError) throw firstError;
    },
  };
}

async function runFetchWithCoveredDeferredEffects(
  request: Request,
  env: Env,
  executionContext: ExecutionContext | undefined,
  coverage: TenantBackupMutationCoverage | undefined
): Promise<Response> {
  if (!coverage) return app.fetch(request, env, executionContext);
  const tracked = createTrackedExecutionContext(executionContext);
  const coveredEnv = withTenantBackupMutationCoverage(env, coverage);
  let response: Response | undefined;
  let fetchError: unknown;
  let fetchFailed = false;
  try {
    response = await app.fetch(request, coveredEnv, tracked.context);
  } catch (error) {
    fetchError = error;
    fetchFailed = true;
  }
  try {
    await tracked.drain();
  } catch (error) {
    if (!fetchFailed) {
      fetchError = error;
      fetchFailed = true;
    }
  }
  if (fetchFailed) throw fetchError;
  if (!response) throw new Error('management_fetch_response_missing');
  return response;
}

/** Literal deployed capability catalog; the live verifier binds it to the Worker version. */
export const SAML_DR_WRITER_SURFACES = [
  'RuntimeSmokeEntrypoint.probeLogArchive',
  'fetch',
  'scheduled.maintenance',
  'scheduled.import-backup',
  'scheduled.ordinary',
  'queue',
  'AccountDirectoryEntrypoint.publishAccountDirectory',
  'AccountDirectoryEntrypoint.removeAccountDirectory',
  'AuthAccountProvisioningEntrypoint.listExternalIdpPiiSourceShards',
  'AuthAccountProvisioningEntrypoint.getExternalIdpRouteRemovalStatus',
  'AuthAccountProvisioningEntrypoint.removeExternalIdpRoute',
  'AuthAccountProvisioningEntrypoint.publishExternalIdpRoute',
  'AuthAccountProvisioningEntrypoint.publishAuthPasskeyRoute',
  'AuthAccountProvisioningEntrypoint.publishAuthDirectoryRoute',
  'AuthAccountProvisioningEntrypoint.publishAuthDidRoute',
  'AuthAccountProvisioningEntrypoint.getAuthAccountProvisioningStatus',
  'AuthAccountProvisioningEntrypoint.provisionAuthAccount',
  'AuthAccountProvisioningEntrypoint.provisionExternalIdpAccount',
  'AuthAccountProvisioningEntrypoint.getExternalIdpAccountProvisioningStatus',
] as const;
export const SAML_DR_COORDINATOR_SURFACES = [
  'scheduled.export-backup',
  'test.run-scheduled',
  'fetch.replication-export-control',
] as const;
export const SAML_DR_READ_ONLY_SURFACES = [
  'AdminCredentialEligibilityEntrypoint.checkAdminCredentialEligibility',
  'AuthAccountProvisioningEntrypoint.prepareAuthPasskeyRoute',
  'GuestUpgradeReadinessEntrypoint.read',
] as const;

// Export control must remain available while the source's business writers are drained.
// This isolated router authenticates its own narrow, revocable export grant on every request;
// it has no business mutation, import, login, generic Admin, or user-supplied destination route.
const replicationBackupControlApp = new Hono<{ Bindings: Env }>()
  .route('/api/replication-backups', replicationBackupMachineRouter)
  .route('/api/replication-environments', environmentReplicationMachineRouter);

export default {
  fetch(request: Request, env: Env, executionContext?: ExecutionContext) {
    const effectiveEnv = executionContext
      ? attachInternalAccountDirectoryBinding(env, executionContext)
      : env;
    const pathname = new URL(request.url).pathname;
    if (
      isReplicationBackupControlRequest(request) ||
      isEnvironmentReplicationControlRequest(request)
    ) {
      if (new URL(request.url).protocol !== 'https:')
        return new Response('HTTPS required', {
          status: 426,
          headers: { 'Cache-Control': 'no-store' },
        });
      return replicationBackupControlApp.fetch(request, effectiveEnv, executionContext);
    }
    if (env.ENABLE_SAML_DR_EXPORT === 'true') {
      // This authenticated, test-only route executes the export coordinator itself. Every other
      // HTTP route (including GET and backup control requests) remains behind writer admission.
      if (
        request.method === 'POST' &&
        pathname === '/api/admin/test/run-scheduled' &&
        env.ENABLE_TEST_ENDPOINTS === 'true'
      )
        return app.fetch(request, effectiveEnv, executionContext);
      return runSamlDrCoveredFetch(effectiveEnv, executionContext, async (covered, tracked) =>
        app.fetch(request, covered, tracked)
      );
    }
    if (
      ['GET', 'HEAD', 'OPTIONS'].includes(request.method) ||
      (pathname === '/api/admin/test/run-scheduled' && env.ENABLE_TEST_ENDPOINTS === 'true')
    ) {
      return app.fetch(request, effectiveEnv, executionContext);
    }
    return runTenantBackupCoveredMutation({
      env: effectiveEnv,
      scope: 'environment',
      run: (coverage) =>
        runFetchWithCoveredDeferredEffects(request, effectiveEnv, executionContext, coverage),
    });
  },
  scheduled: handleScheduled,
  queue(batch: MessageBatch<unknown>, env: Env, executionContext?: ExecutionContext) {
    return runSamlDrCoveredOperation(env, executionContext, (covered) =>
      handleQueue(batch, covered)
    );
  },
};
export { RuntimeSmokeEntrypoint } from '@authrim/ar-lib-core';
export { AccountDirectoryEntrypoint } from './account-directory-entrypoint';
export { AuthAccountProvisioningEntrypoint } from './auth-account-provisioning-entrypoint';
export {
  attemptImmediateAccountDirectoryPublication,
  buildInitialAccountDirectoryPublication,
  executeDurableInitialAccountDirectoryWrite,
  executeInitialAccountDirectoryWrite,
  resolveInitialAccountDirectoryWriteTargets,
} from './account-directory-producer';
export { CrossShardAccountListService } from './cross-shard-account-list';

export { AdminCredentialEligibilityEntrypoint } from './admin-credential-eligibility-entrypoint';
export { GuestUpgradeReadinessEntrypoint } from './guest-upgrade-readiness-entrypoint';
