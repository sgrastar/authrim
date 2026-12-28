/**
 * The admin Env's `ADMIN_SETTINGS_SAVE_GUARD` and `ADMIN_SIGN_IN_CHANGE_GUARD`: whether a settings
 * save, or a change of a service flow, its assignment, a screen, an app or an attribute mapping,
 * would stop the sign-in of a tenant this deployment serves. The tenant runtime answers 503 for a
 * tenant whose settings ask for what it cannot serve (assertAwsTenantSignInSettingsReady in
 * tenant/tenant-readiness.ts) or for claims its identity mappings cannot release
 * (assertIdentityMappingDependenciesReady in tenant/identity-mapping-readiness.ts), and
 * administrators sign in through the same runtime, so such a save could not be undone by them. The
 * same goes for a Core row the runtime signs in with (assertAwsTenantLoginFlowReady there: the
 * tenant's login flow, its screen, the login client and its origin) or an app's identity mapping.
 *
 * Settings saves first. The same functions are asked here, over the canonical settings documents
 * with the save's own documents laid over them, with the origins and the account provisioning the
 * tenant runtime of this deployment has. The identity mapping check reads the apps, the mapping
 * rows and the key state it reads there, over the admin side's own connections to the same
 * databases. No other readiness check reads a settings document (and what the others find is not
 * looked at when a save is judged):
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
 * The rule for Core rows: every served write of a row or a column a readiness check reads, whether
 * it can stop a sign-in or bring one back, commits with that fence. A tenant that already fails may
 * be changed in any way, so a write that makes it pass (a deleted app whose mapping was the only
 * fault) is as much a part of what another write was judged with as one that breaks it.
 *
 * A change that may also break a check is judged the same way as a save, by the settings checks,
 * the login flow check and, where it changes an app's choice, the identity mapping check, over the
 * stored rows with the change laid over them (admin-sign-in-rows.ts, which also lists the routes
 * that ask):
 *
 * - it is judged for the request's tenant alone (but see the platform's mappings below). Another
 *   tenant's sign-in reads rows that are not its own in one place: the system screens of `default`,
 *   which only the reads of the screens change, as they bring the built-in ones up to date. That is
 *   one batch, in which the system screen that becomes an ordinary one comes with the template that
 *   takes its place;
 * - it is refused, or not, as a save is: `aws_admin_change_guard_unavailable` when it cannot be
 *   told. A change that cannot turn a check from passing to failing commits with the fence without
 *   being judged; one of nothing a check reads neither reads nor moves it.
 *
 * It takes the same fence, but its rows are in another database than the fence. The write records
 * an audit intent in the Admin database, then commits in the Core database with a marker of that
 * intent (ar-management admin-directory-audited-mutation.ts). The fence moves in the intent's own
 * batch, so a change whose fence was lost records no intent and never reaches the Core database.
 * Between the two commits the change is still open: the next judgement, which reads the fence after
 * it moved, would not see its rows. So the fence names the intent, and whoever reads a fence that
 * names one first asks whether that write is decided: by its marker, which commits with the rows.
 * While it is not, and is recent enough to be still running, the answer is a conflict; later (its
 * request ended in between) a rejection is put under the marker's own ID, so that it can never
 * commit, and the judgement goes on. A request that ends between the two commits so holds up
 * writes that take part for the two minutes of ADMIN_DIRECTORY_INTENT_SETTLE_AFTER_MS, no longer.
 * Nobody moves the fence past an open write except the creation of a tenant, which leaves the name
 * in place.
 *
 * Attribute mappings. The mapping rows the check reads (AWS_SIGN_IN_MAPPING_TABLES in
 * admin-sign-in-rows.ts, with the routes that ask) are in the Admin database, beside the fence and
 * the audit records. So the batch that puts a mapping in use, takes it out of use or deletes it
 * carries the fence and its audit record itself, and there is no intent and nothing left open
 * between two commits; the write a fence may name stays named. A mapping is built from rows that no
 * sign-in reads until it is put in use: those are stored first, asking nothing, and only the
 * activation is laid over them. It is judged as another change is, by the identity mapping check:
 *
 * - a tenant's own mapping for that tenant, which alone can choose it;
 * - a mapping the platform owns for every tenant a platform save is judged for, one by one: any of
 *   them may choose it, or follow a platform setting that does.
 *
 * Creating a tenant moves the fence too (moveAwsSignInSettingsFence): once its row exists, before
 * its settings are written, and again just before it becomes active. A save judged before either
 * move and not committed by then answers a conflict, and is judged with that tenant when tried
 * again. After the second move the tenant's settings are complete, so no save commits over a tenant
 * that is served without having been judged for it.
 *
 * Not covered, for changes of Core rows:
 *
 * - webhooks. A tenant with an active one is not served, but no served route writes them, so the
 *   check is not asked, and such a tenant counts as one that passes;
 * - a tenant being created whose rows are changed while it is. What its creation writes is read for
 *   no other tenant, and makes it pass only at the end, before the second move below: a change judged
 *   while it still failed loses to that move, unless its intent was recorded before. Then the
 *   tenant starts out unable to sign in, as one does whose rows were changed so before that;
 * - where the deployment's data keys are not given (the profiles that create no tenant), an app's
 *   choice of a mapping that uses an imported salt cannot be judged, and is refused.
 *
 * Not covered, for settings saves: a platform save that commits before the second move, judged
 * without the tenant (its row was not there yet) or while its settings were incomplete. Nothing
 * judges a tenant when it is activated, so one whose settings do not go with that save starts out unable to sign in, just as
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
  type AdminOutsideWriteDecided,
  type AdminSettingsSaveGuard,
  type AdminSignInChangeGuard,
  type Env,
  type KeyRuntimePorts,
  type OutsideWriteFence,
} from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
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
  assertAwsTenantLoginFlowReady,
  assertAwsTenantSignInSettingsReady,
} from '../tenant/tenant-readiness';
import { createAwsAdminSettingsStore } from './admin-settings-store';
import { PLATFORM_TENANT_ID } from './admin-setup-state';
import { changesEveryTenant, databaseAfterChanges, signInChecksOf } from './admin-sign-in-rows';
import { tenantSubdomainOriginOf } from './admin-tenant-provisioner';

/** What stops a tenant's sign-in cannot be told: the settings or the tenants cannot be read. */
export const AWS_ADMIN_SETTINGS_GUARD_UNAVAILABLE = 'aws_admin_settings_guard_unavailable';
/** The same, for a change of Core rows. */
export const AWS_ADMIN_CHANGE_GUARD_UNAVAILABLE = 'aws_admin_change_guard_unavailable';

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

/** The fence every judged save and change of the deployment commits with, and creating a tenant moves. */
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
  /** Whether that runtime can reach external identity providers; absent: it cannot. */
  reachesExternalProviders?: boolean;
  /**
   * Reads the tenants' key state with no cache, for the imported salts a mapping uses. Without it a
   * save whose judgement needs one is refused as one that cannot be told.
   */
  keys?: Pick<KeyRuntimePorts, 'getSecret'>;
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

/** What a tenant is judged by. */
interface JudgedState {
  read: DocumentReader;
  /** Whether the identity mapping check is asked. */
  mapping: boolean;
  /** Whether the login flow check is asked. */
  loginFlow: boolean;
  /** The Core rows both of those read. */
  core: DatabaseAdapter;
  /** The mapping rows the identity mapping check reads. */
  admin: DatabaseAdapter;
}

export interface AwsAdminSignInGuards {
  settingsSave: AdminSettingsSaveGuard;
  change: AdminSignInChangeGuard;
}

/** Pure: opens nothing; reads only when asked about a save. */
export function createAwsAdminSettingsSaveGuard(
  input: AwsAdminSettingsSaveGuardInput
): AdminSettingsSaveGuard {
  return createAwsAdminSignInGuards(input).settingsSave;
}

/** Both guards, which share one fence. Pure: opens nothing; reads only when asked. */
export function createAwsAdminSignInGuards(
  input: AwsAdminSettingsSaveGuardInput
): AwsAdminSignInGuards {
  const stored = createAwsAdminSettingsStore(input.admin);
  const keys: Pick<KeyRuntimePorts, 'getSecret'> = input.keys ?? {
    getSecret: () => Promise.reject(new Error(AWS_ADMIN_SETTINGS_GUARD_UNAVAILABLE)),
  };

  /** The origins the tenant runtime serves a tenant at; undefined for one it never serves. */
  function originsOf(tenantId: string): AwsTenantOrigins | undefined {
    if (tenantId === PLATFORM_TENANT_ID)
      return { tenantId, issuerOrigin: input.issuerOrigin, loginUiOrigin: input.loginUiOrigin };
    const origin = tenantSubdomainOriginOf(input.issuerOrigin, tenantId);
    return origin ? { tenantId, issuerOrigin: origin, loginUiOrigin: origin } : undefined;
  }

  /** The code of the first check asked that the tenant fails over `state`, or null. */
  async function failureOf(
    origins: AwsTenantOrigins,
    { read, mapping, loginFlow, core, admin }: JudgedState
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
        reachesExternalProviders: input.reachesExternalProviders === true,
      });
    } catch (error) {
      if (!(error instanceof TenantReadinessError)) throw error;
      // Not read for another reason than its content: this says nothing about the settings.
      if (error.code === AWS_TENANT_SETTINGS_UNAVAILABLE && !invalidDocument) unavailable(error);
      return error.code;
    }
    const { tenantId, loginUiOrigin } = origins;
    const coreDb = reportingFailures(core, failed);
    if (loginFlow) {
      try {
        await assertAwsTenantLoginFlowReady({ coreDb, tenantId, loginUiOrigin });
      } catch (error) {
        if (unread || !(error instanceof TenantReadinessError)) unavailable(error);
        return error.code;
      }
    }
    if (!mapping) return null;
    const mappingReaderDb = reportingFailures(admin, failed);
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
        coreDb,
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

  const guardUnavailable = (error: unknown, refusal = AWS_ADMIN_SETTINGS_GUARD_UNAVAILABLE) => {
    logRequestFailure('authrim.aws_admin_request_failure', 'settings_save_guard', undefined, error);
    return { refusal };
  };

  /** The fence, or null while the Core write it names is still open: nothing can be judged yet. */
  async function openFence(
    writeDecided: AdminOutsideWriteDecided | undefined
  ): Promise<OutsideWriteFence | null> {
    const fence = await readSettingsWriteFence(input.admin, AWS_SIGN_IN_SETTINGS_FENCE);
    if (fence.namedWrite === null) return fence;
    return (await (writeDecided ?? unavailable)(fence.namedWrite, input.core)) ? fence : null;
  }

  const change: AdminSignInChangeGuard = async ({ tenantId, changes, writeDecided }) => {
    const checks = changes.map(signInChecksOf);
    const loginFlow = checks.some((check) => check.loginFlow);
    const mapping = checks.some((check) => check.mapping);
    const everyTenant = changes.some(changesEveryTenant);
    if (!everyTenant && !originsOf(tenantId)) return null;
    if (!checks.some((check) => check.takesPart)) return null;
    try {
      const fence = await openFence(writeDecided);
      if (!fence) return { conflict: true };
      // It can stop no sign-in, but it may bring one back: what others were judged with changes.
      if (!(loginFlow || mapping)) return { commitWith: fence };
      const read: DocumentReader = (key) => stored.get(key);
      const changed = {
        read,
        mapping,
        loginFlow,
        core: databaseAfterChanges(input.core, changes),
        admin: databaseAfterChanges(input.admin, changes),
      };
      const unchanged = {
        read,
        mapping: true,
        loginFlow: true,
        core: input.core,
        admin: input.admin,
      };
      for await (const judgedTenant of everyTenant ? tenantsToJudge() : [tenantId]) {
        const origins = originsOf(judgedTenant);
        if (!origins) continue;
        const after = await failureOf(origins, changed);
        if (after !== null && (await failureOf(origins, unchanged)) === null)
          return { refusal: after };
      }
      return { commitWith: fence };
    } catch (error) {
      return guardUnavailable(error, AWS_ADMIN_CHANGE_GUARD_UNAVAILABLE);
    }
  };

  const settingsSave: AdminSettingsSaveGuard = async (candidates, options = {}) => {
    const changed = candidates.filter(judged);
    if (changed.length === 0) return null;
    let fence: OutsideWriteFence | null = null;
    if (!options.dryRun) {
      try {
        fence = await openFence(options.writeDecided);
      } catch (error) {
        return guardUnavailable(error);
      }
      if (!fence) return { conflict: true };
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
      const rows = { loginFlow: false, core: input.core, admin: input.admin };
      const saved = { ...rows, read: readCandidate, mapping: mappingChanged };
      const after = await failureOf(origins, saved);
      if (after === null) return null;
      const before = { ...rows, read: readStored, mapping: true };
      return (await failureOf(origins, before)) === null ? after : null;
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

  return { settingsSave, change };
}
