/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return -- vi.fn() call records are untyped */
/**
 * Audit log helpers — exact-output pinning tests (mutation-testing driven).
 *
 * Covers the legacy mapping helpers, the runtime-ports write path, the context helpers and the
 * scheduling wrappers. The unified-service mirror path is covered by the audit-log-* suites.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const profile = vi.hoisted(() => ({ resolveTenantAuditProfileFromEnv: vi.fn() }));
vi.mock('../../services/runtime-profile-resolver', async () => {
  const actual = await vi.importActual<typeof import('../../services/runtime-profile-resolver')>(
    '../../services/runtime-profile-resolver'
  );
  return { ...actual, resolveTenantAuditProfileFromEnv: profile.resolveTenantAuditProfileFromEnv };
});

import {
  AuditLogDeliveryError,
  createAuditLog,
  createAuditLogFromContext,
  getAdminProxyMetadataFromContext,
  getWaitUntilFromContext,
  isTenantAuditActionFailClosed,
  mapLegacyAuditCategory,
  mapLegacyAuditErrorCode,
  mapLegacyAuditResult,
  mapLegacySeverity,
  requireAuditTenantId,
  scheduleAuditLog,
  scheduleAuditLogFromContext,
  writeLegacyAuditLog,
} from '../audit-log';
import type { Env } from '../../types/env';

beforeEach(() => {
  vi.resetAllMocks();
  profile.resolveTenantAuditProfileFromEnv.mockResolvedValue({});
});

describe('AuditLogDeliveryError', () => {
  it('carries the code, action and tenant', () => {
    const error = new AuditLogDeliveryError('code', 'act', 't1');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('AuditLogDeliveryError');
    expect(error.message).toBe('code');
    expect(error.action).toBe('act');
    expect(error.tenantId).toBe('t1');
  });
});

describe('requireAuditTenantId', () => {
  it('trims the tenant and rejects blank ones', () => {
    expect(requireAuditTenantId('  t1 ', 'a')).toBe('t1');
    expect(requireAuditTenantId('t1', 'a')).toBe('t1');
    expect(requireAuditTenantId('', 'a')).toBeNull();
    expect(requireAuditTenantId('   ', 'a')).toBeNull();
    expect(requireAuditTenantId(undefined, 'a')).toBeNull();
  });
});

describe('mapLegacySeverity', () => {
  it('maps warning to warn and keeps the rest', () => {
    expect(mapLegacySeverity('warning')).toBe('warn');
    expect(mapLegacySeverity('info')).toBe('info');
    expect(mapLegacySeverity('critical')).toBe('critical');
  });
});

describe('mapLegacyAuditCategory', () => {
  it.each([
    ['auth.login', 'x', 'auth'],
    ['login_failed', 'x', 'auth'],
    ['logout.done', 'x', 'auth'],
    ['passkey.register', 'x', 'auth'],
    ['token.issued', 'x', 'token'],
    ['other.thing', 'token', 'token'],
    ['consent.granted', 'x', 'consent'],
    ['other', 'consent', 'consent'],
    ['user.created', 'x', 'user'],
    ['other', 'user', 'user'],
    ['client.updated', 'x', 'client'],
    ['other', 'client', 'client'],
    ['admin.login', 'x', 'admin'],
    ['other', 'admin', 'admin'],
    ['security.alert', 'x', 'security'],
    ['signing_keys.rotate.emergency', 'signing_keys', 'security'],
    ['other', 'rate_limit', 'security'],
    ['other', 'ip_allowlist', 'security'],
    ['system.boot', 'x', 'system'],
    ['other', 'system', 'system'],
    ['something.else', 'unknown', 'audit'],
    ['', '', 'audit'],
  ])('action %s / resource %s -> %s', (action, resource, expected) => {
    expect(mapLegacyAuditCategory(action, resource)).toBe(expected);
  });

  it('splits the prefix on dots and underscores only', () => {
    expect(mapLegacyAuditCategory('user_created', 'x')).toBe('user');
    expect(mapLegacyAuditCategory('users.created', 'x')).toBe('audit');
    expect(mapLegacyAuditCategory('xauth.login', 'x')).toBe('audit');
    expect(mapLegacyAuditCategory('x.auth', 'x')).toBe('audit');
  });
});

describe('mapLegacyAuditResult', () => {
  it('uses an explicit result when it is a known outcome', () => {
    expect(mapLegacyAuditResult('a.failed', { result: 'success' })).toBe('success');
    expect(mapLegacyAuditResult('a.ok', { result: 'failure' })).toBe('failure');
    expect(mapLegacyAuditResult('a.ok', { result: 'partial' })).toBe('partial');
  });

  it("maps a mapping-set 'failed' result to failure", () => {
    expect(mapLegacyAuditResult('a.ok', { result: 'failed' })).toBe('failure');
  });

  it('ignores unknown or non-string results and falls back to the action outcome', () => {
    expect(mapLegacyAuditResult('a.ok', { result: 'weird' })).toBe('success');
    expect(mapLegacyAuditResult('a.ok', { result: 5 })).toBe('success');
    expect(mapLegacyAuditResult('a.failed', { result: 'weird' })).toBe('failure');
  });

  it('reads the last dotted segment of the action', () => {
    expect(mapLegacyAuditResult('auth.passkey.failed', {})).toBe('failure');
    expect(mapLegacyAuditResult('auth.email_code.send_failed', {})).toBe('failure');
    expect(mapLegacyAuditResult('failed', {})).toBe('failure');
    expect(mapLegacyAuditResult('auth.failed.retry', {})).toBe('success');
    expect(mapLegacyAuditResult('auth.passkey.verified', {})).toBe('success');
    expect(mapLegacyAuditResult('auth.not_failed_x', {})).toBe('success');
    expect(mapLegacyAuditResult('', {})).toBe('success');
  });
});

describe('mapLegacyAuditErrorCode', () => {
  it('returns nothing for successes', () => {
    expect(mapLegacyAuditErrorCode('success', { errorCode: 'E1' })).toBeUndefined();
  });

  it('reads errorCode, then error_code, for unsuccessful results', () => {
    expect(mapLegacyAuditErrorCode('failure', { errorCode: 'E_1' })).toBe('E_1');
    expect(mapLegacyAuditErrorCode('partial', { error_code: 'e.2:x-y' })).toBe('e.2:x-y');
    expect(mapLegacyAuditErrorCode('failure', { errorCode: 'A', error_code: 'B' })).toBe('A');
  });

  it('only accepts code-shaped strings (1 to 128 characters)', () => {
    expect(mapLegacyAuditErrorCode('failure', {})).toBeUndefined();
    expect(mapLegacyAuditErrorCode('failure', { errorCode: 5 })).toBeUndefined();
    expect(mapLegacyAuditErrorCode('failure', { errorCode: '' })).toBeUndefined();
    expect(mapLegacyAuditErrorCode('failure', { errorCode: 'has space' })).toBeUndefined();
    expect(mapLegacyAuditErrorCode('failure', { errorCode: 'bad/char' })).toBeUndefined();
    expect(mapLegacyAuditErrorCode('failure', { errorCode: 'x\nnewline' })).toBeUndefined();
    expect(mapLegacyAuditErrorCode('failure', { errorCode: 'a'.repeat(128) })).toBe(
      'a'.repeat(128)
    );
    expect(mapLegacyAuditErrorCode('failure', { errorCode: 'a'.repeat(129) })).toBeUndefined();
    expect(mapLegacyAuditErrorCode('failure', { errorCode: 'AZaz09_.:-' })).toBe('AZaz09_.:-');
    // a non-string errorCode shadows error_code (nullish coalescing, not truthiness)
    expect(mapLegacyAuditErrorCode('failure', { errorCode: 5, error_code: 'OK' })).toBeUndefined();
    expect(mapLegacyAuditErrorCode('failure', { errorCode: null, error_code: 'OK' })).toBe('OK');
  });
});

describe('isTenantAuditActionFailClosed', () => {
  const env = {} as Env;

  it('follows the event class under the default backpressure mode', async () => {
    expect(await isTenantAuditActionFailClosed(env, 't', 'token.issued')).toBe(false);
    expect(await isTenantAuditActionFailClosed(env, 't', 'zzz.unclassified')).toBe(true);
    expect(profile.resolveTenantAuditProfileFromEnv).toHaveBeenCalledWith(env, 't');
  });

  it('fails every action closed under fail_closed_all', async () => {
    profile.resolveTenantAuditProfileFromEnv.mockResolvedValue({
      backpressure: { mode: 'fail_closed_all' },
    });
    expect(await isTenantAuditActionFailClosed(env, 't', 'token.issued')).toBe(true);
  });

  it('keeps the action class when the profile cannot be read or has no mode', async () => {
    profile.resolveTenantAuditProfileFromEnv.mockRejectedValue(new Error('down'));
    expect(await isTenantAuditActionFailClosed(env, 't', 'token.issued')).toBe(false);
    profile.resolveTenantAuditProfileFromEnv.mockResolvedValue({ backpressure: {} });
    expect(await isTenantAuditActionFailClosed(env, 't', 'token.issued')).toBe(false);
    profile.resolveTenantAuditProfileFromEnv.mockResolvedValue({
      backpressure: { mode: 'event_class' },
    });
    expect(await isTenantAuditActionFailClosed(env, 't', 'token.issued')).toBe(false);
  });
});

type FakeContext = Parameters<typeof getWaitUntilFromContext>[0];

const fakeContext = (
  options: {
    headers?: Record<string, string>;
    values?: Record<string, unknown>;
    executionCtx?: unknown;
    throwsExecutionCtx?: boolean;
    env?: Env;
  } = {}
) => {
  const headers = Object.fromEntries(
    Object.entries(options.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
  );
  const context = {
    req: { header: (name: string) => headers[name.toLowerCase()] },
    get: (key: string) => options.values?.[key],
    env: options.env ?? {},
  } as Record<string, unknown>;
  Object.defineProperty(context, 'executionCtx', {
    get() {
      if (options.throwsExecutionCtx) throw new Error('no execution context');
      return options.executionCtx;
    },
  });
  return context as unknown as FakeContext;
};

describe('getWaitUntilFromContext', () => {
  it('returns undefined without an execution context (missing or throwing)', () => {
    expect(getWaitUntilFromContext(fakeContext({ throwsExecutionCtx: true }))).toBeUndefined();
    expect(getWaitUntilFromContext(fakeContext({ executionCtx: undefined }))).toBeUndefined();
  });

  it('delegates to the context waitUntil', () => {
    const waitUntil = vi.fn();
    const fn = getWaitUntilFromContext(fakeContext({ executionCtx: { waitUntil } }));
    const promise = Promise.resolve();
    fn!(promise);
    expect(waitUntil).toHaveBeenCalledWith(promise);
  });
});

describe('getAdminProxyMetadataFromContext', () => {
  it('is empty without any proxy header', () => {
    expect(getAdminProxyMetadataFromContext(fakeContext())).toEqual({});
  });

  it('collects the proxy headers', () => {
    expect(
      getAdminProxyMetadataFromContext(
        fakeContext({
          headers: {
            'X-Request-Id': 'req-1',
            'X-Authrim-Admin-UI-Api-Mode': 'bff',
            'X-Authrim-Forwarded-Host': 'admin.example.com',
            'X-Forwarded-Proto': 'https',
            'X-Correlation-Id': 'corr-1',
          },
        })
      )
    ).toEqual({
      request_id: 'req-1',
      admin_ui_api_mode: 'bff',
      admin_ui_bff_forwarded_host: 'admin.example.com',
      admin_ui_bff_forwarded_proto: 'https',
      admin_ui_bff_request_id: 'req-1',
      admin_ui_bff_correlation_id: 'corr-1',
    });
  });

  it('prefers the context request id and the Authrim forwarded host', () => {
    expect(
      getAdminProxyMetadataFromContext(
        fakeContext({
          values: { requestId: 'ctx-id' },
          headers: {
            'X-Request-Id': 'hdr-id',
            'X-Authrim-Forwarded-Host': 'a.example.com',
            'X-Forwarded-Host': 'b.example.com',
          },
        })
      )
    ).toEqual({
      request_id: 'ctx-id',
      admin_ui_api_mode: undefined,
      admin_ui_bff_forwarded_host: 'a.example.com',
      admin_ui_bff_forwarded_proto: undefined,
      admin_ui_bff_request_id: 'hdr-id',
      admin_ui_bff_correlation_id: undefined,
    });
  });

  it('falls back to X-Forwarded-Host and to the correlation id as the request id', () => {
    expect(
      getAdminProxyMetadataFromContext(
        fakeContext({ headers: { 'X-Forwarded-Host': 'b.example.com' } })
      )
    ).toMatchObject({ admin_ui_bff_forwarded_host: 'b.example.com', request_id: undefined });
    expect(
      getAdminProxyMetadataFromContext(fakeContext({ headers: { 'X-Correlation-Id': 'c1' } }))
    ).toMatchObject({ request_id: 'c1', admin_ui_bff_correlation_id: 'c1' });
  });

  it('ignores an empty or non-string context request id', () => {
    expect(
      getAdminProxyMetadataFromContext(
        fakeContext({ values: { requestId: '' }, headers: { 'X-Request-Id': 'hdr' } })
      )
    ).toMatchObject({ request_id: 'hdr' });
    expect(
      getAdminProxyMetadataFromContext(
        fakeContext({ values: { requestId: 7 }, headers: { 'X-Request-Id': 'hdr' } })
      )
    ).toMatchObject({ request_id: 'hdr' });
    expect(
      getAdminProxyMetadataFromContext(fakeContext({ values: { requestId: 'only-ctx' } }))
    ).toEqual({
      request_id: 'only-ctx',
      admin_ui_api_mode: undefined,
      admin_ui_bff_forwarded_host: undefined,
      admin_ui_bff_forwarded_proto: undefined,
      admin_ui_bff_request_id: undefined,
      admin_ui_bff_correlation_id: undefined,
    });
  });

  it('reports metadata when only one non-request-id header is present', () => {
    expect(
      getAdminProxyMetadataFromContext(
        fakeContext({ headers: { 'X-Authrim-Admin-UI-Api-Mode': 'direct' } })
      )
    ).toMatchObject({ admin_ui_api_mode: 'direct' });
    expect(
      getAdminProxyMetadataFromContext(fakeContext({ headers: { 'X-Forwarded-Proto': 'http' } }))
    ).toMatchObject({ admin_ui_bff_forwarded_proto: 'http' });
  });
});

describe('createAuditLog (runtime ports path)', () => {
  const append = vi.fn();
  const envWithPorts = () => ({ AUDIT_RUNTIME_PORTS: { append } }) as unknown as Env;
  const entry = (extra: Record<string, unknown> = {}) => ({
    tenantId: ' t1 ',
    userId: 'u1',
    action: 'user.updated',
    resource: 'user',
    resourceId: 'r1',
    ipAddress: '1.1.1.1',
    userAgent: 'ua',
    metadata: '{}',
    severity: 'info' as const,
    ...extra,
  });

  beforeEach(() => {
    append.mockReset();
    append.mockResolvedValue(undefined);
  });

  it('does nothing without a tenant', async () => {
    await createAuditLog(envWithPorts(), entry({ tenantId: '  ' }));
    expect(append).not.toHaveBeenCalled();
  });

  it('appends the finalized entry with a generated id and timestamp', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
    try {
      await createAuditLog(envWithPorts(), entry());
      expect(append).toHaveBeenCalledTimes(1);
      const written = append.mock.calls[0][0];
      expect(written).toMatchObject({
        tenantId: 't1',
        userId: 'u1',
        action: 'user.updated',
        resource: 'user',
        resourceId: 'r1',
        createdAt: 1893456000000,
      });
      expect(written.id).toMatch(/^[A-Za-z0-9._:-]{1,200}$/);
      expect(written.id).toHaveLength(22);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a supplied id and createdAt', async () => {
    await createAuditLog(envWithPorts(), entry({ id: 'fixed-id', createdAt: 0 }));
    expect(append.mock.calls[0][0]).toMatchObject({ id: 'fixed-id', createdAt: 0 });
  });

  it('replaces a session resource id with its digest', async () => {
    await createAuditLog(envWithPorts(), entry({ resource: 'session', resourceId: 'sess-cookie' }));
    const resourceId = append.mock.calls[0][0].resourceId as string;
    expect(resourceId).toMatch(/^sid_[0-9a-f]{64}$/);
    expect(resourceId).not.toContain('sess-cookie');
  });

  it('rejects ids that are not safe', async () => {
    for (const id of ['', 'has space', 'a/b', 'x'.repeat(201)]) {
      // an empty id is not replaced by a generated one (only undefined is)
      await expect(createAuditLog(envWithPorts(), entry({ id }))).rejects.toMatchObject({
        name: 'AuditLogDeliveryError',
        message: 'audit_log_id_invalid',
        action: 'user.updated',
        tenantId: 't1',
      });
    }
    await createAuditLog(envWithPorts(), entry({ id: 'x'.repeat(200) }));
    expect(append).toHaveBeenCalledTimes(1);
    await createAuditLog(envWithPorts(), entry({ id: 'A.b_c:d-1' }));
    expect(append).toHaveBeenCalledTimes(2);
  });

  it('rejects invalid timestamps', async () => {
    for (const createdAt of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2, Infinity]) {
      await expect(createAuditLog(envWithPorts(), entry({ createdAt }))).rejects.toMatchObject({
        message: 'audit_log_created_at_invalid',
        action: 'user.updated',
        tenantId: 't1',
      });
    }
    expect(append).not.toHaveBeenCalled();
    await createAuditLog(envWithPorts(), entry({ createdAt: Number.MAX_SAFE_INTEGER }));
    expect(append).toHaveBeenCalledTimes(1);
  });

  it('wraps a writer failure without leaking its message', async () => {
    append.mockRejectedValue(new Error('secret db detail'));
    const error = await createAuditLog(envWithPorts(), entry()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AuditLogDeliveryError);
    expect((error as AuditLogDeliveryError).message).toBe('audit_log_runtime_write_failed');
    expect((error as AuditLogDeliveryError).action).toBe('user.updated');
    expect((error as AuditLogDeliveryError).tenantId).toBe('t1');
  });
});

describe('writeLegacyAuditLog', () => {
  const append = vi.fn();
  const env = { AUDIT_RUNTIME_PORTS: { append } } as unknown as Env;
  beforeEach(() => {
    append.mockReset();
    append.mockResolvedValue(undefined);
  });

  it('fills the legacy defaults', async () => {
    await writeLegacyAuditLog(env, {
      id: 'id-1',
      tenantId: 't1',
      action: 'a.b',
      resource: 'res',
      metadata: '{}',
      severity: 'warning',
      createdAt: 5,
    });
    expect(append.mock.calls[0][0]).toEqual({
      id: 'id-1',
      tenantId: 't1',
      userId: 'system',
      action: 'a.b',
      resource: 'res',
      resourceId: '',
      ipAddress: '',
      userAgent: '',
      metadata: '{}',
      severity: 'warning',
      createdAt: 5,
    });
  });

  it('keeps supplied values (null falls back to the defaults)', async () => {
    await writeLegacyAuditLog(env, {
      id: 'id-1',
      tenantId: 't1',
      userId: 'u',
      action: 'a.b',
      resource: 'res',
      resourceId: 'rid',
      ipAddress: '9.9.9.9',
      userAgent: 'agent',
      metadata: '{"x":1}',
      severity: 'info',
      createdAt: 5,
    });
    expect(append.mock.calls[0][0]).toMatchObject({
      userId: 'u',
      resourceId: 'rid',
      ipAddress: '9.9.9.9',
      userAgent: 'agent',
      metadata: '{"x":1}',
    });
    await writeLegacyAuditLog(env, {
      id: 'id-2',
      tenantId: 't1',
      userId: null,
      action: 'a.b',
      resource: 'res',
      resourceId: null,
      ipAddress: null,
      userAgent: null,
      metadata: '{}',
      severity: 'info',
      createdAt: 5,
    });
    expect(append.mock.calls[1][0]).toMatchObject({
      userId: 'system',
      resourceId: '',
      ipAddress: '',
      userAgent: '',
    });
  });
});

describe('createAuditLogFromContext', () => {
  const append = vi.fn();
  const env = { AUDIT_RUNTIME_PORTS: { append } } as unknown as Env;
  beforeEach(() => {
    append.mockReset();
    append.mockResolvedValue(undefined);
  });

  const context = (extra: Parameters<typeof fakeContext>[0] = {}) =>
    fakeContext({
      env,
      values: { adminAuth: { userId: 'admin-1' }, tenantId: 't1' },
      headers: { 'CF-Connecting-IP': '203.0.113.9', 'User-Agent': 'test-agent' },
      ...extra,
    });

  it('writes the entry with request details and merged proxy metadata', async () => {
    const waitUntil = vi.fn();
    await createAuditLogFromContext(
      context({
        executionCtx: { waitUntil },
        headers: {
          'CF-Connecting-IP': '203.0.113.9',
          'User-Agent': 'test-agent',
          'X-Authrim-Admin-UI-Api-Mode': 'bff',
        },
      }),
      'signing_keys.rotate',
      'signing_keys',
      'kid-1',
      { reason: 'r' },
      'critical',
      'audit-1',
      1234,
      true
    );
    const written = append.mock.calls[0][0];
    expect(written).toMatchObject({
      id: 'audit-1',
      createdAt: 1234,
      tenantId: 't1',
      userId: 'admin-1',
      action: 'signing_keys.rotate',
      resource: 'signing_keys',
      resourceId: 'kid-1',
      ipAddress: '203.0.113.9',
      userAgent: 'test-agent',
      severity: 'critical',
      requireDurableFanout: true,
    });
    expect(JSON.parse(written.metadata)).toEqual({
      reason: 'r',
      admin_ui_api_mode: 'bff',
    });
  });

  it('defaults severity, omits requireDurableFanout and resolves the client address', async () => {
    const run = (headers: Record<string, string>) =>
      createAuditLogFromContext(context({ headers }), 'a.b', 'res', 'rid', {});
    await run({ 'CF-Connecting-IP': '1.1.1.1', 'X-Forwarded-For': '2.2.2.2' });
    await run({ 'X-Forwarded-For': ' 3.3.3.3 , 4.4.4.4', 'X-Real-IP': '5.5.5.5' });
    await run({ 'X-Real-IP': '5.5.5.5' });
    await run({});
    const written = append.mock.calls.map((c) => c[0]);
    expect(written.map((w) => w.ipAddress)).toEqual(['1.1.1.1', '3.3.3.3', '5.5.5.5', 'unknown']);
    expect(written[0].userAgent).toBe('unknown');
    expect(written[0].severity).toBe('info');
    expect('requireDurableFanout' in written[0]).toBe(false);
    expect(JSON.parse(written[0].metadata)).toEqual({});
  });

  it('returns quietly for a fail-open action without admin auth or tenant', async () => {
    await createAuditLogFromContext(
      context({ values: { tenantId: 't1' } }),
      'token.issued',
      'token',
      'x',
      {}
    );
    await createAuditLogFromContext(
      context({ values: { adminAuth: { userId: 'a' } } }),
      'token.issued',
      'token',
      'x',
      {}
    );
    await createAuditLogFromContext(
      context({ values: { adminAuth: { userId: 'a' }, tenantId: '  ' } }),
      'token.issued',
      'token',
      'x',
      {}
    );
    expect(append).not.toHaveBeenCalled();
  });

  it('throws a delivery error for a fail-closed action without admin auth or tenant', async () => {
    await expect(
      createAuditLogFromContext(
        context({ values: { tenantId: 't1' } }),
        'zzz.unclassified',
        'res',
        'x',
        {}
      )
    ).rejects.toMatchObject({
      message: 'audit_log_admin_auth_required',
      action: 'zzz.unclassified',
      tenantId: 'unknown',
    });
    await expect(
      createAuditLogFromContext(
        context({ values: { adminAuth: { userId: 'a' } } }),
        'zzz.unclassified',
        'res',
        'x',
        {}
      )
    ).rejects.toMatchObject({
      message: 'audit_log_tenant_id_required',
      action: 'zzz.unclassified',
      tenantId: 'unknown',
    });
    expect(append).not.toHaveBeenCalled();
  });
});

describe('scheduleAuditLog', () => {
  it('hands the promise to waitUntil when there is a context', () => {
    const waitUntil = vi.fn();
    const promise = Promise.resolve();
    scheduleAuditLog({ waitUntil }, promise);
    expect(waitUntil).toHaveBeenCalledWith(promise);
  });

  it('does nothing without a context', () => {
    expect(() => scheduleAuditLog(undefined, Promise.resolve())).not.toThrow();
  });
});

describe('scheduleAuditLogFromContext', () => {
  it('writes through the context and schedules the promise', async () => {
    const append = vi.fn().mockResolvedValue(undefined);
    const waitUntil = vi.fn();
    const c = fakeContext({
      env: { AUDIT_RUNTIME_PORTS: { append } } as unknown as Env,
      values: { adminAuth: { userId: 'a' }, tenantId: 't1' },
      executionCtx: { waitUntil },
    });
    scheduleAuditLogFromContext(c, 'a.b', 'res', 'rid', { k: 1 }, 'warning');
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await waitUntil.mock.calls[0][0];
    expect(append.mock.calls[0][0]).toMatchObject({
      action: 'a.b',
      resource: 'res',
      resourceId: 'rid',
      severity: 'warning',
    });
  });

  it('swallows write failures into the scheduled promise', async () => {
    const waitUntil = vi.fn();
    const c = fakeContext({
      env: {
        AUDIT_RUNTIME_PORTS: { append: vi.fn().mockRejectedValue(new Error('x')) },
      } as unknown as Env,
      values: { adminAuth: { userId: 'a' }, tenantId: 't1' },
      executionCtx: { waitUntil },
    });
    scheduleAuditLogFromContext(c, 'a.b', 'res', 'rid', {});
    await expect(waitUntil.mock.calls[0][0]).resolves.toBeUndefined();
  });
});
