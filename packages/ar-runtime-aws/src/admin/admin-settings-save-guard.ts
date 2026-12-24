/**
 * The admin Env's `ADMIN_SETTINGS_SAVE_GUARD`: whether a settings save would stop the sign-in of a
 * tenant this deployment serves. The tenant runtime answers 503 for a tenant whose settings ask
 * for what it cannot serve (assertAwsTenantSignInSettingsReady in tenant/tenant-readiness.ts) or
 * for claims its identity mappings cannot release (assertIdentityMappingDependenciesReady in
 * tenant/identity-mapping-readiness.ts), and administrators sign in through the same runtime, so
 * such a save could not be undone by them.
 *
 * The same functions are asked here, over the canonical settings documents with the save's own
 * documents laid over them, with the origins and the account provisioning the tenant runtime of
 * this deployment has. The identity mapping check reads the apps, the mapping rows and the key
 * state it reads there, over the admin side's own connections to the same databases. No other
 * readiness check reads a settings document:
 *
 * - a tenant's save is judged for that tenant; a platform save for every tenant the runtime
 *   serves or is about to: `default`, and every tenant of the Core database that is `active` (the
 *   ones it resolves by their host name) or `provisioning` (being created: it becomes active with
 *   no further look at its settings), read page by page to the end. No tenant in another state is
 *   served;
 * - a save is refused, with the code of the failing check, only when the tenant's stored settings
 *   pass and the settings after the save would not. A tenant that already fails can be saved in
 *   any way, so it can always be repaired. So does a tenant being created until its sign-in
 *   methods are written, and it stands in the way of no save;
 * - when that cannot be told (the settings, the list of tenants or what the mapping check reads
 *   cannot be read), the save is refused with `aws_admin_settings_guard_unavailable`.
 *
 * The mapping check reads every app of a tenant, so the settings after a save are put to it only
 * when the save changes a document it reads: otherwise its answer is the stored settings' own.
 *
 * A save of a category no check reads, and a client's, is not judged. Everything is read with no
 * cache.
 *
 * Judging and saving are one decision: a save that may go ahead must commit with a fence of the
 * whole deployment, read before any settings are. Of two judged saves that overlap only one
 * commits, so none is ever saved over settings it was not judged with. A dry run takes no fence,
 * and a save that is not judged never reads or moves it.
 *
 * Creating a tenant moves the fence too (moveAwsSignInSettingsFence): once its row exists, before
 * its settings are written, and again just before it becomes active. A save judged before either
 * move and not committed by then answers a conflict, and is judged with that tenant when tried
 * again. After the second move the tenant's settings are complete, so no save commits over a tenant
 * that is served without having been judged for it.
 *
 * Not covered: a platform save that commits before the second move, judged without the tenant (its
 * row was not there yet) or while its settings were incomplete. Nothing judges a tenant when it is
 * activated, so one whose settings do not go with that save starts out unable to sign in, just as
 * one created after such a save does. It was never served before, and `default` and every other
 * tenant served was judged, so administrators can still sign in and repair it. Nor covered is a
 * tenant that goes back to active from another state (`suspended`, `frozen`,
 * `migration_read_only`, `restore_pending`, `restore_validating`): the Admin API of this runtime
 * has no route for it, and one that is added must judge the tenant and move the fence. Nor is one
 * whose row was lost after its creation finished, which the same create request, sent again, makes
 * anew as `active`.
 */
import {
  DEPLOYMENT_FENCE_SCOPE,
  moveSettingsWriteFence,
  readSettingsWriteFence,
  settingsStorageKey,
  type AdminSettingsSaveCandidate,
  type AdminSettingsSaveGuard,
  type Env,
  type KeyRuntimePorts,
  type SettingsWriteFence,
} from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import type { KeyStateDataKeyPort } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import { createAwsKeyRuntimePorts } from '../keys/key-runtime-ports';
import { createKeyStateStore } from '../keys/key-state-store';
import { keepSqlState, logRequestFailure } from '../logging/diagnostics';
import { createAwsIdentityMappingReadPorts } from '../tenant/identity-mapping-ports';
import {
  AWS_TENANT_IDENTITY_MAPPING_UNAVAILABLE,
  assertIdentityMappingDependenciesReady,
} from '../tenant/identity-mapping-readiness';
import { awsTenantSignInOriginEnv, type AwsTenantOrigins } from '../tenant/sign-in-origin-env';
import {
  AWS_TENANT_SETTINGS_UNAVAILABLE,
  TenantReadinessError,
  assertAwsTenantSignInSettingsReady,
} from '../tenant/tenant-readiness';
import { createAwsAdminSettingsStore } from './admin-settings-store';
import { PLATFORM_TENANT_ID } from './admin-setup-state';
import { tenantSubdomainOriginOf } from './admin-tenant-provisioner';

/** What stops a tenant's sign-in cannot be told: the settings or the tenants cannot be read. */
export const AWS_ADMIN_SETTINGS_GUARD_UNAVAILABLE = 'aws_admin_settings_guard_unavailable';

/** The categories the identity mapping check reads, of a tenant and of the platform. */
export const AWS_IDENTITY_MAPPING_SETTINGS_CATEGORIES = ['identity-mapping', 'tokens'] as const;

/**
 * The categories the readiness checks read of a tenant, and of the platform (`login-ui` has none
 * there): every settings document readiness reads, whether or not the Admin API saves it here.
 */
export const AWS_SIGN_IN_SETTINGS_CATEGORIES = {
  tenant: [
    'authentication-methods',
    'feature-flags',
    'login-ui',
    'oauth',
    'security',
    'tenant',
    ...AWS_IDENTITY_MAPPING_SETTINGS_CATEGORIES,
  ],
  platform: [
    'authentication-methods',
    'feature-flags',
    'oauth',
    'profiles',
    'security',
    'tenant',
    ...AWS_IDENTITY_MAPPING_SETTINGS_CATEGORIES,
  ],
} as const;

/** The fence every judged save of the deployment commits with, and creating a tenant moves. */
export const AWS_SIGN_IN_SETTINGS_FENCE = {
  scopeId: DEPLOYMENT_FENCE_SCOPE,
  name: 'sign_in_settings',
} as const;

/**
 * Makes every judged save that has not committed yet lose: for a change of the tenants a platform
 * save is judged for.
 */
export async function moveAwsSignInSettingsFence(
  admin: Pick<DatabaseAdapter, 'execute'>
): Promise<void> {
  await moveSettingsWriteFence(admin, AWS_SIGN_IN_SETTINGS_FENCE);
}

const TENANT_PAGE_SIZE = 100;
/** A stored document whose content is not a valid settings document (as opposed to unreachable). */
const INVALID_DOCUMENT = 'settings_canonical_store_invalid';

export interface AwsAdminSettingsSaveGuardInput {
  /** The Admin database, whose settings documents and mapping rows the tenant runtime reads too. */
  admin: DatabaseAdapter;
  /** The Core database, for the tenants served, their apps and their key state. */
  core: DatabaseAdapter;
  /** The data ports a tenant's custom domain is looked up through. */
  dataPorts: Env['RUNTIME_DATA_PORTS'];
  /** The deployment's issuer and login UI origins (those of the tenant `default`). */
  issuerOrigin: string;
  loginUiOrigin: string;
  /** Whether the tenant runtime of this deployment creates accounts. */
  provisionsAccounts: boolean;
  /**
   * Opens the tenants' key state, for the imported salts a mapping uses. Without it a save whose
   * judgement needs one is refused as one that cannot be told.
   */
  dataKeys?: KeyStateDataKeyPort;
}

type DocumentReader = (key: string) => Promise<string | null>;

function unavailable(cause?: unknown): never {
  throw keepSqlState(new Error(AWS_ADMIN_SETTINGS_GUARD_UNAVAILABLE), cause);
}

/** Whether a check reads the document a save would leave. */
function judged({ category, scope }: AdminSettingsSaveCandidate): boolean {
  if (scope.type === 'client') return false;
  return (AWS_SIGN_IN_SETTINGS_CATEGORIES[scope.type] as readonly string[]).includes(category);
}

/** Whether the identity mapping check reads the document a save would leave. */
const changesMapping = ({ category }: AdminSettingsSaveCandidate): boolean =>
  (AWS_IDENTITY_MAPPING_SETTINGS_CATEGORIES as readonly string[]).includes(category);

/** `target`, telling `failed` when a call of it fails: the checks do not say why they fail. */
function reportingFailures<T extends object>(target: T, failed: () => void): T {
  return new Proxy(target, {
    get(object, key) {
      const member: unknown = Reflect.get(object, key, object);
      if (typeof member !== 'function') return member;
      return async (...args: unknown[]): Promise<unknown> => {
        try {
          return await (member.apply(object, args) as Promise<unknown>);
        } catch (error) {
          failed();
          throw error;
        }
      };
    },
  });
}

/** Pure: opens nothing; reads only when asked about a save. */
export function createAwsAdminSettingsSaveGuard(
  input: AwsAdminSettingsSaveGuardInput
): AdminSettingsSaveGuard {
  const stored = createAwsAdminSettingsStore(input.admin);
  const keys: Pick<KeyRuntimePorts, 'getSecret'> = input.dataKeys
    ? createAwsKeyRuntimePorts({
        store: createKeyStateStore(input.core),
        dataKeys: input.dataKeys,
        cacheTtlMs: 0,
      })
    : { getSecret: () => Promise.reject(new Error(AWS_ADMIN_SETTINGS_GUARD_UNAVAILABLE)) };

  /** The origins the tenant runtime serves a tenant at; undefined for one it never serves. */
  function originsOf(tenantId: string): AwsTenantOrigins | undefined {
    if (tenantId === PLATFORM_TENANT_ID)
      return { tenantId, issuerOrigin: input.issuerOrigin, loginUiOrigin: input.loginUiOrigin };
    const origin = tenantSubdomainOriginOf(input.issuerOrigin, tenantId);
    return origin ? { tenantId, issuerOrigin: origin, loginUiOrigin: origin } : undefined;
  }

  /**
   * The code of the first check the tenant fails over these documents, or null; the identity
   * mapping check is asked only `withMapping`.
   */
  async function failureOf(
    origins: AwsTenantOrigins,
    read: DocumentReader,
    withMapping: boolean
  ): Promise<string | null> {
    let invalidDocument = false;
    // Something could not be read, for another reason than its content.
    let unread = false;
    const failed = () => {
      unread = true;
    };
    // A new object each time: the settings readers keep what they know by this object.
    const settings = {
      runtimeCacheTtlMs: 0,
      get: async (key: string): Promise<string | null> => {
        try {
          return await read(key);
        } catch (error) {
          if (error instanceof Error && error.message === INVALID_DOCUMENT) invalidDocument = true;
          else unread = true;
          throw error;
        }
      },
    };
    const env = {
      ...awsTenantSignInOriginEnv(origins),
      SETTINGS: settings,
      RUNTIME_DATA_PORTS: input.dataPorts,
    } as unknown as Env;
    try {
      await assertAwsTenantSignInSettingsReady({
        env,
        tenantId: origins.tenantId,
        loginUiOrigin: origins.loginUiOrigin,
        provisionsAccounts: input.provisionsAccounts,
      });
    } catch (error) {
      if (!(error instanceof TenantReadinessError)) throw error;
      // Not read for another reason than its content: this says nothing about the settings.
      if (error.code === AWS_TENANT_SETTINGS_UNAVAILABLE && !invalidDocument) unavailable(error);
      return error.code;
    }
    if (!withMapping) return null;
    const { tenantId } = origins;
    const mappingReaderDb = reportingFailures(input.admin, failed);
    try {
      await assertIdentityMappingDependenciesReady({
        env: {
          ...env,
          IDENTITY_MAPPING_READ_PORTS: createAwsIdentityMappingReadPorts({
            tenantId,
            reader: mappingReaderDb,
          }),
          KEY_RUNTIME_PORTS: reportingFailures(keys, failed),
        } as unknown as Env,
        tenantId,
        coreDb: reportingFailures(input.core, failed),
        mappingReaderDb,
      });
      return null;
    } catch (error) {
      if (unread) unavailable(error);
      if (error instanceof Error && error.message === AWS_TENANT_IDENTITY_MAPPING_UNAVAILABLE)
        return AWS_TENANT_IDENTITY_MAPPING_UNAVAILABLE;
      throw error;
    }
  }

  /** `default` and every tenant that is active or being created, in pages by id. */
  async function* tenantsToJudge(): AsyncGenerator<string> {
    yield PLATFORM_TENANT_ID;
    let after = '';
    for (;;) {
      const rows = await input.core.query<{ id: string }>(
        `SELECT id FROM tenants
          WHERE lifecycle_state IN ('active', 'provisioning') AND id > ?
          ORDER BY id
          LIMIT ${TENANT_PAGE_SIZE}`,
        [after]
      );
      for (const { id } of rows) if (id !== PLATFORM_TENANT_ID) yield id;
      const last = rows.at(-1)?.id;
      if (rows.length < TENANT_PAGE_SIZE || last === undefined) return;
      // A page that does not move on would never end.
      if (last === after) unavailable();
      after = last;
    }
  }

  const guardUnavailable = (error: unknown) => {
    logRequestFailure('authrim.aws_admin_request_failure', 'settings_save_guard', undefined, error);
    return { refusal: AWS_ADMIN_SETTINGS_GUARD_UNAVAILABLE };
  };

  return async (candidates, options = {}) => {
    const changed = candidates.filter(judged);
    if (changed.length === 0) return null;
    let fence: SettingsWriteFence | null = null;
    if (!options.dryRun) {
      try {
        fence = await readSettingsWriteFence(input.admin, AWS_SIGN_IN_SETTINGS_FENCE);
      } catch (error) {
        return guardUnavailable(error);
      }
    }
    // A save that cannot be decided (a stale version) fails here as it would when saved.
    const documents = new Map<string, string>();
    for (const { category, scope, document } of changed)
      documents.set(settingsStorageKey(category, scope), JSON.stringify(await document()));
    // The platform's documents are the same for every tenant: read once for this save.
    const platform = new Map<string, Promise<string | null>>();
    const readStored: DocumentReader = (key) => {
      if (!key.startsWith('settings:platform:')) return stored.get(key);
      const known = platform.get(key) ?? stored.get(key);
      platform.set(key, known);
      return known;
    };
    const readCandidate: DocumentReader = async (key) => documents.get(key) ?? readStored(key);

    const mappingChanged = changed.some(changesMapping);
    const refusalFor = async (tenantId: string): Promise<string | null> => {
      const origins = originsOf(tenantId);
      if (!origins) return null;
      const after = await failureOf(origins, readCandidate, mappingChanged);
      if (after === null) return null;
      return (await failureOf(origins, readStored, true)) === null ? after : null;
    };

    try {
      const tenantIds = new Set<string>();
      let everyTenant = false;
      for (const { scope } of changed) {
        if (scope.type === 'platform') everyTenant = true;
        else if (scope.type === 'tenant') tenantIds.add(scope.id);
      }
      if (everyTenant) {
        for await (const tenantId of tenantsToJudge()) {
          tenantIds.delete(tenantId);
          const refusal = await refusalFor(tenantId);
          if (refusal !== null) return { refusal };
        }
      }
      for (const tenantId of tenantIds) {
        const refusal = await refusalFor(tenantId);
        if (refusal !== null) return { refusal };
      }
      return fence && { commitWith: fence };
    } catch (error) {
      return guardUnavailable(error);
    }
  };
}
