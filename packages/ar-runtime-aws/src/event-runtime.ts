import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import type { AuditRuntimePorts } from '@authrim/ar-lib-core/types/audit-runtime-ports';
import type { EventRuntimePorts } from '@authrim/ar-lib-core/types/event-runtime-ports';
import {
  getGlobalHandlerRegistry,
  getGlobalHookRegistry,
} from '@authrim/ar-lib-core/utils/event-dispatcher-factory';
import { sessionDigest } from '@authrim/ar-lib-core/utils/audit-log-subject';

function eventData(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('aws_event_payload_unsupported');
  }
  return value as Record<string, unknown>;
}

/** The event types a tenant runtime records: three or more dotted segments. */
const TENANT_EVENT_TYPE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){2,}$/u;

/**
 * Two or more dotted segments: the event types of a tenant that serves OIDC sign-in, whose consent
 * and sign-out publish two-segment types (`consent.granted`, `user.logout`). A refused type fails
 * the request after its write has committed (the publish is drained before the answer).
 */
export const OIDC_TENANT_EVENT_TYPE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/u;

const TENANT_ID = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

/** One durable local audit event; external fanout and dispatcher options are unsupported. */
export function createAwsEventRuntimePorts(input: {
  /** Single tenant id, or `'*'` when the multi-tenant Admin API records events for any valid tenant id. */
  tenantId: string;
  audit: AuditRuntimePorts;
  /**
   * The event types accepted. Default: the tenant runtime's (three or more segments). Only a
   * caller with its own set passes another (the fresh environment's admin Env).
   */
  typePattern?: RegExp;
}): EventRuntimePorts {
  const typePattern = input.typePattern ?? TENANT_EVENT_TYPE;
  return {
    async publish(payload, options) {
      const tenantMatches =
        input.tenantId === '*'
          ? typeof payload.tenantId === 'string' && TENANT_ID.test(payload.tenantId)
          : payload.tenantId === input.tenantId;
      if (
        !tenantMatches ||
        !typePattern.test(payload.type) ||
        (options && Object.keys(options).length > 0)
      ) {
        throw new Error('aws_event_delivery_unsupported');
      }
      const data = eventData(payload.data);
      const resource = payload.type.split('.')[0] ?? 'event';
      // A session ID is the session cookie's value: a session event names its session by digest
      // only (as the Cloudflare audit mirror does), and no raw ID goes into the entry.
      const rawSessionId = data.sessionId;
      const metadata = Object.fromEntries(
        Object.entries(data).filter(
          ([key]) => key.toLowerCase().replace(/[-_]/gu, '') !== 'sessionid'
        )
      );
      let resourceId: string;
      if (resource === 'session') {
        if (typeof rawSessionId !== 'string' || rawSessionId === '') {
          throw new Error('aws_event_session_reference_missing');
        }
        resourceId = await sessionDigest(rawSessionId);
      } else {
        resourceId =
          (typeof data.clientId === 'string' && data.clientId) ||
          (typeof data.userId === 'string' && data.userId) ||
          'event';
      }
      const eventId = `evt_${crypto.randomUUID().replace(/-/gu, '')}`;
      const timestamp = Date.now();
      await input.audit.append({
        id: eventId,
        tenantId: payload.tenantId,
        userId: payload.metadata?.actor?.id ?? 'system',
        action: payload.type,
        resource,
        resourceId,
        ipAddress: 'system',
        userAgent: 'event-dispatcher',
        metadata: JSON.stringify(metadata),
        severity: 'info',
        createdAt: timestamp,
      });
      return {
        eventId,
        success: true,
        timestamp,
        delivery: {
          webhooks: { sent: 0, failed: 0, skipped: 0 },
          handlers: { executed: 0, failed: 0, skipped: 0 },
          auditLog: true,
        },
      };
    },
  };
}

/** A limited DR runtime cannot silently skip active webhook or process-local hook policies. */
export async function assertAwsEventPolicyReady(
  db: Pick<DatabaseAdapter, 'queryOne'>,
  tenantId: string
): Promise<void> {
  if (
    getGlobalHandlerRegistry()
      .getAllHandlers()
      .some((handler) => handler.enabled !== false) ||
    getGlobalHookRegistry()
      .getAllBeforeHooks()
      .some((hook) => hook.enabled !== false) ||
    getGlobalHookRegistry()
      .getAllAfterHooks()
      .some((hook) => hook.enabled !== false)
  ) {
    throw new Error('aws_event_internal_handlers_unsupported');
  }
  let active: { id: string } | null;
  try {
    active = await db.queryOne<{ id: string }>(
      'SELECT id FROM webhook_configs WHERE tenant_id = ? AND active = 1 LIMIT 1',
      [tenantId]
    );
  } catch {
    throw new Error('aws_event_policy_unavailable');
  }
  if (active) throw new Error('aws_event_webhooks_unsupported');
}
