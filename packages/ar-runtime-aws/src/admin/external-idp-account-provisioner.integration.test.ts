// The account authority of external IdP sign-in as a fresh environment that writes users composes
// it: ar-management's in-process provisioner over the single-store account resolver, the stateless
// route allocation and the live Lookup membership reader, over SQLite stand-ins for the Core, PII
// and Lookup connections migrated from their current streams.
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  resolveAccountDataContextByIdentifier,
  type AuthAccountProvisioningInput,
  type Env,
  type ExternalIdpRoutePublicationInput,
} from '@authrim/ar-lib-core';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import * as implementation from '../../../ar-management/src/aws-external-idp-account-provisioner';
import type * as PublicTypes from '../../../ar-management/src/aws-external-idp-account-provisioner.public';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { createAwsSingleStoreAccountAllocation } from '../control/local-account-allocation';
import { createAwsLiveLookupMembershipReader, createAwsRuntimeDataPorts } from '../data-runtime';
import {
  AWS_ACCOUNT_CORE_STORE,
  AWS_ACCOUNT_PII_STORE,
  createAwsSingleStoreAccountResolver,
} from './admin-account-stores';
import { createAwsLookupHmacKeyProvider } from './admin-lookup-keys';

// Fails to compile when the implementation stops matching its public declarations.
const declared: typeof PublicTypes = implementation;

const REPO_ROOT = resolve(__dirname, '../../../..');
const TENANT = 'default';
const PROVIDER = 'provider-a';
const KEY = { generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' };

function migrated(family: 'core' | 'pii' | 'lookup') {
  const db = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, `migrations/${family}/d1/`)))
    db.exec(sql);
  // The D1 streams' triggers are not part of what is checked here; the PostgreSQL streams have none.
  for (const { name } of db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
    .all() as { name: string }[])
    db.exec(`DROP TRIGGER "${name}"`);
  return db;
}

const sessionState = {
  getAccountStateRpc: async () => ({ lifecycle: 'active' }),
  adoptCoreLifecycleRpc: async (...args: unknown[]) => ({
    state: { lifecycle: args[3], revokedAfterMs: null },
    endedSessions: [],
    changed: false,
  }),
};

function environment() {
  const dbs = { core: migrated('core'), pii: migrated('pii'), lookup: migrated('lookup') };
  dbs.core
    .prepare(
      `INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
       VALUES (?, 'code-default', 'key-default', 'Default', 1, 1) ON CONFLICT (id) DO NOTHING`
    )
    .run(TENANT);
  const core = sqliteAdapter(dbs.core);
  const pii = sqliteAdapter(dbs.pii);
  const lookup = sqliteAdapter(dbs.lookup);
  const env = {
    AUTHRIM_ENVIRONMENT_NAME: 'aws-test',
    CONTROL: createAwsSingleStoreAccountAllocation({ tenantId: TENANT }),
    LOOKUP_HMAC_KEYS: createAwsLookupHmacKeyProvider({
      environmentId: 'aws-test',
      lookupReadKeys: [KEY],
    }),
    // An account created here is activated in the session state too (AUTH_RUNTIME_PORTS).
    AUTH_RUNTIME_PORTS: { sessionRevocation: { forAccount: () => sessionState } },
    ACCOUNT_STORES: createAwsSingleStoreAccountResolver({ core, pii, lookup }),
    RUNTIME_DATA_PORTS: createAwsRuntimeDataPorts([
      {
        tenantId: TENANT,
        allocationScope: 'tenant_exclusive',
        metadataCoreDb: core,
        accountCoreByBindingRef: { [AWS_ACCOUNT_CORE_STORE.bindingRef]: core },
        accountPiiByBindingRef: { [AWS_ACCOUNT_PII_STORE.bindingRef]: pii },
        lookupRows: [],
        coreAccountRouteGenerations: {},
        lookupReadKeys: [KEY],
        lookupMembershipReader: createAwsLiveLookupMembershipReader({ lookup, core }),
      },
    ]),
  } as unknown as Env;
  const provisioner = declared.createAwsExternalIdpAccountProvisioner({
    getEnv: () => env,
    directoryBudgetMs: 10_000,
  });
  return { env, dbs, provisioner };
}

function creation(subject: string, userId: string): AuthAccountProvisioningInput {
  return {
    schemaVersion: 1,
    operationId: `account-create-${userId}`,
    idempotencyKey: `auth-account:${'a'.repeat(63)}${userId.slice(-1)}`,
    tenantId: TENANT,
    candidateUserId: userId,
    flow: 'external_idp',
    email: `${userId}@example.com`,
    externalSubject: { issuer: PROVIDER, subject },
    externalIdentity: {
      id: `external-link-${userId}`,
      providerId: PROVIDER,
      providerUserId: subject,
      providerEmail: `${userId}@example.com`,
      emailVerified: true,
      accessTokenEncrypted: 'encrypted-access-token',
      refreshTokenEncrypted: null,
      tokenExpiresAt: 1_800_000_000_000,
      rawClaimsJson: JSON.stringify({ sub: subject }),
      profileDataEncrypted: 'encrypted-plan',
    },
    runtimeUser: {
      active: true,
      emailVerified: true,
      userType: 'end_user',
      sourceRef: 'auth:external_idp',
      piiFields: { email: true, name: true },
      sensitiveValues: { email: `${userId}@example.com`, name: 'Person' },
    },
  };
}

function link(
  overrides: Partial<ExternalIdpRoutePublicationInput> = {}
): ExternalIdpRoutePublicationInput {
  return {
    schemaVersion: 1,
    operationId: `external-idp-route-${'1'.repeat(32)}`,
    idempotencyKey: `auth-external-idp-route:${'e'.repeat(64)}`,
    tenantId: TENANT,
    accountId: 'account:user-1',
    userId: 'user-1',
    linkedIdentityId: 'link-b',
    providerId: 'provider-b',
    providerUserId: 'subject-b',
    ...overrides,
  };
}

const bySubject = (env: Env, issuer: string, subject: string) =>
  resolveAccountDataContextByIdentifier(env, {
    tenantId: TENANT,
    indexKind: 'external_subject',
    identifier: { issuer, subject },
  });

describe('external IdP account provisioning on AWS', () => {
  it('creates the account, its pending link and its subject route', async () => {
    const { env, dbs, provisioner } = environment();
    await expect(
      provisioner.provisionExternalIdpAccount(creation('subject-1', 'user-1'))
    ).resolves.toMatchObject({ status: 201, accountId: 'account:user-1', userId: 'user-1' });

    expect(
      dbs.pii
        .prepare(
          'SELECT user_id, provider_id, provider_user_id, provisioning_state FROM linked_identities'
        )
        .all()
    ).toEqual([
      {
        user_id: 'user-1',
        provider_id: PROVIDER,
        provider_user_id: 'subject-1',
        provisioning_state: 'pending',
      },
    ]);
    await expect(bySubject(env, PROVIDER, 'subject-1')).resolves.toMatchObject({
      accountId: 'account:user-1',
      legacyUserId: 'user-1',
    });
    await expect(
      provisioner.getExternalIdpAccountProvisioningStatus({
        schemaVersion: 1,
        tenantId: TENANT,
        operationId: 'account-create-user-1',
        flow: 'external_idp',
      })
    ).resolves.toMatchObject({ status: 'ready', accountId: 'account:user-1' });
  });

  it('creates one account for the same subject sent twice', async () => {
    const { dbs, provisioner } = environment();
    const request = creation('subject-1', 'user-1');
    await provisioner.provisionExternalIdpAccount(request);
    await expect(provisioner.provisionExternalIdpAccount(request)).resolves.toMatchObject({
      accountId: 'account:user-1',
    });
    expect(dbs.core.prepare('SELECT COUNT(*) AS n FROM identity_accounts').get()).toEqual({ n: 1 });
    expect(dbs.pii.prepare('SELECT COUNT(*) AS n FROM linked_identities').get()).toEqual({ n: 1 });
  });

  it('publishes the route of an identity linked to an existing account', async () => {
    const { env, dbs, provisioner } = environment();
    await provisioner.provisionExternalIdpAccount(creation('subject-1', 'user-1'));
    dbs.pii
      .prepare(
        `INSERT INTO linked_identities (id, tenant_id, account_id, user_id, provider_id,
           provider_user_id, provisioning_state, linked_at, updated_at)
         VALUES ('link-b', ?, 'account:user-1', 'user-1', 'provider-b', 'subject-b', 'active', 1, 1)`
      )
      .run(TENANT);
    await expect(bySubject(env, 'provider-b', 'subject-b')).rejects.toThrow();
    await expect(provisioner.publishExternalIdpRoute(link())).resolves.toMatchObject({
      status: 201,
      accountId: 'account:user-1',
    });
    await expect(bySubject(env, 'provider-b', 'subject-b')).resolves.toMatchObject({
      accountId: 'account:user-1',
    });
  });

  it('publishes no route for a link the account does not hold', async () => {
    const { env, provisioner } = environment();
    await provisioner.provisionExternalIdpAccount(creation('subject-1', 'user-1'));
    await expect(provisioner.publishExternalIdpRoute(link())).rejects.toThrow(
      'external_idp_route_authority_not_found'
    );
    await expect(bySubject(env, 'provider-b', 'subject-b')).rejects.toThrow();
  });

  it('refuses a malformed request and another flow before any store is read', async () => {
    const provisioner = declared.createAwsExternalIdpAccountProvisioner({
      getEnv: () => ({}) as Env,
      directoryBudgetMs: 5_000,
    });
    await expect(provisioner.provisionExternalIdpAccount(null as never)).rejects.toThrow(
      'auth_account_provisioning_input_invalid'
    );
    await expect(
      provisioner.provisionExternalIdpAccount({
        ...creation('subject-1', 'user-1'),
        externalSubject: { issuer: PROVIDER, subject: 'subject-2' },
      })
    ).rejects.toThrow('auth_account_provisioning_runtime_user_invalid');
    await expect(provisioner.publishExternalIdpRoute(null as never)).rejects.toThrow(
      'external_idp_route_input_invalid'
    );
    expect(() =>
      declared.createAwsExternalIdpAccountProvisioner({
        getEnv: () => ({}) as Env,
        directoryBudgetMs: 0,
      })
    ).toThrow('aws_account_provisioner_invalid');
  });
});
