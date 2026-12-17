// The in-process route publication of a passkey enrolled through a link: the account check, the
// idempotency key the account provisioner's caller sends, and the answer of each publication, with
// its public type declarations matching the implementation.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AccountStoreResolver,
  DatabaseAdapter,
  Env,
  LookupHmacKeyProvider,
} from '@authrim/ar-lib-core';

/** What the tests read back from the mocked calls (the arguments as the module passes them). */
interface PublishDependencies {
  tenantCoreUsers: unknown;
  directory: unknown;
  lookupForBucket(bucket: number): Promise<unknown>;
}
interface DirectoryDependencies {
  resolver: unknown;
  env: Record<string, unknown>;
}

const mocks = vi.hoisted(() => ({
  resolveAccountDataContext: vi.fn(),
  buildPasskeyRouteOutboxInput:
    vi.fn<(env: Record<string, unknown>, route: unknown, core: unknown) => Promise<unknown>>(),
  publishPasskeyRoute:
    vi.fn<(env: unknown, route: unknown, dependencies: PublishDependencies) => Promise<unknown>>(),
  createInProcessAccountDirectory:
    vi.fn<(dependencies: DirectoryDependencies, options: { deadlineMs: number }) => unknown>(),
}));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  resolveAccountDataContext: mocks.resolveAccountDataContext,
}));
vi.mock('../passkey-route-publication', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../passkey-route-publication')>()),
  buildPasskeyRouteOutboxInput: mocks.buildPasskeyRouteOutboxInput,
  publishPasskeyRoute: mocks.publishPasskeyRoute,
}));
vi.mock('../account-directory-service', () => ({
  createInProcessAccountDirectory: mocks.createInProcessAccountDirectory,
}));

import * as implementation from '../aws-passkey-enrolment-publication';
import type * as PublicTypes from '../aws-passkey-enrolment-publication.public';
import { createAwsPasskeyEnrolmentPublication } from '../aws-passkey-enrolment-publication';

// Fails to compile when the implementation stops matching its public declarations.
const declared: typeof PublicTypes = implementation;
void declared;

const ROUTE = {
  tenantId: 'default',
  accountId: 'account:user-1',
  userId: 'user-1',
  passkeyId: 'pk-1',
  credentialId: 'Y3JlZA',
  rpId: 'login.example.test',
};
const PROJECTION = { accountRouteGeneration: 3, schemaVersion: 1, targets: [] };
const NOW = 1_800_000_000_000;

/** The key `@authrim/ar-auth` sends the account provisioner for the same passkey. */
async function expectedKey(): Promise<string> {
  const stable = JSON.stringify({
    accountId: ROUTE.accountId,
    credentialId: ROUTE.credentialId,
    passkeyId: ROUTE.passkeyId,
    rpId: ROUTE.rpId,
    schemaVersion: 1,
    tenantId: ROUTE.tenantId,
    userId: ROUTE.userId,
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(stable));
  return `auth-passkey-route:${Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('')}`;
}

const core = { name: 'core' } as unknown as DatabaseAdapter;
const lookup = { name: 'lookup' } as unknown as DatabaseAdapter;
const stores = {
  lookupForBucket: vi.fn(async () => lookup),
} as unknown as AccountStoreResolver;
const keys = { load: vi.fn() } as unknown as LookupHmacKeyProvider;
const tenantEnv = { DEFAULT_TENANT_ID: 'default' } as unknown as Env;

const publication = () =>
  createAwsPasskeyEnrolmentPublication({
    env: tenantEnv,
    tenantCoreUsers: core,
    accountStores: stores,
    lookupHmacKeys: keys,
    directoryBudgetMs: 5_000,
    nowMs: () => NOW,
  });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveAccountDataContext.mockResolvedValue({
    accountId: ROUTE.accountId,
    legacyUserId: ROUTE.userId,
    membership: { routeProjection: PROJECTION },
    accountRouteGeneration: 3,
  });
  mocks.createInProcessAccountDirectory.mockReturnValue({ directory: true });
});

describe('createAwsPasskeyEnrolmentPublication', () => {
  it('prepares the row from the account route, with the provisioner caller key', async () => {
    mocks.buildPasskeyRouteOutboxInput.mockResolvedValue({ id: 'row' });
    await expect(publication().prepare(ROUTE)).resolves.toEqual({ id: 'row' });
    expect(mocks.resolveAccountDataContext).toHaveBeenCalledWith(tenantEnv, {
      tenantId: ROUTE.tenantId,
      accountId: ROUTE.accountId,
    });
    const [env, built, tenantCoreUsers] = mocks.buildPasskeyRouteOutboxInput.mock.calls[0];
    expect(env).toMatchObject({ LOOKUP_HMAC_KEYS: keys, ACCOUNT_STORES: stores });
    expect(built).toEqual({
      ...ROUTE,
      idempotencyKey: await expectedKey(),
      routeProjection: PROJECTION,
      accountRouteGeneration: 3,
      now: NOW,
    });
    expect(tenantCoreUsers).toBe(core);
    expect(mocks.publishPasskeyRoute).not.toHaveBeenCalled();
  });

  it('publishes with the same key, the Lookup route and a bounded directory', async () => {
    mocks.publishPasskeyRoute.mockResolvedValue({
      status: 201,
      operationId: 'passkey-route-pk-1',
      accountId: ROUTE.accountId,
    });
    await expect(publication().publish(ROUTE)).resolves.toBe('published');
    const [, published, dependencies] = mocks.publishPasskeyRoute.mock.calls[0];
    expect(published).toEqual({
      ...ROUTE,
      operationId: 'passkey-route-pk-1',
      idempotencyKey: await expectedKey(),
      routeProjection: PROJECTION,
    });
    expect(dependencies.tenantCoreUsers).toBe(core);
    expect(dependencies.directory).toEqual({ directory: true });
    await expect(dependencies.lookupForBucket(7)).resolves.toBe(lookup);
    const [deps, options] = mocks.createInProcessAccountDirectory.mock.calls[0];
    expect(deps.resolver).toBe(stores);
    expect(deps.env).toMatchObject({ ACCOUNT_STORES: stores, LOOKUP_HMAC_KEYS: keys });
    expect(options.deadlineMs).toBe(NOW + 5_000);
  });

  it('answers pending when the row is left for the routing job', async () => {
    mocks.publishPasskeyRoute.mockResolvedValue({
      status: 202,
      operationId: 'passkey-route-pk-1',
      accountId: ROUTE.accountId,
    });
    await expect(publication().publish(ROUTE)).resolves.toBe('pending');
  });

  it('refuses an account that is not the user’s, before anything else', async () => {
    mocks.resolveAccountDataContext.mockResolvedValue({
      accountId: ROUTE.accountId,
      legacyUserId: 'user-2',
      membership: { routeProjection: PROJECTION },
      accountRouteGeneration: 3,
    });
    await expect(publication().prepare(ROUTE)).rejects.toThrow(
      'auth_passkey_route_account_mismatch'
    );
    await expect(publication().publish(ROUTE)).rejects.toThrow(
      'auth_passkey_route_account_mismatch'
    );
    expect(mocks.buildPasskeyRouteOutboxInput).not.toHaveBeenCalled();
    expect(mocks.publishPasskeyRoute).not.toHaveBeenCalled();
  });

  it('refuses an empty input and a budget that is not a positive integer', async () => {
    await expect(publication().prepare({ ...ROUTE, passkeyId: '' })).rejects.toThrow(
      'auth_passkey_route_input_invalid'
    );
    for (const directoryBudgetMs of [0, -1, 1.5, Number.NaN])
      expect(() =>
        createAwsPasskeyEnrolmentPublication({
          env: tenantEnv,
          tenantCoreUsers: core,
          accountStores: stores,
          lookupHmacKeys: keys,
          directoryBudgetMs,
        })
      ).toThrow('aws_passkey_enrolment_publication_invalid');
  });
});
