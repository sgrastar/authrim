import { ACCOUNT_WEBHOOK_SNAPSHOT_RETENTION_MS } from '@authrim/ar-lib-core/services/account-webhook-snapshots';
import {
  GuestLifecycleRepository,
  GUEST_DELETION_STAGES,
  parseGuestDevicesJson,
  parseTotpBackupCodesJson,
  createAuditLog,
  createGuestDeletionProgress,
  getSessionRevocationStore,
  guestDirectoryRemovalOperationPrefix,
  forgetCachedAnonymizedUserId,
  invalidateUserCache,
  parseGuestDeletionProgress,
  transitionAccountAuthenticationState,
  type DatabaseAdapter,
  type Env,
  type GuestDeletionProgress,
  type GuestLifecycleRow,
} from '@authrim/ar-lib-core';
import { createGuestPiiErasurePort } from '@authrim/ar-lib-core/services/guest-pii-erasure';
import { requireCurrentGuestAccountProjection, sameGuestProjection } from './guest-account-lookup';
import { findActiveAccountLegalHold } from './account-legal-hold-guard';
import {
  findGuestCoreOwner,
  guestCoreStores,
  makeGuestDeletionRoute,
} from './guest-account-storage';
import {
  guestErasureBoundaryId,
  parseGuestDeletionRoute,
  verifyGuestDeletionPins,
  type GuestDeletionRouteV2,
} from './guest-deletion-route';
import {
  requireGuestErasureSourceReceipt,
  requireGuestErasureDrainReceipt,
  requireGuestErasureCompletionReceipt,
} from './guest-deletion-source-receipt';
import {
  captureGuestDirectoryPage,
  guestDirectoryCaptureKeys,
  releaseGuestReservationPage,
} from './account-directory-removal-producer';
import { loadLookupHmacRuntimeKeys } from './lookup-hmac-runtime';
import { requireGuestDeletionAuditTask } from './guest-deletion-audit-outbox';

export type GuestDeletionStepResult = 'deleted' | 'pending' | 'skipped' | 'held';
function requireAuthenticationProof(
  snapshot: Awaited<ReturnType<typeof transitionAccountAuthenticationState>>,
  route: GuestDeletionRouteV2,
  lifecycle: 'deleting' | 'deleted'
): void {
  const startedAt = route.execution.erasureStartedAtMs;
  if (
    startedAt === null ||
    snapshot?.lifecycle !== lifecycle ||
    snapshot.lifecycleOperationId !==
      `${route.operationId}:${lifecycle === 'deleted' ? 'complete' : 'begin'}` ||
    snapshot.lifecycleVersionMs !== startedAt + (lifecycle === 'deleted' ? 1 : 0)
  )
    throw new Error('guest_deletion_authentication_unverified');
}
function next(
  progress: GuestDeletionProgress,
  values: Partial<GuestDeletionProgress> = {},
  revisions = 1
): GuestDeletionProgress {
  return { ...progress, revision: progress.revision + revisions, ...values, corePermit: null };
}
function advance(progress: GuestDeletionProgress, revisions = 1): GuestDeletionProgress {
  const ordinal = GUEST_DELETION_STAGES.indexOf(progress.stage);
  if (ordinal < 0 || ordinal >= GUEST_DELETION_STAGES.length - 1)
    throw new Error('guest_deletion_progress_invalid');
  return next(
    progress,
    { stage: GUEST_DELETION_STAGES[ordinal + 1], sourceOrdinal: 0, cursor: null, highWater: null },
    revisions
  );
}
/** Existing webhook retention is fixed to B; a retry never creates a later seven-day window. */
async function captureGuestWebhook(
  pii: DatabaseAdapter,
  route: GuestDeletionRouteV2
): Promise<void> {
  const at = route.execution.erasureStartedAtMs;
  if (at === null) throw new Error('guest_deletion_source_unverified');
  const id = `account-deletion:${route.tenantId}:${route.userId}`;
  const expiresAt = at + ACCOUNT_WEBHOOK_SNAPSHOT_RETENTION_MS;
  const readRecord = () =>
    pii.queryOne<{
      tenant_id: string;
      user_id: string;
      account_id: string;
      lifecycle_state: string;
      email: string | null;
      webhook_snapshot_json: string | null;
      version: number | string;
    }>(
      `SELECT tenant_id, user_id, account_id, lifecycle_state, email, webhook_snapshot_json, version
         FROM account_pii_records
        WHERE tenant_id = ? AND user_id = ?`,
      [route.tenantId, route.userId],
      { consistencyClass: 'primary_required' }
    );
  const parseSnapshots = (raw: string | null | undefined) => {
    if (!raw) return {} as Record<string, Record<string, unknown>>;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('guest_deletion_snapshot_unverified');
    return parsed as Record<string, Record<string, unknown>>;
  };

  if (Date.now() >= expiresAt) {
    // The original event payload's window has elapsed. Never fetch or copy fresh PII to renew it.
    const current = await pii.queryOne<{
      tenant_id: string;
      user_id: string;
      account_id: string;
      webhook_snapshot_json: string | null;
    }>(
      `SELECT tenant_id, user_id, account_id, webhook_snapshot_json
         FROM account_pii_records
        WHERE tenant_id = ? AND user_id = ?`,
      [route.tenantId, route.userId],
      { consistencyClass: 'primary_required' }
    );
    const prior = current ? parseSnapshots(current.webhook_snapshot_json)[id] : undefined;
    if (
      prior &&
      (current?.tenant_id !== route.tenantId ||
        current.user_id !== route.userId ||
        prior.account_id !== route.accountId ||
        prior.event_type !== 'account.deleted' ||
        prior.registration_state !== 'guest' ||
        Number(prior.created_at) !== at ||
        Number(prior.expires_at) !== expiresAt)
    )
      throw new Error('guest_deletion_snapshot_unverified');
    return;
  }

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = await readRecord();
    const activeEmail =
      current && current.lifecycle_state === 'active' && current.email !== null
        ? JSON.stringify(current.email)
        : 'null';
    if (new TextEncoder().encode(activeEmail).byteLength > 4096) {
      throw new Error('guest_deletion_snapshot_unverified');
    }
    const snapshots = parseSnapshots(current?.webhook_snapshot_json);
    if (!snapshots[id]) {
      snapshots[id] = {
        account_id: route.accountId,
        event_type: 'account.deleted',
        registration_state: 'guest',
        email_before_json: activeEmail,
        email_after_json: 'null',
        created_at: at,
        expires_at: expiresAt,
      };
      const serialized = JSON.stringify(snapshots);
      const nowSec = Math.floor(Date.now() / 1000);
      if (current) {
        const updated = await pii.execute(
          `UPDATE account_pii_records
              SET webhook_snapshot_json = ?, version = version + 1
            WHERE tenant_id = ? AND user_id = ? AND version = ?`,
          [serialized, route.tenantId, route.userId, Number(current.version)]
        );
        if (updated.rowsAffected !== 1) continue;
      } else {
        const inserted = await pii.execute(
          `INSERT INTO account_pii_records (
             tenant_id, account_id, user_id, subject_id, lifecycle_state,
             webhook_snapshot_json, version, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'active', ?, 1, ?, ?)
           ON CONFLICT (tenant_id, account_id) DO NOTHING`,
          [
            route.tenantId,
            route.accountId,
            route.userId,
            `subject:${route.userId}`,
            serialized,
            nowSec,
            nowSec,
          ]
        );
        if (inserted.rowsAffected !== 1) continue;
      }
    }
    const verifyRow = await readRecord();
    if (!verifyRow) throw new Error('guest_deletion_snapshot_unverified');
    const saved = parseSnapshots(verifyRow.webhook_snapshot_json)[id];
    const expectedBefore =
      verifyRow.lifecycle_state === 'active' && verifyRow.email !== null
        ? JSON.stringify(verifyRow.email)
        : 'null';
    const beforeBytes =
      typeof saved?.email_before_json === 'string'
        ? new TextEncoder().encode(saved.email_before_json).byteLength
        : 4097;
    const afterBytes =
      typeof saved?.email_after_json === 'string'
        ? new TextEncoder().encode(saved.email_after_json).byteLength
        : 4097;
    const expectedBytes = new TextEncoder().encode(expectedBefore).byteLength;
    if (
      !saved ||
      verifyRow.tenant_id !== route.tenantId ||
      verifyRow.user_id !== route.userId ||
      saved.account_id !== route.accountId ||
      saved.event_type !== 'account.deleted' ||
      saved.registration_state !== 'guest' ||
      Number(saved.created_at) !== at ||
      Number(saved.expires_at) !== expiresAt ||
      beforeBytes > 4096 ||
      afterBytes > 4096 ||
      expectedBytes > 4096 ||
      saved.email_before_json !== expectedBefore ||
      saved.email_after_json !== 'null'
    ) {
      throw new Error('guest_deletion_snapshot_unverified');
    }
    return;
  }
  throw new Error('guest_deletion_snapshot_unverified');
}

/** One stage/page only. Both API and scheduler resume this exact original task. */
export async function runGuestDeletionStep(
  env: Env,
  input: {
    tenantId: string;
    core: DatabaseAdapter;
    coreBindingRef: string;
    candidate: GuestLifecycleRow;
    now: number;
  }
): Promise<GuestDeletionStepResult> {
  const { tenantId, now } = input;
  let repository = new GuestLifecycleRepository(input.core, tenantId);
  let row = await repository.get(input.candidate.user_id);
  if (!row || !['active', 'deleting', 'deleted'].includes(row.phase)) return 'skipped';
  if (await findActiveAccountLegalHold(input.core, tenantId, row.user_id)) return 'held';
  if (row.phase === 'active') {
    if (
      row.deletion_due_at === null ||
      row.deletion_due_at > now ||
      (row.upgrade_hold_until !== null && row.upgrade_hold_until > now)
    )
      return 'skipped';
    const owner = await findGuestCoreOwner(
      await guestCoreStores(env, tenantId),
      tenantId,
      row.user_id
    );
    if (!owner?.account || owner.bindingRef !== input.coreBindingRef)
      throw new Error('guest_deletion_account_route_changed');
    const operationId = `guest-delete:${crypto.randomUUID()}`,
      auditId = `account-guest-deleted-${operationId}`;
    const route = await makeGuestDeletionRoute(env, owner, {
      tenantId,
      operationId,
      completionAuditId: auditId,
      origin: 'retention',
    });
    const verified = await verifyGuestDeletionPins(env, route);
    await createGuestPiiErasurePort(verified.pii, route.piiPin).tables();
    repository = new GuestLifecycleRepository(verified.core, tenantId);
    const current = await repository.get(row.user_id);
    if (!current) throw new Error('guest_deletion_source_unverified');
    const metadata = {
      guestDeletionVersion: 2,
      operationId,
      registration_state: 'guest',
      reason: 'guest_retention',
      source: 'guest_lifecycle',
    };
    await createAuditLog(env, {
      id: `account-guest-delete-started-${operationId}`,
      tenantId,
      userId: 'system',
      action: 'account.guest.deletion_started',
      resource: 'user',
      resourceId: row.user_id,
      severity: 'info',
      ipAddress: 'system',
      userAgent: 'Authrim guest lifecycle',
      metadata: JSON.stringify(metadata),
    });
    row = await repository.admitDeletion({
      userId: row.user_id,
      accountId: route.accountId,
      operationId,
      routeJson: JSON.stringify(route),
      expectedRevision: current.revision,
      accountRouteGeneration: route.accountRouteGeneration,
      now,
      startedAtMs: Date.now(),
      origin: 'retention',
      task: {
        auditId,
        actorUserId: 'system',
        ipAddress: 'system',
        userAgent: 'Authrim guest lifecycle',
        metadataJson: JSON.stringify(metadata),
        createdAt: now,
      },
    });
    return row ? 'pending' : 'skipped';
  }
  if (!row.deletion_operation_id) throw new Error('guest_deletion_source_unverified');
  let route = parseGuestDeletionRoute(row.deletion_route_json, {
    tenantId,
    userId: row.user_id,
    operationId: row.deletion_operation_id,
  });
  if (route.corePin.bindingRef !== input.coreBindingRef)
    throw new Error('guest_deletion_account_route_changed');
  const { core, pii } = await verifyGuestDeletionPins(env, route);
  repository = new GuestLifecycleRepository(core, tenantId);
  const piiPort = createGuestPiiErasurePort(pii, route.piiPin);
  const tables = await piiPort.tables();
  await requireGuestDeletionAuditTask(core, route);
  if (route.execution.phase === 'accepted') {
    if (await findActiveAccountLegalHold(core, tenantId, route.userId)) return 'held';
    const currentProjection = await requireCurrentGuestAccountProjection(
      env,
      tenantId,
      route.accountId,
      route.accountRouteGeneration
    );
    if (!sameGuestProjection(currentProjection, route.routeProjection))
      throw new Error('guest_deletion_account_route_changed');
    await verifyGuestDeletionPins(env, route);
    const started = {
      ...route,
      execution: {
        phase: 'erasure_started' as const,
        boundaryId: await guestErasureBoundaryId(route.operationId),
        erasureStartedAtMs: Date.now(),
      },
    };
    row = await repository.confirmErasureStart({
      userId: route.userId,
      accountId: route.accountId,
      operationId: route.operationId,
      expectedRevision: row.revision,
      acceptedRouteJson: JSON.stringify(route),
      erasureStartedRouteJson: JSON.stringify(started),
      accountRouteGeneration: route.accountRouteGeneration,
      now,
    });
    route = parseGuestDeletionRoute(row.deletion_route_json, {
      tenantId,
      userId: route.userId,
      accountId: route.accountId,
      operationId: route.operationId,
    });
    if (route.execution.phase !== 'erasure_started')
      return (await findActiveAccountLegalHold(core, tenantId, route.userId)) ? 'held' : 'pending';
    return 'pending';
  }
  const source = await requireGuestErasureSourceReceipt(core, route);
  const authentication = await getSessionRevocationStore(
    env,
    tenantId,
    route.userId
  ).getAccountStateRpc(tenantId, route.userId, `account:${route.userId}`);
  if (source.sourceStartedAtMs >= Number.MAX_SAFE_INTEGER)
    throw new Error('guest_deletion_source_unverified');
  if (authentication.lifecycle === 'deleted')
    requireAuthenticationProof(authentication, route, 'deleted');
  else {
    const deleting = await transitionAccountAuthenticationState(env, {
      tenantId,
      userId: route.userId,
      lifecycle: 'deleting',
      operationId: `${route.operationId}:begin`,
      sourceVersionMs: source.sourceStartedAtMs,
      revokeSessions: true,
    });
    requireAuthenticationProof(deleting, route, 'deleting');
  }
  const marker = await piiPort.start(source);
  const oldJson = await repository.readExecutionProgress(JSON.stringify(route), route.userId);
  if (oldJson === null) {
    if (marker.state === 'deleted') throw new Error('guest_deletion_progress_unverified');
    const keys = await loadLookupHmacRuntimeKeys(env, { bypassCache: true });
    const progress = await createGuestDeletionProgress(
      route,
      keys.readKeys.map((key) => key.generation)
    );
    await repository.compareAndSwapExecutionProgress({
      routeJson: JSON.stringify(route),
      userId: route.userId,
      expectedProgressJson: null,
      nextProgressJson: JSON.stringify(progress),
    });
    return 'pending';
  }
  const progress = parseGuestDeletionProgress(oldJson);
  const commit = async (updated: GuestDeletionProgress) =>
    repository.compareAndSwapExecutionProgress({
      routeJson: JSON.stringify(route),
      userId: route.userId,
      expectedProgressJson: oldJson,
      nextProgressJson: JSON.stringify(updated),
    });
  if (
    ['capture_email', 'capture_linked', 'capture_passkeys', 'capture_resume'].includes(
      progress.stage
    )
  ) {
    const page = await captureGuestDirectoryPage({
      route,
      progress,
      core,
      pii,
      keys: await guestDirectoryCaptureKeys(env, progress.pinnedHmacGenerations),
    });
    if (progress.stage === 'capture_email') await captureGuestWebhook(pii, route);
    const updated = page.done
      ? advance(progress)
      : next(progress, { cursor: page.cursor, highWater: page.highWater });
    updated.preparedCount += page.publications.length;
    if (page.publications.length)
      await repository.prepareDirectoryRemovalPage({
        routeJson: JSON.stringify(route),
        userId: route.userId,
        expectedProgressJson: oldJson,
        nextProgressJson: JSON.stringify(updated),
        publications: page.publications,
        now,
      });
    else await commit(updated);
    return 'pending';
  }
  if (progress.stage === 'release_reservations') {
    const page = await releaseGuestReservationPage(env, { route, progress, pii });
    await commit(
      page.done
        ? advance(progress)
        : next(progress, { cursor: page.cursor, highWater: page.highWater })
    );
    return 'pending';
  }
  if (progress.stage === 'drain_pii') {
    const table = tables[progress.sourceOrdinal];
    if (!table) {
      await commit(advance(progress));
      return 'pending';
    }
    const receipt = await requireGuestErasureDrainReceipt(core, route);
    const page = await piiPort.listPage(receipt, {
      table,
      cursor: progress.cursor,
      ...(progress.highWater === null ? {} : { highWater: progress.highWater }),
      limit: 16,
    });
    if (page.keys.length) {
      const current = await piiPort.get(receipt);
      if (!current) throw new Error('guest_pii_marker_unverified');
      await piiPort.drainPage(receipt, {
        table,
        keys: page.keys,
        expectedRevision: current.revision,
      });
    }
    if (table === 'pii_erasure_tombstones') forgetCachedAnonymizedUserId(tenantId, route.userId);
    await commit(
      next(
        progress,
        page.nextCursor === null
          ? { sourceOrdinal: progress.sourceOrdinal + 1, cursor: null, highWater: null }
          : { cursor: page.nextCursor, highWater: page.highWater }
      )
    );
    return 'pending';
  }
  if (
    progress.stage === 'drain_guest_devices' ||
    progress.stage === 'drain_passkeys' ||
    progress.stage === 'drain_totp_backup_codes' ||
    progress.stage === 'drain_totp_credentials'
  ) {
    const table =
      progress.stage === 'drain_passkeys'
        ? 'passkeys'
        : progress.stage === 'drain_guest_devices'
          ? 'guest_devices'
          : progress.stage === 'drain_totp_backup_codes'
            ? 'totp_backup_codes'
            : 'totp_credentials';
    let high: string | null = null;
    let ids: string[] = [];
    if (table === 'passkeys' || table === 'totp_credentials') {
      high =
        progress.highWater ??
        (
          await core.queryOne<{ high: string | null }>(
            `SELECT MAX(id) AS high FROM ${table} WHERE tenant_id = ? AND user_id = ?`,
            [tenantId, route.userId],
            { consistencyClass: 'primary_required' }
          )
        )?.high ??
        null;
      ids =
        high === null
          ? []
          : (
              await core.query<{ id: string }>(
                `SELECT id FROM ${table} WHERE tenant_id = ? AND user_id = ? AND id > ? AND id <= ? ORDER BY id LIMIT 16`,
                [tenantId, route.userId, progress.cursor ?? '', high],
                { consistencyClass: 'primary_required' }
              )
            ).map((entry) => entry.id);
    } else if (table === 'guest_devices') {
      const guestRow = await core.queryOne<{
        primary_device_id: string | null;
        primary_resume_credential_hash: string | null;
        devices_json: string;
        created_at: number | string;
        updated_at: number | string;
      }>(
        `SELECT primary_device_id, primary_resume_credential_hash, devices_json, created_at, updated_at
           FROM guest_accounts
          WHERE tenant_id = ? AND user_id = ?`,
        [tenantId, route.userId],
        { consistencyClass: 'primary_required' }
      );
      const sortedIds = guestRow
        ? Array.from(
            new Set(parseGuestDevicesJson(guestRow.devices_json, guestRow).map((d) => d.id))
          ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        : [];
      high = progress.highWater ?? sortedIds.at(-1) ?? null;
      const cursor = progress.cursor ?? '';
      ids = high === null ? [] : sortedIds.filter((id) => id > cursor && id <= high!).slice(0, 16);
    } else {
      const credRows = await core.query<{ backup_codes_json: string }>(
        `SELECT backup_codes_json FROM totp_credentials WHERE tenant_id = ? AND user_id = ?`,
        [tenantId, route.userId],
        { consistencyClass: 'primary_required' }
      );
      const sortedIds = Array.from(
        new Set(
          credRows.flatMap((cred) =>
            parseTotpBackupCodesJson(cred.backup_codes_json).map((code) => code.id)
          )
        )
      ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      high = progress.highWater ?? sortedIds.at(-1) ?? null;
      const cursor = progress.cursor ?? '';
      ids = high === null ? [] : sortedIds.filter((id) => id > cursor && id <= high!).slice(0, 16);
    }
    if (!ids.length) {
      await commit(advance(progress));
      return 'pending';
    }
    const updated =
      ids.at(-1) === high
        ? advance(progress, 2)
        : next(progress, { cursor: ids.at(-1) ?? null, highWater: high }, 2);
    await repository.drainCorePage({
      routeJson: JSON.stringify(route),
      userId: route.userId,
      expectedProgressJson: oldJson,
      nextProgressJson: JSON.stringify(updated),
      table,
      ids,
    });
    return 'pending';
  }
  if (progress.stage === 'final_core') {
    if (source.sourceStartedAtMs >= Number.MAX_SAFE_INTEGER)
      throw new Error('guest_deletion_source_unverified');
    const deleted = await transitionAccountAuthenticationState(env, {
      tenantId,
      userId: route.userId,
      lifecycle: 'deleted',
      operationId: `${route.operationId}:complete`,
      sourceVersionMs: source.sourceStartedAtMs + 1,
      revokeSessions: true,
    });
    requireAuthenticationProof(deleted, route, 'deleted');
    await repository.finishCoreErasure({
      routeJson: JSON.stringify(route),
      userId: route.userId,
      expectedProgressJson: oldJson,
      nextProgressJson: JSON.stringify(advance(progress, 2)),
      now,
    });
    return 'pending';
  }
  if (progress.stage === 'directory_ready') {
    const prefix = `account-routing-removal:${await guestDirectoryRemovalOperationPrefix(route)}`;
    const high =
      progress.highWater ??
      (
        await core.queryOne<{ high: string | null }>(
          `SELECT MAX(id) AS high
             FROM core_event_outbox
            WHERE tenant_id = ?
              AND outbox_kind = 'account_routing'
              AND subject_id = ?
              AND event_type = 'account_deleted'
              AND id LIKE ?`,
          [tenantId, route.accountId, `${prefix}%`],
          { consistencyClass: 'primary_required' }
        )
      )?.high ??
      null;
    const ids =
      high === null
        ? []
        : (
            await core.query<{ id: string }>(
              `SELECT id
                 FROM core_event_outbox
                WHERE tenant_id = ?
                  AND outbox_kind = 'account_routing'
                  AND subject_id = ?
                  AND event_type = 'account_deleted'
                  AND id LIKE ?
                  AND id > ?
                  AND id <= ?
                ORDER BY id LIMIT 8`,
              [tenantId, route.accountId, `${prefix}%`, progress.cursor ?? '', high],
              { consistencyClass: 'primary_required' }
            )
          ).map((entry) => entry.id);
    if (!ids.length) {
      if (progress.confirmedCount !== progress.preparedCount)
        throw new Error('guest_directory_page_unverified');
      await commit(advance(progress));
      return 'pending';
    }
    const updated = next(progress, {
      cursor: ids.at(-1) ?? null,
      highWater: high,
      confirmedCount: progress.confirmedCount + ids.length,
    });
    if (updated.confirmedCount > progress.preparedCount)
      throw new Error('guest_directory_page_unverified');
    await repository.markDirectoryRemovalPageReady({
      routeJson: JSON.stringify(route),
      userId: route.userId,
      expectedProgressJson: oldJson,
      nextProgressJson: JSON.stringify(updated),
      ids,
      now,
    });
    return 'pending';
  }
  if (progress.stage === 'compact_pii') {
    const receipt = await requireGuestErasureCompletionReceipt(core, route);
    const current = await piiPort.get(receipt);
    if (!current) throw new Error('guest_pii_marker_unverified');
    await piiPort.complete(receipt, { expectedRevision: current.revision });
    await commit(advance(progress));
    return 'pending';
  }
  if (progress.stage === 'terminal') {
    const current = await piiPort.get(source);
    const terminal = await repository.get(route.userId);
    if (
      current?.state !== 'deleted' ||
      terminal?.phase !== 'deleted' ||
      terminal.deletion_operation_id !== route.operationId
    )
      throw new Error('guest_deletion_terminal_unverified');
    await invalidateUserCache(env, tenantId, route.userId);
    return 'deleted';
  }
  throw new Error('guest_deletion_progress_invalid');
}
