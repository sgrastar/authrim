import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type FetchInit = NonNullable<Parameters<typeof fetch>[1]>;
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';

const execaMock = vi.hoisted(() => vi.fn());
const fetchMock = vi.hoisted(() => vi.fn());

vi.mock('execa', () => ({ execa: execaMock }));

import {
  createD1Database,
  createKVNamespace,
  createQueue,
  generateAndStoreSetupToken,
  getProvisioningResourceAdoptionPolicy,
  listQueues,
} from '../core/cloudflare.js';

function commandResult(stdout = '', stderr = '', exitCode = 0) {
  return { stdout, stderr, exitCode };
}

const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';

function apiResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: async () => body,
  };
}

function listResponse(rows: unknown[]) {
  return apiResponse({
    success: true,
    result: rows,
    result_info: {
      count: rows.length,
      page: 1,
      per_page: 1000,
      total_count: rows.length,
      total_pages: 1,
    },
  });
}

function createdResponse(result: unknown) {
  return apiResponse({ success: true, result });
}

function errorResponse(status: number, message: string, code = 1000) {
  return apiResponse({ success: false, errors: [{ code, message }] }, status);
}

function postCalls(path: string) {
  return fetchMock.mock.calls.filter(
    ([url, init]) =>
      (init as FetchInit | undefined)?.method === 'POST' &&
      String(url) === `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/${path}`
  );
}

describe('Cloudflare provisioning idempotency', () => {
  const originalAccountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const originalApiToken = process.env.CLOUDFLARE_API_TOKEN;
  const originalD1Token = process.env.CLOUDFLARE_D1_API_TOKEN;

  beforeEach(() => {
    execaMock.mockReset();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    process.env.CLOUDFLARE_ACCOUNT_ID = ACCOUNT_ID;
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    delete process.env.CLOUDFLARE_D1_API_TOKEN;
  });

  afterEach(() => {
    if (originalAccountId === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID;
    else process.env.CLOUDFLARE_ACCOUNT_ID = originalAccountId;
    if (originalApiToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = originalApiToken;
    if (originalD1Token === undefined) delete process.env.CLOUDFLARE_D1_API_TOKEN;
    else process.env.CLOUDFLARE_D1_API_TOKEN = originalD1Token;
    vi.unstubAllGlobals();
  });

  it('waits for a successful D1 create to become visible with the same provider ID', async () => {
    const createdId = '11111111-1111-4111-8111-111111111111';
    const onProviderIdentityIdentified = vi.fn(async () => undefined);
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(createdResponse({ uuid: createdId, name: 'test-authrim-core-db' }))
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(listResponse([{ name: 'test-authrim-core-db', uuid: createdId }]));

    await expect(
      createD1Database('test-authrim-core-db', undefined, { onProviderIdentityIdentified })
    ).resolves.toEqual({
      id: createdId,
      name: 'test-authrim-core-db',
    });
    expect(onProviderIdentityIdentified).toHaveBeenCalledWith({ id: createdId });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(postCalls('d1/database')).toHaveLength(1);
    expect(JSON.parse(String((postCalls('d1/database')[0]?.[1] as FetchInit).body))).toEqual({
      name: 'test-authrim-core-db',
    });
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('sends the validated D1 jurisdiction or location hint in the create body', async () => {
    const createdId = '12121212-1212-4121-8121-121212121212';
    fetchMock.mockImplementation(async (_url: string | URL, init: FetchInit = {}) =>
      init.method === 'POST'
        ? createdResponse({ uuid: createdId })
        : listResponse(
            postCalls('d1/database').length > 0
              ? [{ name: 'test-authrim-core-db', uuid: createdId }]
              : []
          )
    );

    await createD1Database('test-authrim-core-db', { location: 'apac', jurisdiction: 'eu' });
    await createD1Database('test-authrim-core-db-2', { location: 'apac' }).catch(() => undefined);

    const bodies = postCalls('d1/database').map((call) =>
      JSON.parse(String((call[1] as FetchInit).body))
    );
    expect(bodies[0]).toEqual({ name: 'test-authrim-core-db', jurisdiction: 'eu' });
    expect(bodies[1]).toEqual({ name: 'test-authrim-core-db-2', primary_location_hint: 'apac' });
  });

  it('does not treat a timed-out create as successful', async () => {
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockRejectedValueOnce(new Error('The operation was aborted due to timeout'));

    await expect(createD1Database('test-authrim-core-db')).rejects.toThrow(
      'creation outcome is ambiguous'
    );
    expect(postCalls('d1/database')).toHaveLength(1);
  });

  it('fails closed when an ambiguous D1 create returns no immutable ID', async () => {
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockRejectedValueOnce(new Error('UND_ERR_SOCKET: response lost after commit'));

    await expect(createD1Database('test-authrim-core-db')).rejects.toThrow(
      'returned no immutable database ID'
    );
    expect(postCalls('d1/database')).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps a 5xx D1 create response ambiguous instead of replaying the POST', async () => {
    const onCreateRejected = vi.fn();
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(errorResponse(503, 'Service unavailable'));

    await expect(
      createD1Database('test-authrim-core-db', undefined, { onCreateRejected })
    ).rejects.toThrow('returned no immutable database ID');
    expect(onCreateRejected).not.toHaveBeenCalled();
    expect(postCalls('d1/database')).toHaveLength(1);
  });

  it('does not replay an ambiguous create because the resource name contains 429', async () => {
    const onCreateRejected = vi.fn();
    fetchMock.mockResolvedValueOnce(listResponse([])).mockResolvedValueOnce({
      ok: false,
      status: 503,
      headers: new Headers(),
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON input');
      },
    });

    await expect(
      createD1Database('test-429-authrim-core-db', undefined, { onCreateRejected })
    ).rejects.toThrow();
    expect(onCreateRejected).not.toHaveBeenCalled();
    expect(postCalls('d1/database')).toHaveLength(1);
  });

  it('keeps a timed-out create ambiguous even when the resource name contains 429', async () => {
    vi.useFakeTimers();
    const onCreateRejected = vi.fn();
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockImplementationOnce(() => new Promise(() => {}));

    const pending = createD1Database('test-429-authrim-core-db', undefined, { onCreateRejected });
    const assertion = expect(pending).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await assertion;
    vi.useRealTimers();
    expect(onCreateRejected).not.toHaveBeenCalled();
    expect(postCalls('d1/database')).toHaveLength(1);
  });

  it('adopts an ambiguous D1 create only when the error carries the exact immutable ID', async () => {
    const createdId = '22222222-2222-4222-8222-222222222222';
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockRejectedValueOnce(new Error(`UND_ERR_SOCKET after response {"uuid":"${createdId}"}`))
      .mockResolvedValueOnce(listResponse([{ name: 'test-authrim-core-db', uuid: createdId }]));

    await expect(createD1Database('test-authrim-core-db')).resolves.toEqual({
      id: createdId,
      name: 'test-authrim-core-db',
    });
  });

  it('fails closed when D1 readback identity differs from a successful create response', async () => {
    const createdId = '33333333-3333-4333-8333-333333333333';
    const otherId = '44444444-4444-4444-8444-444444444444';
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(createdResponse({ uuid: createdId }))
      .mockResolvedValueOnce(listResponse([{ name: 'test-authrim-core-db', uuid: otherId }]));

    await expect(createD1Database('test-authrim-core-db')).rejects.toThrow(
      'does not match the provider create response'
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not name-adopt a D1 when a successful create response omits its immutable ID', async () => {
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(createdResponse({ name: 'test-authrim-core-db' }));

    await expect(createD1Database('test-authrim-core-db')).rejects.toThrow(
      'returned no immutable database ID'
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not return or recreate a successful D1 create that never becomes visible', async () => {
    const createdId = '55555555-5555-4555-8555-555555555555';
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(createdResponse({ uuid: createdId }))
      .mockResolvedValue(listResponse([]));

    await expect(createD1Database('test-authrim-core-db')).rejects.toThrow(
      'was not visible after creation (3 readback attempts)'
    );
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(postCalls('d1/database')).toHaveLength(1);
  });

  it('never reissues an interrupted create_issued D1 mutation when inventory is absent', async () => {
    fetchMock.mockResolvedValue(listResponse([]));

    await expect(
      createD1Database('test-authrim-core-db', undefined, {
        allowExisting: false,
        recordedState: 'create_issued',
      })
    ).rejects.toThrow('Setup will not reissue the create');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(postCalls('d1/database')).toHaveLength(0);
  });

  it('checkpoints a definite D1 4xx rejection without readback retries', async () => {
    const onCreateRejected = vi.fn();
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(errorResponse(403, 'forbidden'));

    await expect(
      createD1Database('test-authrim-core-db', undefined, { onCreateRejected })
    ).rejects.toThrow('HTTP status 403: forbidden');
    expect(onCreateRejected).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries Cloudflare authentication code 10000 inside one D1 create attempt', async () => {
    const createdId = '66666666-6666-4666-8666-666666666666';
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(errorResponse(403, 'Authentication error', 10_000))
      .mockResolvedValueOnce(createdResponse({ uuid: createdId }))
      .mockResolvedValueOnce(listResponse([{ name: 'test-authrim-core-db', uuid: createdId }]));

    await expect(createD1Database('test-authrim-core-db')).resolves.toEqual({
      id: createdId,
      name: 'test-authrim-core-db',
    });
    expect(postCalls('d1/database')).toHaveLength(2);
  });

  it('retries an explicit Cloudflare 429 as a definite non-commit create rejection', async () => {
    const createdId = '88888888-8888-4888-8888-888888888888';
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(errorResponse(429, 'rate limit exceeded'))
      .mockResolvedValueOnce(createdResponse({ uuid: createdId }))
      .mockResolvedValueOnce(listResponse([{ name: 'test-authrim-core-db', uuid: createdId }]));

    await expect(createD1Database('test-authrim-core-db')).resolves.toEqual({
      id: createdId,
      name: 'test-authrim-core-db',
    });
    expect(postCalls('d1/database')).toHaveLength(2);
  });

  it('records exhausted authentication code 10000 as rejected and permits a later retry', async () => {
    const onCreateRejected = vi.fn();
    const createdId = '77777777-7777-4777-8777-777777777777';
    fetchMock.mockResolvedValueOnce(listResponse([]));
    for (let attempt = 0; attempt < 8; attempt += 1) {
      fetchMock.mockResolvedValueOnce(errorResponse(403, 'Authentication error', 10_000));
    }

    await expect(
      createD1Database('test-authrim-core-db', undefined, { onCreateRejected })
    ).rejects.toThrow('Authentication error [code: 10000]');
    expect(onCreateRejected).toHaveBeenCalledOnce();
    expect(postCalls('d1/database')).toHaveLength(8);

    fetchMock
      .mockReset()
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(createdResponse({ uuid: createdId }))
      .mockResolvedValueOnce(listResponse([{ name: 'test-authrim-core-db', uuid: createdId }]));

    await expect(
      createD1Database('test-authrim-core-db', undefined, {
        recordedState: 'create_rejected',
      })
    ).resolves.toEqual({ id: createdId, name: 'test-authrim-core-db' });
  });

  it('requires Cloudflare API credentials before any D1 create is issued', async () => {
    delete process.env.CLOUDFLARE_API_TOKEN;
    const onCreateRejected = vi.fn();

    await expect(
      createD1Database('test-authrim-core-db', undefined, { onCreateRejected })
    ).rejects.toThrow('Cloudflare API credentials are unavailable for D1 database inventory');
    expect(onCreateRejected).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('adopts an existing KV namespace without issuing another create', async () => {
    fetchMock.mockResolvedValueOnce(listResponse([{ title: 'test-SETTINGS', id: 'a'.repeat(32) }]));

    await expect(createKVNamespace('test-SETTINGS')).resolves.toEqual({
      id: 'a'.repeat(32),
      name: 'test-SETTINGS',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
      `/accounts/${ACCOUNT_ID}/storage/kv/namespaces?`
    );
  });

  it('rejects a pre-existing KV namespace during a fresh provisioning attempt', async () => {
    fetchMock.mockResolvedValueOnce(listResponse([{ title: 'test-SETTINGS', id: 'a'.repeat(32) }]));

    await expect(
      createKVNamespace('test-SETTINGS', false, { allowExisting: false })
    ).rejects.toThrow('already exists outside this provisioning attempt');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('authorizes adoption only for the exact resource checkpointed by this intent', () => {
    const resources = {
      'd1:DB': {
        kind: 'd1' as const,
        binding: 'DB',
        name: 'test-authrim-core-db',
        state: 'create_issued' as const,
      },
      'kv:SETTINGS': {
        kind: 'kv' as const,
        binding: 'SETTINGS',
        name: 'test-SETTINGS',
        state: 'created' as const,
        id: 'namespace-recorded',
      },
      'kv:AUTHRIM_CONFIG': {
        kind: 'kv' as const,
        binding: 'AUTHRIM_CONFIG',
        name: 'test-AUTHRIM_CONFIG',
        state: 'create_rejected' as const,
      },
      'kv:USER_CACHE': {
        kind: 'kv' as const,
        binding: 'USER_CACHE',
        name: 'test-USER_CACHE',
        state: 'identified' as const,
        id: 'identified-namespace',
      },
    };

    expect(
      getProvisioningResourceAdoptionPolicy(resources, {
        kind: 'd1',
        binding: 'DB',
        name: 'test-authrim-core-db',
      })
    ).toEqual({
      allowExisting: false,
      recordedState: 'create_issued',
      expectedExistingId: undefined,
    });
    expect(
      getProvisioningResourceAdoptionPolicy(resources, {
        kind: 'kv',
        binding: 'CONSENT_CACHE',
        name: 'test-CONSENT_CACHE',
      })
    ).toEqual({
      allowExisting: false,
      recordedState: undefined,
      expectedExistingId: undefined,
    });
    expect(
      getProvisioningResourceAdoptionPolicy(resources, {
        kind: 'kv',
        binding: 'USER_CACHE',
        name: 'test-USER_CACHE',
      })
    ).toEqual(
      expect.objectContaining({
        allowExisting: true,
        recordedState: 'identified',
        expectedExistingId: 'identified-namespace',
      })
    );
    expect(
      getProvisioningResourceAdoptionPolicy(resources, {
        kind: 'kv',
        binding: 'AUTHRIM_CONFIG',
        name: 'test-AUTHRIM_CONFIG',
      })
    ).toEqual({
      allowExisting: false,
      recordedState: 'create_rejected',
      expectedExistingId: undefined,
    });
    expect(
      getProvisioningResourceAdoptionPolicy(resources, {
        kind: 'kv',
        binding: 'SETTINGS',
        name: 'test-SETTINGS',
      })
    ).toEqual({
      allowExisting: true,
      recordedState: 'created',
      expectedExistingId: 'namespace-recorded',
    });
  });

  it('does not authorize Queue adoption from a created checkpoint without an immutable ID', () => {
    expect(() =>
      getProvisioningResourceAdoptionPolicy(
        {
          'queue:AUDIT_QUEUE': {
            kind: 'queue',
            binding: 'AUDIT_QUEUE',
            name: 'test-audit-queue',
            state: 'created',
          },
        },
        {
          kind: 'queue',
          binding: 'AUDIT_QUEUE',
          name: 'test-audit-queue',
        }
      )
    ).toThrow('provisioning_resource_identity_missing:queue:AUDIT_QUEUE');
  });

  it('does not authorize R2 adoption from a created checkpoint without full ownership proof', () => {
    expect(() =>
      getProvisioningResourceAdoptionPolicy(
        {
          'r2:MIGRATION_RELEASES': {
            kind: 'r2',
            binding: 'MIGRATION_RELEASES',
            name: 'test-migration-releases',
            state: 'created',
          },
        },
        {
          kind: 'r2',
          binding: 'MIGRATION_RELEASES',
          name: 'test-migration-releases',
        }
      )
    ).toThrow('provisioning_resource_identity_missing:r2:MIGRATION_RELEASES');
  });

  it('does not adopt a same-name resource after a pre-provider-call create_issued crash', async () => {
    const resource = {
      kind: 'kv' as const,
      binding: 'SETTINGS',
      name: 'test-SETTINGS',
    };
    const policy = getProvisioningResourceAdoptionPolicy(
      {
        'kv:SETTINGS': {
          ...resource,
          state: 'create_issued',
        },
      },
      resource
    );
    fetchMock.mockResolvedValueOnce(listResponse([{ title: 'test-SETTINGS', id: 'foreign-id' }]));

    await expect(createKVNamespace(resource.name, false, policy)).rejects.toThrow(
      'already exists outside this provisioning attempt'
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('persists create-issued after absence verification and before the provider mutation', async () => {
    const events: string[] = [];
    let providerMutationCompleted = false;
    fetchMock.mockImplementation(async (_url: string | URL, init: FetchInit = {}) => {
      if (init.method === 'POST') {
        events.push('provider_mutation');
        expect(JSON.parse(String(init.body))).toEqual({ title: 'test-SETTINGS' });
        providerMutationCompleted = true;
        return createdResponse({ id: 'c'.repeat(32), title: 'test-SETTINGS' });
      }
      if (providerMutationCompleted) {
        events.push('visibility_readback');
        return listResponse([{ title: 'test-SETTINGS', id: 'c'.repeat(32) }]);
      }
      events.push('absence_verified');
      return listResponse([]);
    });

    await expect(
      createKVNamespace('test-SETTINGS', false, {
        allowExisting: false,
        onCreateIssued: async () => {
          events.push('create_issued');
        },
        onProviderIdentityIdentified: async ({ id }) => {
          expect(id).toBe('c'.repeat(32));
          events.push('provider_identified');
        },
      })
    ).resolves.toEqual({ id: 'c'.repeat(32), name: 'test-SETTINGS' });
    expect(events).toEqual([
      'absence_verified',
      'create_issued',
      'provider_mutation',
      'provider_identified',
      'visibility_readback',
    ]);
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('creates a preview KV namespace with the Wrangler preview title', async () => {
    const createdId = '9'.repeat(32);
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(createdResponse({ id: createdId, title: 'test-SETTINGS_preview' }))
      .mockResolvedValueOnce(listResponse([{ title: 'test-SETTINGS_preview', id: createdId }]));

    await expect(createKVNamespace('test-SETTINGS', true)).resolves.toEqual({
      id: createdId,
      name: 'test-SETTINGS_preview',
    });
    expect(
      JSON.parse(String((postCalls('storage/kv/namespaces')[0]?.[1] as FetchInit).body))
    ).toEqual({ title: 'test-SETTINGS_preview' });
  });

  it('never reissues an interrupted create_issued KV mutation when inventory is absent', async () => {
    fetchMock.mockResolvedValue(listResponse([]));

    await expect(
      createKVNamespace('test-SETTINGS', false, {
        allowExisting: false,
        recordedState: 'create_issued',
      })
    ).rejects.toThrow('Setup will not reissue the create');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(postCalls('storage/kv/namespaces')).toHaveLength(0);
  });

  it('resumes an identified KV only by its immutable ID and never issues create', async () => {
    const expectedId = 'e'.repeat(32);
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(listResponse([{ title: 'test-SETTINGS', id: expectedId }]));

    await expect(
      createKVNamespace('test-SETTINGS', false, {
        allowExisting: true,
        recordedState: 'identified',
        expectedExistingId: expectedId,
      })
    ).resolves.toEqual({ id: expectedId, name: 'test-SETTINGS' });
    expect(postCalls('storage/kv/namespaces')).toHaveLength(0);
  });

  it('does not recreate a resource checkpointed created when provider inventory is missing', async () => {
    fetchMock.mockResolvedValueOnce(listResponse([]));

    await expect(
      createKVNamespace('test-SETTINGS', false, {
        allowExisting: true,
        recordedState: 'created',
        expectedExistingId: 'namespace-recorded',
      })
    ).rejects.toThrow('recorded by provisioning is missing');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    '409 already exists',
    'A resource with that name already exists',
    'Resource name already in use',
    'status code: 409 name conflict',
  ])('revokes adoption authority after a deterministic create race: %s', async (message) => {
    const events: string[] = [];
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(errorResponse(409, message));

    await expect(
      createKVNamespace('test-SETTINGS', false, {
        allowExisting: false,
        onCreateIssued: async () => {
          events.push('create_issued');
        },
        onCreateRejected: async () => {
          events.push('create_rejected');
        },
      })
    ).rejects.toThrow(message);
    expect(events).toEqual(['create_issued', 'create_rejected']);
  });

  it('keeps a generic provider 409 ambiguous when it has no explicit name-collision evidence', async () => {
    const onCreateRejected = vi.fn();
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(errorResponse(409, 'resource conflict'))
      .mockResolvedValue(listResponse([]));

    await expect(
      createKVNamespace('test-SETTINGS', false, {
        allowExisting: false,
        onCreateRejected,
      })
    ).rejects.toThrow('returned no immutable namespace ID');

    expect(onCreateRejected).not.toHaveBeenCalled();
    expect(postCalls('storage/kv/namespaces')).toHaveLength(1);
  });

  it('does not adopt another actor resource after an explicit name collision', async () => {
    const events: string[] = [];
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(errorResponse(400, 'A namespace with that name already exists'));

    await expect(
      createKVNamespace('test-SETTINGS', false, {
        allowExisting: false,
        onCreateIssued: async () => {
          events.push('create_issued');
        },
        onCreateRejected: async () => {
          events.push('create_rejected');
        },
      })
    ).rejects.toThrow('already exists');

    fetchMock.mockResolvedValueOnce(listResponse([{ title: 'test-SETTINGS', id: 'a'.repeat(32) }]));
    await expect(
      createKVNamespace('test-SETTINGS', false, {
        allowExisting: false,
        recordedState: 'create_rejected',
      })
    ).rejects.toThrow('already exists outside this provisioning attempt');

    expect(events).toEqual(['create_issued', 'create_rejected']);
    expect(postCalls('storage/kv/namespaces')).toHaveLength(1);
  });

  it('does not mistake a numeric resource name for an HTTP 5xx response', async () => {
    const events: string[] = [];
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(errorResponse(403, 'permission denied for test-500-SETTINGS'))
      .mockResolvedValueOnce(listResponse([{ title: 'test-500-SETTINGS', id: 'f'.repeat(32) }]));

    await expect(
      createKVNamespace('test-500-SETTINGS', false, {
        allowExisting: false,
        onCreateIssued: async () => {
          events.push('create_issued');
        },
        onCreateRejected: async () => {
          events.push('create_rejected');
        },
      })
    ).rejects.toThrow('permission denied for test-500-SETTINGS');
    expect(events).toEqual(['create_issued', 'create_rejected']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps generated setup tokens out of process arguments and removes the private file', async () => {
    let observedPath = '';
    let observedValue = '';
    let observedMode = 0;
    let observedArgs: string[] = [];
    execaMock.mockImplementationOnce(async (_command, args: string[]) => {
      observedArgs = [...args];
      const pathIndex = args.indexOf('--path');
      expect(pathIndex).toBeGreaterThanOrEqual(0);
      observedPath = args[pathIndex + 1]!;
      observedValue = await readFile(observedPath, 'utf-8');
      observedMode = (await stat(observedPath)).mode & 0o777;
      return commandResult();
    });

    const result = await generateAndStoreSetupToken('a'.repeat(32), 120);

    expect(result.success).toBe(true);
    expect(observedValue).toBe(result.token);
    expect(observedArgs).not.toContain(result.token);
    expect(observedMode).toBe(0o600);
    expect(existsSync(observedPath)).toBe(false);
  });

  it('adopts a KV namespace when the create response is lost after commit', async () => {
    const createdId = 'b'.repeat(32);
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockRejectedValueOnce(new Error(`network response lost {"id":"${createdId}"}`))
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(listResponse([{ title: 'test-SETTINGS', id: createdId }]));

    await expect(
      createKVNamespace('test-SETTINGS', false, { allowExisting: false })
    ).resolves.toEqual({
      id: createdId,
      name: 'test-SETTINGS',
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(postCalls('storage/kv/namespaces')).toHaveLength(1);
  });

  it('waits for a successful KV create to become visible with the same provider ID', async () => {
    const createdId = 'd'.repeat(32);
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(createdResponse({ id: createdId, title: 'test-SETTINGS' }))
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(listResponse([{ title: 'test-SETTINGS', id: createdId }]));

    await expect(createKVNamespace('test-SETTINGS')).resolves.toEqual({
      id: createdId,
      name: 'test-SETTINGS',
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(postCalls('storage/kv/namespaces')).toHaveLength(1);
  });

  it('fails closed when KV readback identity differs from a successful create response', async () => {
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(createdResponse({ id: 'd'.repeat(32) }))
      .mockResolvedValueOnce(listResponse([{ title: 'test-SETTINGS', id: 'e'.repeat(32) }]));

    await expect(createKVNamespace('test-SETTINGS')).rejects.toThrow(
      'does not match the provider create response'
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not name-adopt a KV namespace when a successful response omits its immutable ID', async () => {
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(createdResponse({ title: 'test-SETTINGS' }));

    await expect(createKVNamespace('test-SETTINGS')).rejects.toThrow(
      'returned no immutable namespace ID'
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not return or recreate a successful KV create that never becomes visible', async () => {
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(createdResponse({ id: 'f'.repeat(32) }))
      .mockResolvedValue(listResponse([]));

    await expect(createKVNamespace('test-SETTINGS')).rejects.toThrow(
      'was not visible after creation (3 readback attempts)'
    );
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(postCalls('storage/kv/namespaces')).toHaveLength(1);
  });

  it.each([
    'socket hang up',
    'UND_ERR_SOCKET: other side closed',
    'UND_ERR_CONNECT_TIMEOUT',
    'ECONNABORTED',
    'write EPIPE',
  ])('fails closed when a KV transport failure has no immutable ID: %s', async (transportError) => {
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockRejectedValueOnce(new Error(transportError));

    await expect(
      createKVNamespace('test-SETTINGS', false, { allowExisting: false })
    ).rejects.toThrow('returned no immutable namespace ID');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('leaves an ambiguous create_issued checkpoint for explicit recovery', async () => {
    const onCreateRejected = vi.fn();
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockRejectedValueOnce(new Error('UND_ERR_SOCKET: other side closed'));

    await expect(
      createKVNamespace('test-SETTINGS', false, {
        allowExisting: false,
        onCreateRejected,
      })
    ).rejects.toThrow('returned no immutable namespace ID');

    expect(onCreateRejected).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('preserves a real KV create failure when inventory confirms absence', async () => {
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(errorResponse(403, 'permission denied'))
      .mockResolvedValueOnce(listResponse([]));

    await expect(createKVNamespace('test-SETTINGS')).rejects.toThrow('permission denied');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('adopts an existing Queue without issuing another create', async () => {
    fetchMock.mockResolvedValueOnce(
      listResponse([{ queue_name: 'test-audit-queue', queue_id: 'queue-1' }])
    );

    await expect(createQueue('test-audit-queue')).resolves.toEqual({
      id: 'queue-1',
      name: 'test-audit-queue',
      providerId: 'queue-1',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('rejects a pre-existing Queue during a fresh provisioning attempt', async () => {
    fetchMock.mockResolvedValueOnce(
      listResponse([{ queue_name: 'test-audit-queue', queue_id: 'queue-1' }])
    );

    await expect(createQueue('test-audit-queue', { allowExisting: false })).rejects.toThrow(
      'already exists outside this provisioning attempt'
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('never falls back to Wrangler when a Queue inventory is pinned to one account', async () => {
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    await expect(
      listQueues({ accountId: '0123456789abcdef0123456789abcdef', requireIds: true })
    ).rejects.toThrow('Pinned Cloudflare Queue inventory is unavailable');
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('requires Cloudflare API credentials for an unpinned Queue inventory', async () => {
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    await expect(listQueues({ requireIds: true })).rejects.toThrow(
      'Cloudflare API credentials are unavailable for Queue inventory'
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('creates a Queue through the REST API and pins the returned queue_id', async () => {
    let queueExists = false;
    let createAttempts = 0;
    const fetch = vi.fn(async (_rawUrl: string | URL, init: FetchInit = {}) => {
      if (init.method === 'POST') {
        createAttempts += 1;
        if (createAttempts === 1) {
          return {
            ok: false,
            status: 403,
            headers: new Headers(),
            json: async () => ({
              success: false,
              errors: [{ code: 10_000, message: 'Authentication error' }],
            }),
          };
        }
        queueExists = true;
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            success: true,
            result: { queue_name: 'test-audit-queue', queue_id: 'queue-rest-id' },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          success: true,
          result: queueExists
            ? [{ queue_name: 'test-audit-queue', queue_id: 'queue-rest-id' }]
            : [],
          result_info: {
            count: queueExists ? 1 : 0,
            page: 1,
            per_page: 1000,
            total_count: queueExists ? 1 : 0,
            total_pages: queueExists ? 1 : 0,
          },
        }),
      };
    });
    vi.stubGlobal('fetch', fetch);
    const onProviderIdentityIdentified = vi.fn(async () => undefined);

    await expect(
      createQueue('test-audit-queue', {
        allowExisting: false,
        onProviderIdentityIdentified,
      })
    ).resolves.toEqual({
      id: 'queue-rest-id',
      name: 'test-audit-queue',
      providerId: 'queue-rest-id',
    });
    expect(onProviderIdentityIdentified).toHaveBeenCalledWith({ id: 'queue-rest-id' });
    expect(createAttempts).toBe(2);
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('allows a Queue create response to outlast the default 30-second API deadline', async () => {
    let queueExists = false;
    const fetchMock = vi.fn(async (_rawUrl: string | URL, init: FetchInit = {}) => {
      if (init.method === 'POST') {
        // The default API deadline is 50 ms in tests. A slow but successful create must retain
        // its response, since a lost queue_id leaves the provisioning checkpoint unresolved.
        await new Promise((resolve) => setTimeout(resolve, 80));
        queueExists = true;
        return new Response(
          JSON.stringify({
            success: true,
            result: { queue_name: 'test-audit-queue', queue_id: 'queue-rest-id' },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          result: queueExists
            ? [{ queue_name: 'test-audit-queue', queue_id: 'queue-rest-id' }]
            : [],
          result_info: {
            page: 1,
            per_page: 1000,
            total_count: queueExists ? 1 : 0,
            total_pages: 1,
          },
        }),
        { status: 200 }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(createQueue('test-audit-queue', { allowExisting: false })).resolves.toEqual({
      id: 'queue-rest-id',
      name: 'test-audit-queue',
      providerId: 'queue-rest-id',
    });
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === 'POST')).toHaveLength(1);
  });

  it('allows a KV create response to outlast the default 30-second API deadline', async () => {
    let namespaceExists = false;
    fetchMock.mockImplementation(async (_rawUrl: string | URL, init: FetchInit = {}) => {
      if (init.method === 'POST') {
        await new Promise((resolve) => setTimeout(resolve, 80));
        namespaceExists = true;
        return createdResponse({ id: 'a'.repeat(32), title: 'test-SETTINGS' });
      }
      return listResponse(namespaceExists ? [{ title: 'test-SETTINGS', id: 'a'.repeat(32) }] : []);
    });

    await expect(
      createKVNamespace('test-SETTINGS', false, { allowExisting: false })
    ).resolves.toEqual({ id: 'a'.repeat(32), name: 'test-SETTINGS' });
    expect(postCalls('storage/kv/namespaces')).toHaveLength(1);
  });

  it('reports the original Queue transport failure when its create response has no ID', async () => {
    const fetchMock = vi.fn(async (_rawUrl: string | URL, init: FetchInit = {}) => {
      if (init.method === 'POST') throw new Error('fetch failed');
      return new Response(
        JSON.stringify({
          success: true,
          result: [],
          result_info: { page: 1, per_page: 1000, total_count: 0, total_pages: 1 },
        }),
        { status: 200 }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(createQueue('test-audit-queue', { allowExisting: false })).rejects.toThrow(
      'returned no immutable queue ID (fetch failed)'
    );
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === 'POST')).toHaveLength(1);
  });

  it('never checkpoints a generic request ID from an ambiguous Queue error', async () => {
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(errorResponse(503, '{"id":"request-or-ray-id"}'));
    const onProviderIdentityIdentified = vi.fn(async () => undefined);

    await expect(
      createQueue('test-audit-queue', {
        allowExisting: false,
        onProviderIdentityIdentified,
      })
    ).rejects.toThrow('returned no immutable queue ID');
    expect(onProviderIdentityIdentified).not.toHaveBeenCalled();
  });

  it('fails closed when a lost Queue create response has no immutable ID', async () => {
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(errorResponse(503, 'response lost'));

    await expect(createQueue('test-audit-queue', { allowExisting: false })).rejects.toThrow(
      'returned no immutable queue ID'
    );
    expect(postCalls('queues')).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not adopt another actor Queue after an explicit create-name collision', async () => {
    const events: string[] = [];
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(errorResponse(409, 'Queue name already in use'));

    await expect(
      createQueue('test-audit-queue', {
        allowExisting: false,
        onCreateIssued: async () => {
          events.push('create_issued');
        },
        onCreateRejected: async () => {
          events.push('create_rejected');
        },
      })
    ).rejects.toThrow('already in use');

    fetchMock.mockResolvedValueOnce(
      listResponse([{ queue_name: 'test-audit-queue', queue_id: 'queue-other' }])
    );
    await expect(
      createQueue('test-audit-queue', {
        allowExisting: false,
        recordedState: 'create_rejected',
      })
    ).rejects.toThrow('already exists outside this provisioning attempt');

    expect(events).toEqual(['create_issued', 'create_rejected']);
    expect(postCalls('queues')).toHaveLength(1);
  });

  it('fails Queue provisioning immediately on a deterministic provider error', async () => {
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(errorResponse(403, 'missing queue permission'))
      .mockResolvedValueOnce(listResponse([]));

    await expect(createQueue('test-audit-queue')).rejects.toThrow(
      'HTTP status 403: missing queue permission'
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('requires a newly created Queue to become visible before returning it', async () => {
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(
        createdResponse({ queue_name: 'test-audit-queue', queue_id: 'queue-3' })
      )
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(
        listResponse([{ queue_name: 'test-audit-queue', queue_id: 'queue-3' }])
      );

    await expect(createQueue('test-audit-queue')).resolves.toEqual({
      id: 'queue-3',
      name: 'test-audit-queue',
      providerId: 'queue-3',
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('never reissues an interrupted create_issued Queue mutation when inventory is absent', async () => {
    fetchMock.mockResolvedValue(listResponse([]));

    await expect(
      createQueue('test-audit-queue', {
        allowExisting: false,
        recordedState: 'create_issued',
      })
    ).rejects.toThrow('Setup will not reissue the create');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(postCalls('queues')).toHaveLength(0);
  });

  it('rejects a Queue whose known provider ID differs from the recorded checkpoint', async () => {
    fetchMock.mockResolvedValueOnce(
      listResponse([{ queue_name: 'test-audit-queue', queue_id: 'queue-other' }])
    );

    await expect(
      createQueue('test-audit-queue', {
        allowExisting: true,
        recordedState: 'created',
        expectedExistingId: 'queue-recorded',
      })
    ).rejects.toThrow('does not match the recorded provisioning resource');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('uses REST identity proof to resume Queue provisioning', async () => {
    fetchMock.mockResolvedValue(
      listResponse([{ queue_name: 'test-audit-queue', queue_id: 'queue-recorded' }])
    );

    await expect(
      createQueue('test-audit-queue', {
        allowExisting: true,
        recordedState: 'created',
        expectedExistingId: 'queue-recorded',
      })
    ).resolves.toEqual({
      id: 'queue-recorded',
      name: 'test-audit-queue',
      providerId: 'queue-recorded',
    });
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('rejects Queue provisioning resume when REST proves a replacement immutable ID', async () => {
    fetchMock.mockResolvedValue(
      listResponse([{ queue_name: 'test-audit-queue', queue_id: 'queue-replacement' }])
    );

    await expect(
      createQueue('test-audit-queue', {
        allowExisting: true,
        recordedState: 'created',
        expectedExistingId: 'queue-recorded',
      })
    ).rejects.toThrow('does not match the recorded provisioning resource');
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('reads the Queue inventory from the Cloudflare API', async () => {
    fetchMock.mockResolvedValue(
      listResponse([{ queue_name: 'test-audit-queue', queue_id: 'queue-api-id' }])
    );

    await expect(listQueues({ strictOutput: true, requireIds: true })).resolves.toEqual([
      { name: 'test-audit-queue', id: 'queue-api-id' },
    ]);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('uses the complete paginated API inventory', async () => {
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      const page = Number(url.searchParams.get('page'));
      return new Response(
        JSON.stringify({
          success: true,
          result: [
            page === 1
              ? { queue_name: 'page-one-queue', queue_id: 'queue-api-1' }
              : { queue_name: 'page-two-queue', queue_id: 'queue-api-2' },
          ],
          result_info: {
            count: 1,
            page,
            per_page: 1,
            total_count: 2,
            total_pages: 2,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });

    await expect(listQueues({ strictOutput: true, requireIds: true })).resolves.toEqual([
      { name: 'page-one-queue', id: 'queue-api-1' },
      { name: 'page-two-queue', id: 'queue-api-2' },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('fails an identity-required Queue inventory when the provider omits IDs', async () => {
    fetchMock.mockResolvedValue(listResponse([{ queue_name: 'test-audit-queue' }]));

    await expect(listQueues({ strictOutput: true, requireIds: true })).rejects.toThrow(
      'Cloudflare API Queue inventory omitted immutable Queue IDs'
    );
  });

  it('fails an identity-required Queue inventory with duplicate names or IDs', async () => {
    fetchMock.mockResolvedValue(
      listResponse([
        { queue_name: 'test-audit-queue', queue_id: 'queue-api-shared' },
        { queue_name: 'test-other-queue', queue_id: 'queue-api-shared' },
      ])
    );

    await expect(listQueues({ strictOutput: true, requireIds: true })).rejects.toThrow(
      'Cloudflare API Queue inventory contained a duplicate immutable Queue ID'
    );
  });
});
