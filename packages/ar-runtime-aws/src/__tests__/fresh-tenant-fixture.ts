// A new environment's tenant runtime over SQLite stand-ins (the Admin, Core, PII and Lookup
// databases migrated from their current streams, one adapter per role), an in-memory KMS data key
// port and stub state stores. Used by the tenant runtime tests; not a test file itself.
import { resolve } from 'node:path';
import { vi } from 'vitest';
import { sealKeyManagerState } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import { initializeOidcKeyState } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-operations';
import type { KeyManagerTenantBackupSnapshot } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-portability';
import { DatabaseSettingsCanonicalStore } from '@authrim/ar-lib-core/services/settings-canonical-store';
import {
  commitTenantRuntimeBootstrapWrites,
  readTenantRuntimeBootstrapPhase,
  readTenantRuntimeConfigKv,
  tenantRuntimeBootstrapPhaseWriteStatement,
  tenantRuntimeConfigKvWriteStatement,
  type TenantRuntimeBootstrapPhase,
} from '@authrim/ar-lib-core/services/tenant-runtime-bootstrap';
import { ALL_CATEGORY_META } from '@authrim/ar-lib-core/types/settings/catalog';
import { buildPolicyConstrainedRegionShardConfig } from '@authrim/ar-lib-core/utils/region-sharding';
import { createSettingsManager } from '@authrim/ar-lib-core/utils/settings-manager';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { createAwsAdminSettingsStore } from '../admin/admin-settings-store';
import { createKeyStateStore } from '../keys/key-state-store';
import { tenantSignInSecretRefs } from '../keys/tenant-secrets';
import type { AbortableKeyStateDataKeyPort } from '../keys/kms-data-keys';
import type { AwsFreshOidcManifest } from '../startup/deployment-config';
import { AWS_RUNTIME_STAGE } from '../stage';
import type { AwsStateStores } from '../storage/state-ports';
import { PostgresAuthorizationCodeStore } from '../storage/postgres-authorization-code';
import {
  createAwsFreshTenantRuntime,
  type CreateAwsFreshTenantRuntimeInput,
} from '../tenant/fresh-tenant-env';
import { openSqlite, sqliteAdapter } from './sqlite-adapter';

const REPO_ROOT = resolve(__dirname, '../../../..');
export const TENANT = 'default';
export const ISSUER = 'https://id.example.test';
export const LOGIN = 'https://login.example.test';
export const ADMIN = 'https://admin.example.test';
export const PROXY_SECRET = 'P'.repeat(43);
export const FAMILY_ID = 'AbCdEfGhIjKlMnOpQrStUv';
export const KMS_KEY =
  'arn:aws:kms:ap-northeast-1:123456789012:key/11111111-2222-3333-4444-555555555555';

export function oidcManifest(overrides: Partial<AwsFreshOidcManifest> = {}): AwsFreshOidcManifest {
  return {
    formatVersion: 1,
    tenantId: 'default',
    issuerOrigin: ISSUER,
    loginUiOrigin: LOGIN,
    adminUiOrigin: ADMIN,
    tokenFamilyId: FAMILY_ID,
    keyState: { kmsKeyArn: KMS_KEY },
    stage: AWS_RUNTIME_STAGE,
    ...overrides,
  };
}

let snapshot: KeyManagerTenantBackupSnapshot | undefined;
/**
 * The tenant's signing keys and, unless `signingKeysOnly`, the sign-in secrets maintenance writes
 * beside them.
 */
async function keySnapshot(signingKeysOnly = false): Promise<KeyManagerTenantBackupSnapshot> {
  snapshot ??= (await initializeOidcKeyState({ now: 1_800_000_000_000 })).snapshot;
  if (signingKeysOnly) return snapshot;
  const secrets = { ...snapshot.rsa.secrets };
  for (const secretRef of tenantSignInSecretRefs(TENANT))
    secrets[secretRef] = {
      secretRef,
      active: { kid: `secret-${secretRef}`, value: btoa(secretRef), createdAt: 1_800_000_000_000 },
      updatedAt: 1_800_000_000_000,
    };
  return { ...snapshot, rsa: { ...snapshot.rsa, secrets } };
}

/** Data keys held in memory; `failure` makes every call fail (KMS unreachable). */
export function memoryKms() {
  const wrapped = new Map<string, { key: Uint8Array; context: string }>();
  const state = { failure: null as Error | null };
  const port = {
    generateDataKey: vi.fn(async (context: Record<string, string>) => {
      if (state.failure) throw state.failure;
      const key = crypto.getRandomValues(new Uint8Array(32));
      const id = btoa(crypto.randomUUID());
      wrapped.set(id, { key: key.slice(), context: JSON.stringify(context) });
      return { plaintext: key, wrapped: id, keyId: KMS_KEY };
    }),
    unwrapDataKey: vi.fn(
      async (input: Parameters<AbortableKeyStateDataKeyPort['unwrapDataKey']>[0]) => {
        if (state.failure) throw state.failure;
        const entry = wrapped.get(input.wrapped);
        if (!entry || input.keyId !== KMS_KEY || entry.context !== JSON.stringify(input.context))
          throw new Error('unwrap_refused');
        return entry.key.slice();
      }
    ),
  } satisfies AbortableKeyStateDataKeyPort;
  return { port, state };
}

/** State stores whose members are spies; anything a test does not expect rejects. */
export function stubStateStores() {
  const unexpected = () => vi.fn(() => Promise.reject(new Error('state_store_not_expected')));
  const state = new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
    get(target, name: string) {
      target[name] ??=
        name === 'getKey'
          ? vi.fn(async () => null)
          : name === 'putKey'
            ? vi.fn(async () => undefined)
            : unexpected();
      return target[name];
    },
  });
  const rateLimit = {
    check: vi.fn(async () => ({ allowed: true, remaining: 99, resetAt: Date.now() / 1000 + 60 })),
  };
  return {
    state,
    accountAuthentication: {},
    // The tenant redeems codes, so its code store must be the PostgreSQL authority; no query is
    // expected from the tests that use this stub.
    authorizationCodes: new PostgresAuthorizationCodeStore({
      query: () => Promise.reject(new Error('state_store_not_expected')),
    }),
    rateLimit,
    replayGuard: {},
    persistentNameIDs: {},
    // Only the PostgreSQL backend has these three, and the tenant runtime refuses to start
    // without them; no call is expected from the tests that use this stub.
    tokenRevocation: { revoke: unexpected(), isRevoked: unexpected() },
    sessionClients: {
      register: unexpected(),
      list: unexpected(),
      resolveOidcSid: unexpected(),
      purgeEndedSessions: unexpected(),
    },
    refreshFamilies: {
      forFamily: vi.fn(() => {
        throw new Error('state_store_not_expected');
      }),
      revokeUserFamilies: unexpected(),
      pruneExpired: unexpected(),
    },
  } as unknown as AwsStateStores & { rateLimit: typeof rateLimit };
}

/** The settings a tenant that passes readiness has (the shape maintenance writes). */
export const READY_SETTINGS: Record<string, Record<string, unknown>> = {
  'authentication-methods': {
    'authentication-methods.passkey.enabled': true,
    'authentication-methods.passkey.login_enabled': true,
    'authentication-methods.passkey.reauth_enabled': true,
    'authentication-methods.email_otp.enabled': false,
    'authentication-methods.email_otp.login_enabled': false,
    'authentication-methods.email_otp.reauth_enabled': false,
    'authentication-methods.totp.login_enabled': false,
    'authentication-methods.totp.reauth_enabled': false,
    'authentication-methods.directory_password.enabled': false,
    'authentication-methods.guest.login_enabled': false,
    'authentication-methods.external_provider_usage': '[]',
    'authentication-methods.human_verification.login_enabled': false,
    'authentication-methods.human_verification.reauth_enabled': false,
  },
};

/** The Core baseline's tenant-default login Flow and its published version. */
export const DEFAULT_LOGIN_FLOW_ID = 'flow-default-login-no-consent';
export const DEFAULT_LOGIN_FLOW_VERSION_ID = 'flow-version-default-login-no-consent-v1';

/** A passkey-only login Flow with an OpenID Connect completion: runtime and editor snapshots. */
export function passkeyOnlyOidcLoginFlowSnapshots(): { runtime: string; editor: string } {
  return {
    runtime: JSON.stringify({
      flow_kind: 'login',
      flow_id: DEFAULT_LOGIN_FLOW_ID,
      ui: {
        steps: [
          {
            id: 'request:step',
            source_node_id: 'request',
            component: 'interaction_context',
            render: false,
          },
          {
            id: 'authentication:step',
            source_node_id: 'authentication',
            component: 'authentication_method_selector',
            render: true,
            config: { output_handles: ['passkey'], screen_ref: 'login' },
          },
          {
            id: 'oidc-authorization-complete:step',
            source_node_id: 'oidc-authorization-complete',
            component: 'completion',
            render: true,
            config: { completion_block: { protocol: 'oidc' } },
          },
        ],
      },
    }),
    editor: JSON.stringify({
      nodes: [{ id: 'request' }, { id: 'authentication' }, { id: 'oidc-authorization-complete' }],
      edges: [
        { source: 'request', target: 'authentication', source_handle: 'next' },
        {
          source: 'authentication',
          target: 'oidc-authorization-complete',
          source_handle: 'passkey',
        },
      ],
    }),
  };
}

/**
 * Make the baseline's published tenant-default login Flow passkey only (SQL with `?`
 * placeholders; a PostgreSQL caller numbers them).
 */
export const PASSKEY_ONLY_LOGIN_FLOW_SQL = `UPDATE flow_versions
   SET runtime_snapshot_json = ?, editor_snapshot_json = ?
 WHERE tenant_id = 'default' AND flow_id = '${DEFAULT_LOGIN_FLOW_ID}'
   AND id = '${DEFAULT_LOGIN_FLOW_VERSION_ID}'`;

export async function freshTenantDatabases() {
  const adminDb = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/admin/d1/')))
    adminDb.exec(sql);
  const coreDb = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/core/d1/')))
    coreDb.exec(sql);
  const piiDb = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/pii/d1/'))) piiDb.exec(sql);
  const lookupDb = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/lookup/d1/')))
    lookupDb.exec(sql);
  const settingsReader = sqliteAdapter(adminDb);
  const coreEndUser = sqliteAdapter(coreDb);
  const piiEndUser = sqliteAdapter(piiDb);
  // The publication roles' own connections (the same stand-in databases, separate adapters).
  const coreEndUserPublication = sqliteAdapter(coreDb);
  const lookupEndUserPublication = sqliteAdapter(lookupDb);
  // The two identity mapping roles' own connections to the Admin stand-in.
  const identityMappingReader = sqliteAdapter(adminDb);
  const identityMappingReviewWriter = sqliteAdapter(adminDb);
  const kms = memoryKms();
  const settings = createSettingsManager({
    env: {},
    kv: createAwsAdminSettingsStore(settingsReader) as unknown as KVNamespace,
    canonicalStore: new DatabaseSettingsCanonicalStore(settingsReader),
    cacheTTL: 0,
    strictReads: true,
  });
  for (const meta of Object.values(ALL_CATEGORY_META)) settings.registerCategory(meta);
  let now = 1_800_000_000_000;

  return {
    adminDb,
    coreDb,
    piiDb,
    lookupDb,
    settingsReader,
    coreEndUser,
    piiEndUser,
    coreEndUserPublication,
    lookupEndUserPublication,
    identityMappingReader,
    identityMappingReviewWriter,
    kms,
    /**
     * Seal the tenant's signing-key state into Core, as maintenance does; `signingKeysOnly` leaves
     * the sign-in secrets out (the state before they are made).
     */
    async sealKeys(options: { signingKeysOnly?: boolean } = {}) {
      const envelope = await sealKeyManagerState({
        tenantId: TENANT,
        snapshot: await keySnapshot(options.signingKeysOnly),
        dataKeys: kms.port,
      });
      await coreEndUser.batch(
        createKeyStateStore(coreEndUser).statementsForWrite({
          tenantId: TENANT,
          envelope,
          expectedRevision: null,
          now: (now += 1),
        })
      );
      kms.port.generateDataKey.mockClear();
      kms.port.unwrapDataKey.mockClear();
    },
    /** Save one tenant settings document (merged into what is stored). */
    async saveSettings(category: string, set: Record<string, unknown>) {
      const scope = { type: 'tenant', id: TENANT } as const;
      const { version } = await settings.getAll(category, scope);
      await settings.patch(category, scope, { ifMatch: version, set }, 'maintenance');
    },
    async saveReadySettings() {
      for (const [category, set] of Object.entries(READY_SETTINGS))
        await this.saveSettings(category, set);
    },
    /** Write the phase row (CAS on whatever is stored). */
    async setPhase(phase: TenantRuntimeBootstrapPhase) {
      const current = await readTenantRuntimeBootstrapPhase(settingsReader, TENANT);
      const at = (now += 1);
      await commitTenantRuntimeBootstrapWrites(settingsReader, {
        writes: [
          tenantRuntimeBootstrapPhaseWriteStatement({
            tenantId: TENANT,
            phase,
            value: {
              formatVersion: 1,
              surfaceStage: AWS_RUNTIME_STAGE,
              ...(phase === 'bootstrapping' ? {} : { preparedAt: at }),
              ...(phase === 'enabled' ? { enabledAt: at } : {}),
              deployment: { issuerOrigin: ISSUER, loginUiOrigin: LOGIN, tokenFamilyId: FAMILY_ID },
            },
            now: at,
            expectedVersion: current?.version ?? null,
          }),
        ],
      });
    },
    /** Write the tenant's region shard document, as maintenance does. */
    async saveRegionShard(value?: Record<string, unknown>) {
      const key = `region_shard_config:${TENANT}`;
      const current = await readTenantRuntimeConfigKv(settingsReader, TENANT, key);
      const document =
        value ??
        (buildPolicyConstrainedRegionShardConfig({
          residency: {
            version: 1,
            residencyPolicyId: 'policy-default',
            residencyPartition: 'default',
            policyGeneration: 1,
            allowedRegions: ['apac'],
            jurisdiction: null,
          },
          now: 1_800_000_000_000,
        }) as unknown as Record<string, unknown>);
      await commitTenantRuntimeBootstrapWrites(settingsReader, {
        writes: [
          tenantRuntimeConfigKvWriteStatement({
            tenantId: TENANT,
            key,
            value: document,
            now: (now += 1),
            expectedVersion: current?.version ?? null,
          }),
        ],
      });
    },
    /** Publish a passkey-only tenant-default login Flow (see passkeyOnlyOidcLoginFlowSnapshots). */
    publishPasskeyOnlyLoginFlow() {
      const { runtime, editor } = passkeyOnlyOidcLoginFlowSnapshots();
      const changed = coreDb.prepare(PASSKEY_ONLY_LOGIN_FLOW_SQL).run(runtime, editor).changes;
      if (Number(changed) !== 1) throw new Error('baseline_login_flow_missing');
    },
    /** Everything a ready tenant has, at `phase`. */
    async prepare(phase: TenantRuntimeBootstrapPhase = 'enabled') {
      await this.sealKeys();
      await this.saveReadySettings();
      await this.saveRegionShard();
      await this.setPhase(phase);
    },
  };
}

export type FreshTenantDatabases = Awaited<ReturnType<typeof freshTenantDatabases>>;

/** The tenant runtime over the stand-ins; readiness passes once `prepare` ran. */
export function freshTenantRuntime(
  databases: FreshTenantDatabases,
  overrides: Partial<CreateAwsFreshTenantRuntimeInput> = {}
) {
  const stateStores = stubStateStores();
  const audit = { append: vi.fn(async () => undefined) };
  const loginFlow = vi.fn(async () => undefined);
  const assertGrantsReady = vi.fn(async () => undefined);
  const assertStateReady = vi.fn(async () => undefined);
  const runtime = createAwsFreshTenantRuntime({
    manifest: oidcManifest(),
    environmentName: 'aws-fresh',
    coreEndUserDb: databases.coreEndUser,
    settingsReaderDb: databases.settingsReader,
    piiEndUserDb: databases.piiEndUser,
    coreEndUserPublicationDb: databases.coreEndUserPublication,
    lookupEndUserPublicationDb: databases.lookupEndUserPublication,
    identityMappingReaderDb: databases.identityMappingReader,
    identityMappingReviewWriterDb: databases.identityMappingReviewWriter,
    stateStores,
    audit,
    assertStateReady,
    lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
    dataKeys: databases.kms.port,
    flowHmacSecret: 'synthetic-flow-key-with-at-least-32-bytes',
    loginUiProxySecret: PROXY_SECRET,
    loginFlow,
    assertGrantsReady,
    ...overrides,
  });
  return { runtime, stateStores, audit, loginFlow, assertGrantsReady, assertStateReady };
}
