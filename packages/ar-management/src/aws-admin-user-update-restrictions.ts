/**
 * The admin user update's refusals on AWS that need the stored account (spec S6 PR 3 §0, §3): they
 * run after authentication, tenant resolution and the route's permission check, before the update
 * handler, and only where the deployment composes them (`ADMIN_USER_UPDATE_RESTRICTIONS`, set per
 * request by the AWS ingress at `m5_users`; unset on Cloudflare, where this does nothing).
 *
 * - A tenant with any active custom claim schema other than the built-in profile rows every tenant
 *   is created with (`is_system` rows for BUILTIN_PROFILE_CLAIM_KEYS, core migration 008): 400
 *   `aws_admin_user_custom_fields_unsupported`. Only the built-in rows let through: the handler
 *   copies the built-in profile values into their schema-managed copies
 *   (canonicalProfileValues, persistCustomClaimWrite), as on Cloudflare, and the grants at `users`
 *   cover exactly that copy; a custom field's schema would add values no grant covers.
 * - An e-mail change: 400 `aws_admin_user_email_change_unsupported`. The address is compared with
 *   the stored one as the handler reads it (the same store resolution and projection) and with the
 *   same normalisation as changeAdminUserEmail's "unchanged" test, so an `email` equal to the
 *   stored address passes and the handler's replacement call returns "unchanged" after its read of
 *   pending replacements (none can exist on AWS: no replacement is ever started there) without
 *   starting one. The update itself never writes the address. The comparison is a read before the
 *   handler's own: an address changed between the two would reach the replacement coordinator,
 *   but nothing on AWS changes an address (this refusal is the only admin path; SCIM, imports and
 *   self-service changes are not served by the AWS Admin API), so the window has no writer.
 *
 * Refusals are decided before any write. A read that fails refuses the request (fail closed),
 * except an account that is not found, which is left to the handler's own 404.
 */
import type { Context, Next } from 'hono';
import {
  CanonicalAccountRemovedError,
  CanonicalRuntimeUserProjectionRepository,
  CanonicalSensitiveValueResolver,
  BUILTIN_PROFILE_CLAIM_KEYS,
  SchemaLoader,
  ensureDatabaseAdapter,
  getTenantIdFromContext,
  normalizeLookupEmail,
  resolveCustomClaimRuntimeSourcesFromEnv,
  type Env,
} from '@authrim/ar-lib-core';
import { resolveAdminAccountWriteSources } from './admin-account-write-sources';

/** The one value of `ADMIN_USER_UPDATE_RESTRICTIONS` that turns these refusals on. */
export const AWS_ADMIN_USER_UPDATE_RESTRICTIONS_ENABLED = 'aws_m5_users';

function refused(c: Context<{ Bindings: Env }>, description: string) {
  return c.json({ error: 'invalid_request', error_description: description }, 400);
}

function failed(c: Context<{ Bindings: Env }>) {
  return c.json({ error: 'server_error', error_description: 'Failed to update user' }, 500);
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof CanonicalAccountRemovedError ||
    (error instanceof Error && error.message === 'account_data_route_not_found')
  );
}

/** The address as the handler would compare it, or null when it would refuse it as invalid. */
function comparableEmail(value: string): string | null {
  try {
    return normalizeLookupEmail(value.trim().toLowerCase());
  } catch {
    return null;
  }
}

const BUILTIN_KEYS: ReadonlySet<string> = new Set(BUILTIN_PROFILE_CLAIM_KEYS);

/** A seeded built-in profile row (its flag as either database returns it). */
function isBuiltinProfileSchema(schema: { field_key: string; is_system?: unknown }): boolean {
  const system = schema.is_system;
  return BUILTIN_KEYS.has(schema.field_key) && (system === 1 || system === true || system === '1');
}

/** `PUT /api/admin/users/:id` middleware (see the module comment). */
export async function awsAdminUserUpdateRestrictions(
  c: Context<{ Bindings: Env }>,
  next: Next
): Promise<Response | void> {
  const mode = c.env.ADMIN_USER_UPDATE_RESTRICTIONS;
  if (mode === undefined) return next();
  // A value this code does not know refuses every update (fail closed).
  if (mode !== AWS_ADMIN_USER_UPDATE_RESTRICTIONS_ENABLED) return failed(c);
  const tenantId = getTenantIdFromContext(c);
  const userId = c.req.param('id');
  if (!userId) return next();

  let customSchemas: number;
  try {
    const { schemaDb } = await resolveCustomClaimRuntimeSourcesFromEnv(c.env, tenantId);
    customSchemas = (await new SchemaLoader(schemaDb, null).loadActiveSchemas(tenantId)).filter(
      (schema) => !isBuiltinProfileSchema(schema as { field_key: string; is_system?: unknown })
    ).length;
  } catch {
    return failed(c);
  }
  if (customSchemas > 0) return refused(c, 'aws_admin_user_custom_fields_unsupported');

  let body: unknown;
  try {
    body = await c.req.json<unknown>();
  } catch {
    // Not JSON: the handler refuses it before any write.
    return next();
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return next();
  const email = (body as Record<string, unknown>).email;
  // Absent: nothing to compare. Not a string: the handler refuses it before any write.
  if (typeof email !== 'string') return next();
  const submitted = comparableEmail(email);
  // An address the handler refuses as invalid never reaches its replacement call.
  if (submitted === null) return next();

  let stored: string | null;
  try {
    const sources = await resolveAdminAccountWriteSources(c.env, tenantId, userId);
    const core = ensureDatabaseAdapter(sources.nonPiiDb, 'aws-admin-update-restrictions-core');
    const pii = ensureDatabaseAdapter(sources.piiDb, 'aws-admin-update-restrictions-pii');
    const projection = await new CanonicalRuntimeUserProjectionRepository(
      core,
      tenantId,
      new CanonicalSensitiveValueResolver(pii)
    ).findByLegacyUserId(userId, { includeInactive: true });
    if (!projection) return next();
    stored = projection.email ?? null;
  } catch (error) {
    if (isNotFound(error)) return next();
    return failed(c);
  }
  const storedComparable = stored?.trim() ? comparableEmail(stored) : null;
  if (storedComparable === null || storedComparable !== submitted)
    return refused(c, 'aws_admin_user_email_change_unsupported');
  return next();
}
