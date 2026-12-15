import { adminFetch, API_BASE_URL } from './admin-request';

export interface ControlStorageTopology {
	environmentId: string;
	generatedAt: number;
	policy: {
		maxConcurrentProvisioning: number;
		maxReadySpares: number;
		maxD1Resources: number;
		dailyD1CreateBudget: number;
		dailyD1CreateUsed: number;
		dailyD1CreateRemaining: number;
		targetAccountCount: number;
	};
	summary: {
		providerInventoryAvailable: boolean;
		providerD1Count: number | null;
		controlManagedD1Count: number;
		tenantShardCount: number;
		lookupShardCount: number;
		activeTenantShardCount: number;
		readySpareCount: number;
		provisioningD1Count: number;
		failedD1Count: number;
		accountCount: number;
		inFlightOperationCount: number;
		blockedOperationCount: number;
	};
	tenants: Array<{
		tenantId: string;
		isolationPolicy: 'shared_pool' | 'tenant_exclusive';
		policyState: 'provisioning' | 'active' | 'migrating' | 'retired';
		accountCount: number;
		assignedShardCount: number;
	}>;
	tenantShards: Array<{
		shardId: string;
		desiredResourceId: string;
		databaseName: string;
		providerDatabaseId: string | null;
		dataRole: 'tenant_core/default' | 'tenant_core/users' | 'tenant_pii';
		allocationScope: 'shared_pool' | 'tenant_exclusive';
		ownerTenantId: string | null;
		residencyPartition: string;
		status:
			| 'requested'
			| 'provisioning'
			| 'ready'
			| 'active'
			| 'degraded'
			| 'failed'
			| 'retired'
			| 'deleting'
			| 'deleted';
		healthStatus: 'unknown' | 'healthy' | 'warning' | 'degraded' | 'unavailable' | null;
		allocationStatus: 'eligible' | 'draining' | 'full' | 'blocked' | null;
		targetAccountCount: number | null;
		allocatedAccountCount: number | null;
		observedAccountCount: number | null;
		storageBytes: number | null;
		activeAssignmentCount: number;
		createdAt: number;
		updatedAt: number;
	}>;
	lookupShards: Array<{
		lookupShardId: string;
		desiredResourceId: string;
		databaseName: string;
		providerDatabaseId: string | null;
		residencyPartition: string;
		status: 'requested' | 'provisioning' | 'ready' | 'active' | 'draining' | 'retired' | 'failed';
		capacityWeight: number;
		activeBucketCount: number;
		createdAt: number;
		updatedAt: number;
	}>;
	operations: Array<{
		operationId: string;
		tenantId: string | null;
		dataRole: 'tenant_core/default' | 'tenant_core/users' | 'tenant_pii' | 'lookup';
		databaseName: string;
		providerDatabaseId: string | null;
		provisioningState:
			| 'requested'
			| 'creating'
			| 'ready'
			| 'active'
			| 'degraded'
			| 'failed'
			| 'deleting'
			| 'deleted';
		status: ControlProvisioningStatus;
		attemptCount: number;
		lastErrorCode: string | null;
		decidedAt: number;
		createStartedAt: number | null;
		readyAt: number | null;
		updatedAt: number;
	}>;
	providerDatabases: Array<{
		databaseId: string;
		databaseName: string;
		createdAt: string | null;
		fileSizeBytes: number | null;
		managedByControl: boolean;
	}>;
}

export type WorkerInventoryDriftReviewState = 'unreviewed' | 'reviewed' | 'dismissed';

export interface WorkerInventoryDriftFinding {
	findingId: string;
	environmentId: string;
	workerScriptName: string;
	findingKind: 'actual_only';
	severity: 'warning';
	reviewState: WorkerInventoryDriftReviewState;
	notificationState: 'pending' | 'acknowledged';
	firstObservedAt: number;
	lastObservedAt: number;
	resolvedAt: null;
	notifiedAt: number | null;
}

export type ControlProvisioningStatus =
	| 'queued'
	| 'running'
	| 'waiting_retry'
	| 'succeeded'
	| 'blocked'
	| 'canceled';

export interface ControlProvisioningOperationStep {
	stepKey: string;
	displayOrder: number;
	status: ControlProvisioningStatus | 'skipped' | 'rolled_back';
	attemptCount: number;
	nextAttemptAt: number | null;
	lastErrorCode: string | null;
	observedResourceId: string | null;
	progressCurrent: number | null;
	progressTotal: number | null;
	startedAt: number | null;
	completedAt: number | null;
	updatedAt: number;
}

export interface ControlProvisioningOperation {
	operationId: string;
	operationKind: string;
	status: ControlProvisioningStatus;
	attemptCount: number;
	nextAttemptAt: number | null;
	lastErrorCode: string | null;
	createdAt: number;
	updatedAt: number;
	availableActions: Array<
		| 'retry_create_d1'
		| 'retry_apply_migrations'
		| 'retry_reconcile_worker_bindings'
		| 'restore_previous_settings'
		| 'cancel'
	>;
	steps: ControlProvisioningOperationStep[];
}

export interface ControlProvisioningAuthorityStatus {
	automaticProvisioningEnabled: boolean;
	tokenOwnership: 'none' | 'user' | 'account';
	capabilityState: 'disabled' | 'pending' | 'ready' | 'blocked';
	automaticExecutionAvailable: boolean;
	activeExecutor: 'control' | 'setup_operator';
}

export type ReleaseRolloutPhase =
	| 'idle'
	| 'database_rollout'
	| 'blocked'
	| 'awaiting_setup'
	| 'verifying'
	| 'completed';

export interface ReleaseRolloutStatus {
	operationId: string | null;
	sourceVersion: string | null;
	targetVersion: string | null;
	phase: ReleaseRolloutPhase;
	completedTargets: number;
	totalTargets: number;
	adminMutationMode: 'available' | 'read_only';
	lastErrorCode: string | null;
	updatedAt: number | null;
	blockedTargetCount: number;
	blockedTargets: ReleaseRolloutBlockedTarget[];
}

export interface ReleaseRolloutBlockedTarget {
	targetId: string;
	streamId: 'core-d1' | 'pii-d1' | 'lookup-d1';
	attemptCount: number;
	lastErrorCode: string;
	updatedAt: number;
}

export type ControlCapacityProfile = 'minimum' | 'recommended' | 'extra_headroom';
export type ControlCapacityScope = 'shared_pool' | 'tenant_exclusive';

export interface ControlCapacityProfileRequest {
	profile: ControlCapacityProfile;
	scope: ControlCapacityScope;
	tenantId: string | null;
}

export interface ControlCapacityProvisioningTarget {
	unitKey: string;
	unitIndex: number;
	workerScripts: string[];
	operationId: string;
	environmentId: string;
	dataRole: 'tenant_core/default' | 'tenant_core/users' | 'tenant_pii';
	residencyPolicyId: string;
	residencyPartition: string;
	logicalShardId: string;
	databaseName: string;
	bindingRef: string;
	readReplicationMode: 'enabled' | 'disabled';
	migrationStreamId: 'core-d1' | 'pii-d1';
}

export interface ControlCapacityProvisioningPreview extends ControlCapacityProfileRequest {
	dryRun: true;
	available: boolean;
	reasonCode: 'capacity_profile_unavailable' | 'environment_d1_limit' | null;
	capacityUnitsAdded: number;
	d1DatabasesAdded: number;
	projectedEnvironmentD1Count: number;
	targets: ControlCapacityProvisioningTarget[];
}

export interface ControlCapacityProvisioningOperation {
	operationId: string;
	status: ControlProvisioningStatus;
	attemptCount: number;
	nextAttemptAt: number | null;
	lastErrorCode: string | null;
	createdAt: number;
	updatedAt: number;
}

export interface ControlCapacityProvisioningResult {
	preview: ControlCapacityProvisioningPreview;
	operations: ControlCapacityProvisioningOperation[];
}

export type ShardCleanupAction =
	| 'quarantine'
	| 'retry_quarantine'
	| 'approve_cleanup'
	| 'retry_cleanup';

export interface ShardCleanupBinding {
	workerScriptName: string;
	bindingRef: string;
	state: 'pending' | 'removing' | 'removed' | 'blocked';
	lastErrorCode: string | null;
	updatedAt: number;
}

export interface ShardCleanupCandidate {
	environmentId: string;
	shardId: string;
	dataRole: 'tenant_core/default' | 'tenant_core/users' | 'tenant_pii';
	residencyPartition: string;
	bindingRef: string;
	databaseId: string;
	databaseName: string;
	shardStatus: 'failed' | 'retired' | 'deleting' | 'deleted';
	quarantineOperationId: string | null;
	quarantineState: 'none' | 'quarantining' | 'quarantined';
	quarantineOperationState: 'draining' | 'ready_for_cleanup' | 'blocked' | 'canceled' | null;
	denyRegistryGeneration: number | null;
	drainNotBefore: number | null;
	registryVerifiedAt: number | null;
	referencesVerifiedAt: number | null;
	cleanupOperationId: string | null;
	cleanupState:
		| 'approved'
		| 'removing_bindings'
		| 'deleting_database'
		| 'verifying_absence'
		| 'succeeded'
		| 'blocked'
		| null;
	exportMode: 'skipped' | 'manual_verified' | null;
	deleteDatabase: boolean | null;
	destructiveOperationsEnabled: boolean;
	availableActions: ShardCleanupAction[];
	bindings: ShardCleanupBinding[];
	lastErrorCode: string | null;
	createdAt: number;
	updatedAt: number;
}

export interface ShardCleanupApprovalInput {
	quarantineOperationId: string;
	confirmation: 'DELETE_RETIRED_TENANT_SHARD';
	exportMode: 'skipped' | 'manual_verified';
	exportEvidenceId: string | null;
	deleteDatabase: boolean;
}

export type TenantDisasterRecoveryState =
	| 'publishing_deny'
	| 'draining'
	| 'operator_restore_required'
	| 'verifying_restore'
	| 'reasserting_deletions'
	| 'reprojecting_lookup'
	| 'smoke_verifying'
	| 'ready_for_reactivation'
	| 'reactivating'
	| 'succeeded'
	| 'blocked'
	| 'canceled';

/** The re-run of the restored deletions (state `reasserting_deletions`). */
export interface TenantDisasterRecoveryDeletionReassert {
	reassertCursor: { afterCreatedAt: number; afterId: string };
	reassertedAccounts: number;
	deletionsReassertedAt: number | null;
	leaseActive: boolean;
}

export interface TenantDisasterRecoveryLookupProgress {
	stage:
		| 'cleanup'
		| 'retire_deleted'
		| 'account_id'
		| 'email_exact'
		| 'external_core'
		| 'external_pii'
		| 'verify';
	targetIndex: number;
	afterCreatedAt: number;
	afterId: string;
	afterRowId: number;
	projectedRows: number;
	verifiedRows: number;
	registryDigestPinned: boolean;
	leaseActive: boolean;
}

export interface TenantDisasterRecoveryTarget {
	shardId: string;
	dataRole: 'tenant_core/default' | 'tenant_core/users' | 'tenant_pii';
	residencyPartition: string;
	assignmentGeneration: number;
	shardGeneration: number;
	bindingRef: string;
	providerDatabaseId: string;
	migrationStreamId: 'core-d1' | 'pii-d1';
	releaseId: string;
	manifestDigest: string;
	restoreConfirmedAt: number | null;
	migrationVerifiedAt: number | null;
	lookupReprojectedAt: number | null;
	bindingSmokeVerifiedAt: number | null;
}

export interface TenantDisasterRecovery {
	operationId: string;
	environmentId: string;
	tenantId: string;
	state: TenantDisasterRecoveryState;
	pinnedRouteGeneration: number;
	denyRuntimeGeneration: number | null;
	denyRegistryGeneration: number | null;
	denyObservedAt: number | null;
	drainNotBefore: number | null;
	restoreReferenceRecorded: boolean;
	restoredAt: number | null;
	migrationVerifiedAt: number | null;
	lookupReprojectedAt: number | null;
	lookupReprojection: TenantDisasterRecoveryLookupProgress;
	deletionReassert: TenantDisasterRecoveryDeletionReassert;
	bindingSmokeVerifiedAt: number | null;
	reactivatedRuntimeGeneration: number | null;
	reactivatedAt: number | null;
	lastErrorCode: string | null;
	canCancel: boolean;
	canConfirmRestore: boolean;
	canVerify: boolean;
	canReactivate: boolean;
	targets: TenantDisasterRecoveryTarget[];
	createdAt: number;
	updatedAt: number;
}

interface DriftFindingListResponse {
	items: WorkerInventoryDriftFinding[];
	count: number;
}

interface DriftFindingReviewResponse {
	finding: WorkerInventoryDriftFinding;
	auditId: string;
}

const FINDING_KEYS = new Set([
	'findingId',
	'environmentId',
	'workerScriptName',
	'findingKind',
	'severity',
	'reviewState',
	'notificationState',
	'firstObservedAt',
	'lastObservedAt',
	'resolvedAt',
	'notifiedAt'
]);
const SAFE_ENVIRONMENT_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const SAFE_SCRIPT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const MAX_DATE_EPOCH_SECONDS = 8_640_000_000;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const SAFE_CAPACITY_UNIT_KEY = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/u;
const OPERATION_KEYS = new Set([
	'operationId',
	'operationKind',
	'status',
	'attemptCount',
	'nextAttemptAt',
	'lastErrorCode',
	'createdAt',
	'updatedAt',
	'availableActions',
	'steps'
]);
const OPERATION_ACTIONS = new Set([
	'retry_create_d1',
	'retry_apply_migrations',
	'retry_reconcile_worker_bindings',
	'restore_previous_settings',
	'cancel'
]);
const OPERATION_STEP_KEYS = new Set([
	'stepKey',
	'displayOrder',
	'status',
	'attemptCount',
	'nextAttemptAt',
	'lastErrorCode',
	'observedResourceId',
	'progressCurrent',
	'progressTotal',
	'startedAt',
	'completedAt',
	'updatedAt'
]);
const SHARD_CLEANUP_KEYS = new Set([
	'environmentId',
	'shardId',
	'dataRole',
	'residencyPartition',
	'bindingRef',
	'databaseId',
	'databaseName',
	'shardStatus',
	'quarantineOperationId',
	'quarantineState',
	'quarantineOperationState',
	'denyRegistryGeneration',
	'drainNotBefore',
	'registryVerifiedAt',
	'referencesVerifiedAt',
	'cleanupOperationId',
	'cleanupState',
	'exportMode',
	'deleteDatabase',
	'destructiveOperationsEnabled',
	'availableActions',
	'bindings',
	'lastErrorCode',
	'createdAt',
	'updatedAt'
]);
const SHARD_CLEANUP_BINDING_KEYS = new Set([
	'workerScriptName',
	'bindingRef',
	'state',
	'lastErrorCode',
	'updatedAt'
]);
const RELEASE_ROLLOUT_BLOCKED_TARGET_KEYS = new Set([
	'targetId',
	'streamId',
	'attemptCount',
	'lastErrorCode',
	'updatedAt'
]);
const SHARD_CLEANUP_ACTIONS = new Set([
	'quarantine',
	'retry_quarantine',
	'approve_cleanup',
	'retry_cleanup'
]);
const TENANT_DR_KEYS = new Set([
	'operationId',
	'environmentId',
	'tenantId',
	'state',
	'pinnedRouteGeneration',
	'denyRuntimeGeneration',
	'denyRegistryGeneration',
	'denyObservedAt',
	'drainNotBefore',
	'restoreReferenceRecorded',
	'restoredAt',
	'migrationVerifiedAt',
	'lookupReprojectedAt',
	'lookupReprojection',
	'deletionReassert',
	'bindingSmokeVerifiedAt',
	'reactivatedRuntimeGeneration',
	'reactivatedAt',
	'lastErrorCode',
	'canCancel',
	'canConfirmRestore',
	'canVerify',
	'canReactivate',
	'targets',
	'createdAt',
	'updatedAt'
]);
const TENANT_DR_REASSERT_KEYS = new Set([
	'reassertCursor',
	'reassertedAccounts',
	'deletionsReassertedAt',
	'leaseActive'
]);
const TENANT_DR_REASSERT_CURSOR_KEYS = new Set(['afterCreatedAt', 'afterId']);
const TENANT_DR_LOOKUP_KEYS = new Set([
	'stage',
	'targetIndex',
	'afterCreatedAt',
	'afterId',
	'afterRowId',
	'projectedRows',
	'verifiedRows',
	'registryDigestPinned',
	'leaseActive'
]);
const TENANT_DR_TARGET_KEYS = new Set([
	'shardId',
	'dataRole',
	'residencyPartition',
	'assignmentGeneration',
	'shardGeneration',
	'bindingRef',
	'providerDatabaseId',
	'migrationStreamId',
	'releaseId',
	'manifestDigest',
	'restoreConfirmedAt',
	'migrationVerifiedAt',
	'lookupReprojectedAt',
	'bindingSmokeVerifiedAt'
]);
const TENANT_DR_STATES = new Set([
	'publishing_deny',
	'draining',
	'operator_restore_required',
	'verifying_restore',
	'reasserting_deletions',
	'reprojecting_lookup',
	'smoke_verifying',
	'ready_for_reactivation',
	'reactivating',
	'succeeded',
	'blocked',
	'canceled'
]);
const TENANT_DR_LOOKUP_STAGES = new Set([
	'cleanup',
	'retire_deleted',
	'account_id',
	'email_exact',
	'external_core',
	'external_pii',
	'verify'
]);
const SHARD_QUARANTINE_STATES = new Set(['draining', 'ready_for_cleanup', 'blocked', 'canceled']);
const SHARD_CLEANUP_STATES = new Set([
	'approved',
	'removing_bindings',
	'deleting_database',
	'verifying_absence',
	'succeeded',
	'blocked'
]);
const SAFE_D1_BINDING = /^[A-Z][A-Z0-9_]*_TDB_[A-Z0-9_]{1,123}$/u;
const SAFE_DATABASE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u;
const CAPACITY_PREVIEW_KEYS = new Set([
	'dryRun',
	'profile',
	'scope',
	'tenantId',
	'available',
	'reasonCode',
	'capacityUnitsAdded',
	'd1DatabasesAdded',
	'projectedEnvironmentD1Count',
	'targets'
]);
const CAPACITY_TARGET_KEYS = new Set([
	'unitKey',
	'unitIndex',
	'workerScripts',
	'operationId',
	'environmentId',
	'dataRole',
	'residencyPolicyId',
	'residencyPartition',
	'logicalShardId',
	'databaseName',
	'bindingRef',
	'readReplicationMode',
	'migrationStreamId'
]);
const CAPACITY_OPERATION_KEYS = new Set([
	'operationId',
	'status',
	'attemptCount',
	'nextAttemptAt',
	'lastErrorCode',
	'createdAt',
	'updatedAt'
]);
const RELEASE_ROLLOUT_KEYS = new Set([
	'operationId',
	'sourceVersion',
	'targetVersion',
	'phase',
	'completedTargets',
	'totalTargets',
	'blockedTargetCount',
	'blockedTargets',
	'adminMutationMode',
	'lastErrorCode',
	'updatedAt'
]);
const RELEASE_ROLLOUT_PHASES = new Set([
	'idle',
	'database_rollout',
	'blocked',
	'awaiting_setup',
	'verifying',
	'completed'
]);
const SAFE_PRODUCT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const STORAGE_TOPOLOGY_KEYS = new Set([
	'environmentId',
	'generatedAt',
	'policy',
	'summary',
	'tenants',
	'tenantShards',
	'lookupShards',
	'operations',
	'providerDatabases'
]);
const STORAGE_POLICY_KEYS = new Set([
	'maxConcurrentProvisioning',
	'maxReadySpares',
	'maxD1Resources',
	'dailyD1CreateBudget',
	'dailyD1CreateUsed',
	'dailyD1CreateRemaining',
	'targetAccountCount'
]);
const STORAGE_SUMMARY_KEYS = new Set([
	'providerInventoryAvailable',
	'providerD1Count',
	'controlManagedD1Count',
	'tenantShardCount',
	'lookupShardCount',
	'activeTenantShardCount',
	'readySpareCount',
	'provisioningD1Count',
	'failedD1Count',
	'accountCount',
	'inFlightOperationCount',
	'blockedOperationCount'
]);
const STORAGE_TENANT_KEYS = new Set([
	'tenantId',
	'isolationPolicy',
	'policyState',
	'accountCount',
	'assignedShardCount'
]);
const STORAGE_TENANT_SHARD_KEYS = new Set([
	'shardId',
	'desiredResourceId',
	'databaseName',
	'providerDatabaseId',
	'dataRole',
	'allocationScope',
	'ownerTenantId',
	'residencyPartition',
	'status',
	'healthStatus',
	'allocationStatus',
	'targetAccountCount',
	'allocatedAccountCount',
	'observedAccountCount',
	'storageBytes',
	'activeAssignmentCount',
	'createdAt',
	'updatedAt'
]);
const STORAGE_LOOKUP_SHARD_KEYS = new Set([
	'lookupShardId',
	'desiredResourceId',
	'databaseName',
	'providerDatabaseId',
	'residencyPartition',
	'status',
	'capacityWeight',
	'activeBucketCount',
	'createdAt',
	'updatedAt'
]);
const STORAGE_OPERATION_KEYS = new Set([
	'operationId',
	'tenantId',
	'dataRole',
	'databaseName',
	'providerDatabaseId',
	'provisioningState',
	'status',
	'attemptCount',
	'lastErrorCode',
	'decidedAt',
	'createStartedAt',
	'readyAt',
	'updatedAt'
]);
const STORAGE_PROVIDER_DATABASE_KEYS = new Set([
	'databaseId',
	'databaseName',
	'createdAt',
	'fileSizeBytes',
	'managedByControl'
]);

export class ControlPlaneApiError extends Error {
	constructor(
		public readonly status: number,
		message: string
	) {
		super(message);
		this.name = 'ControlPlaneApiError';
	}
}

async function responseJson<T>(response: Response): Promise<T> {
	const body = (await response.json().catch(() => null)) as
		| (Partial<T> & { error?: string; error_description?: string })
		| null;
	if (!response.ok || !body) {
		throw new ControlPlaneApiError(
			response.status,
			body?.error_description ?? body?.error ?? 'CONTROL_PLANE_REQUEST_FAILED'
		);
	}
	return body as T;
}

function invalidResponse(): never {
	throw new ControlPlaneApiError(502, 'CONTROL_PLANE_RESPONSE_INVALID');
}

function parseReleaseRolloutResponse(value: unknown): { rollout: ReleaseRolloutStatus } {
	if (
		!isExactRecord(value, new Set(['rollout'])) ||
		!isExactRecord(value.rollout, RELEASE_ROLLOUT_KEYS)
	) {
		invalidResponse();
	}
	const rollout = value.rollout;
	if (
		(rollout.operationId !== null &&
			(typeof rollout.operationId !== 'string' || !SAFE_ID.test(rollout.operationId))) ||
		(rollout.sourceVersion !== null &&
			(typeof rollout.sourceVersion !== 'string' ||
				!SAFE_PRODUCT_VERSION.test(rollout.sourceVersion))) ||
		(rollout.targetVersion !== null &&
			(typeof rollout.targetVersion !== 'string' ||
				!SAFE_PRODUCT_VERSION.test(rollout.targetVersion))) ||
		typeof rollout.phase !== 'string' ||
		!RELEASE_ROLLOUT_PHASES.has(rollout.phase) ||
		!Number.isSafeInteger(rollout.completedTargets) ||
		(rollout.completedTargets as number) < 0 ||
		!Number.isSafeInteger(rollout.totalTargets) ||
		(rollout.totalTargets as number) < (rollout.completedTargets as number) ||
		!['available', 'read_only'].includes(String(rollout.adminMutationMode)) ||
		(rollout.lastErrorCode !== null &&
			(typeof rollout.lastErrorCode !== 'string' || !SAFE_ID.test(rollout.lastErrorCode))) ||
		(rollout.updatedAt !== null &&
			(!Number.isSafeInteger(rollout.updatedAt) ||
				(rollout.updatedAt as number) <= 0 ||
				(rollout.updatedAt as number) > MAX_DATE_EPOCH_SECONDS)) ||
		!Number.isSafeInteger(rollout.blockedTargetCount) ||
		(rollout.blockedTargetCount as number) < 0 ||
		!Array.isArray(rollout.blockedTargets) ||
		rollout.blockedTargets.length > 100 ||
		rollout.blockedTargets.length > (rollout.blockedTargetCount as number) ||
		rollout.blockedTargets.some(
			(target) =>
				!isExactRecord(target, RELEASE_ROLLOUT_BLOCKED_TARGET_KEYS) ||
				typeof target.targetId !== 'string' ||
				!SAFE_ID.test(target.targetId) ||
				!['core-d1', 'pii-d1', 'lookup-d1'].includes(String(target.streamId)) ||
				!Number.isSafeInteger(target.attemptCount) ||
				(target.attemptCount as number) < 0 ||
				typeof target.lastErrorCode !== 'string' ||
				!SAFE_ID.test(target.lastErrorCode) ||
				!Number.isSafeInteger(target.updatedAt) ||
				(target.updatedAt as number) <= 0 ||
				(target.updatedAt as number) > MAX_DATE_EPOCH_SECONDS
		)
	) {
		invalidResponse();
	}
	return { rollout: rollout as unknown as ReleaseRolloutStatus };
}

function isExactRecord(
	value: unknown,
	keys: ReadonlySet<string>
): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === 'object' &&
		!Array.isArray(value) &&
		Object.keys(value).length === keys.size &&
		Object.keys(value).every((key) => keys.has(key))
	);
}

function parseFinding(value: unknown): WorkerInventoryDriftFinding {
	if (!isExactRecord(value, FINDING_KEYS)) invalidResponse();
	if (
		typeof value.environmentId !== 'string' ||
		!SAFE_ENVIRONMENT_ID.test(value.environmentId) ||
		typeof value.workerScriptName !== 'string' ||
		!SAFE_SCRIPT_NAME.test(value.workerScriptName) ||
		value.findingId !== `drift:${value.environmentId}:actual_only:${value.workerScriptName}` ||
		value.findingKind !== 'actual_only' ||
		value.severity !== 'warning' ||
		!['unreviewed', 'reviewed', 'dismissed'].includes(String(value.reviewState)) ||
		!['pending', 'acknowledged'].includes(String(value.notificationState)) ||
		!Number.isSafeInteger(value.firstObservedAt) ||
		(value.firstObservedAt as number) <= 0 ||
		(value.firstObservedAt as number) > MAX_DATE_EPOCH_SECONDS ||
		!Number.isSafeInteger(value.lastObservedAt) ||
		(value.lastObservedAt as number) < (value.firstObservedAt as number) ||
		(value.lastObservedAt as number) > MAX_DATE_EPOCH_SECONDS ||
		value.resolvedAt !== null ||
		(value.notifiedAt !== null &&
			(!Number.isSafeInteger(value.notifiedAt) ||
				(value.notifiedAt as number) < (value.firstObservedAt as number) ||
				(value.notifiedAt as number) > MAX_DATE_EPOCH_SECONDS))
	) {
		invalidResponse();
	}
	return value as unknown as WorkerInventoryDriftFinding;
}

function parseListResponse(value: unknown): DriftFindingListResponse {
	if (!isExactRecord(value, new Set(['items', 'count'])) || !Array.isArray(value.items)) {
		invalidResponse();
	}
	if (value.items.length > 100 || value.count !== value.items.length) invalidResponse();
	const items = value.items.map(parseFinding);
	if (new Set(items.map((item) => item.findingId)).size !== items.length) invalidResponse();
	return { items, count: items.length };
}

function parseReviewResponse(value: unknown): DriftFindingReviewResponse {
	if (
		!isExactRecord(value, new Set(['finding', 'auditId'])) ||
		typeof value.auditId !== 'string' ||
		value.auditId.length === 0 ||
		value.auditId.length > 256
	) {
		invalidResponse();
	}
	return { finding: parseFinding(value.finding), auditId: value.auditId };
}

function isSafeEpoch(value: unknown, nullable = false): boolean {
	return (
		(nullable && value === null) ||
		(Number.isSafeInteger(value) &&
			(value as number) > 0 &&
			(value as number) <= MAX_DATE_EPOCH_SECONDS)
	);
}

function isSafeCode(value: unknown): boolean {
	return value === null || (typeof value === 'string' && SAFE_ID.test(value));
}

function parseOperation(value: unknown, expectedOperationId: string): ControlProvisioningOperation {
	if (!isExactRecord(value, OPERATION_KEYS)) invalidResponse();
	if (
		value.operationId !== expectedOperationId ||
		typeof value.operationKind !== 'string' ||
		!SAFE_ID.test(value.operationKind) ||
		!['queued', 'running', 'waiting_retry', 'succeeded', 'blocked', 'canceled'].includes(
			String(value.status)
		) ||
		!Number.isSafeInteger(value.attemptCount) ||
		(value.attemptCount as number) < 0 ||
		!isSafeEpoch(value.nextAttemptAt, true) ||
		!isSafeCode(value.lastErrorCode) ||
		!isSafeEpoch(value.createdAt) ||
		!isSafeEpoch(value.updatedAt) ||
		(value.updatedAt as number) < (value.createdAt as number) ||
		!Array.isArray(value.availableActions) ||
		value.availableActions.length > OPERATION_ACTIONS.size ||
		value.availableActions.some(
			(action) => typeof action !== 'string' || !OPERATION_ACTIONS.has(action)
		) ||
		new Set(value.availableActions).size !== value.availableActions.length ||
		!Array.isArray(value.steps) ||
		value.steps.length > 64
	) {
		invalidResponse();
	}
	const steps = value.steps.map((candidate) => {
		if (!isExactRecord(candidate, OPERATION_STEP_KEYS)) invalidResponse();
		if (
			typeof candidate.stepKey !== 'string' ||
			!SAFE_ID.test(candidate.stepKey) ||
			!Number.isSafeInteger(candidate.displayOrder) ||
			(candidate.displayOrder as number) < 0 ||
			(candidate.displayOrder as number) > 10_000 ||
			![
				'queued',
				'running',
				'waiting_retry',
				'succeeded',
				'blocked',
				'canceled',
				'skipped',
				'rolled_back'
			].includes(String(candidate.status)) ||
			!Number.isSafeInteger(candidate.attemptCount) ||
			(candidate.attemptCount as number) < 0 ||
			!isSafeEpoch(candidate.nextAttemptAt, true) ||
			!isSafeCode(candidate.lastErrorCode) ||
			(candidate.observedResourceId !== null &&
				(typeof candidate.observedResourceId !== 'string' ||
					!SAFE_ID.test(candidate.observedResourceId))) ||
			(candidate.progressCurrent !== null &&
				(!Number.isSafeInteger(candidate.progressCurrent) ||
					(candidate.progressCurrent as number) < 0)) ||
			(candidate.progressTotal !== null &&
				(!Number.isSafeInteger(candidate.progressTotal) ||
					(candidate.progressTotal as number) < 0)) ||
			(candidate.progressCurrent !== null &&
				candidate.progressTotal !== null &&
				(candidate.progressCurrent as number) > (candidate.progressTotal as number)) ||
			!isSafeEpoch(candidate.startedAt, true) ||
			!isSafeEpoch(candidate.completedAt, true) ||
			!isSafeEpoch(candidate.updatedAt)
		) {
			invalidResponse();
		}
		return candidate as unknown as ControlProvisioningOperationStep;
	});
	if (
		new Set(steps.map((step) => step.stepKey)).size !== steps.length ||
		new Set(steps.map((step) => step.displayOrder)).size !== steps.length
	) {
		invalidResponse();
	}
	const actions = value.availableActions as string[];
	if (
		(value.status !== 'blocked' && actions.length > 0) ||
		(actions.includes('retry_create_d1') &&
			!steps.some((step) => step.stepKey === 'create_d1' && step.status === 'blocked')) ||
		(actions.includes('retry_apply_migrations') &&
			!steps.some((step) => step.stepKey === 'apply_migrations' && step.status === 'blocked')) ||
		(actions.includes('retry_reconcile_worker_bindings') &&
			!steps.some(
				(step) => step.stepKey === 'reconcile_worker_bindings' && step.status === 'blocked'
			)) ||
		(actions.includes('restore_previous_settings') &&
			!steps.some(
				(step) =>
					['reconcile_worker_bindings', 'smoke_bindings', 'stabilize_bindings'].includes(
						step.stepKey
					) && step.status === 'blocked'
			)) ||
		(actions.includes('cancel') && value.operationKind !== 'provision_shard')
	) {
		invalidResponse();
	}
	return { ...(value as unknown as Omit<ControlProvisioningOperation, 'steps'>), steps };
}

function parseOperationResponse(
	value: unknown,
	expectedOperationId: string
): { operation: ControlProvisioningOperation } {
	if (!isExactRecord(value, new Set(['operation']))) invalidResponse();
	return { operation: parseOperation(value.operation, expectedOperationId) };
}

function parseOperationMutationResponse(
	value: unknown,
	expectedOperationId: string
): { operation: ControlProvisioningOperation; auditId: string } {
	if (
		!isExactRecord(value, new Set(['operation', 'auditId'])) ||
		typeof value.auditId !== 'string' ||
		value.auditId.length < 1 ||
		value.auditId.length > 256
	) {
		invalidResponse();
	}
	return {
		operation: parseOperation(value.operation, expectedOperationId),
		auditId: value.auditId
	};
}

function parseShardCleanupCandidate(value: unknown): ShardCleanupCandidate {
	if (!isExactRecord(value, SHARD_CLEANUP_KEYS)) invalidResponse();
	if (
		typeof value.environmentId !== 'string' ||
		!SAFE_ENVIRONMENT_ID.test(value.environmentId) ||
		typeof value.shardId !== 'string' ||
		!SAFE_ID.test(value.shardId) ||
		typeof value.dataRole !== 'string' ||
		!['tenant_core/default', 'tenant_core/users', 'tenant_pii'].includes(value.dataRole) ||
		typeof value.residencyPartition !== 'string' ||
		!SAFE_ID.test(value.residencyPartition) ||
		typeof value.bindingRef !== 'string' ||
		!SAFE_D1_BINDING.test(value.bindingRef) ||
		typeof value.databaseId !== 'string' ||
		!SAFE_ID.test(value.databaseId) ||
		typeof value.databaseName !== 'string' ||
		!SAFE_DATABASE_NAME.test(value.databaseName) ||
		typeof value.shardStatus !== 'string' ||
		!['failed', 'retired', 'deleting', 'deleted'].includes(value.shardStatus) ||
		typeof value.quarantineState !== 'string' ||
		!['none', 'quarantining', 'quarantined'].includes(value.quarantineState) ||
		(value.quarantineOperationId !== null &&
			(typeof value.quarantineOperationId !== 'string' ||
				!SAFE_ID.test(value.quarantineOperationId))) ||
		(value.quarantineOperationState !== null &&
			(typeof value.quarantineOperationState !== 'string' ||
				!SHARD_QUARANTINE_STATES.has(value.quarantineOperationState))) ||
		(value.denyRegistryGeneration !== null &&
			(!Number.isSafeInteger(value.denyRegistryGeneration) ||
				(value.denyRegistryGeneration as number) < 0)) ||
		!isSafeEpoch(value.drainNotBefore, true) ||
		!isSafeEpoch(value.registryVerifiedAt, true) ||
		!isSafeEpoch(value.referencesVerifiedAt, true) ||
		(value.cleanupOperationId !== null &&
			(typeof value.cleanupOperationId !== 'string' || !SAFE_ID.test(value.cleanupOperationId))) ||
		(value.cleanupState !== null &&
			(typeof value.cleanupState !== 'string' || !SHARD_CLEANUP_STATES.has(value.cleanupState))) ||
		(value.exportMode !== null &&
			(typeof value.exportMode !== 'string' ||
				!['skipped', 'manual_verified'].includes(value.exportMode))) ||
		(value.deleteDatabase !== null && typeof value.deleteDatabase !== 'boolean') ||
		typeof value.destructiveOperationsEnabled !== 'boolean' ||
		!Array.isArray(value.availableActions) ||
		value.availableActions.length > SHARD_CLEANUP_ACTIONS.size ||
		value.availableActions.some(
			(action) => typeof action !== 'string' || !SHARD_CLEANUP_ACTIONS.has(action)
		) ||
		new Set(value.availableActions).size !== value.availableActions.length ||
		!Array.isArray(value.bindings) ||
		value.bindings.length > 64 ||
		!isSafeCode(value.lastErrorCode) ||
		!isSafeEpoch(value.createdAt) ||
		!isSafeEpoch(value.updatedAt) ||
		(value.updatedAt as number) < (value.createdAt as number)
	) {
		invalidResponse();
	}
	const bindings = value.bindings.map((candidate) => {
		if (!isExactRecord(candidate, SHARD_CLEANUP_BINDING_KEYS)) invalidResponse();
		if (
			typeof candidate.workerScriptName !== 'string' ||
			!SAFE_SCRIPT_NAME.test(candidate.workerScriptName) ||
			candidate.bindingRef !== value.bindingRef ||
			typeof candidate.state !== 'string' ||
			!['pending', 'removing', 'removed', 'blocked'].includes(candidate.state) ||
			!isSafeCode(candidate.lastErrorCode) ||
			!isSafeEpoch(candidate.updatedAt)
		) {
			invalidResponse();
		}
		return candidate as unknown as ShardCleanupBinding;
	});
	if (new Set(bindings.map((binding) => binding.workerScriptName)).size !== bindings.length) {
		invalidResponse();
	}
	const actions = value.availableActions as string[];
	if (
		(value.quarantineState === 'none' &&
			(value.quarantineOperationId !== null ||
				value.quarantineOperationState !== null ||
				value.denyRegistryGeneration !== null ||
				value.drainNotBefore !== null)) ||
		(value.quarantineState !== 'none' &&
			(value.quarantineOperationId === null || value.quarantineOperationState === null)) ||
		(value.cleanupOperationId === null) !== (value.cleanupState === null) ||
		(value.cleanupOperationId === null &&
			(value.exportMode !== null || value.deleteDatabase !== null || bindings.length > 0)) ||
		(value.shardStatus === 'deleted' && value.cleanupState !== 'succeeded') ||
		(actions.includes('quarantine') && value.quarantineState !== 'none') ||
		(actions.includes('retry_quarantine') && value.quarantineOperationState !== 'blocked') ||
		(actions.includes('approve_cleanup') &&
			value.quarantineOperationState !== 'ready_for_cleanup') ||
		(actions.includes('retry_cleanup') && value.cleanupState !== 'blocked')
	) {
		invalidResponse();
	}
	return { ...(value as unknown as ShardCleanupCandidate), bindings };
}

function parseShardCleanupListResponse(value: unknown): {
	items: ShardCleanupCandidate[];
	count: number;
} {
	if (!isExactRecord(value, new Set(['items', 'count'])) || !Array.isArray(value.items)) {
		invalidResponse();
	}
	if (value.items.length > 100 || value.count !== value.items.length) invalidResponse();
	const items = value.items.map(parseShardCleanupCandidate);
	if (new Set(items.map((item) => item.shardId)).size !== items.length) invalidResponse();
	return { items, count: items.length };
}

function parseShardCleanupResponse(value: unknown): { candidate: ShardCleanupCandidate } {
	if (!isExactRecord(value, new Set(['candidate']))) invalidResponse();
	return { candidate: parseShardCleanupCandidate(value.candidate) };
}

function parseShardCleanupMutationResponse(value: unknown): {
	candidate: ShardCleanupCandidate;
	auditId: string;
} {
	if (
		!isExactRecord(value, new Set(['candidate', 'auditId'])) ||
		typeof value.auditId !== 'string' ||
		value.auditId.length < 1 ||
		value.auditId.length > 256
	) {
		invalidResponse();
	}
	return { candidate: parseShardCleanupCandidate(value.candidate), auditId: value.auditId };
}

function isNonNegativeSafeInteger(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) > 0;
}

function parseTenantDisasterRecovery(
	value: unknown,
	expectedOperationId?: string
): TenantDisasterRecovery {
	if (!isExactRecord(value, TENANT_DR_KEYS)) invalidResponse();
	if (!isExactRecord(value.lookupReprojection, TENANT_DR_LOOKUP_KEYS)) invalidResponse();
	const lookup = value.lookupReprojection;
	if (!isExactRecord(value.deletionReassert, TENANT_DR_REASSERT_KEYS)) invalidResponse();
	const reassert = value.deletionReassert;
	if (!isExactRecord(reassert.reassertCursor, TENANT_DR_REASSERT_CURSOR_KEYS)) invalidResponse();
	const reassertCursor = reassert.reassertCursor;
	if (
		!isNonNegativeSafeInteger(reassertCursor.afterCreatedAt) ||
		typeof reassertCursor.afterId !== 'string' ||
		reassertCursor.afterId.length > 256 ||
		!isNonNegativeSafeInteger(reassert.reassertedAccounts) ||
		!isSafeEpoch(reassert.deletionsReassertedAt, true) ||
		typeof reassert.leaseActive !== 'boolean'
	) {
		invalidResponse();
	}
	if (
		typeof value.operationId !== 'string' ||
		!SAFE_ID.test(value.operationId) ||
		(expectedOperationId !== undefined && value.operationId !== expectedOperationId) ||
		typeof value.environmentId !== 'string' ||
		!SAFE_ENVIRONMENT_ID.test(value.environmentId) ||
		typeof value.tenantId !== 'string' ||
		!SAFE_ID.test(value.tenantId) ||
		typeof value.state !== 'string' ||
		!TENANT_DR_STATES.has(value.state) ||
		!isPositiveSafeInteger(value.pinnedRouteGeneration) ||
		(value.denyRuntimeGeneration !== null && !isPositiveSafeInteger(value.denyRuntimeGeneration)) ||
		(value.denyRegistryGeneration !== null &&
			!isPositiveSafeInteger(value.denyRegistryGeneration)) ||
		!isSafeEpoch(value.denyObservedAt, true) ||
		!isSafeEpoch(value.drainNotBefore, true) ||
		typeof value.restoreReferenceRecorded !== 'boolean' ||
		!isSafeEpoch(value.restoredAt, true) ||
		!isSafeEpoch(value.migrationVerifiedAt, true) ||
		!isSafeEpoch(value.lookupReprojectedAt, true) ||
		!isSafeEpoch(value.bindingSmokeVerifiedAt, true) ||
		(value.reactivatedRuntimeGeneration !== null &&
			!isPositiveSafeInteger(value.reactivatedRuntimeGeneration)) ||
		!isSafeEpoch(value.reactivatedAt, true) ||
		!isSafeCode(value.lastErrorCode) ||
		typeof value.canCancel !== 'boolean' ||
		typeof value.canConfirmRestore !== 'boolean' ||
		typeof value.canVerify !== 'boolean' ||
		typeof value.canReactivate !== 'boolean' ||
		!isSafeEpoch(value.createdAt) ||
		!isSafeEpoch(value.updatedAt) ||
		(value.updatedAt as number) < (value.createdAt as number) ||
		typeof lookup.stage !== 'string' ||
		!TENANT_DR_LOOKUP_STAGES.has(lookup.stage) ||
		!isNonNegativeSafeInteger(lookup.targetIndex) ||
		!isNonNegativeSafeInteger(lookup.afterCreatedAt) ||
		typeof lookup.afterId !== 'string' ||
		lookup.afterId.length > 128 ||
		!isNonNegativeSafeInteger(lookup.afterRowId) ||
		!isNonNegativeSafeInteger(lookup.projectedRows) ||
		!isNonNegativeSafeInteger(lookup.verifiedRows) ||
		typeof lookup.registryDigestPinned !== 'boolean' ||
		typeof lookup.leaseActive !== 'boolean' ||
		!Array.isArray(value.targets) ||
		value.targets.length === 0 ||
		value.targets.length > 64
	) {
		invalidResponse();
	}
	const targets = value.targets.map((candidate) => {
		if (!isExactRecord(candidate, TENANT_DR_TARGET_KEYS)) invalidResponse();
		if (
			typeof candidate.shardId !== 'string' ||
			!SAFE_ID.test(candidate.shardId) ||
			!['tenant_core/default', 'tenant_core/users', 'tenant_pii'].includes(
				String(candidate.dataRole)
			) ||
			typeof candidate.residencyPartition !== 'string' ||
			!SAFE_ID.test(candidate.residencyPartition) ||
			!isPositiveSafeInteger(candidate.assignmentGeneration) ||
			!isPositiveSafeInteger(candidate.shardGeneration) ||
			typeof candidate.bindingRef !== 'string' ||
			!SAFE_ID.test(candidate.bindingRef) ||
			typeof candidate.providerDatabaseId !== 'string' ||
			!SAFE_ID.test(candidate.providerDatabaseId) ||
			!['core-d1', 'pii-d1'].includes(String(candidate.migrationStreamId)) ||
			typeof candidate.releaseId !== 'string' ||
			!SAFE_ID.test(candidate.releaseId) ||
			typeof candidate.manifestDigest !== 'string' ||
			!/^[a-f0-9]{64}$/u.test(candidate.manifestDigest) ||
			!isSafeEpoch(candidate.restoreConfirmedAt, true) ||
			!isSafeEpoch(candidate.migrationVerifiedAt, true) ||
			!isSafeEpoch(candidate.lookupReprojectedAt, true) ||
			!isSafeEpoch(candidate.bindingSmokeVerifiedAt, true)
		) {
			invalidResponse();
		}
		return candidate as unknown as TenantDisasterRecoveryTarget;
	});
	if (new Set(targets.map((target) => target.shardId)).size !== targets.length) invalidResponse();
	return {
		...(value as unknown as Omit<
			TenantDisasterRecovery,
			'lookupReprojection' | 'deletionReassert' | 'targets'
		>),
		lookupReprojection: lookup as unknown as TenantDisasterRecoveryLookupProgress,
		deletionReassert: reassert as unknown as TenantDisasterRecoveryDeletionReassert,
		targets
	};
}

function parseTenantDisasterRecoveryResponse(
	value: unknown,
	expectedOperationId?: string
): { recovery: TenantDisasterRecovery } {
	if (!isExactRecord(value, new Set(['recovery']))) invalidResponse();
	return { recovery: parseTenantDisasterRecovery(value.recovery, expectedOperationId) };
}

function parseTenantDisasterRecoveryMutationResponse(
	value: unknown,
	expectedOperationId?: string
): { recovery: TenantDisasterRecovery; auditId?: string } {
	if (
		!isExactRecord(value, new Set(['recovery'])) &&
		!isExactRecord(value, new Set(['recovery', 'auditId']))
	) {
		invalidResponse();
	}
	if (
		'auditId' in value &&
		(typeof value.auditId !== 'string' || value.auditId.length < 1 || value.auditId.length > 256)
	) {
		invalidResponse();
	}
	return {
		recovery: parseTenantDisasterRecovery(value.recovery, expectedOperationId),
		...('auditId' in value ? { auditId: value.auditId as string } : {})
	};
}

function assertSafeShardId(shardId: string): void {
	if (!SAFE_ID.test(shardId)) {
		throw new ControlPlaneApiError(400, 'CONTROL_PLANE_SHARD_CLEANUP_INVALID_REQUEST');
	}
}

function parseProvisioningAuthorityResponse(value: unknown): {
	authority: ControlProvisioningAuthorityStatus;
} {
	if (!isExactRecord(value, new Set(['authority']))) invalidResponse();
	const authority = value.authority;
	if (
		!isExactRecord(
			authority,
			new Set([
				'automaticProvisioningEnabled',
				'tokenOwnership',
				'capabilityState',
				'automaticExecutionAvailable',
				'activeExecutor'
			])
		) ||
		typeof authority.automaticProvisioningEnabled !== 'boolean' ||
		!['none', 'user', 'account'].includes(String(authority.tokenOwnership)) ||
		!['disabled', 'pending', 'ready', 'blocked'].includes(String(authority.capabilityState)) ||
		typeof authority.automaticExecutionAvailable !== 'boolean' ||
		!['control', 'setup_operator'].includes(String(authority.activeExecutor)) ||
		authority.automaticExecutionAvailable !== (authority.activeExecutor === 'control')
	) {
		invalidResponse();
	}
	return { authority: authority as unknown as ControlProvisioningAuthorityStatus };
}

function assertCapacityRequest(request: ControlCapacityProfileRequest): void {
	if (
		!['minimum', 'recommended', 'extra_headroom'].includes(request.profile) ||
		!['shared_pool', 'tenant_exclusive'].includes(request.scope) ||
		(request.tenantId !== null && !SAFE_ID.test(request.tenantId)) ||
		(request.scope === 'shared_pool' && request.tenantId !== null) ||
		(request.scope === 'tenant_exclusive' && request.tenantId === null)
	) {
		throw new ControlPlaneApiError(400, 'CONTROL_PLANE_CAPACITY_INVALID_REQUEST');
	}
}

function parseCapacityPreview(
	value: unknown,
	expected: ControlCapacityProfileRequest
): ControlCapacityProvisioningPreview {
	if (!isExactRecord(value, CAPACITY_PREVIEW_KEYS) || !Array.isArray(value.targets)) {
		invalidResponse();
	}
	if (
		value.dryRun !== true ||
		value.profile !== expected.profile ||
		value.scope !== expected.scope ||
		value.tenantId !== expected.tenantId ||
		typeof value.available !== 'boolean' ||
		![null, 'capacity_profile_unavailable', 'environment_d1_limit'].includes(
			value.reasonCode as string | null
		) ||
		!Number.isSafeInteger(value.capacityUnitsAdded) ||
		(value.capacityUnitsAdded as number) < 0 ||
		!Number.isSafeInteger(value.d1DatabasesAdded) ||
		(value.d1DatabasesAdded as number) < 0 ||
		!Number.isSafeInteger(value.projectedEnvironmentD1Count) ||
		(value.projectedEnvironmentD1Count as number) < 0 ||
		(value.available === true) !== (value.reasonCode === null)
	) {
		invalidResponse();
	}
	const targets = value.targets.map((target) => {
		if (!isExactRecord(target, CAPACITY_TARGET_KEYS) || !Array.isArray(target.workerScripts)) {
			invalidResponse();
		}
		if (
			typeof target.unitKey !== 'string' ||
			!SAFE_CAPACITY_UNIT_KEY.test(target.unitKey) ||
			!Number.isSafeInteger(target.unitIndex) ||
			(target.unitIndex as number) < 1 ||
			target.workerScripts.length < 1 ||
			target.workerScripts.some(
				(script) => typeof script !== 'string' || !SAFE_SCRIPT_NAME.test(script)
			) ||
			new Set(target.workerScripts).size !== target.workerScripts.length ||
			typeof target.operationId !== 'string' ||
			!SAFE_ID.test(target.operationId) ||
			typeof target.environmentId !== 'string' ||
			!SAFE_ID.test(target.environmentId) ||
			!['tenant_core/default', 'tenant_core/users', 'tenant_pii'].includes(
				String(target.dataRole)
			) ||
			typeof target.residencyPolicyId !== 'string' ||
			!SAFE_ID.test(target.residencyPolicyId) ||
			typeof target.residencyPartition !== 'string' ||
			!SAFE_ID.test(target.residencyPartition) ||
			typeof target.logicalShardId !== 'string' ||
			!SAFE_ID.test(target.logicalShardId) ||
			typeof target.databaseName !== 'string' ||
			!SAFE_DATABASE_NAME.test(target.databaseName) ||
			typeof target.bindingRef !== 'string' ||
			!SAFE_D1_BINDING.test(target.bindingRef) ||
			!['enabled', 'disabled'].includes(String(target.readReplicationMode)) ||
			!['core-d1', 'pii-d1'].includes(String(target.migrationStreamId)) ||
			(target.dataRole === 'tenant_pii') !== (target.migrationStreamId === 'pii-d1')
		) {
			invalidResponse();
		}
		return target as unknown as ControlCapacityProvisioningTarget;
	});
	if (
		value.d1DatabasesAdded !== targets.length ||
		new Set(targets.map((target) => target.operationId)).size !== targets.length
	) {
		invalidResponse();
	}
	return { ...(value as unknown as ControlCapacityProvisioningPreview), targets };
}

function parseCapacityOperation(value: unknown): ControlCapacityProvisioningOperation {
	if (
		!isExactRecord(value, CAPACITY_OPERATION_KEYS) ||
		typeof value.operationId !== 'string' ||
		!SAFE_ID.test(value.operationId) ||
		!['queued', 'running', 'waiting_retry', 'succeeded', 'blocked', 'canceled'].includes(
			String(value.status)
		) ||
		!Number.isSafeInteger(value.attemptCount) ||
		(value.attemptCount as number) < 0 ||
		!isSafeEpoch(value.nextAttemptAt, true) ||
		!isSafeCode(value.lastErrorCode) ||
		!isSafeEpoch(value.createdAt) ||
		!isSafeEpoch(value.updatedAt) ||
		(value.updatedAt as number) < (value.createdAt as number)
	) {
		invalidResponse();
	}
	return value as unknown as ControlCapacityProvisioningOperation;
}

function parseCapacityPreviewResponse(
	value: unknown,
	request: ControlCapacityProfileRequest
): { preview: ControlCapacityProvisioningPreview } {
	if (!isExactRecord(value, new Set(['preview']))) invalidResponse();
	return { preview: parseCapacityPreview(value.preview, request) };
}

function parseCapacityMutationResponse(
	value: unknown,
	request: ControlCapacityProfileRequest
): { result: ControlCapacityProvisioningResult; auditId: string } {
	if (
		!isExactRecord(value, new Set(['result', 'auditId'])) ||
		typeof value.auditId !== 'string' ||
		!SAFE_ID.test(value.auditId) ||
		!isExactRecord(value.result, new Set(['preview', 'operations'])) ||
		!Array.isArray(value.result.operations)
	) {
		invalidResponse();
	}
	const preview = parseCapacityPreview(value.result.preview, request);
	const operations = value.result.operations.map(parseCapacityOperation);
	const expectedIds = new Set(preview.targets.map((target) => target.operationId));
	if (
		operations.length !== expectedIds.size ||
		new Set(operations.map((operation) => operation.operationId)).size !== operations.length ||
		operations.some((operation) => !expectedIds.has(operation.operationId))
	) {
		invalidResponse();
	}
	return { result: { preview, operations }, auditId: value.auditId };
}

function topologyNullableCount(value: unknown): boolean {
	return value === null || isNonNegativeSafeInteger(value);
}

function topologyNullableId(value: unknown): boolean {
	return value === null || (typeof value === 'string' && SAFE_ID.test(value));
}

function parseStorageTopologyResponse(value: unknown): { topology: ControlStorageTopology } {
	if (!isExactRecord(value, new Set(['topology']))) invalidResponse();
	const topology = value.topology;
	if (
		!isExactRecord(topology, STORAGE_TOPOLOGY_KEYS) ||
		typeof topology.environmentId !== 'string' ||
		!SAFE_ENVIRONMENT_ID.test(topology.environmentId) ||
		!isNonNegativeSafeInteger(topology.generatedAt) ||
		!isExactRecord(topology.policy, STORAGE_POLICY_KEYS) ||
		Object.values(topology.policy).some((entry) => !isNonNegativeSafeInteger(entry)) ||
		!isExactRecord(topology.summary, STORAGE_SUMMARY_KEYS) ||
		typeof topology.summary.providerInventoryAvailable !== 'boolean' ||
		!topologyNullableCount(topology.summary.providerD1Count) ||
		Object.entries(topology.summary).some(
			([key, entry]) =>
				key !== 'providerInventoryAvailable' &&
				key !== 'providerD1Count' &&
				!isNonNegativeSafeInteger(entry)
		) ||
		topology.summary.providerInventoryAvailable !== (topology.summary.providerD1Count !== null) ||
		!Array.isArray(topology.tenants) ||
		topology.tenants.length > 1000 ||
		!Array.isArray(topology.tenantShards) ||
		topology.tenantShards.length > 1000 ||
		!Array.isArray(topology.lookupShards) ||
		topology.lookupShards.length > 1000 ||
		!Array.isArray(topology.operations) ||
		topology.operations.length > 100 ||
		!Array.isArray(topology.providerDatabases) ||
		topology.providerDatabases.length > 1000
	) {
		invalidResponse();
	}
	if (
		topology.policy.dailyD1CreateRemaining !==
		Math.max(
			0,
			Number(topology.policy.dailyD1CreateBudget) - Number(topology.policy.dailyD1CreateUsed)
		)
	) {
		invalidResponse();
	}
	for (const candidate of topology.tenants) {
		if (
			!isExactRecord(candidate, STORAGE_TENANT_KEYS) ||
			typeof candidate.tenantId !== 'string' ||
			!SAFE_ID.test(candidate.tenantId) ||
			!['shared_pool', 'tenant_exclusive'].includes(String(candidate.isolationPolicy)) ||
			!['provisioning', 'active', 'migrating', 'retired'].includes(String(candidate.policyState)) ||
			!isNonNegativeSafeInteger(candidate.accountCount) ||
			!isNonNegativeSafeInteger(candidate.assignedShardCount)
		) {
			invalidResponse();
		}
	}
	for (const candidate of topology.tenantShards) {
		if (
			!isExactRecord(candidate, STORAGE_TENANT_SHARD_KEYS) ||
			typeof candidate.shardId !== 'string' ||
			!SAFE_ID.test(candidate.shardId) ||
			typeof candidate.desiredResourceId !== 'string' ||
			!SAFE_ID.test(candidate.desiredResourceId) ||
			typeof candidate.databaseName !== 'string' ||
			!SAFE_DATABASE_NAME.test(candidate.databaseName) ||
			!topologyNullableId(candidate.providerDatabaseId) ||
			!['tenant_core/default', 'tenant_core/users', 'tenant_pii'].includes(
				String(candidate.dataRole)
			) ||
			!['shared_pool', 'tenant_exclusive'].includes(String(candidate.allocationScope)) ||
			!topologyNullableId(candidate.ownerTenantId) ||
			(candidate.allocationScope === 'shared_pool' && candidate.ownerTenantId !== null) ||
			(candidate.allocationScope === 'tenant_exclusive' && candidate.ownerTenantId === null) ||
			typeof candidate.residencyPartition !== 'string' ||
			!SAFE_ID.test(candidate.residencyPartition) ||
			![
				'requested',
				'provisioning',
				'ready',
				'active',
				'degraded',
				'failed',
				'retired',
				'deleting',
				'deleted'
			].includes(String(candidate.status)) ||
			(candidate.healthStatus !== null &&
				!['unknown', 'healthy', 'warning', 'degraded', 'unavailable'].includes(
					String(candidate.healthStatus)
				)) ||
			(candidate.allocationStatus !== null &&
				!['eligible', 'draining', 'full', 'blocked'].includes(
					String(candidate.allocationStatus)
				)) ||
			!topologyNullableCount(candidate.targetAccountCount) ||
			!topologyNullableCount(candidate.allocatedAccountCount) ||
			!topologyNullableCount(candidate.observedAccountCount) ||
			!topologyNullableCount(candidate.storageBytes) ||
			!isNonNegativeSafeInteger(candidate.activeAssignmentCount) ||
			!isNonNegativeSafeInteger(candidate.createdAt) ||
			!isNonNegativeSafeInteger(candidate.updatedAt)
		) {
			invalidResponse();
		}
	}
	for (const candidate of topology.lookupShards) {
		if (
			!isExactRecord(candidate, STORAGE_LOOKUP_SHARD_KEYS) ||
			typeof candidate.lookupShardId !== 'string' ||
			!SAFE_ID.test(candidate.lookupShardId) ||
			typeof candidate.desiredResourceId !== 'string' ||
			!SAFE_ID.test(candidate.desiredResourceId) ||
			typeof candidate.databaseName !== 'string' ||
			!SAFE_DATABASE_NAME.test(candidate.databaseName) ||
			!topologyNullableId(candidate.providerDatabaseId) ||
			typeof candidate.residencyPartition !== 'string' ||
			!SAFE_ID.test(candidate.residencyPartition) ||
			!['requested', 'provisioning', 'ready', 'active', 'draining', 'retired', 'failed'].includes(
				String(candidate.status)
			) ||
			typeof candidate.capacityWeight !== 'number' ||
			!Number.isFinite(candidate.capacityWeight) ||
			candidate.capacityWeight <= 0 ||
			!isNonNegativeSafeInteger(candidate.activeBucketCount) ||
			!isNonNegativeSafeInteger(candidate.createdAt) ||
			!isNonNegativeSafeInteger(candidate.updatedAt)
		) {
			invalidResponse();
		}
	}
	for (const candidate of topology.operations) {
		if (
			!isExactRecord(candidate, STORAGE_OPERATION_KEYS) ||
			typeof candidate.operationId !== 'string' ||
			!SAFE_ID.test(candidate.operationId) ||
			!topologyNullableId(candidate.tenantId) ||
			!['tenant_core/default', 'tenant_core/users', 'tenant_pii', 'lookup'].includes(
				String(candidate.dataRole)
			) ||
			typeof candidate.databaseName !== 'string' ||
			!SAFE_DATABASE_NAME.test(candidate.databaseName) ||
			!topologyNullableId(candidate.providerDatabaseId) ||
			![
				'requested',
				'creating',
				'ready',
				'active',
				'degraded',
				'failed',
				'deleting',
				'deleted'
			].includes(String(candidate.provisioningState)) ||
			!['queued', 'running', 'waiting_retry', 'succeeded', 'blocked', 'canceled'].includes(
				String(candidate.status)
			) ||
			!isNonNegativeSafeInteger(candidate.attemptCount) ||
			(candidate.lastErrorCode !== null &&
				(typeof candidate.lastErrorCode !== 'string' || !SAFE_ID.test(candidate.lastErrorCode))) ||
			!isNonNegativeSafeInteger(candidate.decidedAt) ||
			!topologyNullableCount(candidate.createStartedAt) ||
			!topologyNullableCount(candidate.readyAt) ||
			!isNonNegativeSafeInteger(candidate.updatedAt)
		) {
			invalidResponse();
		}
	}
	for (const candidate of topology.providerDatabases) {
		if (
			!isExactRecord(candidate, STORAGE_PROVIDER_DATABASE_KEYS) ||
			typeof candidate.databaseId !== 'string' ||
			!SAFE_ID.test(candidate.databaseId) ||
			typeof candidate.databaseName !== 'string' ||
			!SAFE_DATABASE_NAME.test(candidate.databaseName) ||
			(candidate.createdAt !== null &&
				(typeof candidate.createdAt !== 'string' || candidate.createdAt.length > 64)) ||
			!topologyNullableCount(candidate.fileSizeBytes) ||
			typeof candidate.managedByControl !== 'boolean'
		) {
			invalidResponse();
		}
	}
	if (
		topology.summary.providerD1Count !== null &&
		topology.summary.providerD1Count !== topology.providerDatabases.length
	) {
		invalidResponse();
	}
	return { topology: topology as unknown as ControlStorageTopology };
}

export const adminControlPlaneAPI = {
	async getReleaseRolloutStatus(): Promise<{ rollout: ReleaseRolloutStatus }> {
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/release-rollout`,
			{ skipTenantHeader: true }
		);
		return parseReleaseRolloutResponse(await responseJson<unknown>(response));
	},

	async retryReleaseRolloutTarget(
		operationId: string,
		targetId: string
	): Promise<{ rollout: ReleaseRolloutStatus; auditId: string }> {
		if (!SAFE_ID.test(operationId) || !SAFE_ID.test(targetId)) {
			throw new ControlPlaneApiError(400, 'CONTROL_PLANE_RELEASE_ROLLOUT_RETRY_INVALID_REQUEST');
		}
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/release-rollout/${encodeURIComponent(operationId)}/targets/${encodeURIComponent(targetId)}/retry`,
			{ method: 'POST', skipTenantHeader: true }
		);
		const value = await responseJson<unknown>(response);
		if (
			!isExactRecord(value, new Set(['rollout', 'auditId'])) ||
			typeof value.auditId !== 'string' ||
			!SAFE_ID.test(value.auditId)
		) {
			invalidResponse();
		}
		return {
			...parseReleaseRolloutResponse({ rollout: value.rollout }),
			auditId: value.auditId
		};
	},

	async previewCapacity(
		request: ControlCapacityProfileRequest
	): Promise<{ preview: ControlCapacityProvisioningPreview }> {
		assertCapacityRequest(request);
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/capacity/preview`,
			{
				method: 'POST',
				includeJsonContentType: true,
				skipTenantHeader: true,
				body: JSON.stringify(request)
			}
		);
		return parseCapacityPreviewResponse(await responseJson<unknown>(response), request);
	},

	async requestCapacity(
		request: ControlCapacityProfileRequest
	): Promise<{ result: ControlCapacityProvisioningResult; auditId: string }> {
		assertCapacityRequest(request);
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/capacity/requests`,
			{
				method: 'POST',
				includeJsonContentType: true,
				skipTenantHeader: true,
				body: JSON.stringify(request)
			}
		);
		return parseCapacityMutationResponse(await responseJson<unknown>(response), request);
	},

	async getProvisioningAuthorityStatus(): Promise<{
		authority: ControlProvisioningAuthorityStatus;
	}> {
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/provisioning-authority`,
			{ skipTenantHeader: true }
		);
		return parseProvisioningAuthorityResponse(await responseJson<unknown>(response));
	},

	async getStorageTopology(): Promise<{ topology: ControlStorageTopology }> {
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/storage-topology`,
			{ skipTenantHeader: true }
		);
		return parseStorageTopologyResponse(await responseJson<unknown>(response));
	},

	async getProvisioningOperation(
		operationId: string
	): Promise<{ operation: ControlProvisioningOperation }> {
		if (!SAFE_ID.test(operationId)) {
			throw new ControlPlaneApiError(400, 'CONTROL_PLANE_OPERATION_INVALID_REQUEST');
		}
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/operations/${encodeURIComponent(operationId)}`,
			{ skipTenantHeader: true }
		);
		return parseOperationResponse(await responseJson<unknown>(response), operationId);
	},

	async retryProvisioningOperationStep(
		operationId: string,
		stepKey: 'create_d1' | 'apply_migrations' | 'reconcile_worker_bindings'
	): Promise<{ operation: ControlProvisioningOperation; auditId: string }> {
		if (!SAFE_ID.test(operationId)) {
			throw new ControlPlaneApiError(400, 'CONTROL_PLANE_OPERATION_RETRY_INVALID_REQUEST');
		}
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/operations/${encodeURIComponent(operationId)}/retry-step`,
			{
				method: 'POST',
				includeJsonContentType: true,
				skipTenantHeader: true,
				body: JSON.stringify({ stepKey })
			}
		);
		return parseOperationMutationResponse(await responseJson<unknown>(response), operationId);
	},

	async cancelProvisioningOperation(
		operationId: string
	): Promise<{ operation: ControlProvisioningOperation; auditId: string }> {
		if (!SAFE_ID.test(operationId)) {
			throw new ControlPlaneApiError(400, 'CONTROL_PLANE_OPERATION_CANCEL_INVALID_REQUEST');
		}
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/operations/${encodeURIComponent(operationId)}/cancel`,
			{
				method: 'POST',
				skipTenantHeader: true
			}
		);
		return parseOperationMutationResponse(await responseJson<unknown>(response), operationId);
	},

	async restoreProvisioningOperationPreviousSettings(
		operationId: string
	): Promise<{ operation: ControlProvisioningOperation; auditId: string }> {
		if (!SAFE_ID.test(operationId)) {
			throw new ControlPlaneApiError(400, 'CONTROL_PLANE_OPERATION_RESTORE_INVALID_REQUEST');
		}
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/operations/${encodeURIComponent(operationId)}/restore-previous-settings`,
			{
				method: 'POST',
				skipTenantHeader: true
			}
		);
		return parseOperationMutationResponse(await responseJson<unknown>(response), operationId);
	},

	async startTenantDisasterRecovery(
		tenantId: string,
		idempotencyKey: string
	): Promise<{ recovery: TenantDisasterRecovery; auditId: string }> {
		if (!SAFE_ID.test(tenantId) || !SAFE_ID.test(idempotencyKey)) {
			throw new ControlPlaneApiError(400, 'CONTROL_PLANE_TENANT_DR_INVALID_REQUEST');
		}
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/tenant-recovery`,
			{
				method: 'POST',
				includeJsonContentType: true,
				skipTenantHeader: true,
				headers: { 'Idempotency-Key': idempotencyKey },
				body: JSON.stringify({ tenantId, confirmation: `START_TENANT_RECOVERY:${tenantId}` })
			}
		);
		const result = parseTenantDisasterRecoveryMutationResponse(
			await responseJson<unknown>(response)
		);
		if (!result.auditId) invalidResponse();
		return result as { recovery: TenantDisasterRecovery; auditId: string };
	},

	async getTenantDisasterRecovery(
		operationId: string
	): Promise<{ recovery: TenantDisasterRecovery }> {
		if (!SAFE_ID.test(operationId)) {
			throw new ControlPlaneApiError(400, 'CONTROL_PLANE_TENANT_DR_INVALID_REQUEST');
		}
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/tenant-recovery/${encodeURIComponent(operationId)}`,
			{ skipTenantHeader: true }
		);
		return parseTenantDisasterRecoveryResponse(await responseJson<unknown>(response), operationId);
	},

	async confirmTenantDisasterRecoveryRestore(
		operationId: string,
		input: { restoreReference: string; restoredAt: number; tenantId: string },
		idempotencyKey: string
	): Promise<{ recovery: TenantDisasterRecovery; auditId: string }> {
		if (
			!SAFE_ID.test(operationId) ||
			!SAFE_ID.test(input.tenantId) ||
			!SAFE_ID.test(idempotencyKey) ||
			input.restoreReference.length < 1 ||
			input.restoreReference.length > 512 ||
			Array.from(input.restoreReference).some((character) => character.charCodeAt(0) < 0x20) ||
			!isPositiveSafeInteger(input.restoredAt)
		) {
			throw new ControlPlaneApiError(400, 'CONTROL_PLANE_TENANT_DR_INVALID_REQUEST');
		}
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/tenant-recovery/${encodeURIComponent(operationId)}/confirm-restore`,
			{
				method: 'POST',
				includeJsonContentType: true,
				skipTenantHeader: true,
				headers: { 'Idempotency-Key': idempotencyKey },
				body: JSON.stringify({
					restoreReference: input.restoreReference,
					restoredAt: input.restoredAt,
					confirmation: `RESTORE_COMPLETED:${input.tenantId}`
				})
			}
		);
		const result = parseTenantDisasterRecoveryMutationResponse(
			await responseJson<unknown>(response),
			operationId
		);
		if (!result.auditId) invalidResponse();
		return result as { recovery: TenantDisasterRecovery; auditId: string };
	},

	async verifyTenantDisasterRecoveryMigration(
		operationId: string
	): Promise<{ recovery: TenantDisasterRecovery; auditId: string }> {
		if (!SAFE_ID.test(operationId)) {
			throw new ControlPlaneApiError(400, 'CONTROL_PLANE_TENANT_DR_INVALID_REQUEST');
		}
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/tenant-recovery/${encodeURIComponent(operationId)}/verify`,
			{
				method: 'POST',
				includeJsonContentType: true,
				skipTenantHeader: true,
				body: JSON.stringify({ stage: 'migration' })
			}
		);
		const result = parseTenantDisasterRecoveryMutationResponse(
			await responseJson<unknown>(response),
			operationId
		);
		if (!result.auditId) invalidResponse();
		return result as { recovery: TenantDisasterRecovery; auditId: string };
	},

	async reactivateTenantDisasterRecovery(
		operationId: string,
		tenantId: string,
		idempotencyKey: string
	): Promise<{ recovery: TenantDisasterRecovery; auditId: string }> {
		if (!SAFE_ID.test(operationId) || !SAFE_ID.test(tenantId) || !SAFE_ID.test(idempotencyKey)) {
			throw new ControlPlaneApiError(400, 'CONTROL_PLANE_TENANT_DR_INVALID_REQUEST');
		}
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/tenant-recovery/${encodeURIComponent(operationId)}/reactivate`,
			{
				method: 'POST',
				includeJsonContentType: true,
				skipTenantHeader: true,
				headers: { 'Idempotency-Key': idempotencyKey },
				body: JSON.stringify({ confirmation: `REACTIVATE_RECOVERED_TENANT:${tenantId}` })
			}
		);
		const result = parseTenantDisasterRecoveryMutationResponse(
			await responseJson<unknown>(response),
			operationId
		);
		if (!result.auditId) invalidResponse();
		return result as { recovery: TenantDisasterRecovery; auditId: string };
	},

	async listShardCleanupCandidates(): Promise<{
		items: ShardCleanupCandidate[];
		count: number;
	}> {
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/shard-cleanup`,
			{
				skipTenantHeader: true
			}
		);
		return parseShardCleanupListResponse(await responseJson<unknown>(response));
	},

	async getShardCleanupCandidate(shardId: string): Promise<{ candidate: ShardCleanupCandidate }> {
		assertSafeShardId(shardId);
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/shard-cleanup/${encodeURIComponent(shardId)}`,
			{ skipTenantHeader: true }
		);
		return parseShardCleanupResponse(await responseJson<unknown>(response));
	},

	async quarantineShard(shardId: string): Promise<{
		candidate: ShardCleanupCandidate;
		auditId: string;
	}> {
		assertSafeShardId(shardId);
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/shard-cleanup/${encodeURIComponent(shardId)}/quarantine`,
			{
				method: 'POST',
				includeJsonContentType: true,
				skipTenantHeader: true,
				body: '{}'
			}
		);
		return parseShardCleanupMutationResponse(await responseJson<unknown>(response));
	},

	async retryShardQuarantine(
		shardId: string,
		quarantineOperationId: string
	): Promise<{ candidate: ShardCleanupCandidate; auditId: string }> {
		assertSafeShardId(shardId);
		if (!SAFE_ID.test(quarantineOperationId)) {
			throw new ControlPlaneApiError(400, 'CONTROL_PLANE_SHARD_CLEANUP_INVALID_REQUEST');
		}
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/shard-cleanup/${encodeURIComponent(shardId)}/retry-quarantine`,
			{
				method: 'POST',
				includeJsonContentType: true,
				skipTenantHeader: true,
				body: JSON.stringify({ quarantineOperationId })
			}
		);
		return parseShardCleanupMutationResponse(await responseJson<unknown>(response));
	},

	async approveShardCleanup(
		shardId: string,
		input: ShardCleanupApprovalInput
	): Promise<{ candidate: ShardCleanupCandidate; auditId: string }> {
		assertSafeShardId(shardId);
		if (
			!SAFE_ID.test(input.quarantineOperationId) ||
			input.confirmation !== 'DELETE_RETIRED_TENANT_SHARD' ||
			(input.exportMode === 'manual_verified' &&
				(input.exportEvidenceId === null || !SAFE_ID.test(input.exportEvidenceId))) ||
			(input.exportMode === 'skipped' && input.exportEvidenceId !== null)
		) {
			throw new ControlPlaneApiError(400, 'CONTROL_PLANE_SHARD_CLEANUP_INVALID_REQUEST');
		}
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/shard-cleanup/${encodeURIComponent(shardId)}/approve`,
			{
				method: 'POST',
				includeJsonContentType: true,
				skipTenantHeader: true,
				body: JSON.stringify(input)
			}
		);
		return parseShardCleanupMutationResponse(await responseJson<unknown>(response));
	},

	async retryShardCleanup(
		shardId: string,
		cleanupOperationId: string
	): Promise<{ candidate: ShardCleanupCandidate; auditId: string }> {
		assertSafeShardId(shardId);
		if (!SAFE_ID.test(cleanupOperationId)) {
			throw new ControlPlaneApiError(400, 'CONTROL_PLANE_SHARD_CLEANUP_INVALID_REQUEST');
		}
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/shard-cleanup/${encodeURIComponent(shardId)}/retry-cleanup`,
			{
				method: 'POST',
				includeJsonContentType: true,
				skipTenantHeader: true,
				body: JSON.stringify({ cleanupOperationId })
			}
		);
		return parseShardCleanupMutationResponse(await responseJson<unknown>(response));
	},

	async listDriftFindings(): Promise<DriftFindingListResponse> {
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/drift-findings`,
			{ skipTenantHeader: true }
		);
		return parseListResponse(await responseJson<unknown>(response));
	},

	async reviewDriftFinding(
		findingId: string,
		disposition: 'reviewed' | 'dismissed'
	): Promise<DriftFindingReviewResponse> {
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/platform/control-plane/drift-findings/${encodeURIComponent(findingId)}/review`,
			{
				method: 'POST',
				includeJsonContentType: true,
				skipTenantHeader: true,
				body: JSON.stringify({ disposition })
			}
		);
		return parseReviewResponse(await responseJson<unknown>(response));
	}
};
