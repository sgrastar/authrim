/**
 * Account suspension only. Admin idempotency remains in Admin; this journal belongs to tenant
 * metadata, while the canonical account and its subject belong to the pinned Core owner.
 * Pending is deliberately not a historical effect receipt: an unprovable result stays pending.
 */
import type { Context } from 'hono';
import {
  createAuthContextFromHono,
  getRegistryTenantMetadataRoute,
  getTenantMetadataContextFromHono,
  readAccountAuthenticationState,
  type AdminAuthContext,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import {
  coreLogPublicationSource,
  prepareCoreLogPublication,
  type CoreLogPublicationSource,
} from '@authrim/ar-lib-core/services/log-iceberg-core-publication';
import { tenantCoreStores } from './compliance/tenant-stores';
import { usesRoutedAccountStorage } from './tenant-routed-storage';
import { transitionAccountLifecycle } from './account-status';
import { accountLifecycleAuditFromJob } from './account-lifecycle-audit';
import { adminActorIdFromContext, startAdminSessionEndLogout } from './admin-session-end';
import { getAdminActorAuditMetadata, writeAdminAuditLog } from './admin-shared';

const REASONS = ['lifecycle_signal.scim_active_false'];
const PRIMARY = { consistencyClass: 'primary_required' } as const;

export class LifecycleSignalConflictError extends Error {}
export class LifecycleSignalInputError extends Error {}

export interface SuspensionSignalInput {
  sourceType: string;
  sourceId: string;
  sourceEventId: string;
  sourceTimestamp?: number | null;
  bindingVersion?: string | null;
  payloadRef?: string | null;
  signalType: 'scim_active_false';
  targetType: 'account';
  targetId: string;
  accountId?: string | null;
  subjectId?: string | null;
}

interface PhysicalIdentity {
  databaseId: string;
  bindingRouteGeneration: number;
  shardId: string;
  assignmentGeneration: number;
}
interface AccountPin {
  accountId: string;
  userId: string;
  subjectId: string | null;
  bindingRef: string;
  identity: PhysicalIdentity;
}
interface Owner extends AccountPin {
  adapter: DatabaseAdapter;
}
interface Descriptor {
  version: 1;
  targetType: 'account';
  targetId: string;
  requestHash: string;
  owner: AccountPin;
  actorId: string | null;
  actorType: string;
}
interface Event {
  id: string;
  tenant_id: string;
  source_type: string;
  source_id: string;
  source_event_id: string;
  source_timestamp: number | null;
  observed_at: number;
  binding_version: string | null;
  payload_ref: string | null;
  signal_type: string;
  dedupe_key: string;
  processing_state: string;
  account_id: string | null;
  subject_id: string | null;
  target_id: string | null;
  decision: string | null;
  propagation_targets_json: string | null;
  reason_codes_json: string | null;
  decision_json: string | null;
  created_at: number;
}

export interface AccountSuspensionSignalService {
  record(
    tenantId: string,
    input: SuspensionSignalInput,
    requestHash: string,
    completed?: { eventId: string }
  ): Promise<{
    signalEventId: string;
    decision: 'suspend_account';
    reasonCodes: string[];
    idempotent?: true;
  }>;
}

function requireIdentity(value: PhysicalIdentity | undefined): asserts value is PhysicalIdentity {
  if (
    !value ||
    typeof value.databaseId !== 'string' ||
    !value.databaseId ||
    typeof value.shardId !== 'string' ||
    !value.shardId ||
    !Number.isSafeInteger(value.bindingRouteGeneration) ||
    value.bindingRouteGeneration < 0 ||
    !Number.isSafeInteger(value.assignmentGeneration) ||
    value.assignmentGeneration < 0
  )
    throw new Error('lifecycle_signal_owner_identity_unavailable');
}
function pin(owner: Owner): AccountPin {
  const { adapter: _adapter, ...value } = owner;
  return value;
}
function equal(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
function conflict(): never {
  throw new LifecycleSignalConflictError('Lifecycle signal has no provable account outcome');
}
function requireSqlite(adapter: DatabaseAdapter): void {
  if (!['d1', 'sqlite'].includes(adapter.getType()))
    throw new Error('lifecycle_signal_adapter_unsupported');
}
async function mapFour<T, R>(items: readonly T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, items.length) }, async () => {
      for (let index = next++; index < items.length; index = next++)
        results[index] = await read(items[index]);
    })
  );
  return results;
}

/** Core-only exact internal account ID lookup. No PII read or legacy-ID fallback. */
export async function resolveLifecycleSignalAccountOwner(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  accountId: string
): Promise<Owner> {
  const metadata = getTenantMetadataContextFromHono(c);
  const route = getRegistryTenantMetadataRoute(metadata);
  const stores = usesRoutedAccountStorage(metadata)
    ? await tenantCoreStores(c.env, tenantId, {
        accountsOfRoutedTenant: true,
        purpose: 'lifecycle-signal',
      })
    : [
        {
          bindingRef: route?.bindingRef ?? '',
          identity: route?.registryRow?.database_id
            ? {
                databaseId: route.registryRow.database_id,
                bindingRouteGeneration: route.bindingRouteGeneration,
                shardId: route.shardId,
                assignmentGeneration: route.assignmentGeneration,
              }
            : undefined,
          adapter: createAuthContextFromHono(c, tenantId).coreAdapter,
        },
      ];
  if (!stores.length || stores.length > 64) throw new Error('lifecycle_signal_inventory_invalid');
  // Refuse unsupported/incomplete inventory before any authentication-state mutation.
  for (const store of stores) {
    requireSqlite(store.adapter);
    requireIdentity(store.identity);
    if (!store.bindingRef) throw new Error('lifecycle_signal_binding_unavailable');
  }
  const matches = (
    await mapFour(stores, async (store) => {
      const row = await store.adapter.queryOne<{
        id: string;
        user_id: string | null;
        primary_subject_id: string | null;
        lifecycle_state: string;
      }>(
        'SELECT id, user_id, primary_subject_id, lifecycle_state FROM identity_accounts WHERE tenant_id = ? AND id = ?',
        [tenantId, accountId],
        PRIMARY
      );
      if (!row) return null;
      if (row.lifecycle_state === 'deleting' || row.lifecycle_state === 'deleted') conflict();
      if (!row.user_id) throw new Error('lifecycle_signal_account_subject_unavailable');
      requireIdentity(store.identity);
      return {
        accountId: row.id,
        userId: row.user_id,
        subjectId: row.primary_subject_id,
        bindingRef: store.bindingRef,
        identity: store.identity,
        adapter: store.adapter,
      };
    })
  ).filter((value): value is Owner => value !== null);
  if (matches.length !== 1) throw new Error('lifecycle_signal_account_owner_not_unique');
  const owner = matches[0];
  // The canonical helper takes a legacy user ID; never let that select another account.
  const users = await mapFour(stores, (store) =>
    store.adapter.query<{ id: string }>(
      'SELECT id FROM identity_accounts WHERE tenant_id = ? AND user_id = ? LIMIT 2',
      [tenantId, owner.userId],
      PRIMARY
    )
  );
  const rows = users.flat();
  if (rows.length !== 1 || rows[0].id !== owner.accountId) conflict();
  return owner;
}

export function createAccountSuspensionSignalService(
  c: Context<{ Bindings: Env }>,
  metadata: DatabaseAdapter | undefined,
  now: () => number = Date.now
): AccountSuspensionSignalService {
  const adminAuth = (c as unknown as { get(key: string): unknown }).get('adminAuth') as
    | AdminAuthContext
    | undefined;
  const actor = getAdminActorAuditMetadata(adminAuth);
  return {
    record: (tenantId, input, requestHash, completed) => {
      const context = getTenantMetadataContextFromHono(c);
      if (!metadata || !context || context.tenantId !== tenantId)
        throw new Error('lifecycle_signal_metadata_required');
      return recordAccountSuspensionSignal({
        env: c.env,
        metadata,
        publicationSource: coreLogPublicationSource(c.env, context.route),
        tenantId,
        input,
        requestHash,
        completedEventId: completed?.eventId,
        now,
        actorId: adminActorIdFromContext(c) ?? null,
        actorType: String(actor.admin_actor_type),
        resolveOwner: () => resolveLifecycleSignalAccountOwner(c, tenantId, input.targetId),
        sessionsEnded: async (eventId, owner, actorId, sessionIds) =>
          startAdminSessionEndLogout(c, {
            tenantId,
            sessions: sessionIds.map((sessionId) => ({ userId: owner.userId, sessionId })),
            trigger: {
              action: 'user.suspend',
              operationId: eventId,
              ...(actorId ? { actorId } : {}),
            },
          }),
        audit: async (eventId, descriptor, result) => {
          await writeAdminAuditLog(c, {
            action: 'identity_mapping.lifecycle_signal.suspend_account',
            resourceType: 'account',
            resourceId: descriptor.owner.accountId,
            result,
            metadata: {
              signal_event_id: eventId,
              original_actor_id: descriptor.actorId,
              original_actor_type: descriptor.actorType,
              decision: 'suspend_account',
              reason_codes: REASONS,
            },
          });
        },
      });
    },
  };
}

interface RecordOptions {
  env: Env;
  publicationSource: CoreLogPublicationSource;
  metadata: DatabaseAdapter;
  tenantId: string;
  input: SuspensionSignalInput;
  requestHash: string;
  completedEventId?: string;
  now: () => number;
  actorId: string | null;
  actorType: string;
  resolveOwner: () => Promise<Owner>;
  sessionsEnded: (
    eventId: string,
    owner: AccountPin,
    actorId: string | null,
    sessions: string[]
  ) => Promise<void>;
  audit: (eventId: string, descriptor: Descriptor, result: 'success' | 'failure') => Promise<void>;
}

/** Public for actual-SQL tests; the HTTP repository owns validation and Admin idempotency. */
export async function recordAccountSuspensionSignal(options: RecordOptions) {
  const { metadata, tenantId, input, requestHash } = options;
  requireSqlite(metadata);
  if (!options.publicationSource || options.publicationSource.tenantId !== tenantId)
    throw new Error('lifecycle_signal_publication_source_required');
  if (!/^[a-f0-9]{64}$/u.test(requestHash)) throw new Error('lifecycle_signal_hash_invalid');
  const observedAt = options.now();
  if (!Number.isSafeInteger(observedAt) || observedAt < 1)
    throw new Error('lifecycle_signal_time_invalid');
  if (
    input.sourceTimestamp != null &&
    (!Number.isSafeInteger(input.sourceTimestamp) || input.sourceTimestamp < 0)
  )
    throw new LifecycleSignalInputError('sourceTimestamp must be a nonnegative safe integer');
  for (const value of [input.bindingVersion, input.payloadRef]) {
    if (value != null && typeof value !== 'string')
      throw new LifecycleSignalInputError('Signal references must be strings');
  }
  const dedupeKey = [
    input.sourceType,
    input.sourceId,
    input.sourceEventId,
    input.signalType,
    input.targetType,
    input.targetId,
  ].join(':');
  const eventKey = [tenantId, input.sourceType, input.sourceId, dedupeKey];
  const readEvent = () =>
    metadata.queryOne<Event>(
      `SELECT id, tenant_id, source_type, source_id, source_event_id, source_timestamp, observed_at,
            binding_version, payload_ref, signal_type, dedupe_key, processing_state,
            account_id, subject_id, target_id, decision, propagation_targets_json,
            reason_codes_json, decision_json, created_at
       FROM external_lifecycle_signals
      WHERE tenant_id = ? AND record_kind = 'signal_event' AND source_type = ? AND source_id = ? AND dedupe_key = ? LIMIT 1`,
      eventKey,
      PRIMARY
    );
  const readCompletion = (event: Event) =>
    metadata.queryOne<{
      account_id: string | null;
      subject_id: string | null;
      target_id: string | null;
      decision: string | null;
      source_event_id: string | null;
      reason_codes_json: string | null;
      created_at: number;
    }>(
      `SELECT account_id, subject_id, target_id, decision, source_event_id, reason_codes_json, created_at
       FROM external_lifecycle_signals
      WHERE tenant_id = ? AND record_kind = 'revocation_receipt' AND id = ?`,
      [tenantId, event.id + ':revocation'],
      PRIMARY
    );
  let proposedOwner: AccountPin | undefined;
  let event = await readEvent();
  if (options.completedEventId !== undefined && (!event || event.id !== options.completedEventId))
    conflict();
  if (!event) {
    const owner = await options.resolveOwner();
    proposedOwner = pin(owner);
    if (
      (input.accountId != null && input.accountId !== owner.accountId) ||
      (input.subjectId != null && input.subjectId !== owner.subjectId)
    )
      throw new LifecycleSignalInputError(
        'Account signal target does not match its canonical owner'
      );
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(eventKey)))
    );
    const id =
      'external_lifecycle_signal_event_' +
      [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    const descriptor: Descriptor = {
      version: 1,
      targetType: 'account',
      targetId: input.targetId,
      requestHash,
      owner: pin(owner),
      actorId: options.actorId,
      actorType: options.actorType,
    };
    try {
      await metadata.batch([
        {
          sql: `INSERT INTO external_lifecycle_signals (
             id, record_kind, tenant_id, source_type, source_id, source_event_id, source_timestamp,
             observed_at, binding_version, payload_ref, signal_type, dedupe_key, processing_state,
             subject_id, account_id, target_id, decision, propagation_targets_json,
             reason_codes_json, decision_json, created_at, updated_at
           ) VALUES (?, 'signal_event', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'processing', ?, ?, ?, 'suspend_account', ?, ?, ?, ?, ?)
           ON CONFLICT DO NOTHING`,
          params: [
            id,
            tenantId,
            input.sourceType,
            input.sourceId,
            input.sourceEventId,
            input.sourceTimestamp ?? null,
            observedAt,
            input.bindingVersion ?? null,
            input.payloadRef ?? null,
            input.signalType,
            dedupeKey,
            owner.subjectId,
            owner.accountId,
            input.targetId,
            JSON.stringify([descriptor]),
            JSON.stringify(REASONS),
            JSON.stringify({ id: id + ':decision', created_at: observedAt }),
            observedAt,
            observedAt,
          ],
        },
      ]);
    } catch (error) {
      // A lost batch response may have committed. Only its primary, complete prepare can resume.
      const committed = await readEvent();
      if (!committed) throw error;
    }
    event = await readEvent();
    if (!event) throw new Error('lifecycle_signal_prepare_not_confirmed');
  }
  if (!event.decision || !event.propagation_targets_json || !event.decision_json) conflict();
  let decisionMeta: { id?: unknown; created_at?: unknown };
  try {
    const parsedMeta: unknown = JSON.parse(event.decision_json);
    if (!parsedMeta || typeof parsedMeta !== 'object' || Array.isArray(parsedMeta)) conflict();
    decisionMeta = parsedMeta;
  } catch {
    conflict();
  }
  let descriptor: Descriptor;
  try {
    const value: unknown = JSON.parse(event.propagation_targets_json ?? 'null');
    if (!Array.isArray(value) || value.length !== 1) conflict();
    descriptor = value[0] as Descriptor;
    if (
      !descriptor ||
      descriptor.version !== 1 ||
      descriptor.targetType !== 'account' ||
      descriptor.targetId !== input.targetId ||
      descriptor.requestHash !== requestHash ||
      descriptor.owner?.accountId !== input.targetId ||
      typeof descriptor.owner?.userId !== 'string' ||
      !descriptor.owner.userId ||
      typeof descriptor.owner.bindingRef !== 'string' ||
      !descriptor.owner.bindingRef ||
      !(descriptor.owner.subjectId === null || typeof descriptor.owner.subjectId === 'string') ||
      !(descriptor.actorId === null || typeof descriptor.actorId === 'string') ||
      !['admin_user', 'machine', 'agent', 'system'].includes(descriptor.actorType)
    )
      conflict();
    requireIdentity(descriptor.owner.identity);
  } catch {
    conflict();
  }
  if (proposedOwner && !equal(proposedOwner, descriptor.owner)) conflict();
  if (
    event.tenant_id !== tenantId ||
    event.source_type !== input.sourceType ||
    event.source_id !== input.sourceId ||
    event.source_event_id !== input.sourceEventId ||
    event.signal_type !== input.signalType ||
    event.source_timestamp !== (input.sourceTimestamp ?? null) ||
    event.binding_version !== (input.bindingVersion ?? null) ||
    event.payload_ref !== (input.payloadRef ?? null) ||
    event.dedupe_key !== dedupeKey ||
    !Number.isSafeInteger(event.observed_at) ||
    event.observed_at < 1 ||
    decisionMeta.id !== event.id + ':decision' ||
    event.account_id !== descriptor.owner.accountId ||
    event.subject_id !== descriptor.owner.subjectId ||
    event.decision !== 'suspend_account' ||
    event.reason_codes_json !== JSON.stringify(REASONS) ||
    decisionMeta.created_at !== event.observed_at
  )
    conflict();
  const matchesCompletion = async () => {
    const row = await readCompletion(event);
    return (
      row !== null &&
      row.account_id === descriptor.owner.accountId &&
      row.subject_id === descriptor.owner.subjectId &&
      row.target_id === descriptor.targetId &&
      row.decision === 'suspend_account' &&
      row.source_event_id === event.id &&
      row.reason_codes_json === JSON.stringify(REASONS) &&
      row.created_at === event.observed_at
    );
  };
  const result = {
    signalEventId: event.id,
    decision: 'suspend_account' as const,
    reasonCodes: [...REASONS],
  };
  if (event.processing_state === 'processed') {
    if (!(await matchesCompletion())) conflict();
    return { ...result, idempotent: true as const };
  }
  if (options.completedEventId !== undefined || event.processing_state !== 'processing') conflict();
  const publication = await prepareCoreLogPublication(options.env, metadata, {
    tenantId,
    source: options.publicationSource,
    sourceDataset: 'core.core_audit_events',
    logType: 'audit',
    eventAt: event.observed_at,
    expiresAt: null,
    overview: {
      action: 'provisioning.revocation',
      result: 'suspend_account',
      subject_id: descriptor.owner.subjectId ?? descriptor.owner.accountId,
    },
    row: {
      id: event.id + ':revocation',
      tenant_id: tenantId,
      event_category: 'provisioning_revocation',
      event_type: 'provisioning.revocation',
      result: 'suspend_account',
      subject_id: descriptor.owner.subjectId,
      account_id: descriptor.owner.accountId,
      resource_type: 'account',
      resource_id: descriptor.owner.accountId,
      payload_json: JSON.stringify({
        source_event_id: event.id,
        target_type: 'account',
        target_id: descriptor.owner.accountId,
        decision: 'suspend_account',
        reason_codes: REASONS,
      }),
      event_at: event.observed_at,
      created_at: event.observed_at,
    },
  });
  const owner = await options.resolveOwner();
  if (!equal(pin(owner), descriptor.owner)) conflict();
  const canonicalEvidence = async () => {
    const account = await owner.adapter.queryOne<{
      id: string;
      user_id: string | null;
      primary_subject_id: string | null;
      lifecycle_state: string;
      metadata_json: string | null;
    }>(
      `SELECT id, user_id, primary_subject_id, lifecycle_state, metadata_json
         FROM identity_accounts WHERE tenant_id = ? AND id = ?`,
      [tenantId, owner.accountId],
      PRIMARY
    );
    let accountStatus: string | null = null;
    let accountVersion: number | null = null;
    let accountOperation: string | null = null;
    if (typeof account?.metadata_json === 'string' && account.metadata_json) {
      try {
        const parsedMeta: unknown = JSON.parse(account.metadata_json);
        if (parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)) {
          const meta = parsedMeta as Record<string, unknown>;
          accountStatus = typeof meta.status === 'string' ? meta.status : null;
          accountVersion =
            typeof meta.lifecycle_version_ms === 'number' ? meta.lifecycle_version_ms : null;
          accountOperation =
            typeof meta.lifecycle_operation_id === 'string' ? meta.lifecycle_operation_id : null;
        }
      } catch {
        // Invalid metadata JSON fails evidence check below.
      }
    }
    if (
      !account ||
      account.user_id !== owner.userId ||
      account.primary_subject_id !== owner.subjectId ||
      account.lifecycle_state !== 'suspended' ||
      accountStatus !== 'suspended' ||
      // Core chooses the version (never before the signal's observation): the operation names
      // the transition, the version only has to be the one its authentication state followed.
      accountVersion === null ||
      accountVersion < event.observed_at ||
      accountOperation !== event.id
    )
      return false;
    if (owner.subjectId) {
      const subject = await owner.adapter.queryOne<{ lifecycle_state: string }>(
        'SELECT lifecycle_state FROM identity_subjects WHERE tenant_id = ? AND id = ?',
        [tenantId, owner.subjectId],
        PRIMARY
      );
      if (subject?.lifecycle_state !== 'suspended') return false;
    }
    const state = await readAccountAuthenticationState(options.env, tenantId, owner.userId);
    return (
      state.lifecycle === 'suspended' &&
      state.lifecycleOperationId === event.id &&
      state.lifecycleVersionMs === accountVersion
    );
  };
  try {
    if (!(await canonicalEvidence())) {
      const ended: string[] = [];
      try {
        if (
          (await transitionAccountLifecycle(options.env, owner.adapter, {
            tenantId,
            userId: owner.userId,
            expectedAccountId: owner.accountId,
            lifecycle: 'suspended',
            status: 'suspended',
            versionMs: event.observed_at,
            operationId: event.id,
            revokeSessions: true,
            onSessionsEnded: (ids) => ended.push(...ids),
            audit: accountLifecycleAuditFromJob(options.env, 'user.suspended', 'identity-signal', {
              signal_event_id: event.id,
            }),
          })) !== 'taken'
        )
          conflict();
      } catch (error) {
        // Account commit response loss can be recovered only while its exact result still stands.
        if (!(await canonicalEvidence())) throw error;
      } finally {
        // Identical best-effort logout contract to ordinary suspension, including a later SQL failure.
        try {
          await options.sessionsEnded(event.id, descriptor.owner, descriptor.actorId, ended);
        } catch {
          /* best effort */
        }
      }
    }
    if (!(await canonicalEvidence())) conflict();
    // Refuse a changed placement before recording completion; this is not a cross-store lease.
    if (!equal(pin(await options.resolveOwner()), descriptor.owner)) conflict();
    const subjectCondition =
      owner.subjectId === null
        ? { sql: 'r.subject_id IS NULL', params: [] as unknown[] }
        : { sql: 'r.subject_id = ?', params: [owner.subjectId] };
    try {
      await metadata.batch(
        publication.wrapBusinessBatch(
          [
            {
              sql: `INSERT INTO external_lifecycle_signals (
             id, record_kind, tenant_id, subject_id, account_id, source_event_id, target_id,
             processing_state, decision, reason_codes_json, revocation_receipt_json, created_at, updated_at
           ) VALUES (?, 'revocation_receipt', ?, ?, ?, ?, ?, 'processed', 'suspend_account', ?, '{}', ?, ?) ON CONFLICT(id) DO NOTHING`,
              params: [
                event.id + ':revocation',
                tenantId,
                owner.subjectId,
                owner.accountId,
                event.id,
                owner.accountId,
                JSON.stringify(REASONS),
                event.observed_at,
                event.observed_at,
              ],
            },
            {
              sql: `UPDATE external_lifecycle_signals
                   SET processing_state = 'processed',
                       updated_at = CASE WHEN updated_at > ? THEN updated_at ELSE ? END
                 WHERE tenant_id = ? AND record_kind = 'signal_event' AND id = ? AND processing_state = 'processing'
                   AND EXISTS (SELECT 1 FROM external_lifecycle_signals r
                     WHERE r.id = ? AND r.record_kind = 'revocation_receipt' AND r.tenant_id = ?
                       AND r.account_id = ? AND r.source_event_id = ?
                       AND r.target_id = ? AND r.decision = 'suspend_account'
                       AND r.reason_codes_json = ? AND r.created_at = ? AND ${subjectCondition.sql})`,
              params: [
                event.observed_at,
                event.observed_at,
                tenantId,
                event.id,
                event.id + ':revocation',
                tenantId,
                owner.accountId,
                event.id,
                owner.accountId,
                JSON.stringify(REASONS),
                event.observed_at,
                ...subjectCondition.params,
              ],
            },
          ],
          {
            where: `EXISTS(SELECT 1 FROM external_lifecycle_signals e JOIN external_lifecycle_signals r ON r.tenant_id=e.tenant_id AND r.record_kind='revocation_receipt' AND r.source_event_id=e.id WHERE e.tenant_id=? AND e.record_kind='signal_event' AND e.id=? AND e.processing_state='processed' AND r.id=? AND r.account_id=? AND ${subjectCondition.sql} AND r.target_id=? AND r.decision='suspend_account' AND r.reason_codes_json=? AND r.created_at=?)`,
            params: [
              tenantId,
              event.id,
              event.id + ':revocation',
              owner.accountId,
              ...subjectCondition.params,
              owner.accountId,
              JSON.stringify(REASONS),
              event.observed_at,
            ],
          }
        )
      );
    } catch (error) {
      const committed = await readEvent();
      if (committed?.processing_state !== 'processed' || !(await matchesCompletion())) throw error;
    }
    if ((await readEvent())?.processing_state !== 'processed' || !(await matchesCompletion()))
      conflict();
    await publication.dispatch();
    try {
      await options.audit(event.id, descriptor, 'success');
    } catch {
      /* existing audit is best effort */
    }
    return result;
  } catch (error) {
    try {
      await options.audit(event.id, descriptor, 'failure');
    } catch {
      /* do not hide the operation error */
    }
    throw error;
  }
}
