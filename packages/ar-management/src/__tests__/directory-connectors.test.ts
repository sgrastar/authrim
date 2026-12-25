import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkDirectoryConnectorHealthHandler,
  getDirectoryConnectorsHandler,
  issueDirectoryConnectorSecretHandler,
  listDirectoryConnectorFleetHandler,
  listDirectoryConnectorRelayEventsHandler,
  listDirectoryPendingUsersHandler,
  rotateDirectoryConnectorSecretHandler,
  updateDirectoryConnectorsHandler,
  updateDirectoryConnectorFleetInstanceHandler,
  updateDirectoryPendingUserHandler,
} from '../routes/directory-connectors';

// Admin operations are recorded through the forwarding shim (see the helper).
vi.mock('../admin-operation-audit', () => import('./helpers/legacy-admin-audit-shim'));

const mocks = vi.hoisted(() => ({
  safeFetch: vi.fn(),
  readResponseTextWithLimit: vi.fn(),
  createAuditLogFromContext: vi.fn(),
  publishAccountExternalSubjectAddition: vi.fn(),
  resolveAccountDataContext: vi.fn(),
  coreAdapter: {
    query: vi.fn(),
    queryOne: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(),
  },
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    safeFetch: mocks.safeFetch,
    readResponseTextWithLimit: mocks.readResponseTextWithLimit,
    createAuditLogFromContext: mocks.createAuditLogFromContext,
    createAuthContextFromHono: vi.fn(() => ({ coreAdapter: mocks.coreAdapter })),
    ensureDatabaseAdapter: vi.fn(() => mocks.coreAdapter),
    resolveAccountDataContext: mocks.resolveAccountDataContext,
  };
});

vi.mock('../account-identifier-addition', () => ({
  publishAccountExternalSubjectAddition: mocks.publishAccountExternalSubjectAddition,
}));

function createKV(initial: Record<string, unknown> = {}) {
  const values = new Map<string, string>();
  for (const [key, value] of Object.entries(initial)) {
    values.set(key, JSON.stringify(value));
  }
  return {
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      values.delete(key);
    }),
  };
}

function createContext(
  tenantId: string,
  body?: unknown,
  initialSettings: Record<string, unknown> = {},
  connectorId?: string,
  envOverrides: Record<string, unknown> = {},
  query: Record<string, string | undefined> = {},
  pendingId?: string,
  instanceId?: string
) {
  const settings = createKV(initialSettings);
  return {
    req: {
      param: vi.fn((name: string) => {
        if (name === 'tenantId') return tenantId;
        if (name === 'connectorId') return connectorId;
        if (name === 'pendingId') return pendingId;
        if (name === 'instanceId') return instanceId;
        return undefined;
      }),
      query: vi.fn((name: string) => query[name]),
      json: vi.fn(async () => body),
    },
    env: {
      SETTINGS: settings,
      ...envOverrides,
    },
    get: vi.fn((name: string) => {
      if (name !== 'adminAuth') return undefined;
      return {
        userId: 'admin-1',
        roles: ['ar_super_admin'],
        globalRoles: ['ar_super_admin'],
        permissions: ['admin:settings:read', 'admin:settings:write'],
        globalPermissions: ['admin:settings:read', 'admin:settings:write'],
        tenantScope: ['*'],
      };
    }),
    json: (payload: unknown, status = 200) => Response.json(payload, { status }),
    _settings: settings,
  };
}

const validConfig = {
  enabled: true,
  default_connector_id: 'campus',
  auto_provision: true,
  connectors: [
    {
      id: 'campus',
      transport: 'direct',
      endpoint_url: 'https://wordwarden.example.com',
      auth_mode: 'hmac',
      connector_id: 'wwcon_8K4M2Q9F7D3H6P1X',
      key_id: 'kid-active',
      secret_ref: 'env:WORDWARDEN_SECRET',
      timeouts: {
        request_ms: 2500,
      },
      attribute_names: ['mail', 'displayName', 'mail'],
    },
  ],
};

describe('directory connectors admin API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.coreAdapter.query.mockReset();
    mocks.coreAdapter.queryOne.mockReset();
    mocks.coreAdapter.execute.mockReset();
    mocks.coreAdapter.transaction.mockReset();
    mocks.createAuditLogFromContext.mockResolvedValue(undefined);
    mocks.publishAccountExternalSubjectAddition.mockResolvedValue({ status: 201 });
    mocks.resolveAccountDataContext.mockResolvedValue({
      accountId: 'account:user-1',
      legacyUserId: 'user-1',
      coreDb: mocks.coreAdapter,
      membership: { routeProjection: {} },
    });
    mocks.coreAdapter.query.mockResolvedValue([]);
    mocks.coreAdapter.queryOne.mockResolvedValue(null);
    mocks.coreAdapter.execute.mockResolvedValue({ rowsAffected: 1, success: true });
    mocks.coreAdapter.transaction.mockImplementation(async (fn) =>
      fn({
        execute: mocks.coreAdapter.execute,
        query: mocks.coreAdapter.query,
        queryOne: mocks.coreAdapter.queryOne,
      })
    );
  });

  it('returns an empty connector list by default', async () => {
    const context = createContext('tenant-a') as never;

    const response = await getDirectoryConnectorsHandler(context);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toEqual({
      tenantId: 'tenant-a',
      enabled: false,
      default_connector_id: 'campus',
      auto_provision: false,
      connectors: [],
    });
  });

  it('stores normalized connector config under the tenant directory-connectors key', async () => {
    const context = createContext('tenant-a', validConfig) as never;

    const response = await updateDirectoryConnectorsHandler(context);
    const body = (await response.json()) as {
      enabled: boolean;
      default_connector_id: string;
      auto_provision: boolean;
      connectors: Array<{
        attribute_names: string[];
        relay: {
          verify_timeout_ms: number;
          max_pending_requests: number;
          challenge_ttl_ms: number;
          auth_failure_rate_limit_per_minute: number;
          auth_failure_block_ms: number;
          secret_rotation_grace_ms: number;
        };
        heartbeat: {
          key_id: string;
          secret_ref: string;
          previous_key_id: string;
          previous_secret_ref: string;
          interval_ms: number;
          stale_after_ms: number;
          retention_days: number;
        };
      }>;
    };

    expect(response.status).toBe(200);
    expect(body.enabled).toBe(true);
    expect(body.default_connector_id).toBe('campus');
    expect(body.auto_provision).toBe(true);
    expect(body.connectors[0]?.attribute_names).toEqual(['mail', 'displayName']);
    expect(body.connectors[0]?.relay).toMatchObject({
      verify_timeout_ms: 5000,
      max_pending_requests: 16,
      challenge_ttl_ms: 30000,
      auth_failure_rate_limit_per_minute: 10,
      auth_failure_block_ms: 300000,
      secret_rotation_grace_ms: 300000,
    });
    expect(body.connectors[0]?.heartbeat).toMatchObject({
      key_id: '',
      secret_ref: '',
      previous_key_id: '',
      previous_secret_ref: '',
      interval_ms: 300000,
      stale_after_ms: 900000,
      retention_days: 14,
    });
    expect(
      (context as { _settings: ReturnType<typeof createKV> })._settings.put
    ).toHaveBeenCalledWith(
      'settings:tenant:tenant-a:directory-connectors',
      expect.stringContaining('"connectors"')
    );
    expect(mocks.createAuditLogFromContext).toHaveBeenCalledWith(
      expect.anything(),
      'directory_connector.updated',
      'directory_connector',
      'tenant-a',
      expect.objectContaining({
        tenant_id: 'tenant-a',
      })
    );
    expect(JSON.stringify(mocks.createAuditLogFromContext.mock.calls[0]?.[4])).not.toContain(
      'WORDWARDEN_SECRET'
    );
  });

  it('stores relay connector config without a public endpoint URL', async () => {
    const context = createContext('tenant-a', {
      ...validConfig,
      connectors: [
        {
          ...validConfig.connectors[0],
          transport: 'relay',
          endpoint_url: '',
        },
      ],
    }) as never;

    const response = await updateDirectoryConnectorsHandler(context);
    const body = (await response.json()) as {
      connectors: Array<{ transport: string; endpoint_url: string }>;
    };

    expect(response.status).toBe(200);
    expect(body.connectors[0]).toMatchObject({
      transport: 'relay',
      endpoint_url: '',
    });
  });

  it('rejects non-HTTPS non-loopback connector endpoints', async () => {
    const context = createContext('tenant-a', {
      ...validConfig,
      connectors: [
        {
          ...validConfig.connectors[0],
          endpoint_url: 'http://wordwarden.example.com',
        },
      ],
    }) as never;

    const response = await updateDirectoryConnectorsHandler(context);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(400);
    expect(body.error).toBe('invalid_directory_connector_config');
  });

  it('requires explicit runtime settings on update', async () => {
    const context = createContext('tenant-a', {
      connectors: validConfig.connectors,
    }) as never;

    const response = await updateDirectoryConnectorsHandler(context);

    expect(response.status).toBe(400);
  });

  it('rejects enabled config when the default connector is missing', async () => {
    const context = createContext('tenant-a', {
      ...validConfig,
      default_connector_id: 'missing',
    }) as never;

    const response = await updateDirectoryConnectorsHandler(context);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(400);
    expect(body.error).toBe('invalid_directory_connector_config');
  });

  it('rejects duplicate immutable Wordwarden connector identifiers', async () => {
    const context = createContext('tenant-a', {
      ...validConfig,
      connectors: [
        validConfig.connectors[0],
        {
          ...validConfig.connectors[0],
          id: 'branch',
          endpoint_url: 'https://branch-wordwarden.example.com',
        },
      ],
    }) as never;

    const response = await updateDirectoryConnectorsHandler(context);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(400);
    expect(body.error).toBe('invalid_directory_connector_config');
    expect(String(body.error_description)).toContain('wwcon_8K4M2Q9F7D3H6P1X');
  });

  it('rejects secret refs outside the Wordwarden env namespace', async () => {
    const context = createContext('tenant-a', {
      ...validConfig,
      connectors: [
        {
          ...validConfig.connectors[0],
          secret_ref: 'env:UNRELATED_SECRET',
        },
      ],
    }) as never;

    const response = await updateDirectoryConnectorsHandler(context);

    expect(response.status).toBe(400);
  });

  it('accepts managed secret refs for relay connectors', async () => {
    const context = createContext('tenant-a', {
      ...validConfig,
      connectors: [
        {
          ...validConfig.connectors[0],
          transport: 'relay',
          endpoint_url: '',
          secret_ref: 'managed:campus',
        },
      ],
    }) as never;

    const response = await updateDirectoryConnectorsHandler(context);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(JSON.stringify(body)).toContain('managed:campus');
  });

  describe('managed secrets on save', () => {
    const SECRET_KEY = 'settings:tenant:tenant-a:directory-connector-secret:campus';
    const CONFIG_KEY = 'settings:tenant:tenant-a:directory-connectors';
    const relayConnector = {
      ...validConfig.connectors[0],
      transport: 'relay',
      endpoint_url: '',
      key_id: 'kid_old',
      secret_ref: 'managed:campus',
    };
    const storedRelay = { ...validConfig, connectors: [relayConnector] };
    const oldSecret = { active: { keyId: 'kid_old', secret: 'wwsec_old', createdAt: 'x' } };
    const settingsOf = (context: unknown) =>
      (context as { _settings: ReturnType<typeof createKV> })._settings;

    it('removes the managed secret of a connector that was taken away', async () => {
      const context = createContext(
        'tenant-a',
        { ...validConfig, enabled: false, connectors: [] },
        { [CONFIG_KEY]: storedRelay, [SECRET_KEY]: oldSecret }
      ) as never;

      const response = await updateDirectoryConnectorsHandler(context);

      expect(response.status).toBe(200);
      expect(settingsOf(context).delete).toHaveBeenCalledWith(SECRET_KEY);
      expect(await settingsOf(context).get(SECRET_KEY)).toBeNull();
      const audit = JSON.stringify(mocks.createAuditLogFromContext.mock.calls);
      expect(audit).toContain('"removed_secret_connector_ids":["campus"]');
      expect(audit).not.toContain('wwsec_old');
    });

    it('removes the managed secret when the connector stops using one', async () => {
      const context = createContext('tenant-a', validConfig, {
        [CONFIG_KEY]: storedRelay,
        [SECRET_KEY]: oldSecret,
      }) as never;

      const response = await updateDirectoryConnectorsHandler(context);

      expect(response.status).toBe(200);
      expect(await settingsOf(context).get(SECRET_KEY)).toBeNull();
    });

    it('keeps the managed secret of a connector that is only edited', async () => {
      const context = createContext(
        'tenant-a',
        { ...storedRelay, auto_provision: false },
        { [CONFIG_KEY]: storedRelay, [SECRET_KEY]: oldSecret }
      ) as never;

      const response = await updateDirectoryConnectorsHandler(context);

      expect(response.status).toBe(200);
      expect(settingsOf(context).delete).not.toHaveBeenCalled();
      expect(await settingsOf(context).get(SECRET_KEY)).not.toBeNull();
    });

    it('removes the secret when the ID is given to another connector identity', async () => {
      const context = createContext(
        'tenant-a',
        {
          ...storedRelay,
          connectors: [{ ...relayConnector, connector_id: 'wwcon_9K4M2Q9F7D3H6P1X' }],
        },
        { [CONFIG_KEY]: storedRelay, [SECRET_KEY]: oldSecret }
      ) as never;

      const response = await updateDirectoryConnectorsHandler(context);

      expect(response.status).toBe(200);
      expect(await settingsOf(context).get(SECRET_KEY)).toBeNull();
    });

    it('does not hand a left-over secret to a connector added under a used ID', async () => {
      // The record outlived its connector (removed before this clean-up existed).
      const context = createContext('tenant-a', storedRelay, { [SECRET_KEY]: oldSecret }) as never;

      const response = await updateDirectoryConnectorsHandler(context);

      expect(response.status).toBe(200);
      expect(await settingsOf(context).get(SECRET_KEY)).toBeNull();
      const settings = settingsOf(context);
      const deleteOrder = settings.delete.mock.invocationCallOrder[0];
      const configPut = settings.put.mock.calls.findIndex(([key]) => key === CONFIG_KEY);
      expect(deleteOrder).toBeLessThan(settings.put.mock.invocationCallOrder[configPut]);
    });

    it('refuses the save when a left-over secret cannot be removed', async () => {
      const context = createContext('tenant-a', storedRelay, { [SECRET_KEY]: oldSecret }) as never;
      settingsOf(context).delete.mockRejectedValueOnce(new Error('kv down'));

      const response = await updateDirectoryConnectorsHandler(context);

      expect(response.status).toBe(500);
      expect(settingsOf(context).put).not.toHaveBeenCalledWith(CONFIG_KEY, expect.anything());
    });

    it('refuses the removal when the secret cannot be removed, leaving the document', async () => {
      const context = createContext(
        'tenant-a',
        { ...validConfig, enabled: false, connectors: [] },
        { [CONFIG_KEY]: storedRelay, [SECRET_KEY]: oldSecret }
      ) as never;
      settingsOf(context).delete.mockRejectedValueOnce(new Error('kv down'));

      const response = await updateDirectoryConnectorsHandler(context);

      expect(response.status).toBe(500);
      expect(settingsOf(context).put).not.toHaveBeenCalled();
    });

    it('removes the secret before the document that takes the connector away', async () => {
      const context = createContext(
        'tenant-a',
        { ...validConfig, enabled: false, connectors: [] },
        { [CONFIG_KEY]: storedRelay, [SECRET_KEY]: oldSecret }
      ) as never;

      await updateDirectoryConnectorsHandler(context);

      const settings = settingsOf(context);
      expect(settings.delete.mock.invocationCallOrder[0]).toBeLessThan(
        settings.put.mock.invocationCallOrder[0]
      );
    });

    it('keeps the secret of a connector in use when the stored document fails validation', async () => {
      const context = createContext('tenant-a', storedRelay, {
        [CONFIG_KEY]: {
          ...storedRelay,
          auto_provision: 'false',
          // Padded values are read trimmed, as the relay reads them.
          connectors: [{ ...relayConnector, id: ' campus ', secret_ref: ' managed:campus ' }],
        },
        [SECRET_KEY]: oldSecret,
      }) as never;

      const response = await updateDirectoryConnectorsHandler(context);

      expect(response.status).toBe(200);
      expect(settingsOf(context).delete).not.toHaveBeenCalled();
    });

    it('still clears a left-over secret when the stored document fails validation', async () => {
      const context = createContext('tenant-a', storedRelay, {
        [CONFIG_KEY]: { ...validConfig, auto_provision: 'false', connectors: [] },
        [SECRET_KEY]: oldSecret,
      }) as never;

      const response = await updateDirectoryConnectorsHandler(context);

      expect(response.status).toBe(200);
      expect(await settingsOf(context).get(SECRET_KEY)).toBeNull();
    });

    it('waits for every removal before refusing the save', async () => {
      const other = { ...relayConnector, id: 'library', connector_id: 'wwcon_9K4M2Q9F7D3H6P1X' };
      const context = createContext(
        'tenant-a',
        { ...validConfig, enabled: false, connectors: [] },
        { [CONFIG_KEY]: { ...storedRelay, connectors: [relayConnector, other] } }
      ) as never;
      let finishSecond: () => void = () => undefined;
      let secondDone = false;
      settingsOf(context)
        .delete.mockRejectedValueOnce(new Error('kv down'))
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finishSecond = () => {
                secondDone = true;
                resolve();
              };
            })
        );

      const pending = updateDirectoryConnectorsHandler(context);
      let answered = false;
      void pending.then(() => (answered = true));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(answered).toBe(false);
      finishSecond();

      expect((await pending).status).toBe(500);
      expect(secondDone).toBe(true);
    });
  });

  it('does not keep a record left under the ID as the previous key on rotation', async () => {
    // The connector uses an environment secret; a managed record was left under its ID.
    const context = createContext(
      'tenant-a',
      undefined,
      {
        'settings:tenant:tenant-a:directory-connectors': {
          ...validConfig,
          connectors: [{ ...validConfig.connectors[0], transport: 'relay', endpoint_url: '' }],
        },
        'settings:tenant:tenant-a:directory-connector-secret:campus': {
          active: { keyId: 'kid_old', secret: 'wwsec_old', createdAt: 'x' },
        },
      },
      'campus'
    ) as never;

    const response = await rotateDirectoryConnectorSecretHandler(context);

    expect(response.status).toBe(200);
    const settings = (context as { _settings: ReturnType<typeof createKV> })._settings;
    const record = await settings.get('settings:tenant:tenant-a:directory-connector-secret:campus');
    expect(record).not.toContain('wwsec_old');
    expect(record).not.toContain('previous');
  });

  it('issues an Authrim-managed one-time relay secret without auditing the secret', async () => {
    const context = createContext(
      'tenant-a',
      undefined,
      {
        'settings:tenant:tenant-a:directory-connectors': {
          enabled: true,
          default_connector_id: 'campus',
          auto_provision: false,
          connectors: [
            {
              ...validConfig.connectors[0],
              transport: 'relay',
              endpoint_url: '',
            },
          ],
        },
      },
      'campus'
    ) as never;

    const response = await issueDirectoryConnectorSecretHandler(context);
    const body = (await response.json()) as {
      connector_id: string;
      key_id: string;
      secret_ref: string;
      secret: string;
      one_time_display: boolean;
    };

    expect(response.status).toBe(200);
    expect(body.connector_id).toBe('campus');
    expect(body.key_id).toMatch(/^kid_/);
    expect(body.secret_ref).toBe('managed:campus');
    expect(body.secret).toMatch(/^wwsec_/);
    expect(body.one_time_display).toBe(true);

    const settings = (context as { _settings: ReturnType<typeof createKV> })._settings;
    expect(settings.put).toHaveBeenCalledWith(
      'settings:tenant:tenant-a:directory-connector-secret:campus',
      expect.stringContaining(body.secret)
    );
    expect(settings.put).toHaveBeenCalledWith(
      'settings:tenant:tenant-a:directory-connectors',
      expect.stringContaining('"secret_ref":"managed:campus"')
    );
    expect(settings.put).toHaveBeenCalledWith(
      'settings:tenant:tenant-a:directory-connectors',
      expect.stringContaining(`"key_id":"${body.key_id}"`)
    );
    expect(JSON.stringify(mocks.createAuditLogFromContext.mock.calls)).not.toContain(body.secret);
  });

  it('rotates an Authrim-managed relay secret with a previous-key grace window', async () => {
    const initialCreatedAt = '2026-06-23T12:00:00.000Z';
    const context = createContext(
      'tenant-a',
      undefined,
      {
        'settings:tenant:tenant-a:directory-connectors': {
          enabled: true,
          default_connector_id: 'campus',
          auto_provision: false,
          connectors: [
            {
              ...validConfig.connectors[0],
              transport: 'relay',
              endpoint_url: '',
              key_id: 'kid-old',
              secret_ref: 'managed:campus',
              relay: {
                verify_timeout_ms: 5000,
                max_pending_requests: 16,
                challenge_ttl_ms: 30000,
                auth_failure_rate_limit_per_minute: 10,
                auth_failure_block_ms: 300000,
                secret_rotation_grace_ms: 300000,
              },
            },
          ],
        },
        'settings:tenant:tenant-a:directory-connector-secret:campus': {
          active: {
            keyId: 'kid-old',
            secret: 'wwsec_old',
            createdAt: initialCreatedAt,
          },
        },
      },
      'campus'
    ) as never;

    const response = await rotateDirectoryConnectorSecretHandler(context);
    const body = (await response.json()) as {
      key_id: string;
      secret: string;
      previous_retire_after: string | null;
    };

    expect(response.status).toBe(200);
    expect(body.key_id).toMatch(/^kid_/);
    expect(body.key_id).not.toBe('kid-old');
    expect(body.secret).toMatch(/^wwsec_/);
    expect(body.previous_retire_after).toEqual(expect.any(String));

    const settings = (context as { _settings: ReturnType<typeof createKV> })._settings;
    expect(settings.put).toHaveBeenCalledWith(
      'settings:tenant:tenant-a:directory-connector-secret:campus',
      expect.stringContaining('"keyId":"kid-old"')
    );
    expect(settings.put).toHaveBeenCalledWith(
      'settings:tenant:tenant-a:directory-connector-secret:campus',
      expect.stringContaining('"retireAfter"')
    );
    expect(settings.put).toHaveBeenCalledWith(
      'settings:tenant:tenant-a:directory-connectors',
      expect.stringContaining(`"key_id":"${body.key_id}"`)
    );
    expect(JSON.stringify(mocks.createAuditLogFromContext.mock.calls)).not.toContain(body.secret);
  });

  it('checks connector health without exposing connector secrets', async () => {
    mocks.safeFetch.mockResolvedValue(Response.json({ ok: true, version: '0.1.0' }));
    mocks.readResponseTextWithLimit.mockResolvedValue(
      JSON.stringify({ ok: true, version: '0.1.0' })
    );
    const context = createContext(
      'tenant-a',
      undefined,
      {
        'settings:tenant:tenant-a:directory-connectors': {
          connectors: [{ ...validConfig.connectors[0], attribute_names: ['mail'] }],
        },
      },
      'campus'
    ) as never;

    const response = await checkDirectoryConnectorHealthHandler(context);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(mocks.safeFetch).toHaveBeenCalledWith(
      'https://wordwarden.example.com/healthz',
      expect.objectContaining({
        method: 'GET',
        timeoutMs: 2500,
      })
    );
    expect(JSON.stringify(body)).not.toContain('WORDWARDEN_SECRET');
  });

  it('reports relay connector health from the relay Durable Object', async () => {
    const relayFetch = vi.fn(async () =>
      Response.json({ ok: true, connections: 1, authenticated_connections: 1 })
    );
    mocks.readResponseTextWithLimit.mockResolvedValueOnce(
      JSON.stringify({ ok: true, connections: 1, authenticated_connections: 1 })
    );
    const relay = {
      idFromName: vi.fn((name: string) => ({ name }) as unknown as DurableObjectId),
      get: vi.fn(() => ({ fetch: relayFetch }) as unknown as DurableObjectStub),
    } as unknown as DurableObjectNamespace;
    const context = createContext(
      'tenant-a',
      undefined,
      {
        'settings:tenant:tenant-a:directory-connectors': {
          connectors: [
            {
              ...validConfig.connectors[0],
              transport: 'relay',
              endpoint_url: '',
            },
          ],
        },
      },
      'campus',
      {
        DIRECTORY_CONNECTOR_RELAY: relay,
      }
    ) as never;

    const response = await checkDirectoryConnectorHealthHandler(context);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.body).toMatchObject({ connections: 1, authenticated_connections: 1 });
    expect(mocks.safeFetch).not.toHaveBeenCalled();
    expect(relay.idFromName).toHaveBeenCalledWith('tenant-a:wwcon_8K4M2Q9F7D3H6P1X');
    expect(relayFetch).toHaveBeenCalledWith(
      'https://directory-relay.internal/status?tenant_id=tenant-a&connector_id=wwcon_8K4M2Q9F7D3H6P1X'
    );
  });

  it('lists relay connector events from the relay Durable Object', async () => {
    const relayFetch = vi.fn(async () =>
      Response.json({
        tenant_id: 'tenant-a',
        connector_id: 'wwcon_8K4M2Q9F7D3H6P1X',
        events: [
          {
            type: 'directory_relay.verify.failed',
            requestId: 'req_123',
            code: 'relay_verify_timeout',
          },
        ],
      })
    );
    mocks.readResponseTextWithLimit.mockResolvedValueOnce(
      JSON.stringify({
        tenant_id: 'tenant-a',
        connector_id: 'wwcon_8K4M2Q9F7D3H6P1X',
        events: [
          {
            type: 'directory_relay.verify.failed',
            requestId: 'req_123',
            code: 'relay_verify_timeout',
          },
        ],
      })
    );
    const relay = {
      idFromName: vi.fn((name: string) => ({ name }) as unknown as DurableObjectId),
      get: vi.fn(() => ({ fetch: relayFetch }) as unknown as DurableObjectStub),
    } as unknown as DurableObjectNamespace;
    const context = createContext(
      'tenant-a',
      undefined,
      {
        'settings:tenant:tenant-a:directory-connectors': {
          connectors: [
            {
              ...validConfig.connectors[0],
              transport: 'relay',
              endpoint_url: '',
            },
          ],
        },
      },
      'campus',
      {
        DIRECTORY_CONNECTOR_RELAY: relay,
      }
    ) as never;

    const response = await listDirectoryConnectorRelayEventsHandler(context);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(JSON.stringify(body.body)).toContain('directory_relay.verify.failed');
    expect(relayFetch).toHaveBeenCalledWith(
      'https://directory-relay.internal/events?tenant_id=tenant-a&connector_id=wwcon_8K4M2Q9F7D3H6P1X'
    );
  });

  it('reports relay connector health unavailable when the relay binding is missing', async () => {
    const context = createContext(
      'tenant-a',
      undefined,
      {
        'settings:tenant:tenant-a:directory-connectors': {
          connectors: [
            {
              ...validConfig.connectors[0],
              transport: 'relay',
              endpoint_url: '',
            },
          ],
        },
      },
      'campus'
    ) as never;

    const response = await checkDirectoryConnectorHealthHandler(context);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(503);
    expect(body.error).toBe('relay_status_unavailable');
  });

  it('returns non-JSON health responses without failing the health check request', async () => {
    mocks.safeFetch.mockResolvedValue(new Response('ok', { status: 200 }));
    mocks.readResponseTextWithLimit.mockResolvedValue('ok');
    const context = createContext(
      'tenant-a',
      undefined,
      {
        'settings:tenant:tenant-a:directory-connectors': {
          connectors: [
            {
              ...validConfig.connectors[0],
              endpoint_url: 'http://localhost:8080',
              attribute_names: ['mail'],
            },
          ],
        },
      },
      'campus',
      { ENVIRONMENT: 'development' }
    ) as never;

    const response = await checkDirectoryConnectorHealthHandler(context);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body.body).toEqual({ raw: 'ok' });
    expect(mocks.safeFetch).toHaveBeenCalledWith(
      'http://localhost:8080/healthz',
      expect.objectContaining({
        allowLocalhost: true,
        requireHttps: true,
      })
    );
  });

  it('refuses http://localhost health checks outside development', async () => {
    mocks.safeFetch.mockClear();
    const context = createContext(
      'tenant-a',
      undefined,
      {
        'settings:tenant:tenant-a:directory-connectors': {
          connectors: [{ ...validConfig.connectors[0], endpoint_url: 'http://localhost:8080' }],
        },
      },
      'campus',
      { ENVIRONMENT: 'production' }
    ) as never;

    const response = await checkDirectoryConnectorHealthHandler(context);
    expect(response.status).toBe(400);
    expect(mocks.safeFetch).not.toHaveBeenCalled();
  });

  it.each([
    'https://10.0.0.5',
    'https://172.16.0.1',
    'https://192.168.1.10',
    'https://127.0.0.1',
    'https://localhost',
    'https://[::1]',
    'https://[fd00::1]',
    'https://[fe80::1]',
    'https://169.254.169.254',
    'http://localhost:8080',
    'https://metadata.google.internal',
  ])('rejects internal connector endpoint %s on save', async (endpoint) => {
    const context = createContext('tenant-a', {
      ...validConfig,
      connectors: [{ ...validConfig.connectors[0], endpoint_url: endpoint }],
    }) as never;

    const response = await updateDirectoryConnectorsHandler(context);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_directory_connector_config' });
  });

  it('accepts http://localhost on save only in development', async () => {
    const config = {
      ...validConfig,
      connectors: [{ ...validConfig.connectors[0], endpoint_url: 'http://localhost:8080' }],
    };
    const dev = await updateDirectoryConnectorsHandler(
      createContext('tenant-a', config, {}, undefined, { ENVIRONMENT: 'development' }) as never
    );
    expect(dev.status).toBe(200);
    const prod = await updateDirectoryConnectorsHandler(
      createContext('tenant-a', config, {}, undefined, { ENVIRONMENT: 'production' }) as never
    );
    expect(prod.status).toBe(400);
  });

  it('lists directory pending users with parsed directory facts', async () => {
    mocks.coreAdapter.query.mockResolvedValue([
      {
        id: 'pending-1',
        tenant_id: 'tenant-a',
        connector_id: 'wwcon_8K4M2Q9F7D3H6P1X',
        directory_subject: 'subject-1',
        login_identifier: 'alice@example.com',
        status: 'pending',
        directory_facts_json: JSON.stringify({
          identity: { subject: 'subject-1', canonical_username: 'alice@example.com' },
          attributes: { mail: { value: 'alice@example.com', source: 'directory' } },
          groups: [],
          evidence: { request_id: 'req-1' },
        }),
        created_at: 1000,
        updated_at: 2000,
        decided_at: null,
        decided_by: null,
        decision_reason: null,
        linked_user_id: null,
      },
    ]);
    const context = createContext(
      'tenant-a',
      undefined,
      {},
      undefined,
      {},
      { status: 'pending', limit: '10' }
    ) as never;

    const response = await listDirectoryPendingUsersHandler(context);
    const body = (await response.json()) as { items: Array<Record<string, unknown>> };

    expect(response.status).toBe(200);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.directory_facts).toEqual(
      expect.objectContaining({
        identity: expect.objectContaining({ subject: 'subject-1' }),
      })
    );
    expect(mocks.coreAdapter.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM directory_migration_user_states'),
      ['tenant-a', 'pending', 10]
    );
  });

  it('rejects invalid immutable connector ids when filtering pending users', async () => {
    const context = createContext(
      'tenant-a',
      undefined,
      {},
      undefined,
      {},
      { connector_id: 'campus' }
    ) as never;

    const response = await listDirectoryPendingUsersHandler(context);

    expect(response.status).toBe(400);
    expect(mocks.coreAdapter.query).not.toHaveBeenCalled();
  });

  it('rejects a pending directory user without exposing directory secrets', async () => {
    mocks.coreAdapter.queryOne.mockResolvedValueOnce({
      id: 'pending-1',
      tenant_id: 'tenant-a',
      connector_id: 'wwcon_8K4M2Q9F7D3H6P1X',
      directory_subject: 'subject-1',
      login_identifier: 'alice@example.com',
      status: 'pending',
      directory_facts_json: '{}',
      created_at: 1000,
      updated_at: 2000,
      decided_at: null,
      decided_by: null,
      decision_reason: null,
      linked_user_id: null,
    });
    mocks.coreAdapter.queryOne.mockResolvedValueOnce(null);
    const context = createContext(
      'tenant-a',
      { action: 'reject', reason: 'No matching SCIM user' },
      { ACCOUNT_DIRECTORY: {} },
      undefined,
      {},
      {},
      'pending-1'
    ) as never;

    const response = await updateDirectoryPendingUserHandler(context);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body.status).toBe('rejected');
    expect(mocks.coreAdapter.execute).toHaveBeenCalledWith(
      expect.stringContaining("SET state = 'rejected'"),
      expect.arrayContaining(['admin-1', 'No matching SCIM user', 'tenant-a', 'pending-1'])
    );
    expect(JSON.stringify(mocks.createAuditLogFromContext.mock.calls)).not.toContain(
      'alice@example.com'
    );
  });

  it('links a pending directory user to an existing Authrim user', async () => {
    mocks.coreAdapter.queryOne.mockResolvedValueOnce({
      id: 'pending-1',
      tenant_id: 'tenant-a',
      connector_id: 'wwcon_8K4M2Q9F7D3H6P1X',
      directory_subject: 'subject-1',
      login_identifier: 'alice@example.com',
      status: 'pending',
      directory_facts_json: '{"identity":{"subject":"subject-1"}}',
      created_at: 1000,
      updated_at: 2000,
      decided_at: null,
      decided_by: null,
      decision_reason: null,
      linked_user_id: null,
    });
    mocks.coreAdapter.queryOne.mockResolvedValueOnce(null);
    const context = createContext(
      'tenant-a',
      { action: 'link', user_id: 'user-1', reason: 'SCIM profile verified' },
      {},
      undefined,
      { ACCOUNT_DIRECTORY: {} },
      {},
      'pending-1'
    ) as never;

    const response = await updateDirectoryPendingUserHandler(context);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      id: 'pending-1',
      status: 'linked',
      linked_user_id: 'user-1',
    });
    expect(mocks.coreAdapter.transaction).not.toHaveBeenCalled();
    expect(mocks.coreAdapter.execute).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO directory_migration_user_states'),
      expect.arrayContaining(['tenant-a', 'wwcon_8K4M2Q9F7D3H6P1X', 'subject-1', 'user-1'])
    );
    expect(mocks.coreAdapter.execute).toHaveBeenCalledWith(
      expect.stringContaining("SET state = 'linked'"),
      expect.arrayContaining(['user-1', 'admin-1', 'SCIM profile verified'])
    );
  });

  it('does not overwrite an existing directory subject link', async () => {
    mocks.coreAdapter.queryOne.mockResolvedValueOnce({
      id: 'pending-1',
      tenant_id: 'tenant-a',
      connector_id: 'wwcon_8K4M2Q9F7D3H6P1X',
      directory_subject: 'subject-1',
      login_identifier: 'alice@example.com',
      status: 'pending',
      directory_facts_json: '{}',
      created_at: 1000,
      updated_at: 2000,
      decided_at: null,
      decided_by: null,
      decision_reason: null,
      linked_user_id: null,
    });
    mocks.coreAdapter.queryOne.mockResolvedValueOnce({ user_id: 'user-other' });
    const context = createContext(
      'tenant-a',
      { action: 'link', user_id: 'user-1' },
      {},
      undefined,
      { ACCOUNT_DIRECTORY: {} },
      {},
      'pending-1'
    ) as never;

    const response = await updateDirectoryPendingUserHandler(context);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(409);
    expect(body.error).toBe('directory_identity_link_conflict');
    expect(mocks.coreAdapter.transaction).not.toHaveBeenCalled();
  });

  it('keeps the durable account link when pending state changes after route publication', async () => {
    mocks.coreAdapter.queryOne.mockResolvedValueOnce({
      id: 'pending-1',
      tenant_id: 'tenant-a',
      connector_id: 'wwcon_8K4M2Q9F7D3H6P1X',
      directory_subject: 'subject-1',
      login_identifier: 'alice@example.com',
      status: 'pending',
      directory_facts_json: '{}',
      created_at: 1000,
      updated_at: 2000,
      decided_at: null,
      decided_by: null,
      decision_reason: null,
      linked_user_id: null,
    });
    mocks.coreAdapter.queryOne.mockResolvedValueOnce(null);
    mocks.coreAdapter.execute
      .mockResolvedValueOnce({ rowsAffected: 1, success: true })
      .mockResolvedValueOnce({ rowsAffected: 0, success: true });
    const context = createContext(
      'tenant-a',
      { action: 'link', user_id: 'user-1' },
      {},
      undefined,
      { ACCOUNT_DIRECTORY: {} },
      {},
      'pending-1'
    ) as never;

    const response = await updateDirectoryPendingUserHandler(context);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(409);
    expect(body.error).toBe('directory_pending_user_not_pending');
    expect(mocks.coreAdapter.transaction).not.toHaveBeenCalled();
    expect(mocks.publishAccountExternalSubjectAddition).toHaveBeenCalledOnce();
    expect(mocks.createAuditLogFromContext).not.toHaveBeenCalledWith(
      expect.anything(),
      'directory_jit_pending_user.linked',
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
  });

  it('lists connector fleet instances and status episodes', async () => {
    mocks.coreAdapter.query.mockResolvedValueOnce([
      {
        id: 'dcinst_1',
        tenant_id: 'tenant-a',
        connector_id: 'wwcon_8K4M2Q9F7D3H6P1X',
        instance_id: 'wwi_1234567890123456789012',
        display_name: 'campus-a',
        transport: 'relay',
        version: '0.13.0',
        started_at: '2026-06-24T00:00:00.000Z',
        first_seen_at: 1000,
        last_seen_at: 2000,
        status: 'connected',
        health_status: 'healthy',
        health_summary_json: '{"ldap":"ok"}',
        config_fingerprint: 'sha256:abc',
        config_categories_json: '["ldap"]',
        drift_severity: 'none',
        deactivated_at: null,
        deactivated_by: null,
        deactivation_reason: null,
        updated_at: 2000,
      },
    ]);
    const now = Date.now();
    mocks.coreAdapter.query.mockResolvedValueOnce([
      {
        episodes_json: JSON.stringify([
          {
            id: 'dcepi_1',
            tenant_id: 'tenant-a',
            connector_id: 'wwcon_8K4M2Q9F7D3H6P1X',
            instance_id: 'wwi_1234567890123456789012',
            status: 'connected',
            started_at: now - 1000,
            ended_at: null,
            last_seen_at: now,
            reason: null,
            acknowledged_at: null,
            acknowledged_by: null,
            created_at: now - 1000,
            updated_at: now,
          },
        ]),
      },
    ]);
    const context = createContext(
      'tenant-a',
      undefined,
      {},
      undefined,
      {},
      { connector_id: 'wwcon_8K4M2Q9F7D3H6P1X', limit: '10' }
    ) as never;

    const response = await listDirectoryConnectorFleetHandler(context);
    const body = (await response.json()) as {
      items: Array<Record<string, unknown>>;
      episodes: Array<Record<string, unknown>>;
    };

    expect(response.status).toBe(200);
    expect(body.items[0]).toMatchObject({
      instance_id: 'wwi_1234567890123456789012',
      health_summary: { ldap: 'ok' },
      config_categories: ['ldap'],
    });
    expect(body.episodes[0]).toMatchObject({
      id: 'dcepi_1',
      status: 'connected',
    });
  });

  it('applies fleet episode retention per connector when listing all connectors', async () => {
    const now = Date.now();
    const tenDaysMs = 10 * 24 * 60 * 60 * 1000;
    mocks.coreAdapter.query.mockResolvedValueOnce([]);
    mocks.coreAdapter.query
      .mockResolvedValueOnce([
        {
          episodes_json: JSON.stringify([
            {
              id: 'dcepi_expired_7d',
              tenant_id: 'tenant-a',
              connector_id: 'wwcon_8K4M2Q9F7D3H6P1X',
              instance_id: 'wwi_1234567890123456789012',
              status: 'stale',
              started_at: now - tenDaysMs,
              ended_at: now - tenDaysMs + 1000,
              last_seen_at: now - tenDaysMs + 1000,
              reason: 'heartbeat_stale',
              acknowledged_at: null,
              acknowledged_by: null,
              created_at: now - tenDaysMs,
              updated_at: now - tenDaysMs + 1000,
            },
            {
              id: 'dcepi_older',
              tenant_id: 'tenant-a',
              connector_id: 'wwcon_8K4M2Q9F7D3H6P1X',
              instance_id: 'wwi_1234567890123456789012',
              status: 'connected',
              started_at: now - 3000,
              ended_at: null,
              last_seen_at: now - 3000,
              reason: null,
              acknowledged_at: null,
              acknowledged_by: null,
              created_at: now - 3000,
              updated_at: now - 3000,
            },
          ]),
        },
      ])
      .mockResolvedValueOnce([
        {
          episodes_json: JSON.stringify([
            {
              id: 'dcepi_newer',
              tenant_id: 'tenant-a',
              connector_id: 'wwcon_4R7T9K2M6Q1F3D8H',
              instance_id: 'wwi_abcdefghijklmno1234567',
              status: 'unhealthy',
              started_at: now - 1000,
              ended_at: null,
              last_seen_at: now - 1000,
              reason: 'unhealthy',
              acknowledged_at: null,
              acknowledged_by: null,
              created_at: now - 1000,
              updated_at: now - 1000,
            },
            {
              id: 'dcepi_retained_30d',
              tenant_id: 'tenant-a',
              connector_id: 'wwcon_4R7T9K2M6Q1F3D8H',
              instance_id: 'wwi_abcdefghijklmno1234567',
              status: 'connected',
              started_at: now - tenDaysMs,
              ended_at: null,
              last_seen_at: now - tenDaysMs,
              reason: null,
              acknowledged_at: null,
              acknowledged_by: null,
              created_at: now - tenDaysMs,
              updated_at: now - tenDaysMs,
            },
          ]),
        },
      ]);
    const config = {
      ...validConfig,
      connectors: [
        {
          ...validConfig.connectors[0],
          heartbeat: {
            retention_days: 7,
          },
        },
        {
          ...validConfig.connectors[0],
          id: 'campus-b',
          endpoint_url: 'https://wordwarden-b.example.com',
          connector_id: 'wwcon_4R7T9K2M6Q1F3D8H',
          heartbeat: {
            retention_days: 30,
          },
        },
      ],
    };
    const context = createContext(
      'tenant-a',
      undefined,
      { 'settings:tenant:tenant-a:directory-connectors': config },
      undefined,
      {},
      {
        limit: '10',
      }
    ) as never;

    const response = await listDirectoryConnectorFleetHandler(context);
    const body = (await response.json()) as {
      episodes: Array<Record<string, unknown>>;
    };

    expect(response.status).toBe(200);
    expect(body.episodes.map((episode) => episode.id)).toEqual([
      'dcepi_newer',
      'dcepi_older',
      'dcepi_retained_30d',
    ]);
    expect(mocks.coreAdapter.query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('SELECT episodes_json'),
      ['tenant-a', 'wwcon_8K4M2Q9F7D3H6P1X']
    );
    expect(mocks.coreAdapter.query).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('SELECT episodes_json'),
      ['tenant-a', 'wwcon_4R7T9K2M6Q1F3D8H']
    );
  });

  it('updates connector fleet instance state without exposing reason in audit metadata', async () => {
    const context = createContext(
      'tenant-a',
      {
        action: 'deactivate',
        connector_id: 'wwcon_8K4M2Q9F7D3H6P1X',
        reason: 'suspected host compromise',
      },
      {},
      undefined,
      {},
      {},
      undefined,
      'wwi_1234567890123456789012'
    ) as never;

    const response = await updateDirectoryConnectorFleetInstanceHandler(context);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      instance_id: 'wwi_1234567890123456789012',
      connector_id: 'wwcon_8K4M2Q9F7D3H6P1X',
      action: 'deactivate',
    });
    expect(mocks.coreAdapter.execute).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE directory_connectors'),
      expect.arrayContaining(['deactivated', 'admin-1', 'suspected host compromise'])
    );
    expect(JSON.stringify(mocks.createAuditLogFromContext.mock.calls)).not.toContain(
      'suspected host compromise'
    );
  });

  it('rejects fleet actions with mutable connector ids', async () => {
    const context = createContext(
      'tenant-a',
      { action: 'acknowledge', connector_id: 'campus' },
      {},
      undefined,
      {},
      {},
      undefined,
      'wwi_1234567890123456789012'
    ) as never;

    const response = await updateDirectoryConnectorFleetInstanceHandler(context);

    expect(response.status).toBe(400);
    expect(mocks.coreAdapter.execute).not.toHaveBeenCalled();
  });
});
