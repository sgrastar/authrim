/**
 * Audit Log Utility
 *
 * This module provides utilities for creating audit log entries to track
 * admin operations for compliance and security monitoring.
 *
 * Key features:
 * - Non-blocking: Failures don't stop the main operation
 * - Severity levels: info, warning, critical
 * - Critical operations logged to console for immediate visibility
 */

import type { Context } from 'hono';
import type { Env } from '../types/env';
import type { AuditLogEntry } from '../types/admin';
import { generateSecureRandomString } from './crypto';
import { createLogger } from './logger';
import {
  auditTargetFromBackendConfig,
  buildAuditStorageConfigFromProfile,
  createAuditService,
  resolveAuditEventFailureBehavior,
  type EventCategory,
  type EventResult,
  type EventSeverity,
  type IAuditService,
  normalizeAuditStorageRoutingTargets,
  resolveAuditRoutingTargets,
  resolveAuditRetention,
  calculateRetentionUntil,
  DEFAULT_PII_CONFIG,
  type AuditRetentionSource,
  type AuditStorageRoutingRule,
  type TenantPIIConfig,
} from '../services/audit';
import { resolveTenantAuditProfileFromEnv } from '../services/runtime-profile-resolver';
import { getCachedAnonymizedUserId } from '../services/audit/anonymized-user-id-cache';
import {
  mirrorableResourceId,
  resolveAnonymizedUserIdFromEnv,
  resolveAuditClientId,
  resolveAuditSessionRef,
  resolveAuditSubjectUserId,
  sessionDigest,
} from './audit-log-subject';
import {
  createLogIcebergPolicySnapshotObjectStore,
  LOG_ICEBERG_POLICY_PREFIX,
} from '../services/log-iceberg-policy-artifacts';
import type { AuditProfile, AuditTarget } from '../types/runtime-profile';
import { BUILTIN_RUNTIME_PROFILES, DEFAULT_AUDIT_PROFILE_ID } from '../types/runtime-profile';
import {
  RuntimeLoggingPolicySnapshotMemoryCache,
  loadPublishedRuntimeLoggingPolicySnapshot,
  resolveLoggingPolicy,
  type LoggingFallbackPolicy,
  type LoggingPolicyAssignment,
  type LoggingPolicyLane,
  type LoggingPolicyScopeType,
  type ResolvedLoggingPolicy,
} from '@authrim/ar-lib-logging/policies';
import type { LoggingDestination } from '@authrim/ar-lib-logging/destinations';
import type { LogPlane, LogType } from '@authrim/ar-lib-logging/contract';

import { settingsStorageKey } from './settings-manager';
import { readStoredTenantPIIConfig } from './pii-config';
import {
  AUDIT_ROUTING_CATEGORY,
  AUDIT_ROUTING_RULES_KEY,
  LEGACY_AUDIT_ROUTING_RULES_KV_KEY,
} from '../types/settings/audit-routing';

const log = createLogger().module('AUDIT_LOG');
const KV_KEY_ROUTING_RULES = LEGACY_AUDIT_ROUTING_RULES_KV_KEY;
const RUNTIME_LOGGING_POLICY_CACHE_TTL_MS = 60_000;
const runtimeLoggingPolicySnapshotCache =
  new RuntimeLoggingPolicySnapshotMemoryCache<RuntimeLoggingPolicySnapshotPayload>({
    ttlMs: RUNTIME_LOGGING_POLICY_CACHE_TTL_MS,
    maxEntries: 256,
  });
let runtimeLoggingPolicySnapshotCacheNamespaceCounter = 0;
const runtimeLoggingPolicySnapshotCacheNamespaces = new WeakMap<object, string>();
const runtimeLoggingPolicySnapshotMissCache = new WeakMap<object, Map<string, number>>();
const auditRoutingRulesCache = new WeakMap<
  KVNamespace,
  { rules: AuditStorageRoutingRule[]; expiresAt: number }
>();

export class AuditLogDeliveryError extends Error {
  constructor(
    message: string,
    readonly action: string,
    readonly tenantId: string
  ) {
    super(message);
    this.name = 'AuditLogDeliveryError';
  }
}

export function requireAuditTenantId(tenantId: string | undefined, action: string): string | null {
  const normalized = tenantId?.trim();
  if (!normalized) {
    log.error('Cannot create audit log: tenantId is required', { action });
    return null;
  }
  return normalized;
}

function isFailClosedAuditAction(action: string): boolean {
  return resolveAuditEventFailureBehavior(action).behavior === 'fail_closed_or_strong_retry';
}

export interface CreateAuditLogOptions {
  /** The request's ExecutionContext.waitUntil, which keeps after-response work alive. */
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface LegacyAuditLogWriteInput {
  id: string;
  tenantId: string;
  userId?: string | null;
  action: string;
  resource: string;
  resourceId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  metadata: string;
  severity: AuditLogEntry['severity'];
  createdAt: number;
}

export function getUnifiedAuditService(env: Env): IAuditService {
  return createAuditService({
    env,
    configKv: env.AUTHRIM_CONFIG,
    logger: log.module('AUDIT'),
    resolveAuditProfile: async (tenantId) => await resolveTenantAuditProfileFromEnv(env, tenantId),
    resolveDeliveryPlan: async (input) => resolveAuditDeliveryPlanFromEnv(env, input),
  });
}

export function mapLegacySeverity(severity: AuditLogEntry['severity']): EventSeverity {
  if (severity === 'warning') {
    return 'warn';
  }
  return severity;
}

// Legacy audit actions are loosely structured, so use a heuristic based on
// action prefix first and resource second to keep event_category stable enough
// for filtering without forcing a breaking rename of all existing actions.
export function mapLegacyAuditCategory(action: string, resource: string): EventCategory {
  const prefix = action.split(/[._]/)[0];

  if (prefix === 'auth' || prefix === 'login' || prefix === 'logout' || prefix === 'passkey') {
    return 'auth';
  }
  if (prefix === 'token' || resource === 'token') {
    return 'token';
  }
  if (prefix === 'consent' || resource === 'consent') {
    return 'consent';
  }
  if (prefix === 'user' || resource === 'user') {
    return 'user';
  }
  if (prefix === 'client' || resource === 'client') {
    return 'client';
  }
  if (prefix === 'admin' || resource === 'admin') {
    return 'admin';
  }
  if (
    prefix === 'security' ||
    resource === 'signing_keys' ||
    resource === 'rate_limit' ||
    resource === 'ip_allowlist'
  ) {
    return 'security';
  }
  if (prefix === 'system' || resource === 'system') {
    return 'system';
  }
  return 'audit';
}

function parseLegacyMetadata(metadata: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(metadata) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Keep raw metadata as-is when it is not valid JSON.
  }

  return { raw_metadata: metadata };
}

const EVENT_RESULTS: ReadonlySet<string> = new Set<EventResult>(['success', 'failure', 'partial']);
// error_code is a column outside the details sanitizer, so only a code-shaped value goes there.
const AUDIT_ERROR_CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/u;

/**
 * The outcome of a legacy audit entry: a `result` its data states, else a failure for a failed
 * action (`auth.passkey.failed`, `auth.email_code.send_failed`), else a success.
 */
export function mapLegacyAuditResult(
  action: string,
  metadata: Record<string, unknown>
): EventResult {
  if (typeof metadata.result === 'string' && EVENT_RESULTS.has(metadata.result)) {
    return metadata.result as EventResult;
  }
  // Mapping Set saves state their outcome as 'saved' / 'failed'.
  if (metadata.result === 'failed') return 'failure';
  const outcome = action.split('.').pop() ?? '';
  return outcome === 'failed' || outcome.endsWith('_failed') ? 'failure' : 'success';
}

/** The error code an unsuccessful entry carries (`errorCode`, or `error_code` in snake_case data). */
export function mapLegacyAuditErrorCode(
  result: EventResult,
  metadata: Record<string, unknown>
): string | undefined {
  if (result === 'success') return undefined;
  const code = metadata.errorCode ?? metadata.error_code;
  return typeof code === 'string' && AUDIT_ERROR_CODE_PATTERN.test(code) ? code : undefined;
}

async function resolveAuditBackpressure(
  env: Env,
  tenantId: string
): Promise<NonNullable<AuditProfile['backpressure']>['mode']> {
  try {
    return (
      (await resolveTenantAuditProfileFromEnv(env, tenantId)).backpressure?.mode ?? 'event_class'
    );
  } catch {
    return 'event_class';
  }
}

/**
 * Whether a failed write of this action must fail the operation, under the tenant's audit
 * profile: its backpressure mode can make every action fail closed. A profile that cannot be
 * read leaves the action's own class in force, as the core audit write does.
 */
export async function isTenantAuditActionFailClosed(
  env: Env,
  tenantId: string,
  action: string
): Promise<boolean> {
  return (
    resolveAuditEventFailureBehavior(action, await resolveAuditBackpressure(env, tenantId))
      .behavior === 'fail_closed_or_strong_retry'
  );
}

async function resolveFinalAnonymizedUserId(
  env: Env,
  tenantId: string,
  userId: string | undefined
): Promise<string | undefined> {
  if (!userId) return undefined;
  const cached = getCachedAnonymizedUserId(tenantId, userId);
  if (cached) return cached;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return (
      (await Promise.race([
        resolveAnonymizedUserIdFromEnv(env, tenantId, userId),
        new Promise<undefined>((resolve) => {
          timeout = setTimeout(() => resolve(undefined), 2000);
        }),
      ])) ?? undefined
    );
  } catch (error) {
    log.warn('Audit subject lookup unavailable; writing the finalized unlinked event', {
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return undefined;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

/**
 * The request's waitUntil, or undefined where the context has none (Hono throws on reading
 * executionCtx outside a Workers request: tests, local tools).
 */
export function getWaitUntilFromContext(
  c: Context<{ Bindings: Env }>
): CreateAuditLogOptions['waitUntil'] {
  let executionCtx: { waitUntil(promise: Promise<unknown>): void } | undefined;
  try {
    executionCtx = c.executionCtx;
  } catch {
    return undefined;
  }
  return executionCtx ? (promise) => executionCtx.waitUntil(promise) : undefined;
}

function getRequestIdFromContext(c: Context<{ Bindings: Env }>): string | undefined {
  const contextRequestId = (c as unknown as { get(key: string): unknown }).get('requestId');
  if (typeof contextRequestId === 'string' && contextRequestId.length > 0) {
    return contextRequestId;
  }

  return c.req.header('X-Request-Id') || c.req.header('X-Correlation-Id') || undefined;
}

export function getAdminProxyMetadataFromContext(
  c: Context<{ Bindings: Env }>
): Record<string, unknown> {
  const requestId = getRequestIdFromContext(c);
  const apiMode = c.req.header('X-Authrim-Admin-UI-Api-Mode');
  const forwardedHost =
    c.req.header('X-Authrim-Forwarded-Host') || c.req.header('X-Forwarded-Host');
  const forwardedProto = c.req.header('X-Forwarded-Proto');
  const proxyRequestId = c.req.header('X-Request-Id');
  const correlationId = c.req.header('X-Correlation-Id');

  if (
    !requestId &&
    !apiMode &&
    !forwardedHost &&
    !forwardedProto &&
    !proxyRequestId &&
    !correlationId
  ) {
    return {};
  }

  return {
    request_id: requestId ?? undefined,
    admin_ui_api_mode: apiMode ?? undefined,
    admin_ui_bff_forwarded_host: forwardedHost ?? undefined,
    admin_ui_bff_forwarded_proto: forwardedProto ?? undefined,
    admin_ui_bff_request_id: proxyRequestId ?? undefined,
    admin_ui_bff_correlation_id: correlationId ?? undefined,
  };
}

export function parseStoredAuditRoutingRules(value: string | null): AuditStorageRoutingRule[] {
  if (!value) {
    return [];
  }

  const parsed = JSON.parse(value) as Array<AuditStorageRoutingRule & { backend?: string }>;
  return parsed.map((rule) => ({
    ...rule,
    conditions: rule.conditions ?? {},
    targets: normalizeAuditStorageRoutingTargets(rule.targets, rule.backend),
  }));
}

function pushUniqueTarget(
  targets: AuditProfile['sinks'],
  target: AuditProfile['sinks'][number] | null | undefined
): void {
  if (!target) {
    return;
  }

  const key = JSON.stringify(target);
  if (targets.some((existing) => JSON.stringify(existing) === key)) {
    return;
  }
  targets.push(target);
}

interface RuntimeLoggingPolicySnapshotPayload {
  assignments: unknown[];
  fallbacks: unknown[];
  destinations: unknown[];
}

function snapshotObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function snapshotString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function snapshotNumber(value: unknown, fallback: number): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number.parseInt(value, 10)
        : Number.NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

function snapshotBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return value === 1;
  }
  if (typeof value === 'string') {
    if (value === 'true' || value === '1') {
      return true;
    }
    if (value === 'false' || value === '0') {
      return false;
    }
  }
  return fallback;
}

function parseSnapshotJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== 'string' || !value.trim()) {
    return {};
  }
  try {
    return snapshotObject(JSON.parse(value));
  } catch {
    return {};
  }
}

function parseSnapshotStringArray(value: unknown): string[] | undefined {
  let parsed: unknown;
  try {
    parsed = typeof value === 'string' ? JSON.parse(value || '[]') : value;
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  const strings = parsed.filter((item): item is string => typeof item === 'string' && !!item);
  return strings.length > 0 ? strings : undefined;
}

function isPresent<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

function readSnapshotLogType(value: unknown): LogType | null {
  return typeof value === 'string' && ['audit', 'pii'].includes(value) ? (value as LogType) : null;
}

function readSnapshotLogPlane(value: unknown): LogPlane | null {
  return typeof value === 'string' && ['archive', 'external_sink'].includes(value)
    ? (value as LogPlane)
    : null;
}

function readSnapshotScopeType(value: unknown): LoggingPolicyScopeType {
  return value === 'tenant' ? 'tenant' : 'platform';
}

function readSnapshotLane(value: unknown, fallback: LoggingPolicyLane): LoggingPolicyLane {
  return value === 'critical' || value === 'default' || value === 'bulk' ? value : fallback;
}

function mapSnapshotAssignment(row: unknown): LoggingPolicyAssignment | null {
  const raw = snapshotObject(row);
  const logType = readSnapshotLogType(raw.log_type);
  const plane = readSnapshotLogPlane(raw.plane);
  const destinationId = snapshotString(raw.destination_id);
  if (!logType || !plane || !destinationId) {
    return null;
  }
  const tenantId = snapshotString(raw.tenant_id);
  return {
    id: snapshotString(raw.id) ?? `${tenantId ?? 'platform'}:${logType}:${plane}`,
    tenantId,
    logType,
    plane,
    destinationId,
    enabled: snapshotBoolean(raw.enabled, true),
    managedBy: readSnapshotScopeType(raw.managed_by),
    lane: readSnapshotLane(raw.lane, plane === 'archive' ? 'critical' : 'default'),
    version: snapshotNumber(raw.version, 1),
  };
}

function mapSnapshotFallback(row: unknown): LoggingFallbackPolicy | null {
  const raw = snapshotObject(row);
  const logType = readSnapshotLogType(raw.log_type);
  const plane = readSnapshotLogPlane(raw.plane);
  if (!logType || !plane) {
    return null;
  }
  return {
    id:
      snapshotString(raw.id) ??
      `${snapshotString(raw.scope_type) ?? 'platform'}:${snapshotString(raw.scope_id) ?? 'global'}`,
    scopeType: readSnapshotScopeType(raw.scope_type),
    scopeId: snapshotString(raw.scope_id) ?? 'global',
    logType,
    plane,
    fallbackDestinationId: snapshotString(raw.fallback_destination_id),
    failureMode:
      raw.failure_mode === 'retry_then_platform_default' ||
      raw.failure_mode === 'retry_then_dlq' ||
      raw.failure_mode === 'drop_non_critical'
        ? raw.failure_mode
        : 'platform_default',
    version: snapshotNumber(raw.version, 1),
  };
}

function mapSnapshotDestination(row: unknown): LoggingDestination | null {
  const raw = snapshotObject(row);
  const id = snapshotString(raw.id);
  const provider = snapshotString(raw.provider) as LoggingDestination['provider'] | null;
  const destinationKind = snapshotString(raw.destination_kind) as
    | LoggingDestination['destinationKind']
    | null;
  if (!id || !provider || !destinationKind) {
    return null;
  }
  return {
    id,
    scopeType:
      raw.scope_type === 'tenant' || raw.scope_type === 'shared' ? raw.scope_type : 'platform',
    scopeId: snapshotString(raw.scope_id),
    destinationKind,
    provider,
    name: snapshotString(raw.name) ?? id,
    displayName: snapshotString(raw.display_name) ?? snapshotString(raw.name) ?? id,
    lifecycleStatus: raw.lifecycle_status === 'disabled' ? 'disabled' : 'active',
    healthStatus:
      raw.health_status === 'healthy' ||
      raw.health_status === 'configured' ||
      raw.health_status === 'degraded' ||
      raw.health_status === 'failing' ||
      raw.health_status === 'unreachable'
        ? raw.health_status
        : 'unknown',
    providerConfig: parseSnapshotJsonObject(raw.provider_config),
    capabilityPolicy: {
      allowedTenantIds: parseSnapshotStringArray(raw.allowed_tenant_ids),
      allowedLogTypes: parseSnapshotStringArray(raw.allowed_log_types),
      allowedPlanes: parseSnapshotStringArray(raw.allowed_planes),
      region: snapshotString(raw.region),
      criticalAllowed: snapshotBoolean(raw.critical_allowed, false),
      defaultFallbackEligible: snapshotBoolean(raw.default_fallback_eligible, false),
      retentionDays:
        raw.retention_days === null || raw.retention_days === undefined
          ? null
          : snapshotNumber(raw.retention_days, 0),
      encryptionMode:
        raw.encryption_mode === 'external_managed' || raw.encryption_mode === 'none'
          ? raw.encryption_mode
          : 'platform_managed',
    },
  };
}

interface AuditTargetPolicyMetadata {
  selectedDestinationId: string | null;
  effectiveDestinationId: string | null;
  fallbackDestinationId: string | null;
  fallbackUsed: boolean;
  fallbackReason: string | null;
  failureMode: string | null;
  policySource: string | null;
  policyWarnings: string[];
}

function findSelectedSnapshotDestinationId(input: {
  assignments: LoggingPolicyAssignment[];
  tenantId: string;
  logType: LogType;
  plane: LogPlane;
}): string | null {
  const tenantAssignment = input.assignments.find(
    (assignment) =>
      assignment.enabled &&
      assignment.tenantId === input.tenantId &&
      assignment.logType === input.logType &&
      assignment.plane === input.plane
  );
  if (tenantAssignment) {
    return tenantAssignment.destinationId;
  }

  return (
    input.assignments.find(
      (assignment) =>
        assignment.enabled &&
        assignment.tenantId === null &&
        assignment.logType === input.logType &&
        assignment.plane === input.plane
    )?.destinationId ?? null
  );
}

function auditTargetPolicyMetadata(input: {
  selectedDestinationId: string | null;
  resolved: ResolvedLoggingPolicy;
}): AuditTargetPolicyMetadata {
  const effectiveDestinationId =
    input.resolved.destinationId ?? input.resolved.fallbackDestinationId;
  const fallbackUsed =
    !!input.resolved.fallbackDestinationId &&
    input.resolved.fallbackDestinationId === effectiveDestinationId &&
    input.selectedDestinationId !== input.resolved.fallbackDestinationId;
  return {
    selectedDestinationId: input.selectedDestinationId,
    effectiveDestinationId,
    fallbackDestinationId: fallbackUsed ? input.resolved.fallbackDestinationId : null,
    fallbackUsed,
    fallbackReason: fallbackUsed
      ? input.resolved.warnings.includes('destination_unusable')
        ? 'destination_unusable'
        : 'no_primary_destination'
      : null,
    failureMode: input.resolved.failureMode,
    policySource: input.resolved.source,
    policyWarnings: input.resolved.warnings,
  };
}

function withAuditTargetPolicyMetadata(
  target: AuditTarget,
  metadata: AuditTargetPolicyMetadata
): AuditTarget {
  return {
    ...target,
    loggingPolicy: metadata,
  } as unknown as AuditTarget;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  const raw = snapshotObject(value);
  const entries = Object.entries(raw).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string'
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function targetFromLoggingDestination(
  destination: LoggingDestination,
  plane: LogPlane
): AuditTarget | null {
  const config = destination.providerConfig;
  if (destination.provider === 'r2') {
    return {
      type: 'r2',
      destinationId: destination.id,
      bucketRef:
        snapshotString(config.bindingRef) ??
        snapshotString(config.bucketRef) ??
        (plane === 'archive' ? 'LOG_ARCHIVE' : 'SENSITIVE_DETAILS'),
      prefix: snapshotString(config.prefix) ?? undefined,
    };
  }
  if (destination.provider === 'http') {
    const url = snapshotString(config.url);
    const urlRef = snapshotString(config.urlRef);
    if (!url && !urlRef) {
      return null;
    }
    return {
      type: 'http',
      destinationId: destination.id,
      url: url ?? undefined,
      urlRef: urlRef ?? undefined,
      method: 'POST',
      headers: stringRecord(config.headers),
      format: 'json',
    };
  }
  if (destination.provider === 'logpush') {
    const destinationRef =
      snapshotString(config.destinationRef) ?? snapshotString(config.destinationConf);
    if (!destinationRef) {
      return null;
    }
    return {
      type: 'logpush',
      destinationId: destination.id,
      destinationRef,
      dataset: snapshotString(config.dataset) ?? undefined,
    };
  }
  if (destination.provider === 'firehose') {
    const streamRef = snapshotString(config.streamRef) ?? snapshotString(config.streamArn);
    return streamRef ? { type: 'firehose', destinationId: destination.id, streamRef } : null;
  }
  return null;
}

function getRuntimeLoggingPolicySnapshotCacheNamespace(configKv: KVNamespace): string {
  const cacheKey = configKv as unknown as object;
  const cached = runtimeLoggingPolicySnapshotCacheNamespaces.get(cacheKey);
  if (cached) {
    return cached;
  }
  const namespace = `kv${++runtimeLoggingPolicySnapshotCacheNamespaceCounter}`;
  runtimeLoggingPolicySnapshotCacheNamespaces.set(cacheKey, namespace);
  return namespace;
}

function getRuntimeLoggingPolicySnapshotMisses(configKv: KVNamespace): Map<string, number> {
  const cacheKey = configKv as unknown as object;
  const cached = runtimeLoggingPolicySnapshotMissCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  const misses = new Map<string, number>();
  runtimeLoggingPolicySnapshotMissCache.set(cacheKey, misses);
  return misses;
}

async function loadRuntimeLoggingPolicySnapshot(
  env: Env,
  tenantId: string
): Promise<RuntimeLoggingPolicySnapshotPayload | null> {
  if (!env.AUTHRIM_CONFIG) {
    return null;
  }
  const configKv = env.AUTHRIM_CONFIG;
  const cacheNamespace = getRuntimeLoggingPolicySnapshotCacheNamespace(configKv);
  const misses = getRuntimeLoggingPolicySnapshotMisses(configKv);
  const loadSnapshot = async (scopeType: LoggingPolicyScopeType, scopeId: string) => {
    const now = Date.now();
    const cacheScopeId = `${cacheNamespace}:${scopeId}`;
    const missKey = `${scopeType}:${cacheScopeId}`;
    const missExpiresAt = misses.get(missKey);
    if (missExpiresAt && missExpiresAt > now) {
      return null;
    }
    if (missExpiresAt) {
      misses.delete(missKey);
    }
    const snapshot = await runtimeLoggingPolicySnapshotCache.getOrLoad({
      scopeType,
      scopeId: cacheScopeId,
      now,
      loader: () =>
        loadPublishedRuntimeLoggingPolicySnapshot<RuntimeLoggingPolicySnapshotPayload>({
          scopeType,
          scopeId,
          kv: configKv,
          objectStore: createLogIcebergPolicySnapshotObjectStore(env),
          prefix: LOG_ICEBERG_POLICY_PREFIX,
        }),
    });
    if (snapshot) {
      misses.delete(missKey);
    } else {
      misses.set(missKey, now + RUNTIME_LOGGING_POLICY_CACHE_TTL_MS);
    }
    return snapshot;
  };
  const tenantSnapshot = await loadSnapshot('tenant', tenantId);
  const snapshot = tenantSnapshot ?? (await loadSnapshot('platform', 'global'));
  return snapshot?.policies ?? null;
}

async function resolveSnapshotAuditDeliveryPlanFromEnv(
  env: Env,
  input: {
    tenantId: string;
    logType: 'event' | 'pii';
    eventCategory?: EventCategory;
    clientId?: string;
    auditProfile: AuditProfile;
  }
) {
  const policies = await loadRuntimeLoggingPolicySnapshot(env, input.tenantId);
  return policies ? snapshotAuditDeliveryPlan(policies, input) : null;
}

/**
 * The tenant's published logging policies read for an admin view: not cached, and a published
 * snapshot that cannot be read throws (runtime would fall back to the routing rules).
 */
async function loadRuntimeLoggingPolicySnapshotStrict(
  env: Env,
  tenantId: string
): Promise<RuntimeLoggingPolicySnapshotPayload | null> {
  if (!env.AUTHRIM_CONFIG) return null;
  const load = (scopeType: LoggingPolicyScopeType, scopeId: string) =>
    loadPublishedRuntimeLoggingPolicySnapshot<RuntimeLoggingPolicySnapshotPayload>({
      scopeType,
      scopeId,
      kv: env.AUTHRIM_CONFIG!,
      objectStore: createLogIcebergPolicySnapshotObjectStore(env),
      prefix: LOG_ICEBERG_POLICY_PREFIX,
      strict: true,
    });
  const snapshot = (await load('tenant', tenantId)) ?? (await load('platform', 'global'));
  return snapshot?.policies ?? null;
}

function snapshotAuditDeliveryPlan(
  policies: RuntimeLoggingPolicySnapshotPayload,
  input: {
    tenantId: string;
    logType: 'event' | 'pii';
    auditProfile: AuditProfile;
  }
) {
  const logType: LogType = input.logType === 'pii' ? 'pii' : 'audit';
  const assignments = policies.assignments.map(mapSnapshotAssignment).filter(isPresent);
  const fallbacks = policies.fallbacks.map(mapSnapshotFallback).filter(isPresent);
  const destinations = policies.destinations.map(mapSnapshotDestination).filter(isPresent);
  const resolveTarget = (plane: LogPlane): AuditTarget | null => {
    const selectedDestinationId = findSelectedSnapshotDestinationId({
      assignments,
      tenantId: input.tenantId,
      logType,
      plane,
    });
    const resolved = resolveLoggingPolicy({
      tenantId: input.tenantId,
      logType,
      plane,
      assignments,
      fallbackPolicies: fallbacks,
      destinations,
    });
    const destinationId = resolved.destinationId ?? resolved.fallbackDestinationId;
    const destination = destinations.find((item) => item.id === destinationId);
    const target = destination ? targetFromLoggingDestination(destination, plane) : null;
    return target
      ? withAuditTargetPolicyMetadata(
          target,
          auditTargetPolicyMetadata({
            selectedDestinationId,
            resolved,
          })
        )
      : null;
  };
  const archive = resolveTarget('archive');
  const sink = resolveTarget('external_sink');
  if (!archive && !sink) {
    return null;
  }

  return {
    auditProfileId: input.auditProfile.id,
    primary: input.auditProfile.primary ?? null,
    archives: archive ? [archive] : [],
    sinks: sink ? [sink] : [],
    // A logging policy picks destinations, not retention: the profile's retention applies, so
    // it is left to the profile (and reported as the profile's), not passed as an override.
    retentionDays: undefined,
    archiveFailureMode: input.auditProfile.archiveFailureMode,
    sinkFailureMode: input.auditProfile.sinkFailureMode,
    matchedRuleNames: ['logging_policy_snapshot'],
  };
}

/**
 * The stored routing rules as JSON text: the settings document projected to SETTINGS (the
 * source once it exists), else the legacy AUTHRIM_CONFIG value (until the document is created
 * from it). Null when none is stored.
 */
async function readStoredAuditRoutingRulesJson(
  legacyKv: KVNamespace | undefined,
  settingsKv: KVNamespace | undefined
): Promise<string | null> {
  if (settingsKv) {
    const raw = await settingsKv.get(
      settingsStorageKey(AUDIT_ROUTING_CATEGORY, { type: 'platform' })
    );
    if (raw !== null) {
      const document = JSON.parse(raw) as Record<string, unknown> | null;
      const rules = document?.[AUDIT_ROUTING_RULES_KEY];
      if (rules === undefined) return null;
      if (!Array.isArray(rules)) throw new Error('audit_routing_rules_invalid');
      return JSON.stringify(rules);
    }
  }
  return legacyKv ? legacyKv.get(KV_KEY_ROUTING_RULES) : null;
}

async function getCachedAuditRoutingRules(
  legacyKv: KVNamespace | undefined,
  settingsKv?: KVNamespace
): Promise<AuditStorageRoutingRule[]> {
  const cacheKey = settingsKv ?? legacyKv;
  if (!cacheKey) {
    return [];
  }
  const now = Date.now();
  const cached = auditRoutingRulesCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.rules;
  }
  const routingValue = await readStoredAuditRoutingRulesJson(legacyKv, settingsKv);
  const rules = parseStoredAuditRoutingRules(routingValue);
  auditRoutingRulesCache.set(cacheKey, {
    rules,
    expiresAt: now + RUNTIME_LOGGING_POLICY_CACHE_TTL_MS,
  });
  return rules;
}

async function resolveAuditDeliveryPlanFromEnv(
  env: Env,
  input: {
    tenantId: string;
    logType: 'event' | 'pii';
    eventCategory?: EventCategory;
    clientId?: string;
    auditProfile: AuditProfile;
  }
) {
  const snapshotPlan = await resolveSnapshotAuditDeliveryPlanFromEnv(env, input);
  if (snapshotPlan) {
    return snapshotPlan;
  }

  if (!env.AUTHRIM_CONFIG && !env.SETTINGS) {
    return null;
  }

  let routingRules: AuditStorageRoutingRule[] = [];

  try {
    routingRules = await getCachedAuditRoutingRules(env.AUTHRIM_CONFIG, env.SETTINGS);
  } catch {
    return null;
  }

  const storageConfig = buildAuditStorageConfigFromProfile(input.auditProfile, {
    routingRules,
  });
  const resolved = resolveAuditRoutingTargets(storageConfig, {
    tenantId: input.tenantId,
    logType: input.logType,
    clientId: input.clientId,
    eventCategory: input.eventCategory,
  });
  const backendById = new Map(storageConfig.backends.map((backend) => [backend.id, backend]));
  const primaryBackend = backendById.get(resolved.primaryStore);
  const primary = primaryBackend
    ? auditTargetFromBackendConfig(primaryBackend)
    : (input.auditProfile.primary ?? null);
  const archives: AuditProfile['sinks'] = [];
  const sinks: AuditProfile['sinks'] = [];

  pushUniqueTarget(archives, input.auditProfile.archive ?? undefined);
  for (const archiveId of resolved.archiveStores) {
    const archiveBackend = backendById.get(archiveId);
    if (!archiveBackend) {
      continue;
    }
    const archiveTarget = auditTargetFromBackendConfig(archiveBackend);
    if (archiveTarget?.type === 'r2') {
      pushUniqueTarget(archives, archiveTarget);
    }
  }

  for (const sink of input.auditProfile.sinks) {
    pushUniqueTarget(sinks, sink);
  }
  for (const sinkId of resolved.forwardingSinks) {
    const sinkBackend = backendById.get(sinkId);
    if (!sinkBackend) {
      continue;
    }
    const sinkTarget = auditTargetFromBackendConfig(sinkBackend);
    if (sinkTarget?.type === 'logpush' || sinkTarget?.type === 'firehose') {
      pushUniqueTarget(sinks, sinkTarget);
    }
  }

  return {
    auditProfileId: input.auditProfile.id,
    primary,
    archives,
    sinks,
    retentionDays:
      input.logType === 'event'
        ? resolved.retention.eventLogRetentionDays
        : resolved.retention.piiLogRetentionDays,
    archiveFailureMode: input.auditProfile.archiveFailureMode,
    sinkFailureMode: input.auditProfile.sinkFailureMode,
    matchedRuleNames: resolved.matchedRuleNames,
  };
}

/** The retention an audit log of each type gets when written for a tenant now. */
export interface TenantAuditRetentionEntry {
  days: number;
  source: AuditRetentionSource;
  variesByRoute: boolean;
  /**
   * New logs use the configured Iceberg archive mode. Each record keeps its retention deadline;
   * shared maintenance removes expired records while honoring pending writes and DR pins.
   */
  archived: boolean;
}

export interface TenantAuditRetention {
  event: TenantAuditRetentionEntry;
  pii: TenantAuditRetentionEntry;
}

/**
 * A routing rule that sets this log type's retention for some writes of the tenant only (those of
 * an app or an event category); a rule for all its writes is the value itself, not a variation.
 */
function routeRetentionRuleApplies(
  rule: AuditStorageRoutingRule,
  tenantId: string,
  logType: 'event' | 'pii'
): boolean {
  const retention =
    logType === 'event'
      ? rule.retention?.eventLogRetentionDays
      : rule.retention?.piiLogRetentionDays;
  const conditions = rule.conditions;
  const narrows = (expected: string | string[] | undefined) =>
    expected !== undefined && expected !== '*';
  const matches = (expected: string | string[] | undefined, actual: string) =>
    expected === undefined ||
    expected === '*' ||
    (Array.isArray(expected) ? expected.includes(actual) : expected === actual);
  return (
    rule.enabled &&
    retention !== undefined &&
    // Writes carry no region, so only a rule for any region ('*') applies.
    (conditions.region === undefined || conditions.region === '*') &&
    (narrows(conditions.clientId) || narrows(conditions.eventCategory)) &&
    matches(conditions.tenantId, tenantId) &&
    matches(conditions.logType, logType)
  );
}

/**
 * The audit log retention a write for this tenant uses, resolved the way AuditService does
 * (delivery plan, then audit profile, then the tenant's PII config) for a write with no event
 * category or app. Shown to admins, so unlike a write it does not fall back to defaults when
 * the profile, the PII config or the routing rules cannot be read: it throws. `variesByRoute`:
 * a routing rule sets another retention for some event categories or apps of the tenant.
 */
export async function resolveTenantAuditRetentionFromEnv(
  env: Env,
  tenantId: string,
  /** The tenant's audit profile, already read strictly (so other views share it). */
  options: { auditProfile?: AuditProfile } = {}
): Promise<TenantAuditRetention> {
  const auditProfile =
    options.auditProfile ??
    (await resolveTenantAuditProfileFromEnv(env, tenantId, { strict: true }));
  let defaults: TenantPIIConfig = DEFAULT_PII_CONFIG;
  let routingRules: AuditStorageRoutingRule[] = [];
  if (env.AUTHRIM_CONFIG || env.SETTINGS) {
    const [storedConfig, storedRules] = await Promise.all([
      readStoredTenantPIIConfig({ settings: env.SETTINGS, legacy: env.AUTHRIM_CONFIG }, tenantId),
      readStoredAuditRoutingRulesJson(env.AUTHRIM_CONFIG, env.SETTINGS),
    ]);
    // A write ignores a config it cannot parse; shown to admins, it is unreadable, not absent
    // (the readers throw on a value that does not parse).
    if (storedConfig !== null) defaults = storedConfig;
    // Only a missing value is no rules; anything stored must parse (an empty string does not).
    if (storedRules !== null) {
      const parsed: unknown = JSON.parse(storedRules);
      if (!Array.isArray(parsed)) throw new Error('audit_routing_rules_invalid');
      routingRules = parseStoredAuditRoutingRules(storedRules);
    }
  }

  const policies = await loadRuntimeLoggingPolicySnapshotStrict(env, tenantId);
  const resolve = async (logType: 'event' | 'pii') => {
    // A published logging policy decides destinations and leaves retention to the profile; the
    // routing rules apply only without one (as for a write).
    const snapshotPlan = policies
      ? snapshotAuditDeliveryPlan(policies, { tenantId, logType, auditProfile })
      : null;
    if (snapshotPlan) {
      return {
        ...resolveAuditRetention(auditProfile, defaults, logType),
        variesByRoute: false,
        archived: true,
      };
    }
    const storageConfig = buildAuditStorageConfigFromProfile(auditProfile, { routingRules });
    const resolved = resolveAuditRoutingTargets(storageConfig, { tenantId, logType });
    const override =
      logType === 'event'
        ? resolved.retention.eventLogRetentionDays
        : resolved.retention.piiLogRetentionDays;
    return {
      ...resolveAuditRetention(auditProfile, defaults, logType, override),
      variesByRoute: routingRules.some((rule) =>
        routeRetentionRuleApplies(rule, tenantId, logType)
      ),
      archived: true,
    };
  };
  const [event, pii] = await Promise.all([resolve('event'), resolve('pii')]);
  return { event, pii };
}

/**
 * Resolves the `retention_until` epoch-millisecond timestamp for one audit event using the exact
 * shared precedence as `AuditService.logEvent`: delivery plan (routing rules / logging policy),
 * then tenant audit profile, then tenant PII config (`DEFAULT_PII_CONFIG.eventLogRetentionDays` =
 * 90 days when unconfigured).
 */
export async function resolveAuditEventRetentionUntilFromEnv(
  env: Env,
  input: {
    tenantId: string;
    createdAt: number;
    eventCategory?: EventCategory;
    clientId?: string;
  }
): Promise<number> {
  if (!Number.isSafeInteger(input.createdAt) || input.createdAt < 0) {
    throw new Error('audit_event_created_at_invalid');
  }
  const createdAtDate = new Date(input.createdAt);
  if (!Number.isFinite(createdAtDate.getTime())) {
    throw new Error('audit_event_created_at_invalid');
  }

  let piiConfig: TenantPIIConfig = DEFAULT_PII_CONFIG;
  if (env.AUTHRIM_CONFIG || env.SETTINGS) {
    try {
      const stored = await readStoredTenantPIIConfig(
        { settings: env.SETTINGS, legacy: env.AUTHRIM_CONFIG },
        input.tenantId
      );
      if (stored) {
        piiConfig = stored;
      }
    } catch {
      // Match AuditService.getTenantPIIConfig: fall back to DEFAULT_PII_CONFIG when unreadable.
    }
  }

  let auditProfile: AuditProfile | undefined;
  try {
    auditProfile = await resolveTenantAuditProfileFromEnv(env, input.tenantId);
  } catch {
    auditProfile = BUILTIN_RUNTIME_PROFILES.find(
      (profile): profile is AuditProfile =>
        profile.kind === 'audit' && profile.id === DEFAULT_AUDIT_PROFILE_ID
    );
  }
  if (!auditProfile) {
    throw new Error('builtin_audit_profile_missing');
  }

  const deliveryPlan = await resolveAuditDeliveryPlanFromEnv(env, {
    tenantId: input.tenantId,
    logType: 'event',
    ...(input.eventCategory ? { eventCategory: input.eventCategory } : {}),
    ...(input.clientId ? { clientId: input.clientId } : {}),
    auditProfile,
  });
  const { days } = resolveAuditRetention(
    auditProfile,
    piiConfig,
    'event',
    deliveryPlan?.retentionDays
  );
  return calculateRetentionUntil(days, createdAtDate);
}

type MirroredAuditLogEntry = Omit<AuditLogEntry, 'createdAt'> & {
  tenantId: string;
  createdAt: number;
  requireDurableFanout?: boolean;
};

async function mirrorLegacyAuditLogToUnifiedService(
  env: Env,
  entry: MirroredAuditLogEntry,
  metadata: Record<string, unknown>,
  subjectUserId: string | undefined,
  anonymizedUserId: string | undefined
): Promise<void> {
  const result = mapLegacyAuditResult(entry.action, metadata);
  const errorCode = mapLegacyAuditErrorCode(result, metadata);
  const clientId = resolveAuditClientId(metadata);
  const sessionId = await resolveAuditSessionRef(entry, metadata);
  // The data's own resource ID keys go through the same rule as the entry's resourceId.
  const {
    resourceId: dataResourceId,
    resource_id: dataResourceIdSnake,
    ...detailsMetadata
  } = metadata;
  const resourceId = await mirrorableResourceId(
    entry,
    entry.resourceId ?? dataResourceId ?? dataResourceIdSnake,
    subjectUserId
  );
  const auditService = getUnifiedAuditService(env);

  await auditService.logEvent(entry.tenantId, {
    id: entry.id,
    createdAt: entry.createdAt,
    eventType: entry.action,
    eventCategory: mapLegacyAuditCategory(entry.action, entry.resource),
    result,
    ...(errorCode ? { errorCode } : {}),
    severity: mapLegacySeverity(entry.severity),
    ...(anonymizedUserId ? { anonymizedUserId } : {}),
    ...(clientId ? { clientId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(entry.requireDurableFanout ? { requireDurableFanout: true } : {}),
    // The user is named by anonymized_user_id only; the details sanitizer drops user ID keys.
    details: {
      source: 'legacy_audit_log',
      resourceType: entry.resource,
      ...detailsMetadata,
      resourceId,
    },
  });
}

export async function writeLegacyAuditLog(
  env: Env,
  entry: LegacyAuditLogWriteInput
): Promise<void> {
  await createAuditLog(env, {
    ...entry,
    userId: entry.userId ?? 'system',
    resourceId: entry.resourceId ?? '',
    ipAddress: entry.ipAddress ?? '',
    userAgent: entry.userAgent ?? '',
    metadata: entry.metadata,
    createdAt: entry.createdAt,
    tenantId: entry.tenantId,
  });
}

/**
 * Create one immutable canonical audit event
 *
 * This function is non-blocking - if the audit log creation fails,
 * it will log the error but not throw, allowing the main operation to continue.
 *
 * The subject is resolved before emission with a bounded lookup. The resulting immutable
 * event carries that ID or is permanently unlinked; no later body update is scheduled.
 *
 * @param env - Cloudflare Workers environment bindings
 * @param entry - Audit log entry data (createdAt and an omitted id will be generated)
 * @param _options - Request lifecycle options; storage acceptance is awaited
 */
export async function createAuditLog(
  env: Env,
  entry: Omit<AuditLogEntry, 'id' | 'createdAt'> & {
    tenantId: string;
    id?: string;
    createdAt?: number;
    requireDurableFanout?: boolean;
  },
  _options: CreateAuditLogOptions = {}
): Promise<void> {
  const tenantId = requireAuditTenantId(entry.tenantId, entry.action);
  if (!tenantId) {
    return;
  }

  const id = entry.id ?? generateSecureRandomString(16);
  if (!/^[A-Za-z0-9._:-]{1,200}$/u.test(id)) {
    throw new AuditLogDeliveryError('audit_log_id_invalid', entry.action, tenantId);
  }
  const createdAtMs = entry.createdAt ?? Date.now();
  if (!Number.isSafeInteger(createdAtMs) || createdAtMs < 0) {
    throw new AuditLogDeliveryError('audit_log_created_at_invalid', entry.action, tenantId);
  }
  if (env.AUDIT_RUNTIME_PORTS) {
    try {
      // A session resource ID is a live cookie credential. Keep only its correlatable digest
      // before handing the entry to any deployment-owned audit writer.
      const resourceId =
        entry.resource === 'session' ? await sessionDigest(entry.resourceId) : entry.resourceId;
      await env.AUDIT_RUNTIME_PORTS.append({
        ...entry,
        id,
        tenantId,
        createdAt: createdAtMs,
        resourceId,
      });
    } catch {
      throw new AuditLogDeliveryError('audit_log_runtime_write_failed', entry.action, tenantId);
    }
    return;
  }
  const failureBehavior = resolveAuditEventFailureBehavior(
    entry.action,
    await resolveAuditBackpressure(env, tenantId)
  ).behavior;
  const finalized: MirroredAuditLogEntry = { ...entry, id, tenantId, createdAt: createdAtMs };
  const metadata = parseLegacyMetadata(entry.metadata);
  const subjectUserId = resolveAuditSubjectUserId(entry, metadata);
  const anonymizedUserId = await resolveFinalAnonymizedUserId(env, tenantId, subjectUserId);
  try {
    await mirrorLegacyAuditLogToUnifiedService(
      env,
      finalized,
      metadata,
      subjectUserId,
      anonymizedUserId
    );
  } catch (error) {
    log.error('Failed to persist canonical audit event', {}, error as Error);
    if (entry.requireDurableFanout || failureBehavior === 'fail_closed_or_strong_retry') {
      throw new AuditLogDeliveryError('audit_log_write_failed', entry.action, tenantId);
    }
  }

  // Log critical operations to console for immediate visibility
  // PII Protection: Only log safe fields (no metadata which may contain PII)
  if (entry.severity === 'critical') {
    log.warn('CRITICAL AUDIT', {
      tenantId,
      action: entry.action,
      resource: entry.resource,
      // Note: userId, resourceId (a user's ID for a user resource) and metadata are omitted
    });
  }
}

/**
 * Helper function to create audit log from Hono context
 *
 * @deprecated Writes to the end-user (core) audit log under the admin's context. Admin
 * operations belong in the admin audit log: ar-management records them with
 * recordAdminOperationAudit. Kept for the calls that retry with a stable audit ID until they
 * move; the ar-management audit gate lists them.
 *
 * Automatically extracts tenantId, IP address, and user agent from the request.
 * Requires adminAuth context to be set by adminAuthMiddleware.
 * tenantId is obtained from requestContextMiddleware if available.
 *
 * @param c - Hono context
 * @param action - Action performed (e.g., 'signing_keys.rotate.emergency')
 * @param resource - Resource type (e.g., 'signing_keys')
 * @param resourceId - Resource identifier (e.g., kid)
 * @param metadata - Additional metadata object (will be JSON stringified)
 * @param severity - Severity level (default: 'info')
 * @param auditId - Stable audit ID for idempotent retries
 * @param createdAt - Original event timestamp in epoch milliseconds
 * @param requireDurableFanout - Require gated archive/sink queue acceptance
 */
export async function createAuditLogFromContext(
  c: Context<{ Bindings: Env }>,
  action: string,
  resource: string,
  resourceId: string,
  metadata: Record<string, unknown>,
  severity: 'info' | 'warning' | 'critical' = 'info',
  auditId?: string,
  createdAt?: number,
  requireDurableFanout = false
): Promise<void> {
  // Debug: Log that we're attempting to create audit log
  // resourceId is left out: for a user resource it is the user's ID.
  log.info('Creating audit log from context', { action, resource });

  // Get admin auth context (set by adminAuthMiddleware)
  const adminAuth = (c as unknown as { get(key: string): unknown }).get('adminAuth') as
    | { userId: string }
    | undefined;
  if (!adminAuth) {
    log.error('Cannot create audit log: adminAuth context not found', {
      action,
      resource,
    });
    if (isFailClosedAuditAction(action)) {
      throw new AuditLogDeliveryError('audit_log_admin_auth_required', action, 'unknown');
    }
    return;
  }

  log.info('Admin auth found', { userId: adminAuth.userId, action });

  // Get tenantId from request context (set by requestContextMiddleware)
  const tenantId = requireAuditTenantId(
    (c as unknown as { get(key: string): unknown }).get('tenantId') as string | undefined,
    action
  );
  if (!tenantId) {
    if (isFailClosedAuditAction(action)) {
      throw new AuditLogDeliveryError('audit_log_tenant_id_required', action, 'unknown');
    }
    return;
  }

  // Extract IP address (check CF headers first, then fallback)
  const ipAddress =
    c.req.header('CF-Connecting-IP') ||
    c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
    c.req.header('X-Real-IP') ||
    'unknown';

  // Extract user agent
  const userAgent = c.req.header('User-Agent') || 'unknown';
  const auditMetadata = {
    ...metadata,
    ...getAdminProxyMetadataFromContext(c),
  };

  await createAuditLog(
    c.env,
    {
      id: auditId,
      createdAt,
      tenantId,
      userId: adminAuth.userId,
      action,
      resource,
      resourceId,
      ipAddress,
      userAgent,
      metadata: JSON.stringify(auditMetadata),
      severity,
      ...(requireDurableFanout ? { requireDurableFanout: true } : {}),
    },
    { waitUntil: getWaitUntilFromContext(c) }
  );
}

/**
 * Safely schedule audit log creation with waitUntil
 *
 * Handles cases where executionCtx may be undefined (tests, local dev, Node runtime).
 * This ensures audit logs are written even after the response is sent,
 * without blocking the main request handling.
 *
 * @param executionCtx - Cloudflare Workers execution context (may be undefined in tests)
 * @param auditLogPromise - Promise that creates the audit log entry
 */
export function scheduleAuditLog(
  executionCtx: { waitUntil(promise: Promise<unknown>): void } | undefined,
  auditLogPromise: Promise<void>
): void {
  if (executionCtx) {
    executionCtx.waitUntil(auditLogPromise);
  }
  // If no executionCtx, the promise runs but may be cut off after response
  // This is acceptable for test environments where D1 writes are mocked
}

/**
 * Helper to create and schedule audit log from Hono context
 *
 * @deprecated See createAuditLogFromContext; nothing calls this any more.
 *
 * Combines createAuditLogFromContext with waitUntil scheduling.
 * This is the recommended way to create audit logs in admin handlers
 * as it ensures the log is written even after the response is sent.
 *
 * Note: This function is designed for future policy engine integration.
 * The scheduling logic can be extended to include policy checks before logging.
 *
 * @param c - Hono context with Cloudflare Workers bindings
 * @param action - Action performed (e.g., 'user.created', 'client.deleted')
 * @param resource - Resource type (e.g., 'user', 'client', 'session')
 * @param resourceId - Resource identifier
 * @param metadata - Additional metadata object (will be JSON stringified)
 * @param severity - Severity level (default: 'info')
 */
export function scheduleAuditLogFromContext(
  c: Context<{ Bindings: Env }>,
  action: string,
  resource: string,
  resourceId: string,
  metadata: Record<string, unknown>,
  severity: 'info' | 'warning' | 'critical' = 'info'
): void {
  const promise = createAuditLogFromContext(
    c,
    action,
    resource,
    resourceId,
    metadata,
    severity
  ).catch((err: unknown) => {
    log.error('Failed to create audit log', { action }, err as Error);
  });

  scheduleAuditLog(c.executionCtx, promise);
}
