import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Context } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import { exportJWK, generateKeyPair } from 'jose';

const securityRegressionIt =
  process.env.AUTHRIM_SECURITY_REGRESSION_SUITE === 'true' ? it : it.skip;

const {
  mockRepo,
  mockInstallationRepo,
  mockClientRepository,
  mockIntrospectTokenFromContext,
  mockGetSessionStoreBySessionId,
  mockSessionStore,
  mockGetTenantIdFromContext,
  mockCreateAuthContextFromHono,
  mockRecordAccountOperation,
  mockAccountCoreAdapter,
  mockResolveAccountDataContextFromHono,
} = vi.hoisted(() => {
  const repo = {
    findByUserId: vi.fn(),
    findByInstallationId: vi.fn(),
    findById: vi.fn(),
    update: vi.fn(),
    revoke: vi.fn(),
  };
  const installationRepo = {
    ensureForDeviceSecret: vi.fn(),
    findById: vi.fn(),
    findByUserId: vi.fn(),
    updateDisplayName: vi.fn(),
    revoke: vi.fn(),
  };
  const clientRepository = {
    findByClientId: vi.fn(),
  };
  const sessionStore = {
    getSessionRpc: vi.fn(),
  };

  return {
    mockRepo: repo,
    mockInstallationRepo: installationRepo,
    mockClientRepository: clientRepository,
    mockIntrospectTokenFromContext: vi.fn(),
    mockGetSessionStoreBySessionId: vi.fn().mockReturnValue({ stub: sessionStore }),
    mockSessionStore: sessionStore,
    mockGetTenantIdFromContext: vi.fn().mockReturnValue('default'),
    mockCreateAuthContextFromHono: vi.fn().mockReturnValue({
      coreAdapter: {},
      repositories: {
        client: clientRepository,
      },
    }),
    mockRecordAccountOperation: vi.fn(),
    /** The user's account database, distinct from the tenant metadata database ({}). */
    mockAccountCoreAdapter: { database: 'account' },
    mockResolveAccountDataContextFromHono: vi.fn(),
  };
});

vi.mock('../account-operation-log', () => ({
  recordAccountOperation: mockRecordAccountOperation,
}));

const mockTokenClient = vi.hoisted(() =>
  vi.fn(async () => null as { subject_type?: string } | null)
);

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    DeviceSecretRepository: vi.fn(function DeviceSecretRepositoryMock() {
      return mockRepo;
    }),
    DeviceInstallationRepository: vi.fn(function DeviceInstallationRepositoryMock() {
      return mockInstallationRepo;
    }),
    introspectTokenFromContext: mockIntrospectTokenFromContext,
    // No registration of the token's client is read here (the real lookup needs a request cache).
    introspectedTokenClient: mockTokenClient,
    getSessionStoreBySessionId: mockGetSessionStoreBySessionId,
    isShardedSessionId: vi.fn((sessionId: string) => sessionId.startsWith('g1:')),
    getDeviceSecretInstallationId: (device: { id: string; installation_id?: string }) =>
      device.installation_id ?? device.id,
    getTenantIdFromContext: mockGetTenantIdFromContext,
    createAuthContextFromHono: mockCreateAuthContextFromHono,
    // The user's account database, where its devices are stored.
    resolveAccountDataContextFromHono: mockResolveAccountDataContextFromHono,
    createAccountAuthContextFromHono: () => ({ coreAdapter: mockAccountCoreAdapter }),
    getLogger: () => ({
      module: () => ({
        error: vi.fn(),
        warn: vi.fn(),
      }),
    }),
  };
});

import {
  listMyDevicesHandler,
  updateMyDeviceHandler,
  deleteMyDeviceHandler,
} from '../self-service-devices';

type MockContextOptions = {
  query?: Record<string, string | undefined>;
  params?: Record<string, string>;
  body?: unknown;
  authHeader?: string | null;
  cookie?: string;
  url?: string;
  env?: Partial<Env>;
};

function createMockContext(options: MockContextOptions = {}) {
  const headers = new Headers();
  const requestHeaders: Record<string, string> = {};
  if (options.authHeader !== null) {
    requestHeaders.Authorization = options.authHeader ?? 'Bearer access-token';
  }
  if (options.cookie) {
    requestHeaders.Cookie = options.cookie;
  }
  const request = new Request(options.url ?? 'https://op.example.com/me/devices', {
    headers: requestHeaders,
  });
  return {
    env: {
      LOGGING_CURSOR_HMAC_SECRET: 'cursor-secret',
      ...options.env,
    } as Env,
    req: {
      method: 'GET',
      url: request.url,
      raw: request,
      header: (name: string) => request.headers.get(name) ?? undefined,
      query: (name: string) => options.query?.[name],
      param: (name: string) => options.params?.[name] ?? '',
      json: vi.fn().mockResolvedValue(options.body),
    },
    header: (name: string, value: string) => {
      headers.set(name, value);
    },
    json: (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: {
          'Content-Type': 'application/json',
          ...Object.fromEntries(headers.entries()),
        },
      }),
    get: vi.fn().mockReturnValue(undefined),
  } as unknown as Context<{ Bindings: Env }>;
}

const accessClaims = {
  sub: 'user-001',
  client_id: 'native-client-001',
  sid: 'sid-current',
  authrim_installation_id: 'inst-current',
};

const currentDevice = {
  id: 'ds-current',
  installation_id: 'inst-current',
  tenant_id: 'default',
  client_id: 'native-client-001',
  user_id: 'user-001',
  session_id: 'sid-current',
  secret_hash: 'hash-current',
  device_platform: 'ios',
  created_at: 1_777_000_000_000,
  updated_at: 1_777_000_000_000,
  expires_at: 1_879_000_000_000,
  last_used_at: 1_778_000_000_000,
  use_count: 2,
  is_active: 1,
};

const otherDevice = {
  id: 'ds-other',
  installation_id: 'inst-other',
  tenant_id: 'default',
  client_id: 'native-client-001',
  user_id: 'user-001',
  session_id: 'sid-other',
  secret_hash: 'hash-other',
  device_name: 'Work Mac',
  device_platform: 'macos',
  created_at: 1_776_000_000_000,
  updated_at: 1_776_000_000_000,
  expires_at: 1_879_000_000_000,
  last_used_at: 1_777_000_000_000,
  use_count: 1,
  is_active: 1,
};

const currentInstallation = {
  id: 'inst-current',
  tenant_id: 'default',
  user_id: 'user-001',
  client_id: 'native-client-001',
  trust_group_id: 'tg-wallet',
  session_id: 'sid-current',
  display_name: '',
  device_platform: 'ios',
  created_at: 1_777_000_000_000,
  updated_at: 1_777_000_000_000,
  last_seen_at: 1_778_000_000_000,
  is_active: 1,
};

const targetInstallation = {
  id: 'inst-target',
  tenant_id: 'default',
  user_id: 'user-001',
  client_id: 'other-native-client',
  trust_group_id: 'tg-wallet',
  source_installation_id: 'inst-current',
  source_client_id: 'native-client-001',
  session_id: 'sid-current',
  display_name: 'Companion App',
  device_platform: 'ios',
  created_at: 1_777_500_000_000,
  updated_at: 1_777_500_000_000,
  last_seen_at: 1_777_500_000_000,
  is_active: 1,
};

describe('/me/devices handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockTokenClient.mockResolvedValue({ subject_type: 'public' });
    mockResolveAccountDataContextFromHono.mockResolvedValue({});
    mockIntrospectTokenFromContext.mockResolvedValue({
      valid: true,
      claims: accessClaims,
    });
    mockSessionStore.getSessionRpc.mockResolvedValue({
      id: 'g1:apac:3:session_cookie',
      userId: 'user-001',
      createdAt: 1_777_000_000_000,
      expiresAt: Date.now() + 60_000,
      data: {},
    });
    mockRepo.findByUserId.mockResolvedValue([otherDevice, currentDevice]);
    mockRepo.findByInstallationId.mockResolvedValue(currentDevice);
    mockRepo.findById.mockResolvedValue(currentDevice);
    mockRepo.update.mockResolvedValue({
      ...currentDevice,
      device_name: 'My iPhone',
    });
    mockRepo.revoke.mockResolvedValue(true);
    mockClientRepository.findByClientId.mockImplementation(
      async (clientId: string) =>
        ({
          'native-client-001': { client_id: 'native-client-001', client_name: 'Authrim Wallet' },
          'other-native-client': {
            client_id: 'other-native-client',
            client_name: 'Companion Native',
          },
        })[clientId] ?? null
    );
    mockInstallationRepo.ensureForDeviceSecret.mockResolvedValue(null);
    mockInstallationRepo.findById.mockResolvedValue(null);
    mockInstallationRepo.findByUserId.mockResolvedValue([]);
    mockInstallationRepo.updateDisplayName.mockResolvedValue(null);
    mockInstallationRepo.revoke.mockResolvedValue(false);
  });

  it('lists devices with current-first cursor pagination and canonical shape', async () => {
    const firstResponse = await listMyDevicesHandler(createMockContext({ query: { limit: '1' } }));
    const firstBody = (await firstResponse.json()) as {
      devices: Array<Record<string, unknown>>;
      next_cursor?: string;
    };

    expect(firstResponse.status).toBe(200);
    expect(firstBody.devices).toHaveLength(1);
    expect(firstBody.devices[0]).toMatchObject({
      id: 'inst-current',
      display_name: '',
      fallback_display_name: 'ios device',
      platform: 'ios',
      current: true,
      client_id: 'native-client-001',
      app_display_name: 'Authrim Wallet',
      last_seen_at: '2026-05-05T16:53:20Z',
      last_seen_at_unix: 1778000000,
    });
    expect(firstBody.next_cursor).toMatch(/^cur_/);

    const secondResponse = await listMyDevicesHandler(
      createMockContext({ query: { cursor: firstBody.next_cursor } })
    );
    const secondBody = (await secondResponse.json()) as {
      devices: Array<Record<string, unknown>>;
      next_cursor?: string;
    };

    expect(secondResponse.status).toBe(200);
    expect(secondBody.devices[0]).toMatchObject({
      id: 'inst-other',
      display_name: 'Work Mac',
      platform: 'macos',
      current: false,
      client_id: 'native-client-001',
      app_display_name: 'Authrim Wallet',
      last_seen_at: '2026-04-24T03:06:40Z',
      last_seen_at_unix: 1777000000,
    });
    expect(secondBody.devices[0].fallback_display_name).toBeUndefined();
    expect(secondBody.next_cursor).toBeUndefined();
  });

  it('lists the devices of the account a pairwise app’s token is for, and names the caller by the sub it was given in the cursor', async () => {
    mockIntrospectTokenFromContext.mockResolvedValue({
      valid: true,
      claims: { ...accessClaims, sub: 'sub-the-app-was-given', authrim_subject_ref: 'sr1.a.b' },
      accountUserId: 'user-001',
    });

    const response = await listMyDevicesHandler(
      createMockContext({ query: { limit: '1' } }) as never
    );
    const body = await response.json<{ next_cursor?: string }>();

    expect(response.status).toBe(200);
    expect(mockIntrospectTokenFromContext).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ allowSubjectReference: true })
    );
    // Looked up by the account, whatever sub the app was given.
    expect(mockRepo.findByUserId.mock.calls[0]?.[0]).toBe('user-001');
    // The cursor the client holds names the sub it was given, never the account.
    const payload = atob(
      (body.next_cursor ?? '')
        .slice('cur_'.length)
        .split('.')[0]
        .replace(/-/g, '+')
        .replace(/_/g, '/')
    );
    expect(payload).toContain('sub-the-app-was-given');
    expect(payload).not.toContain('user-001');
  });

  it('refuses a pairwise app’s token that carries no account reference (issued before tokens did)', async () => {
    mockTokenClient.mockResolvedValue({ subject_type: 'pairwise' });
    mockIntrospectTokenFromContext.mockResolvedValue({
      valid: true,
      claims: { ...accessClaims, token_use: 'access', jti: 'jti-1' },
    });

    const response = await listMyDevicesHandler(createMockContext({}) as never);

    expect(response.status).toBe(401);
    expect(mockRepo.findByUserId).not.toHaveBeenCalled();
  });

  it('lists devices with an Account Page cookie session', async () => {
    const response = await listMyDevicesHandler(
      createMockContext({
        authHeader: null,
        cookie: 'authrim_session=g1%3Aapac%3A3%3Asession_cookie',
        url: 'https://op.example.com/api/account/devices',
      })
    );
    const body = (await response.json()) as {
      devices: Array<Record<string, unknown>>;
    };

    expect(response.status).toBe(200);
    expect(mockIntrospectTokenFromContext).not.toHaveBeenCalled();
    expect(mockGetSessionStoreBySessionId).toHaveBeenCalledWith(
      expect.anything(),
      'g1:apac:3:session_cookie',
      'default'
    );
    expect(body.devices[0]).toMatchObject({
      id: 'inst-current',
      current: false,
      fallback_display_name: 'ios device',
    });
  });

  it('keeps /me/devices bearer-only when no Authorization header is present', async () => {
    const response = await listMyDevicesHandler(
      createMockContext({
        authHeader: null,
        cookie: 'authrim_session=g1%3Aapac%3A3%3Asession_cookie',
      })
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toContain('Bearer');
    expect(body.error).toBe('invalid_token');
    expect(mockGetSessionStoreBySessionId).not.toHaveBeenCalled();
  });

  it('keeps /api/account/devices cookie-only even when Authorization is present', async () => {
    const response = await listMyDevicesHandler(
      createMockContext({
        authHeader: 'Bearer access-token',
        url: 'https://op.example.com/api/account/devices',
      })
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(401);
    expect(body.error).toBe('unauthorized');
    expect(mockIntrospectTokenFromContext).not.toHaveBeenCalled();
  });

  it('lists canonical installations from the current trust_group', async () => {
    mockRepo.findByUserId.mockResolvedValue([]);
    mockInstallationRepo.findById.mockResolvedValue(currentInstallation);
    mockInstallationRepo.findByUserId.mockResolvedValue([targetInstallation, currentInstallation]);

    const response = await listMyDevicesHandler(createMockContext());
    const body = (await response.json()) as {
      devices: Array<Record<string, unknown>>;
    };

    expect(response.status).toBe(200);
    expect(mockInstallationRepo.findByUserId).toHaveBeenCalledWith('user-001', 'default', {
      validOnly: true,
      trustGroupId: 'tg-wallet',
      clientId: undefined,
    });
    expect(body.devices.map((device) => device.id)).toEqual(['inst-current', 'inst-target']);
    expect(body.devices[1]).toMatchObject({
      id: 'inst-target',
      display_name: 'Companion App',
      platform: 'ios',
      current: false,
      client_id: 'other-native-client',
      app_display_name: 'Companion Native',
    });
  });

  it('omits unresolved app display names', async () => {
    mockRepo.findByUserId.mockResolvedValue([]);
    mockInstallationRepo.findById.mockResolvedValue(currentInstallation);
    mockInstallationRepo.findByUserId.mockResolvedValue([currentInstallation]);
    mockClientRepository.findByClientId.mockResolvedValue(null);

    const response = await listMyDevicesHandler(createMockContext());
    const body = (await response.json()) as {
      devices: Array<Record<string, unknown>>;
    };

    expect(response.status).toBe(200);
    expect(body.devices[0]).toMatchObject({
      id: 'inst-current',
      client_id: 'native-client-001',
    });
    expect(body.devices[0].app_display_name).toBeUndefined();
  });

  it('rejects tampered cursors with invalid_cursor details', async () => {
    const response = await listMyDevicesHandler(
      createMockContext({ query: { cursor: 'cur_tampered.signature' } })
    );
    const body = (await response.json()) as {
      error: string;
      error_details?: { code?: string };
    };

    expect(response.status).toBe(400);
    expect(body.error).toBe('invalid_request');
    expect(body.error_details?.code).toBe('invalid_cursor');
  });

  it("reads the user's devices from its account database", async () => {
    mockRepo.findByUserId.mockResolvedValue([]);
    const response = await listMyDevicesHandler(createMockContext());

    expect(response.status).toBe(200);
    expect(mockResolveAccountDataContextFromHono).toHaveBeenCalledWith(
      expect.anything(),
      'user-001'
    );
    const { DeviceSecretRepository, DeviceInstallationRepository } =
      await import('@authrim/ar-lib-core');
    expect(vi.mocked(DeviceSecretRepository).mock.calls[0]?.[0]).toBe(mockAccountCoreAdapter);
    expect(vi.mocked(DeviceInstallationRepository).mock.calls[0]?.[0]).toBe(mockAccountCoreAdapter);
  });

  it.each([
    ['no active account', 'lookup_destination_revalidation_failed', 401],
    ['an unavailable account route', 'account_data_runtime_registry_unavailable', 503],
  ])('refuses device access for %s', async (_label, code, status) => {
    mockResolveAccountDataContextFromHono.mockRejectedValue(new Error(code));
    const response = await deleteMyDeviceHandler(createMockContext({ params: { id: 'inst-1' } }));

    expect(response.status).toBe(status);
    expect(mockRepo.revoke).not.toHaveBeenCalled();
  });

  it('caps list limit at 100', async () => {
    const manyDevices = Array.from({ length: 101 }, (_, index) => ({
      ...otherDevice,
      id: `ds-${index}`,
      installation_id: `inst-${index}`,
      session_id: `sid-${index}`,
      last_used_at: 1_777_000_000_000 + index,
    }));
    mockRepo.findByUserId.mockResolvedValue(manyDevices);

    const response = await listMyDevicesHandler(createMockContext({ query: { limit: '101' } }));
    const body = (await response.json()) as {
      devices: Array<Record<string, unknown>>;
      next_cursor?: string;
    };

    expect(response.status).toBe(200);
    expect(body.devices).toHaveLength(100);
    expect(body.next_cursor).toMatch(/^cur_/);
  });

  it('renames an owned device and returns canonical device shape', async () => {
    const response = await updateMyDeviceHandler(
      createMockContext({
        params: { id: 'inst-current' },
        body: { display_name: '  My   iPhone  ' },
      })
    );
    const body = (await response.json()) as { device: Record<string, unknown> };

    expect(response.status).toBe(200);
    expect(mockRepo.findByInstallationId).toHaveBeenCalledWith('inst-current');
    expect(mockRepo.update).toHaveBeenCalledWith(
      'ds-current',
      { device_name: 'My iPhone' },
      'default'
    );
    expect(body.device).toMatchObject({
      id: 'inst-current',
      display_name: 'My iPhone',
      platform: 'ios',
      current: true,
      client_id: 'native-client-001',
      app_display_name: 'Authrim Wallet',
    });
    expect(body.device.fallback_display_name).toBeUndefined();
    expect(mockRecordAccountOperation).toHaveBeenCalledWith(expect.anything(), {
      userId: 'user-001',
      action: 'account.device.updated',
      resourceType: 'device',
      resourceId: 'inst-current',
      metadata: { fields: ['display_name'] },
    });
  });

  it('rejects empty display names', async () => {
    const response = await updateMyDeviceHandler(
      createMockContext({
        params: { id: 'inst-current' },
        body: { display_name: '     ' },
      })
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(400);
    expect(body).toMatchObject({
      error: 'invalid_request',
      error_description: 'display_name must not be empty',
    });
  });

  it('rejects display names longer than 64 characters', async () => {
    const response = await updateMyDeviceHandler(
      createMockContext({
        params: { id: 'inst-current' },
        body: { display_name: 'a'.repeat(65) },
      })
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(400);
    expect(body).toMatchObject({
      error: 'invalid_request',
      error_description: 'display_name must not exceed 64 characters',
    });
  });

  it('unlinks an owned current device using the canonical response envelope', async () => {
    const response = await deleteMyDeviceHandler(
      createMockContext({ params: { id: 'inst-current' } })
    );
    const body = (await response.json()) as {
      ok: boolean;
      device_unlink_result: Record<string, unknown>;
    };

    expect(response.status).toBe(200);
    expect(mockRepo.findByInstallationId).toHaveBeenCalledWith('inst-current');
    expect(mockRepo.revoke).toHaveBeenCalledWith('ds-current', 'device_unlink', 'default');
    expect(body).toEqual({
      ok: true,
      device_unlink_result: {
        action: 'device_unlinked',
        target_id: 'inst-current',
        signed_out_required: true,
        status: 'completed',
      },
    });
    expect(mockRecordAccountOperation).toHaveBeenCalledWith(expect.anything(), {
      userId: 'user-001',
      action: 'account.device.unlinked',
      resourceType: 'device',
      resourceId: 'inst-current',
      metadata: { current: true },
    });
  });

  it('unlinks an owned non-current device without requiring sign-out', async () => {
    mockRepo.findByInstallationId.mockImplementation(async (installationId: string) =>
      installationId === 'inst-other' ? otherDevice : null
    );

    const response = await deleteMyDeviceHandler(
      createMockContext({ params: { id: 'inst-other' } })
    );
    const body = (await response.json()) as {
      ok: boolean;
      device_unlink_result: Record<string, unknown>;
    };

    expect(response.status).toBe(200);
    expect(mockRepo.revoke).toHaveBeenCalledWith('ds-other', 'device_unlink', 'default');
    expect(body.device_unlink_result).toEqual({
      action: 'device_unlinked',
      target_id: 'inst-other',
      signed_out_required: false,
      status: 'completed',
    });
  });

  it('unlinks a canonical target-side installation without revoking the source device_secret', async () => {
    mockInstallationRepo.findById.mockResolvedValue(targetInstallation);
    mockInstallationRepo.revoke.mockResolvedValue(true);

    const response = await deleteMyDeviceHandler(
      createMockContext({ params: { id: 'inst-target' } })
    );
    const body = (await response.json()) as {
      ok: boolean;
      device_unlink_result: Record<string, unknown>;
    };

    expect(response.status).toBe(200);
    expect(mockInstallationRepo.revoke).toHaveBeenCalledWith(
      'inst-target',
      'default',
      'device_unlink'
    );
    expect(mockRepo.revoke).not.toHaveBeenCalled();
    expect(body.device_unlink_result).toEqual({
      action: 'device_unlinked',
      target_id: 'inst-target',
      signed_out_required: false,
      status: 'completed',
    });
  });

  it('prevents a Bearer token for another client from listing, renaming, or unlinking unrelated client devices', async () => {
    mockIntrospectTokenFromContext.mockResolvedValue({
      valid: true,
      claims: {
        sub: 'user-001',
        client_id: 'unrelated-dcr-client',
        sid: 'sid-unrelated',
      },
    });
    mockRepo.findByUserId.mockResolvedValue([otherDevice, currentDevice]);
    mockInstallationRepo.findByUserId.mockResolvedValue([currentInstallation, targetInstallation]);
    mockInstallationRepo.findById.mockResolvedValue(currentInstallation);

    const listRes = await listMyDevicesHandler(createMockContext());
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({ devices: [] });

    const renameRes = await updateMyDeviceHandler(
      createMockContext({
        params: { id: 'inst-current' },
        body: { display_name: 'Hijacked Name' },
      })
    );
    expect(renameRes.status).toBe(404);
    expect(mockInstallationRepo.updateDisplayName).not.toHaveBeenCalled();
    expect(mockRepo.update).not.toHaveBeenCalled();

    const deleteRes = await deleteMyDeviceHandler(
      createMockContext({ params: { id: 'inst-current' } })
    );
    expect(deleteRes.status).toBe(404);
    expect(mockInstallationRepo.revoke).not.toHaveBeenCalled();
    expect(mockRepo.revoke).not.toHaveBeenCalled();
  });

  it('rejects a Bearer token without client_id on /me/devices', async () => {
    mockIntrospectTokenFromContext.mockResolvedValue({
      valid: true,
      claims: { sub: 'user-001' },
    });

    const res = await listMyDevicesHandler(createMockContext());
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'insufficient_scope' });
  });
});

describe('/me/devices with a token whose sub is not an account id', () => {
  // The resource's own token check (introspectToken), as deployed: a signed token, not a mock.
  // One key pair for the block: the verification key is cached per tenant and key id.
  const keyPair = generateKeyPair('RS256');
  async function signedTokenSetup() {
    const actual =
      await vi.importActual<typeof import('@authrim/ar-lib-core')>('@authrim/ar-lib-core');
    const { privateKey, publicKey } = await keyPair;
    const kv = {
      get: async () => null,
      put: async () => {},
      delete: async () => {},
    } as unknown as KVNamespace;
    const env = {
      ISSUER_URL: 'https://op.example.com',
      PUBLIC_JWK_JSON: JSON.stringify(await exportJWK(publicKey)),
      KEY_ID: 'kid-1',
      REVOKED_TOKENS: kv,
      NONCE_STORE: kv,
    } as Partial<Env>;
    mockIntrospectTokenFromContext.mockImplementation((c: ReturnType<typeof createMockContext>) =>
      actual.introspectToken({
        method: c.req.method,
        url: c.req.url,
        headers: c.req.raw.headers,
        env: c.env,
        tenantId: 'default',
      })
    );
    const sign = async (claims: Record<string, unknown>) =>
      (
        await actual.createAccessToken(
          {
            iss: 'https://op.example.com',
            aud: 'https://op.example.com',
            scope: 'openid',
            client_id: 'native-client-001',
            ...claims,
          } as Parameters<typeof actual.createAccessToken>[0],
          privateKey,
          'kid-1',
          3600
        )
      ).token;
    return { env, sign };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveAccountDataContextFromHono.mockResolvedValue({});
    mockRepo.findByUserId.mockResolvedValue([]);
    mockInstallationRepo.findByUserId.mockResolvedValue([]);
  });

  securityRegressionIt(
    'does not act on the account a mapped sub equals when the token carries a sealed reference',
    async () => {
      // A Token Exchange of an ID token whose identity mapping chose "user-002", another user's
      // account id: the token is user-001's, which only the authorization server can tell.
      const { env, sign } = await signedTokenSetup();
      const token = await sign({ sub: 'user-002', authrim_subject_ref: 'sr1.iv.ciphertext' });

      const response = await listMyDevicesHandler(
        createMockContext({ authHeader: `Bearer ${token}`, env })
      );

      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: 'invalid_token' });
      expect(mockResolveAccountDataContextFromHono).not.toHaveBeenCalled();
      expect(mockRepo.findByUserId).not.toHaveBeenCalled();
    }
  );

  it("acts on the account of a token whose sub is the user's id", async () => {
    const { env, sign } = await signedTokenSetup();
    const token = await sign({ sub: 'user-001' });

    const response = await listMyDevicesHandler(
      createMockContext({ authHeader: `Bearer ${token}`, env })
    );

    expect(response.status).toBe(200);
    expect(mockRepo.findByUserId).toHaveBeenCalledWith('user-001', 'default', true);
  });
});
