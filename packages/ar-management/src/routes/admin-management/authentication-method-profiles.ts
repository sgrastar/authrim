/** Named authentication method configurations, plus the live tenant-wide Default profile. */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AdminAuthContext, Env } from '@authrim/ar-lib-core';
import {
  AR_ERROR_CODES,
  AUTHENTICATION_METHODS_DEFAULT_LAYER_KEYS,
  AUTHENTICATION_METHODS_SETTINGS_META,
  AuthenticationMethodProfileRepository,
  adminAuthMiddleware,
  createAuthContextFromHono,
  createErrorResponse,
  flowsNameProfile,
  getLogger,
  isPlatformProfileId,
  getRateLimitProfileAsync,
  getTenantIdFromContext,
  rateLimitMiddleware,
  requireDedicatedAdminDatabaseAdapter,
  validateSettingValue,
} from '@authrim/ar-lib-core';
import { adminAuditCoCommitEnabled } from '../../admin-audited-mutation';
import { writeAdminAuditLog } from '../../admin-shared';
import {
  HUMAN_VERIFICATION_SETTINGS_UNSUPPORTED,
  humanVerificationSettingsRestricted,
  refusesHumanVerificationInNewProfile,
  refusesHumanVerificationProfileChange,
} from '../../aws-admin-human-verification-restrictions';
import {
  canAccessTenant,
  hasTenantSettingsPermission,
} from '../settings-v2/settings-authorization';
import { applyTenantSettingsChange } from '../settings-v2/tenant-settings-apply';
import { getSettingsManager } from '../settings-v2/settings-support';
import {
  createProfileWithAudit,
  deleteProfileWithAudit,
  updateProfileWithAudit,
} from './audited-profile-change';
import {
  DEFAULT_BASE_VERSION_KEY,
  defaultLayerStatus,
  platformValuesOf,
  readDefaultCategory,
  storedBaseVersion,
} from './default-profile-status';
import { defaultNotEditable } from './tenant-platform-profiles';
import {
  creationNotAllowed,
  deleteTenantOverride,
  getPlatformEntry,
  listPlatformEntries,
  saveTenantOverride,
  tenantMayCreateProfile,
} from './tenant-platform-profiles';

type AdminContext = Context<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>;
type Router = Hono<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>;
export const authenticationMethodProfilesRouter: Router = new Hono();

export const AUTHENTICATION_METHOD_PROFILE_KEYS = [
  'authentication-methods.guest.login_enabled',
  'authentication-methods.passkey.guest_upgrade_enabled',
  'authentication-methods.email_otp.guest_upgrade_enabled',
  ...(['passkey', 'email_otp', 'totp'] as const).flatMap((method) =>
    (['signup', 'login', 'reauth', 'account_link'] as const).map(
      (use) => `authentication-methods.${method}.${use}_enabled`
    )
  ),
  'authentication-methods.did.login_enabled',
  'authentication-methods.directory_password.enabled',
  'authentication-methods.totp.preset',
  'authentication-methods.totp.default_acr',
  'authentication-methods.human_verification.provider',
  'authentication-methods.human_verification.signup_enabled',
  'authentication-methods.human_verification.login_enabled',
  'authentication-methods.human_verification.reauth_enabled',
  'authentication-methods.external_provider_usage',
] as const;
const allowedKeys = new Set<string>(AUTHENTICATION_METHOD_PROFILE_KEYS);
const NAME_MAX = 80;
const VALUES_MAX_BYTES = 64 * 1024;

authenticationMethodProfilesRouter.use('*', adminAuthMiddleware({}));
authenticationMethodProfilesRouter.use('*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(
    c.env,
    c.req.method === 'GET' || c.req.method === 'HEAD' ? 'lenient' : 'moderate'
  );
  return rateLimitMiddleware({ ...profile })(c as unknown as Context<{ Bindings: Env }>, next);
});
authenticationMethodProfilesRouter.use('*', async (c: AdminContext, next) => {
  const auth = c.get('adminAuth');
  const tenantId = getTenantIdFromContext(c);
  const action = c.req.method === 'GET' || c.req.method === 'HEAD' ? 'view' : 'edit';
  if (
    !auth ||
    !hasTenantSettingsPermission(auth, 'authentication-methods', action, tenantId) ||
    !canAccessTenant(auth, tenantId)
  ) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
  }
  await next();
});

const repo = (c: AdminContext) =>
  new AuthenticationMethodProfileRepository(
    requireDedicatedAdminDatabaseAdapter(c.env, 'admin-management')
  );
const invalid = (c: AdminContext, field: string, reason: string) =>
  c.json({ error: 'invalid_request', error_description: reason, field }, 400);
const missing = (c: AdminContext) =>
  c.json({ error: 'not_found', error_description: 'Authentication method profile not found' }, 404);
const conflict = (c: AdminContext, version: number) =>
  c.json(
    {
      error: 'conflict',
      error_description: 'The profile changed; reload and try again',
      current_version: version,
    },
    409
  );
const createBusy = (c: AdminContext) =>
  c.json(
    {
      error: 'conflict',
      error_description: 'Other profiles were created at the same moment; try again',
    },
    409
  );
const humanVerificationRefused = (c: AdminContext) =>
  c.json(
    {
      error: 'invalid_request',
      error_description: HUMAN_VERIFICATION_SETTINGS_UNSUPPORTED,
    },
    400
  );
const failure = (c: AdminContext, action: string, error: unknown) => {
  getLogger(c as unknown as Context<{ Bindings: Env }>)
    .module('AUTH-METHOD-PROFILES')
    .error('Authentication method profile request failed', {
      action,
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
  return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
};

/**
 * Whether a Flow of the tenant names the profile: its draft, the version it publishes, or a
 * version an interaction still running started with.
 */
async function profileInUse(c: AdminContext, tenantId: string, id: string): Promise<boolean> {
  const db = createAuthContextFromHono(
    c as unknown as Context<{ Bindings: Env }>,
    tenantId
  ).coreAdapter;
  return flowsNameProfile(db, tenantId, id, Math.floor(Date.now() / 1000));
}

async function bodyObject(c: AdminContext): Promise<Record<string, unknown> | null> {
  const body: unknown = await c.req.json().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

function inputFrom(
  c: AdminContext,
  body: Record<string, unknown>
):
  | { input: { name: string; values: Record<string, unknown> }; error?: never }
  | { input?: never; error: Response } {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > NAME_MAX)
    return { error: invalid(c, 'name', `name must be 1 to ${NAME_MAX} characters`) };
  if (!body.values || typeof body.values !== 'object' || Array.isArray(body.values)) {
    return { error: invalid(c, 'values', 'values must be an object') };
  }
  const values = body.values as Record<string, unknown>;
  const rejected: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    if (!allowedKeys.has(key)) {
      rejected[key] = 'Not an authentication method profile setting';
      continue;
    }
    const meta =
      AUTHENTICATION_METHODS_SETTINGS_META[
        key as keyof typeof AUTHENTICATION_METHODS_SETTINGS_META
      ];
    const validation = validateSettingValue(key, value, meta);
    if (!validation.valid) rejected[key] = validation.errors[0]?.reason ?? 'Invalid value';
  }
  if (Object.keys(rejected).length)
    return {
      error: c.json(
        {
          error: 'invalid_request',
          error_description: 'Some profile values are invalid',
          field: 'values',
          rejected,
        },
        400
      ),
    };
  if (new TextEncoder().encode(JSON.stringify(values)).length > VALUES_MAX_BYTES) {
    return { error: invalid(c, 'values', 'values are too large') };
  }
  return { input: { name, values } };
}

async function readDefault(c: AdminContext, readOnly: boolean) {
  const tenantId = getTenantIdFromContext(c);
  const manager = getSettingsManager(c.env, c, true, false, undefined, { readOnly });
  return readDefaultCategory(manager, 'authentication-methods', tenantId);
}

/** The Default profile: the tenant's methods over the platform's Default methods. */
async function defaultProfile(c: AdminContext, readOnly: boolean) {
  const read = await readDefault(c, readOnly);
  const values: Record<string, unknown> = {};
  for (const key of AUTHENTICATION_METHOD_PROFILE_KEYS) {
    const value: unknown = read.effective.values[key];
    if (value !== undefined) values[key] = value;
  }
  return {
    id: 'default',
    name: 'Default',
    is_system: true,
    values,
    version: read.tenant.version,
    ...defaultLayerStatus(
      [read],
      platformValuesOf(read),
      read.platform.version,
      storedBaseVersion(read.tenant, DEFAULT_BASE_VERSION_KEY.method)
    ),
    created_by: null,
    created_at: null,
    updated_at: null,
  };
}

authenticationMethodProfilesRouter.get('/', async (c) => {
  c.header('Cache-Control', 'no-store');
  try {
    const tenantId = getTenantIdFromContext(c);
    const [builtIn, saved, platform] = await Promise.all([
      defaultProfile(c, true),
      repo(c).list(tenantId),
      listPlatformEntries(c, 'method', tenantId),
    ]);
    return c.json({
      profiles: [
        builtIn,
        ...saved.map((profile) => ({ ...profile, is_system: false, scope: 'tenant' })),
        ...platform,
      ],
    });
  } catch (error) {
    return failure(c, 'list', error);
  }
});

authenticationMethodProfilesRouter.post('/', async (c) => {
  c.header('Cache-Control', 'no-store');
  const auth = c.get('adminAuth');
  if (!auth) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
  const body = await bodyObject(c);
  if (!body) return invalid(c, 'body', 'The body must be a JSON object');
  const parsed = inputFrom(c, body);
  if (parsed.error) return parsed.error;
  const input = parsed.input;
  if (input.name.toLowerCase() === 'default') return invalid(c, 'name', 'Default is reserved');
  try {
    if (!(await tenantMayCreateProfile(c, 'method'))) return creationNotAllowed(c);
    if (
      await refusesHumanVerificationInNewProfile(
        c.env,
        input.values,
        async () => (await readDefault(c, true)).effective.values
      )
    )
      return humanVerificationRefused(c);
    const tenantId = getTenantIdFromContext(c);
    const record = (profile: { id: string; name: string }) => ({
      action: 'authentication_method.profile.created',
      resourceType: 'authentication_method_profile',
      resourceId: profile.id,
      metadata: { name: profile.name },
    });
    const together = adminAuditCoCommitEnabled(c.env);
    const result = together
      ? await createProfileWithAudit(
          c,
          'authentication_method_profile',
          tenantId,
          input,
          auth.userId,
          record
        )
      : await repo(c).create(tenantId, input, auth.userId);
    if (result.status === 'name_taken') return c.json({ error: 'profile_name_taken' }, 409);
    if (result.status === 'limit_reached') return c.json({ error: 'profile_limit_reached' }, 409);
    if (result.status === 'busy') return createBusy(c);
    if (!together) {
      await writeAdminAuditLog(c, { ...record(result.profile), result: 'success' });
    }
    return c.json({ profile: { ...result.profile, is_system: false, scope: 'tenant' } }, 201);
  } catch (error) {
    return failure(c, 'create', error);
  }
});

authenticationMethodProfilesRouter.get('/:id', async (c) => {
  c.header('Cache-Control', 'no-store');
  try {
    const id = c.req.param('id');
    if (id === 'default') return c.json({ profile: await defaultProfile(c, true) });
    if (isPlatformProfileId('method', id)) {
      const entry = await getPlatformEntry(c, 'method', getTenantIdFromContext(c), id);
      return entry ? c.json({ profile: entry }) : missing(c);
    }
    const profile = await repo(c).find(getTenantIdFromContext(c), id);
    return profile
      ? c.json({ profile: { ...profile, is_system: false, scope: 'tenant' } })
      : missing(c);
  } catch (error) {
    return failure(c, 'get', error);
  }
});

authenticationMethodProfilesRouter.put('/:id', async (c) => {
  c.header('Cache-Control', 'no-store');
  const auth = c.get('adminAuth');
  if (!auth) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
  const body = await bodyObject(c);
  if (!body) return invalid(c, 'body', 'The body must be a JSON object');
  const id = c.req.param('id');
  // A platform profile: the tenant's copy of it (its name is the platform's).
  if (isPlatformProfileId('method', id)) {
    try {
      return await saveTenantOverride(c, 'method', getTenantIdFromContext(c), id, body);
    } catch (error) {
      return failure(c, 'override', error);
    }
  }
  const parsed = inputFrom(c, body);
  if (parsed.error) return parsed.error;
  const input = parsed.input;
  if (id === 'default') {
    if (input.name !== 'Default')
      return invalid(c, 'name', 'The Default profile cannot be renamed');
    if (typeof body.version !== 'string' || !body.version)
      return invalid(c, 'version', 'version is required');
    try {
      const read = await readDefault(c, false);
      const current = read.effective.values;
      const differs = ([key, value]: [string, unknown]) =>
        JSON.stringify(current[key]) !== JSON.stringify(value);
      const layerKeys: readonly string[] = AUTHENTICATION_METHODS_DEFAULT_LAYER_KEYS;
      const changedLayer = Object.entries(input.values).filter(
        (entry) => layerKeys.includes(entry[0]) && differs(entry)
      );
      if (read.layer.tenantSetAside && changedLayer.length) {
        return defaultNotEditable(c, read.layer.tenantSetAside);
      }
      // The other settings: only the ones that change.
      const set: Record<string, unknown> = Object.fromEntries(
        Object.entries(input.values).filter(
          (entry) => !layerKeys.includes(entry[0]) && differs(entry)
        )
      );
      // Where the tenant may change them, the Default's settings are saved whole: the tenant's
      // copy, made from what holds now, with the platform version it was made from. A setting is
      // written where it changes or the tenant's document does not hold it yet.
      if (!read.layer.tenantSetAside) {
        let copied = false;
        for (const key of layerKeys) {
          const value = key in input.values ? input.values[key] : current[key];
          if (value === undefined) continue;
          if (!read.storedKeys.includes(key) || differs([key, value])) {
            set[key] = value;
            copied = true;
          }
        }
        if (copied) set[DEFAULT_BASE_VERSION_KEY.method] = read.platform.version;
      }
      const change = async (dryRun: boolean) =>
        applyTenantSettingsChange({
          c,
          adminAuth: auth,
          tenantId: getTenantIdFromContext(c),
          category: 'authentication-methods',
          dryRun,
          readBody: async () => ({ ifMatch: body.version as string, set, clear: [] }),
        });
      const trial = await change(true);
      if (!trial.ok) return trial;
      const trialResult = await trial.json<{ rejected?: Record<string, unknown> }>();
      if (trialResult.rejected && Object.keys(trialResult.rejected).length) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'Some settings cannot be changed',
            field: 'values',
            rejected: trialResult.rejected,
          },
          400
        );
      }
      const response = await change(false);
      if (!response.ok) return response;
      await writeAdminAuditLog(c, {
        action: 'authentication_method.profile.updated',
        resourceType: 'authentication_method_profile',
        resourceId: 'default',
        result: 'success',
        metadata: { name: 'Default' },
      });
      return c.json({ profile: await defaultProfile(c, false) });
    } catch (error) {
      return failure(c, 'update_default', error);
    }
  }
  const expected = body.version;
  if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 1) {
    return invalid(c, 'version', 'version must be a positive integer');
  }
  if (input.name.toLowerCase() === 'default') return invalid(c, 'name', 'Default is reserved');
  try {
    const tenantId = getTenantIdFromContext(c);
    if (humanVerificationSettingsRestricted(c.env)) {
      const held = await repo(c).find(tenantId, id);
      // Answered here: the update below then only ever saves over the version decided on.
      if (!held) return missing(c);
      if (held.version !== expected) return conflict(c, held.version);
      if (refusesHumanVerificationProfileChange(c.env, held.values, input.values))
        return humanVerificationRefused(c);
    }
    const record = (profile: { name: string; version: number }) => ({
      action: 'authentication_method.profile.updated',
      resourceType: 'authentication_method_profile',
      resourceId: id,
      metadata: { name: profile.name, version: profile.version },
    });
    const together = adminAuditCoCommitEnabled(c.env);
    const result = together
      ? await updateProfileWithAudit(
          c,
          'authentication_method_profile',
          tenantId,
          id,
          input,
          expected,
          record
        )
      : await repo(c).update(tenantId, id, input, expected);
    if (result.status === 'not_found') return missing(c);
    if (result.status === 'name_taken') return c.json({ error: 'profile_name_taken' }, 409);
    if (result.status === 'conflict') return conflict(c, result.currentVersion);
    if (!together) {
      await writeAdminAuditLog(c, { ...record(result.profile), result: 'success' });
    }
    return c.json({ profile: { ...result.profile, is_system: false, scope: 'tenant' } });
  } catch (error) {
    return failure(c, 'update', error);
  }
});

authenticationMethodProfilesRouter.delete('/:id', async (c) => {
  c.header('Cache-Control', 'no-store');
  // The Default: removes the tenant's own values of its settings (the platform's Default holds
  // again). Always allowed, whatever the platform's switches.
  if (c.req.param('id') === 'default') {
    const auth = c.get('adminAuth');
    if (!auth) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
    try {
      const read = await readDefault(c, false);
      const clear = [
        ...read.storedKeys,
        ...(storedBaseVersion(read.tenant, DEFAULT_BASE_VERSION_KEY.method)
          ? [DEFAULT_BASE_VERSION_KEY.method]
          : []),
      ];
      if (clear.length) {
        const response = await applyTenantSettingsChange({
          c,
          adminAuth: auth,
          tenantId: getTenantIdFromContext(c),
          category: 'authentication-methods',
          readBody: async () => ({ ifMatch: read.tenant.version, set: {}, clear }),
        });
        if (!response.ok) return response;
        await writeAdminAuditLog(c, {
          action: 'authentication_method.profile.default_reverted',
          resourceType: 'authentication_method_profile',
          resourceId: 'default',
          result: 'success',
          metadata: { name: 'Default', cleared: clear },
        });
      }
      return c.json({ profile: await defaultProfile(c, false) });
    } catch (error) {
      return failure(c, 'revert_default', error);
    }
  }
  try {
    const id = c.req.param('id');
    // A platform profile: removes the tenant's copy (the platform's values hold again).
    if (isPlatformProfileId('method', id)) {
      return await deleteTenantOverride(c, 'method', getTenantIdFromContext(c), id);
    }
    const profile = await repo(c).find(getTenantIdFromContext(c), id);
    if (!profile) return missing(c);
    // A Flow that names it (its draft, or the version it runs) would offer no method once it is
    // gone: it is taken off the Flow first.
    if (await profileInUse(c, getTenantIdFromContext(c), id)) {
      return c.json(
        {
          error: 'conflict',
          error_description: 'A service flow uses this profile; choose another profile there first',
        },
        409
      );
    }
    const record = {
      action: 'authentication_method.profile.deleted',
      resourceType: 'authentication_method_profile',
      resourceId: id,
      metadata: { name: profile.name },
    };
    if (adminAuditCoCommitEnabled(c.env)) {
      const tenantId = getTenantIdFromContext(c);
      if (!(await deleteProfileWithAudit(c, 'authentication_method_profile', tenantId, id, record)))
        return missing(c);
      return c.body(null, 204);
    }
    if (!(await repo(c).delete(getTenantIdFromContext(c), id))) return missing(c);
    await writeAdminAuditLog(c, { ...record, result: 'success' });
    return c.body(null, 204);
  } catch (error) {
    return failure(c, 'delete', error);
  }
});
