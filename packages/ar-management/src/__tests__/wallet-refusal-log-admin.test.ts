import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '@authrim/ar-lib-core';

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  start: vi.fn(),
  clear: vi.fn(),
  audit: vi.fn(async (_c: unknown, _input: unknown) => 'audit-1'),
}));

vi.mock('../admin-shared', () => ({ writeAdminAuditLog: mocks.audit }));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    getLogger: () => ({
      module: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
    }),
    loadWalletRefusalLog: mocks.load,
    startWalletRefusalCapture: mocks.start,
    clearWalletRefusalLog: mocks.clear,
  };
});

import {
  walletRefusalCaptureStart,
  walletRefusalLogClear,
  walletRefusalLogGet,
} from '../wallet-refusal-log-admin';

const ITEM = {
  at: 1000,
  endpoint: 'par' as const,
  reason: 'wallet_not_allowed',
  clientId: 'some-wallet',
  redirectUri: 'wallet://app/cb',
  userAgent: 'Wallet/1',
  attestation: {
    alg: 'ES256',
    iss: 'https://provider.example.com',
    sub: 'some-wallet',
    x5cCount: 1,
    certificates: [
      {
        sha256: 'a'.repeat(64),
        certificate: 'BASE64DER',
        subjectCommonNames: ['Wallet CA'],
        isCA: true,
        selfIssued: true,
        notAfter: 2000,
      },
    ],
  },
};

function app(canManage = true) {
  const scope = { tenantId: 'tenant-1', canManage };
  const hono = new Hono<{ Bindings: Env }>();
  hono.get('/r', (c) => walletRefusalLogGet(c, scope));
  hono.post('/r/capture', (c) => walletRefusalCaptureStart(c, scope));
  hono.delete('/r', (c) => walletRefusalLogClear(c, scope));
  return hono;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  mocks.load.mockResolvedValue({ version: 1, captureUntil: 0, items: [] });
});

describe('GET', () => {
  it('shows the record, the certificates included, and whether a window is open', async () => {
    mocks.load.mockResolvedValue({ version: 1, captureUntil: Date.now() + 60_000, items: [ITEM] });
    const response = await app().request('/r');
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(mocks.load.mock.calls[0][1]).toBe('tenant-1');
    expect(await response.json()).toMatchObject({
      can_manage: true,
      capturing: true,
      items: [
        {
          at: 1000,
          endpoint: 'par',
          reason: 'wallet_not_allowed',
          client_id: 'some-wallet',
          redirect_uri: 'wallet://app/cb',
          user_agent: 'Wallet/1',
          attestation: {
            alg: 'ES256',
            iss: 'https://provider.example.com',
            sub: 'some-wallet',
            x5c_count: 1,
            certificates: [
              {
                sha256: 'a'.repeat(64),
                certificate: 'BASE64DER',
                subject_common_names: ['Wallet CA'],
                is_ca: true,
                self_issued: true,
                not_after: 2000,
              },
            ],
          },
        },
      ],
    });
  });

  it('says a window that has ended is closed, and omits what an attempt did not carry', async () => {
    mocks.load.mockResolvedValue({
      version: 1,
      captureUntil: Date.now() - 1,
      items: [{ at: 1, endpoint: 'par', reason: 'attestation_malformed', clientId: 'x' }],
    });
    const body = await (
      await app().request('/r')
    ).json<{
      capturing: boolean;
      items: Record<string, unknown>[];
    }>();
    expect(body.capturing).toBe(false);
    expect(
      (await (await app(false).request('/r')).json<{ can_manage: boolean }>()).can_manage
    ).toBe(false);
    expect(Object.keys(body.items[0]).sort()).toEqual(['at', 'client_id', 'endpoint', 'reason']);
  });
});

describe('POST capture', () => {
  it('opens a window for the tenant and audits it', async () => {
    mocks.start.mockResolvedValue({ version: 1, captureUntil: Date.now() + 600_000, items: [] });
    const response = await app().request('/r/capture', { method: 'POST' });
    expect(response.status).toBe(200);
    expect(mocks.start.mock.calls[0][1]).toBe('tenant-1');
    expect(await response.json()).toMatchObject({ capturing: true, items: [] });
    expect(mocks.audit.mock.calls[0][1]).toMatchObject({
      action: 'wallet_allowlist.refusal_capture_started',
      resourceId: 'tenant-1',
    });
  });

  it('answers 500 and audits nothing when the record cannot be written', async () => {
    mocks.start.mockRejectedValue(new Error('kv down'));
    expect((await app().request('/r/capture', { method: 'POST' })).status).toBe(500);
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});

describe('DELETE', () => {
  it('clears the record, closes the window and audits it', async () => {
    mocks.clear.mockResolvedValue(undefined);
    const response = await app().request('/r', { method: 'DELETE' });
    expect(response.status).toBe(200);
    expect(mocks.clear.mock.calls[0][1]).toBe('tenant-1');
    expect(await response.json()).toEqual({
      can_manage: true,
      capturing: false,
      capture_until: 0,
      items: [],
    });
    expect(mocks.audit.mock.calls[0][1]).toMatchObject({
      action: 'wallet_allowlist.refusal_log_cleared',
    });
  });

  it('answers 500 when the record cannot be written', async () => {
    mocks.clear.mockRejectedValue(new Error('kv down'));
    expect((await app().request('/r', { method: 'DELETE' })).status).toBe(500);
  });

  it('says that the record cannot be read, instead of that it is empty', async () => {
    mocks.load.mockRejectedValue(new Error('kv down'));
    const response = await app().request('/r');
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'temporarily_unavailable' });
  });
});
