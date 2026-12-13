import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import {
  getGlobalHandlerRegistry,
  getGlobalHookRegistry,
} from '@authrim/ar-lib-core/utils/event-dispatcher-factory';
import type { AuditRuntimePorts } from '@authrim/ar-lib-core/types/audit-runtime-ports';
import { sessionDigest } from '@authrim/ar-lib-core/utils/audit-log-subject';
import { assertAwsEventPolicyReady, createAwsEventRuntimePorts } from './event-runtime';

afterEach(() => {
  getGlobalHandlerRegistry().clear();
  getGlobalHookRegistry().clear();
});

describe('AWS local event delivery', () => {
  it('records passkey success as a durable tenant-scoped audit event', async () => {
    const append = vi.fn(async () => undefined);
    const ports = createAwsEventRuntimePorts({ tenantId: 'tenant-a', audit: { append } });
    const result = await ports.publish({
      type: 'auth.passkey.succeeded',
      tenantId: 'tenant-a',
      data: { userId: 'user-1', method: 'passkey' },
    });
    expect(result).toMatchObject({ success: true, delivery: { auditLog: true } });
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        id: result.eventId,
        tenantId: 'tenant-a',
        action: 'auth.passkey.succeeded',
        resource: 'auth',
        resourceId: 'user-1',
        metadata: JSON.stringify({ userId: 'user-1', method: 'passkey' }),
      })
    );
  });

  it('refuses two-segment types by default and accepts them only with a caller pattern', async () => {
    const append = vi.fn(async () => undefined);
    const payload = { type: 'user.logout', tenantId: 'default', data: { userId: 'admin-1' } };
    await expect(
      createAwsEventRuntimePorts({ tenantId: 'default', audit: { append } }).publish(payload)
    ).rejects.toThrow('aws_event_delivery_unsupported');
    expect(append).not.toHaveBeenCalled();
    const admin = createAwsEventRuntimePorts({
      tenantId: 'default',
      audit: { append },
      typePattern: /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/u,
    });
    await expect(admin.publish(payload)).resolves.toMatchObject({ success: true });
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ action: 'user.logout' }));
  });

  it('names a session event by its session digest and keeps no raw session ID', async () => {
    const append = vi.fn<AuditRuntimePorts['append']>(async () => undefined);
    const ports = createAwsEventRuntimePorts({ tenantId: 'tenant-a', audit: { append } });
    const rawSessionId = 'admin-session-cookie-value-1';
    await ports.publish({
      type: 'session.user.destroyed',
      tenantId: 'tenant-a',
      data: { sessionId: rawSessionId, userId: 'user-1', reason: 'logout' },
    });
    const entry = append.mock.calls[0]?.[0];
    expect(entry).toMatchObject({
      resource: 'session',
      resourceId: await sessionDigest(rawSessionId),
      metadata: JSON.stringify({ userId: 'user-1', reason: 'logout' }),
    });
    expect(entry?.resourceId).toMatch(/^sid_[0-9a-f]{64}$/u);
    expect(JSON.stringify(entry)).not.toContain(rawSessionId);

    // A non-session event keeps its resource ID; its data's session ID is dropped too.
    await ports.publish({
      type: 'user.session.revoked',
      tenantId: 'tenant-a',
      data: { session_id: rawSessionId, userId: 'user-1' },
    });
    const userEntry = append.mock.calls[1]?.[0];
    expect(userEntry).toMatchObject({ resource: 'user', resourceId: 'user-1' });
    expect(JSON.stringify(userEntry)).not.toContain(rawSessionId);
  });

  it('refuses a session event that names no session', async () => {
    const append = vi.fn(async () => undefined);
    const ports = createAwsEventRuntimePorts({ tenantId: 'tenant-a', audit: { append } });
    for (const data of [
      { userId: 'user-1' },
      { sessionId: '', userId: 'user-1' },
      { sessionId: 7 },
    ]) {
      await expect(
        ports.publish({ type: 'session.user.destroyed', tenantId: 'tenant-a', data })
      ).rejects.toThrow('aws_event_session_reference_missing');
    }
    expect(append).not.toHaveBeenCalled();
  });

  it('rejects cross-tenant events, skipped audits, and failed durable writes', async () => {
    const append = vi.fn(async () => undefined);
    const ports = createAwsEventRuntimePorts({ tenantId: 'tenant-a', audit: { append } });
    const payload = {
      type: 'auth.passkey.failed',
      tenantId: 'tenant-a',
      data: { errorCode: 'credential_not_found' },
    };
    await expect(ports.publish({ ...payload, tenantId: 'tenant-b' })).rejects.toThrow(
      'aws_event_delivery_unsupported'
    );
    await expect(ports.publish(payload, { skipAuditLog: true })).rejects.toThrow(
      'aws_event_delivery_unsupported'
    );
    expect(append).not.toHaveBeenCalled();
    append.mockRejectedValueOnce(new Error('database_offline'));
    await expect(ports.publish(payload)).rejects.toThrow('database_offline');
  });

  it('rejects active webhooks, unavailable policy tables, and active local handlers', async () => {
    const queryOne = vi.fn(async () => null);
    const db = { queryOne } as unknown as Pick<DatabaseAdapter, 'queryOne'>;
    await expect(assertAwsEventPolicyReady(db, 'tenant-a')).resolves.toBeUndefined();
    expect(queryOne).toHaveBeenCalledWith(expect.stringContaining('FROM webhook_configs'), [
      'tenant-a',
    ]);

    queryOne.mockResolvedValueOnce({ id: 'webhook-1' } as never);
    await expect(assertAwsEventPolicyReady(db, 'tenant-a')).rejects.toThrow(
      'aws_event_webhooks_unsupported'
    );
    queryOne.mockRejectedValueOnce(new Error('missing_table'));
    await expect(assertAwsEventPolicyReady(db, 'tenant-a')).rejects.toThrow(
      'aws_event_policy_unavailable'
    );

    getGlobalHandlerRegistry().register({
      id: 'side-effect',
      name: 'side effect',
      eventPattern: 'auth.*',
      handler: async () => undefined,
    });
    await expect(assertAwsEventPolicyReady(db, 'tenant-a')).rejects.toThrow(
      'aws_event_internal_handlers_unsupported'
    );
  });
});
