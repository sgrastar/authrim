/**
 * One change of a tenant's named profile, or of its copy of a platform profile, committed with its
 * audit record in one Admin database batch: both, or neither. For the deployments that ask for it
 * (`adminAuditCoCommitEnabled`); elsewhere the handlers change the row and then write the record,
 * as before, and none of this runs.
 *
 * Each function answers what the repository's own method answers. The change statement must write
 * exactly one row, so a reached limit, a row that is gone or a version that has moved on rolls the
 * batch back, record included, and the reason is then read back. A batch that failed for anything
 * else (the record could not be written) is thrown as it was, with nothing changed.
 *
 * This relies on the adapter rolling the whole batch back when a row count does not hold, as the
 * PostgreSQL adapter does. The D1 adapter reports the mismatch only after its batch has committed,
 * which would leave a record of a change that did not happen: another reason it stays behind the
 * switch.
 */
import type { Context } from 'hono';
import {
  NamedProfileRepository,
  batchWasRolledBack,
  generateId,
  getCurrentTimestamp,
  readSettingsWriteFence,
  requireDedicatedAdminDatabaseAdapter,
  type AdminAuthContext,
  type AuthenticationMethodProfile,
  type AuthenticationMethodProfileCreateResult,
  type AuthenticationMethodProfileInput,
  type AuthenticationMethodProfileUpdateResult,
  type Env,
  type OverrideSaveResult,
  type PreparedStatement,
  type ProfileOverride,
} from '@authrim/ar-lib-core';
import { prepareAdminOperationAudit } from '../../admin-operation-audit';

type AdminContext = Context<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>;
type ProfileDocKind = 'authentication_method_profile' | 'session_profile';

/** The audit record of a change, as the handlers write it where nothing is committed together. */
export interface ProfileChangeAudit {
  action: string;
  resourceType: string;
  resourceId: string;
  metadata: Record<string, unknown>;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

/** The adapter's answer when a batch statement's `expectedRowsAffected` did not hold (rolled back). */
const BATCH_ROWS_AFFECTED_MISMATCH = 'database_batch_rows_affected_mismatch';

/**
 * Whether the batch was rolled back for what a statement found (a row count, a unique index). Any
 * other failure says nothing about the profile, a lost commit answer least of all.
 */
function rolledBackByState(error: unknown): boolean {
  if ((error as { code?: unknown } | null)?.code === '23505') return true;
  return (
    error instanceof Error &&
    (error.message === BATCH_ROWS_AFFECTED_MISMATCH ||
      /UNIQUE constraint|duplicate key value violates unique constraint/iu.test(error.message))
  );
}

const profiles = (c: AdminContext, kind: ProfileDocKind) =>
  new NamedProfileRepository(requireDedicatedAdminDatabaseAdapter(c.env, 'admin-management'), kind);

/**
 * Commits the change with its record. Answers null once both are there; `refusal` reads why the
 * change could not apply, and its null means it could have, so the failure itself is thrown.
 */
async function commitWithAudit<T>(
  c: AdminContext,
  change: PreparedStatement,
  record: ProfileChangeAudit,
  refusal: () => Promise<T | null>,
  /** Committed before the change, in the same batch. */
  first: readonly PreparedStatement[] = [],
  /** Whether `first` can no longer commit (its fence has moved): the caller starts again. */
  outdated?: () => Promise<boolean>
): Promise<T | null> {
  for (let attempt = 1; ; attempt += 1) {
    const audit = await prepareAdminOperationAudit(c as unknown as Context<{ Bindings: Env }>, {
      ...record,
      result: 'success',
    });
    try {
      await requireDedicatedAdminDatabaseAdapter(c.env, 'admin-management').batch(
        [...first, { ...change, expectedRowsAffected: 1 }, ...audit.statements],
        { retry: false }
      );
    } catch (error) {
      if (!rolledBackByState(error)) throw error;
      const reason = await refusal();
      if (reason !== null) return reason;
      // Rolled back, yet nothing refuses it now: what refused it (a full limit, a taken name, a
      // moved version) may have gone between the batch and this read. Tried once more from a new
      // record; a second such failure is not the profile's, and is thrown.
      if (attempt >= COMMIT_ATTEMPTS || (await outdated?.())) throw error;
      continue;
    }
    await audit.confirm();
    return null;
  }
}

/** How often a change is tried when what rolled it back is no longer there to be read. */
const COMMIT_ATTEMPTS = 2;

/** How often a create is tried when others for the same tenant keep committing first. */
const CREATE_ATTEMPTS = 3;

/**
 * The limit counts rows a create does not write, so two creates at once could each count without
 * the other's. Creates of one tenant and kind therefore commit with a fence read before the count:
 * one that lost it is tried again from the start, and answers `busy` when it keeps losing.
 */
export async function createProfileWithAudit(
  c: AdminContext,
  kind: ProfileDocKind,
  tenantId: string,
  input: AuthenticationMethodProfileInput,
  createdBy: string | null,
  record: (profile: AuthenticationMethodProfile) => ProfileChangeAudit
): Promise<AuthenticationMethodProfileCreateResult | { status: 'busy' }> {
  const repo = profiles(c, kind);
  const database = requireDedicatedAdminDatabaseAdapter(c.env, 'admin-management');
  for (let attempt = 1; attempt <= CREATE_ATTEMPTS; attempt += 1) {
    const fence = await readSettingsWriteFence(database, {
      scopeId: tenantId,
      name: `profile_create:${kind}`,
    });
    const now = getCurrentTimestamp();
    const profile: AuthenticationMethodProfile = {
      id: generateId(),
      name: input.name,
      values: input.values,
      version: 1,
      created_by: createdBy,
      created_at: now,
      updated_at: now,
    };
    try {
      const refused = await commitWithAudit(
        c,
        repo.createStatement(tenantId, profile.id, input, createdBy, now),
        record(profile),
        () => repo.createRefusal(tenantId, input.name),
        fence.statements,
        fence.moved
      );
      return refused === null ? { status: 'created', profile } : { status: refused };
    } catch (error) {
      // Neither the limit nor the name: tried again only when another create came first.
      if (!batchWasRolledBack(error) || !(await fence.moved())) throw error;
    }
  }
  return { status: 'busy' };
}

export async function updateProfileWithAudit(
  c: AdminContext,
  kind: ProfileDocKind,
  tenantId: string,
  id: string,
  input: AuthenticationMethodProfileInput,
  expectedVersion: number,
  record: (profile: AuthenticationMethodProfile) => ProfileChangeAudit
): Promise<AuthenticationMethodProfileUpdateResult> {
  const repo = profiles(c, kind);
  const now = getCurrentTimestamp();
  type Refusal = Exclude<AuthenticationMethodProfileUpdateResult, { status: 'updated' }>;
  const judge = (current: AuthenticationMethodProfile | null): Refusal | null => {
    if (!current) return { status: 'not_found' };
    return current.version === expectedVersion
      ? null
      : { status: 'conflict', currentVersion: current.version };
  };
  const existing = await repo.find(tenantId, id);
  const stale = judge(existing);
  if (stale || !existing) return stale ?? { status: 'not_found' };
  const profile: AuthenticationMethodProfile = {
    ...existing,
    name: input.name,
    values: input.values,
    version: expectedVersion + 1,
    updated_at: now,
  };
  const refused = await commitWithAudit<Refusal>(
    c,
    repo.updateStatement(tenantId, id, input, expectedVersion, now),
    record(profile),
    async () => {
      const moved = judge(await repo.find(tenantId, id));
      if (moved) return moved;
      const holder = await repo.findIdByName(tenantId, input.name);
      return holder !== null && holder !== id ? { status: 'name_taken' } : null;
    }
  );
  return refused ?? { status: 'updated', profile };
}

/** False when the profile was gone by then. */
export async function deleteProfileWithAudit(
  c: AdminContext,
  kind: ProfileDocKind,
  tenantId: string,
  id: string,
  record: ProfileChangeAudit
): Promise<boolean> {
  const repo = profiles(c, kind);
  const refused = await commitWithAudit(c, repo.deleteStatement(tenantId, id), record, async () =>
    (await repo.find(tenantId, id)) ? null : 'not_found'
  );
  return refused === null;
}

export async function saveOverrideWithAudit(
  c: AdminContext,
  kind: ProfileDocKind,
  tenantId: string,
  base: { id: string; name: string; version: number },
  values: Record<string, unknown>,
  expectedVersion: number | null,
  actor: string | null,
  record: (override: ProfileOverride) => ProfileChangeAudit,
  /**
   * The copy the caller decided over (its id, or null for none): any other copy, one removed and
   * made again at the same version included, answers a conflict.
   */
  decidedOver?: { id: string | null }
): Promise<OverrideSaveResult> {
  const repo = profiles(c, kind);
  const now = getCurrentTimestamp();
  type Refusal = Exclude<OverrideSaveResult, { status: 'saved' }>;
  const judge = (current: ProfileOverride | null): Refusal | null =>
    (current?.version ?? null) === expectedVersion &&
    (decidedOver === undefined || (current?.id ?? null) === decidedOver.id)
      ? null
      : { status: 'conflict', currentVersion: current?.version ?? null };
  const existing = await repo.findOverride(tenantId, base.id);
  const stale = judge(existing);
  if (stale) return stale;
  const override: ProfileOverride = existing
    ? { ...existing, values, version: existing.version + 1, updated_at: now }
    : {
        id: generateId(),
        baseProfileId: base.id,
        baseVersion: base.version,
        values,
        version: 1,
        created_by: actor,
        created_at: now,
        updated_at: now,
      };
  const refused = await commitWithAudit(
    c,
    existing
      ? repo.updateOverrideStatement(tenantId, base, values, existing.version, now, existing.id)
      : repo.createOverrideStatement(tenantId, override.id, base, values, actor, now),
    record(override),
    async () => judge(await repo.findOverride(tenantId, base.id))
  );
  return refused ?? { status: 'saved', override };
}

/** False when the tenant's copy was gone by then. */
export async function deleteOverrideWithAudit(
  c: AdminContext,
  kind: ProfileDocKind,
  tenantId: string,
  baseId: string,
  record: ProfileChangeAudit
): Promise<boolean> {
  const repo = profiles(c, kind);
  const refused = await commitWithAudit(
    c,
    repo.deleteOverrideStatement(tenantId, baseId),
    record,
    async () => ((await repo.findOverride(tenantId, baseId)) ? null : 'not_found')
  );
  return refused === null;
}
