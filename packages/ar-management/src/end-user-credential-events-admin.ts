/**
 * Admin API for the end-user credential revocation queue (Phase 1C, C12):
 * - GET  /api/admin/credential-issuance/end-user/events?status=dead_letter : dead-lettered events
 *   (id, type, last error code, attempts, times; never the payload)
 * - POST /api/admin/credential-issuance/end-user/events/:id/requeue        : run one again
 * - POST /api/admin/credential-issuance/end-user/reevaluate                : re-evaluate every
 *   end-user credential of the tenant (the step a tenant restore needs; A1 decision)
 *
 * Both POSTs are behind an L2 admin step-up bound to the tenant (and the event id, or the setting
 * revision), write an audit row in the same atomic unit as their change, and are spent only after
 * every check that can still refuse the request.
 */
import type { Context } from 'hono';
import type { AdminAuthContext, Env } from '@authrim/ar-lib-core';
import {
  decodeEndUserDeadLetterCursor,
  encodeEndUserDeadLetterCursor,
  END_USER_EVENT_LIST_LIMIT,
  ensureDatabaseAdapter,
  findEndUserCredentialDeadLetter,
  getLogger,
  getTenantIdFromContext,
  isValidEndUserEventId,
  listEndUserCredentialDeadLetters,
  loadEndUserIssuanceSetting,
  requestEndUserReevaluation,
  requeueEndUserCredentialDeadLetter,
  resolveTenantMetadataContext,
  type DatabaseAdapter,
} from '@authrim/ar-lib-core';
import { requireAdminStepUp } from './admin-step-up-gate';

type HandlerContext = Context<{ Bindings: Env }>;

const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };

async function metadataAdapter(c: HandlerContext, tenantId: string): Promise<DatabaseAdapter> {
  const metadata = await resolveTenantMetadataContext(c.env, tenantId);
  return ensureDatabaseAdapter(metadata.coreDb, 'end-user-credential-events-admin');
}

function adminId(c: HandlerContext): string | null {
  const auth = (
    c as unknown as Context<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>
  ).get('adminAuth');
  return auth?.userId ?? null;
}

const iso = (seconds: number | null) =>
  seconds === null ? null : new Date(seconds * 1000).toISOString();

export async function adminEndUserEventsListHandler(c: HandlerContext) {
  const log = getLogger(c).module('CREDENTIAL_ISSUANCE');
  const tenantId = getTenantIdFromContext(c);
  const status = c.req.query('status') ?? 'dead_letter';
  if (status !== 'dead_letter') {
    return c.json(
      { error: 'invalid_request', error_description: 'status must be dead_letter' },
      400,
      NO_STORE
    );
  }
  const cursorParam = c.req.query('cursor');
  const after = cursorParam === undefined ? undefined : decodeEndUserDeadLetterCursor(cursorParam);
  if (cursorParam !== undefined && !after) {
    return c.json(
      { error: 'invalid_request', error_description: 'cursor is invalid' },
      400,
      NO_STORE
    );
  }
  try {
    const adapter = await metadataAdapter(c, tenantId);
    // One more than a page: whether there is a next page.
    const fetched = await listEndUserCredentialDeadLetters(
      adapter,
      tenantId,
      END_USER_EVENT_LIST_LIMIT + 1,
      after ?? undefined
    );
    const events = fetched.slice(0, END_USER_EVENT_LIST_LIMIT);
    const last = events[events.length - 1];
    return c.json(
      {
        ...(fetched.length > END_USER_EVENT_LIST_LIMIT && last
          ? {
              next_cursor: encodeEndUserDeadLetterCursor({
                createdAt: last.createdAt,
                id: last.id,
              }),
            }
          : {}),
        events: events.map((event) => ({
          id: event.id,
          type: event.eventType,
          last_error_code: event.lastErrorCode,
          attempts: event.attemptCount,
          created_at: iso(event.createdAt),
          dead_lettered_at: iso(event.deadLetteredAt),
        })),
      },
      200,
      NO_STORE
    );
  } catch (error) {
    log.error('Failed to list credential revocation events', { action: 'events' }, error as Error);
    return c.json(
      { error: 'service_unavailable', error_description: 'The events are unreadable' },
      503,
      NO_STORE
    );
  }
}

export async function adminEndUserEventRequeueHandler(c: HandlerContext) {
  const log = getLogger(c).module('CREDENTIAL_ISSUANCE');
  const tenantId = getTenantIdFromContext(c);
  const actorId = adminId(c);
  if (!actorId) return c.json({ error: 'unauthorized' }, 401);
  const eventId = c.req.param('id');
  if (!isValidEndUserEventId(eventId)) {
    return c.json(
      { error: 'invalid_request', error_description: 'The event id is invalid' },
      400,
      NO_STORE
    );
  }
  let adapter: DatabaseAdapter;
  try {
    adapter = await metadataAdapter(c, tenantId);
    if (!(await findEndUserCredentialDeadLetter(adapter, tenantId, eventId))) {
      return c.json(
        { error: 'not_found', error_description: 'No dead-lettered event with that id' },
        404,
        NO_STORE
      );
    }
  } catch (error) {
    log.error(
      'Failed to read the credential revocation event',
      { action: 'requeue' },
      error as Error
    );
    return c.json(
      { error: 'service_unavailable', error_description: 'The event is unreadable' },
      503,
      NO_STORE
    );
  }
  const refused = await requireAdminStepUp(c as never, {
    operation: 'end_user_credentials.requeue_event',
    targetTenantId: tenantId,
    targetIds: [eventId],
    params: { event_id: eventId },
  });
  if (refused) return refused;

  const operationId = crypto.randomUUID();
  try {
    const requeued = await requeueEndUserCredentialDeadLetter(adapter, {
      tenantId,
      eventId,
      actorId,
      operationId,
      nowMs: Date.now(),
    });
    if (!requeued) {
      return c.json(
        { error: 'not_found', error_description: 'No dead-lettered event with that id' },
        404,
        NO_STORE
      );
    }
  } catch (error) {
    log.error(
      'Failed to requeue the credential revocation event',
      { action: 'requeue' },
      error as Error
    );
    return c.json(
      { error: 'server_error', error_description: 'The event was not requeued' },
      500,
      NO_STORE
    );
  }
  return c.json({ operation_id: operationId, event_id: eventId }, 202, NO_STORE);
}

export async function adminEndUserReevaluateHandler(c: HandlerContext) {
  const log = getLogger(c).module('CREDENTIAL_ISSUANCE');
  const tenantId = getTenantIdFromContext(c);
  const actorId = adminId(c);
  if (!actorId) return c.json({ error: 'unauthorized' }, 401);

  let adapter: DatabaseAdapter;
  let revision: number;
  try {
    adapter = await metadataAdapter(c, tenantId);
    const setting = await loadEndUserIssuanceSetting(adapter, tenantId);
    if (setting.state === 'unset') {
      return c.json(
        { error: 'conflict', error_description: 'The end-user issuance setting was never saved' },
        409,
        NO_STORE
      );
    }
    revision = setting.revision;
  } catch (error) {
    log.error('Failed to read the issuance setting', { action: 'reevaluate' }, error as Error);
    return c.json(
      { error: 'service_unavailable', error_description: 'The setting is unreadable' },
      503,
      NO_STORE
    );
  }
  const refused = await requireAdminStepUp(c as never, {
    operation: 'end_user_credentials.reevaluate',
    targetTenantId: tenantId,
    targetIds: [tenantId],
    params: { revision },
  });
  if (refused) return refused;

  const operationId = crypto.randomUUID();
  try {
    await requestEndUserReevaluation(adapter, {
      tenantId,
      actorId,
      operationId,
      nowMs: Date.now(),
      revision,
    });
  } catch (error) {
    // The setting moved on since it was read: the request was bound to a revision that is gone.
    const now = await loadEndUserIssuanceSetting(adapter, tenantId).catch(() => null);
    if (now && now.state !== 'unset' && now.revision !== revision) {
      return c.json(
        { error: 'conflict', error_description: 'The setting changed; try again' },
        409,
        NO_STORE
      );
    }
    log.error('Failed to accept the re-evaluation', { action: 'reevaluate' }, error as Error);
    return c.json(
      { error: 'server_error', error_description: 'The re-evaluation was not accepted' },
      500,
      NO_STORE
    );
  }
  return c.json({ operation_id: operationId, revision }, 202, NO_STORE);
}
