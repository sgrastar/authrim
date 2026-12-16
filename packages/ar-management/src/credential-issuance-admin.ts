/**
 * Admin API for the tenant's credential issuance settings (end-user identity credential, phase 1A):
 * - GET/PUT /api/admin/credential-issuance/end-user      : enabled, allowed roles, key storage floor
 * - GET/PUT /api/admin/credential-issuance/pre-authorized : the `/vci` pre-authorized switch
 *
 * A PUT is a compare-and-swap on the revision it was made against, behind an L2 admin step-up
 * bound to that revision and the digest of the new document. The store writes the audit row and,
 * for the end-user setting, the revocation outbox event in the same atomic unit.
 */
import type { Context } from 'hono';
import type { AdminAuthContext, Env } from '@authrim/ar-lib-core';
import {
  CredentialIssuanceSettingsInvalidError,
  CredentialIssuanceSettingsRevisionConflictError,
  DEFAULT_END_USER_ISSUANCE_DOCUMENT,
  END_USER_ISSUANCE_MAX_ROLES,
  KEY_STORAGE_LEVELS,
  credentialIssuanceDocumentDigest,
  ensureDatabaseAdapter,
  getLogger,
  getTenantIdFromContext,
  loadCredentialIssuanceSettingRow,
  loadTenantRoles,
  parseEndUserIssuanceDocument,
  parsePreAuthorizedIssuanceDocument,
  resolveTenantMetadataContext,
  saveCredentialIssuanceSetting,
  type CredentialIssuanceSettingKind,
  type DatabaseAdapter,
  type EndUserIssuanceDocument,
  type PreAuthorizedIssuanceDocument,
} from '@authrim/ar-lib-core';
import { requireAdminStepUp } from './admin-step-up-gate';

type HandlerContext = Context<{ Bindings: Env }>;

const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };

async function settingsAdapter(c: HandlerContext, tenantId: string): Promise<DatabaseAdapter> {
  const metadata = await resolveTenantMetadataContext(c.env, tenantId);
  return ensureDatabaseAdapter(metadata.coreDb, 'credential-issuance-admin');
}

function unreadable(c: HandlerContext) {
  return c.json(
    { error: 'service_unavailable', error_description: 'The setting is unreadable' },
    503,
    NO_STORE
  );
}

function conflict(c: HandlerContext) {
  return c.json({ error: 'conflict', error_description: 'The setting has changed' }, 409);
}

function invalid(c: HandlerContext, description: string) {
  return c.json({ error: 'invalid_request', error_description: description }, 400);
}

async function endUserView(adapter: DatabaseAdapter, tenantId: string) {
  const row = await loadCredentialIssuanceSettingRow(adapter, tenantId, 'end_user_haip');
  const document =
    row.revision === 0
      ? DEFAULT_END_USER_ISSUANCE_DOCUMENT
      : parseEndUserIssuanceDocument(row.document);
  const roles = await loadTenantRoles(adapter, tenantId, document.allowedRoleIds);
  return {
    revision: row.revision,
    enabled: document.enabled,
    allowed_roles: document.allowedRoleIds.map((id) => ({
      id,
      name: roles.get(id)?.name ?? null,
    })),
    minimum_key_storage: document.minimumKeyStorage,
    updated_at: row.updatedAt,
    updated_by: row.updatedBy,
  };
}

async function preAuthorizedView(adapter: DatabaseAdapter, tenantId: string) {
  const row = await loadCredentialIssuanceSettingRow(adapter, tenantId, 'pre_authorized');
  return {
    revision: row.revision,
    enabled: row.revision === 0 ? false : parsePreAuthorizedIssuanceDocument(row.document).enabled,
    updated_at: row.updatedAt,
    updated_by: row.updatedBy,
  };
}

export async function adminEndUserIssuanceGetHandler(c: HandlerContext) {
  const log = getLogger(c).module('CREDENTIAL_ISSUANCE');
  const tenantId = getTenantIdFromContext(c);
  try {
    return c.json(await endUserView(await settingsAdapter(c, tenantId), tenantId));
  } catch (error) {
    log.error('Failed to read the end-user issuance setting', { action: 'get' }, error as Error);
    return unreadable(c);
  }
}

export async function adminPreAuthorizedIssuanceGetHandler(c: HandlerContext) {
  const log = getLogger(c).module('CREDENTIAL_ISSUANCE');
  const tenantId = getTenantIdFromContext(c);
  try {
    return c.json(await preAuthorizedView(await settingsAdapter(c, tenantId), tenantId));
  } catch (error) {
    log.error('Failed to read the pre-authorized setting', { action: 'get' }, error as Error);
    return unreadable(c);
  }
}

/** The steps both PUTs share, up to the parsed body and the revision it was made against. */
async function readPutBody(
  c: HandlerContext
): Promise<
  { body: Record<string, unknown>; expectedRevision: number; actorId: string } | Response
> {
  const auth = (
    c as unknown as Context<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>
  ).get('adminAuth');
  if (!auth?.userId) return c.json({ error: 'unauthorized' }, 401);
  let body: Record<string, unknown>;
  try {
    body = await c.req.json<Record<string, unknown>>();
  } catch {
    return invalid(c, 'Invalid JSON');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return invalid(c, 'A JSON object is required');
  }
  const expectedRevision = body.expected_revision;
  if (
    typeof expectedRevision !== 'number' ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 0
  ) {
    return invalid(c, 'expected_revision is required');
  }
  return { body, expectedRevision, actorId: auth.userId };
}

/** Parses the submitted end-user fields (snake_case) into the stored document. */
function parseSubmittedEndUser(body: Record<string, unknown>): EndUserIssuanceDocument | string {
  const submitted = {
    enabled: body.enabled,
    allowedRoleIds: body.allowed_role_ids ?? [],
    minimumKeyStorage:
      body.minimum_key_storage ?? DEFAULT_END_USER_ISSUANCE_DOCUMENT.minimumKeyStorage,
  };
  if (typeof submitted.enabled !== 'boolean') return 'enabled must be a boolean';
  if (
    !Array.isArray(submitted.allowedRoleIds) ||
    submitted.allowedRoleIds.length > END_USER_ISSUANCE_MAX_ROLES
  ) {
    return `allowed_role_ids must be a list of at most ${END_USER_ISSUANCE_MAX_ROLES} role ids`;
  }
  if (
    typeof submitted.minimumKeyStorage !== 'string' ||
    !(KEY_STORAGE_LEVELS as readonly string[]).includes(submitted.minimumKeyStorage)
  ) {
    return `minimum_key_storage must be one of ${KEY_STORAGE_LEVELS.join(', ')}`;
  }
  try {
    return parseEndUserIssuanceDocument(submitted);
  } catch (error) {
    if (error instanceof CredentialIssuanceSettingsInvalidError) {
      return 'allowed_role_ids must be unique, non-empty ids';
    }
    throw error;
  }
}

async function saveAndRespond(
  c: HandlerContext,
  input: {
    tenantId: string;
    adapter: DatabaseAdapter;
    kind: CredentialIssuanceSettingKind;
    document: EndUserIssuanceDocument | PreAuthorizedIssuanceDocument;
    expectedRevision: number;
    actorId: string;
    view: () => Promise<unknown>;
  }
) {
  const log = getLogger(c).module('CREDENTIAL_ISSUANCE');
  try {
    await saveCredentialIssuanceSetting(input.adapter, {
      tenantId: input.tenantId,
      kind: input.kind,
      document: input.document,
      expectedRevision: input.expectedRevision,
      actorId: input.actorId,
      operationId: crypto.randomUUID(),
      now: Math.floor(Date.now() / 1000),
    });
  } catch (error) {
    if (error instanceof CredentialIssuanceSettingsRevisionConflictError) return conflict(c);
    log.error(
      'Failed to save the issuance setting',
      { action: 'put', kind: input.kind },
      error as Error
    );
    return c.json({ error: 'server_error', error_description: 'The setting was not saved' }, 500);
  }
  try {
    return c.json(await input.view());
  } catch {
    // Saved, but the view cannot be read back: say so rather than answer as if it failed.
    return c.json(
      { error: 'setting_saved_unreadable', error_description: 'Saved; the setting is unreadable' },
      500,
      NO_STORE
    );
  }
}

export async function adminEndUserIssuancePutHandler(c: HandlerContext) {
  const tenantId = getTenantIdFromContext(c);
  const read = await readPutBody(c);
  if (read instanceof Response) return read;
  const { body, expectedRevision, actorId } = read;
  const next = parseSubmittedEndUser(body);
  if (typeof next === 'string') return invalid(c, next);

  let adapter: DatabaseAdapter;
  let currentRevision: number;
  try {
    adapter = await settingsAdapter(c, tenantId);
    const current = await loadCredentialIssuanceSettingRow(adapter, tenantId, 'end_user_haip');
    if (current.revision !== 0) parseEndUserIssuanceDocument(current.document);
    currentRevision = current.revision;
    const roles = await loadTenantRoles(adapter, tenantId, next.allowedRoleIds);
    if (next.allowedRoleIds.some((id) => !roles.has(id))) {
      return invalid(c, 'allowed_role_ids contains an unknown role id');
    }
  } catch {
    return unreadable(c);
  }
  if (currentRevision !== expectedRevision) return conflict(c);

  // The receipt is spent here, after every check that can still refuse the request.
  const refused = await requireAdminStepUp(c as never, {
    operation: 'end_user_issuance.update',
    targetTenantId: tenantId,
    targetIds: [tenantId],
    resourceVersion: currentRevision,
    params: { document_sha256: await credentialIssuanceDocumentDigest(next) },
  });
  if (refused) return refused;
  return saveAndRespond(c, {
    tenantId,
    adapter,
    kind: 'end_user_haip',
    document: next,
    expectedRevision,
    actorId,
    view: () => endUserView(adapter, tenantId),
  });
}

export async function adminPreAuthorizedIssuancePutHandler(c: HandlerContext) {
  const tenantId = getTenantIdFromContext(c);
  const read = await readPutBody(c);
  if (read instanceof Response) return read;
  const { body, expectedRevision, actorId } = read;
  if (typeof body.enabled !== 'boolean') return invalid(c, 'enabled must be a boolean');
  const next: PreAuthorizedIssuanceDocument = { enabled: body.enabled };

  let adapter: DatabaseAdapter;
  let currentRevision: number;
  try {
    adapter = await settingsAdapter(c, tenantId);
    const current = await loadCredentialIssuanceSettingRow(adapter, tenantId, 'pre_authorized');
    if (current.revision !== 0) parsePreAuthorizedIssuanceDocument(current.document);
    currentRevision = current.revision;
  } catch {
    return unreadable(c);
  }
  if (currentRevision !== expectedRevision) return conflict(c);

  const refused = await requireAdminStepUp(c as never, {
    operation: 'pre_authorized_issuance.update',
    targetTenantId: tenantId,
    targetIds: [tenantId],
    resourceVersion: currentRevision,
    params: { document_sha256: await credentialIssuanceDocumentDigest(next) },
  });
  if (refused) return refused;
  return saveAndRespond(c, {
    tenantId,
    adapter,
    kind: 'pre_authorized',
    document: next,
    expectedRevision,
    actorId,
    view: () => preAuthorizedView(adapter, tenantId),
  });
}
