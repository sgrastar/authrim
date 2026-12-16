import type { KVNamespace } from '@cloudflare/workers-types';
import {
  ensureDatabaseAdapter,
  type DatabaseAdapter,
  type DatabaseSource,
  type PreparedStatement,
} from '../db';
import { bumpGroupInputRevisionStatement } from '../db/group-input-mutations';
import {
  batchForLiveSubjects,
  LIVE_SUBJECT_EXISTS_SQL,
  liveSubjectGuard,
  SubjectRemovedError,
} from './account-lifecycle/live-subject-guard';
import { invalidateSubjectRBACCache } from '../utils/rbac-cache';
import { ROLE_TIER_BELOW_WILDCARD, roleTierCoversWildcards } from '../utils/permission-grammar';
import type { TenantRBACDatabases } from './tenant-rbac';
import {
  markDynamicMembershipsStale,
  parseDynamicMembershipSourceRef,
} from './dynamic-groups/publication';
import { changedServiceGroups } from './dynamic-groups/plan-diff';
import type { GroupPlan } from './dynamic-groups/model';
import type { SubjectGroupsResolver } from '../rebac/types';

const MAX_GROUP_DEPTH = 16;

/** D1 supports at most 100 binds, including tenant and validity predicates. */
export function* rbacIdBatches(ids: Iterable<string>): Generator<string[]> {
  const unique = [...new Set(ids)];
  for (let offset = 0; offset < unique.length; offset += 90)
    yield unique.slice(offset, offset + 90);
}

interface GroupNode {
  id: string;
  parent_group_id: string | null;
  lifecycle_state: string;
}

async function loadGroups(metadata: DatabaseSource, tenantId: string, ids: Iterable<string>) {
  const db = ensureDatabaseAdapter(metadata);
  const found = new Map<string, GroupNode>();
  for (const batch of rbacIdBatches(ids)) {
    const rows = await db.query<GroupNode>(
      `SELECT id, parent_group_id, lifecycle_state FROM "groups"
        WHERE tenant_id = ? AND id IN (${batch.map(() => '?').join(', ')})`,
      [tenantId, ...batch]
    );
    for (const row of rows) found.set(row.id, row);
  }
  return found;
}

/** Paths start at a direct membership. An inactive or missing node ends that path. */
export async function resolveGroupAncestors(
  metadata: DatabaseSource,
  tenantId: string,
  ids: Iterable<string>
) {
  const roots = [...new Set(ids)];
  const nodes = new Map<string, GroupNode>();
  const queried = new Set<string>();
  let frontier = roots;
  for (let depth = 0; depth <= MAX_GROUP_DEPTH && frontier.length; depth++) {
    const found = await loadGroups(metadata, tenantId, frontier);
    for (const id of frontier) queried.add(id);
    const parents = new Set<string>();
    for (const node of found.values()) {
      if (node.lifecycle_state !== 'active') continue;
      nodes.set(node.id, node);
      if (node.parent_group_id && !queried.has(node.parent_group_id))
        parents.add(node.parent_group_id);
    }
    frontier = [...parents];
  }
  const paths = new Map<string, Set<string>>();
  const effective = new Set<string>();
  for (const root of roots) {
    const path = new Set<string>();
    let node = nodes.get(root);
    while (node && !path.has(node.id) && path.size <= MAX_GROUP_DEPTH) {
      path.add(node.id);
      effective.add(node.id);
      node = node.parent_group_id ? nodes.get(node.parent_group_id) : undefined;
    }
    if (path.size) paths.set(root, path);
  }
  return { directGroupIds: new Set(paths.keys()), effectiveGroupIds: effective, paths };
}

const CHANGED_GROUPS_TTL_MS = 60_000;
const CHANGED_GROUPS_MAX_ENTRIES = 200;
/**
 * The groups whose rule differs between two catalog revisions, per isolate (revisions are kept,
 * so an entry never goes wrong; the TTL and the bound only limit memory).
 */
const changedGroupsCache = new Map<string, { changed: Set<string>; at: number }>();

/**
 * The service groups whose membership rule differs between the published catalog revision
 * (`service_group_revisions`) and the current catalog: changed or removed ones
 * (changedServiceGroups) and those added since. Null when either plan cannot be read (the
 * revision row is missing, or a plan is not readable JSON).
 */
async function groupsChangedSince(
  metadata: DatabaseSource,
  tenantId: string,
  published: number,
  current: { revision: number; plan_json: string; revisions_json?: string | null }
): Promise<Set<string> | null> {
  const key = `${tenantId}\u0000${published}\u0000${current.revision}`;
  const cached = changedGroupsCache.get(key);
  if (cached && Date.now() - cached.at < CHANGED_GROUPS_TTL_MS) return cached.changed;
  const revisionsRaw =
    current.revisions_json !== undefined
      ? current.revisions_json
      : (
          await ensureDatabaseAdapter(metadata).queryOne<{ revisions_json: string | null }>(
            'SELECT revisions_json FROM dynamic_group_rules WHERE tenant_id = ?',
            [tenantId]
          )
        )?.revisions_json;
  if (typeof revisionsRaw !== 'string') return null;
  let before: GroupPlan | null = null;
  let after: GroupPlan;
  try {
    const parsedHistory = JSON.parse(revisionsRaw) as unknown;
    if (!Array.isArray(parsedHistory)) return null;
    const matched = parsedHistory.find(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        Number((entry as { revision?: unknown }).revision) === published &&
        typeof (entry as { plan_json?: unknown }).plan_json === 'string'
    ) as { plan_json: string } | undefined;
    if (!matched) return null;
    before = JSON.parse(matched.plan_json) as GroupPlan;
    after = JSON.parse(current.plan_json) as GroupPlan;
  } catch {
    return null;
  }
  if (!before || !Array.isArray(before?.groups) || !Array.isArray(after?.groups)) return null;
  const changed = changedServiceGroups(before, after);
  const existed = new Set(before.groups.map((group) => group.id));
  for (const group of after.groups) if (!existed.has(group.id)) changed.add(group.id);
  changedGroupsCache.delete(key);
  if (changedGroupsCache.size >= CHANGED_GROUPS_MAX_ENTRIES) {
    const oldest = changedGroupsCache.keys().next().value;
    if (oldest !== undefined) changedGroupsCache.delete(oldest);
  }
  changedGroupsCache.set(key, { changed, at: Date.now() });
  return changed;
}

/** Tests: forget the cached revision differences. */
export function clearChangedServiceGroupsCache(): void {
  changedGroupsCache.clear();
}

/** The tenant's enabled (active) canonical service groups. */
async function enabledDynamicGroupIds(
  metadata: DatabaseSource,
  tenantId: string
): Promise<string[]> {
  // The canonical groups the service-group catalog owns (canonical.ts: `dynamic:<id>`), not an
  // administrator's group that only has the dynamic kind.
  const rows = await ensureDatabaseAdapter(metadata).query<{ id: string }>(
    `SELECT id FROM "groups" WHERE tenant_id = ? AND kind = 'dynamic'
      AND group_key = 'dynamic:' || id AND lifecycle_state = 'active'`,
    [tenantId]
  );
  return rows.map((row) => row.id);
}

/** Marks the result of resolveSubjectGroups for the subject's publication record. */
const PUBLICATION_RECORD = 'publication_record';

/**
 * The subject's groups: its active memberships at `nowSeconds` and their active ancestors, and
 * the groups whose membership is not known (`unknownGroupIds`, with their ancestors: neither
 * "member" nor "not a member"; `uncertain` when there is any).
 *
 * Dynamic (service-group) memberships are judged against the subject's publication record
 * (`dynamic_membership_publications`, read in the same statement as the rows, whether or not it
 * has any row):
 * - a record of the current catalog revision: its rows are memberships;
 * - a record of an older revision: the groups whose rule changed since (changed, removed or added;
 *   changedServiceGroups) are unknown and their rows dropped; the rows of the other groups remain
 *   memberships (a rename, or a change to other groups, keeps them);
 * - no record while the tenant has enabled service groups (the subject was never evaluated), a
 *   row of another generation than the record, or a check that cannot be read (such as the
 *   published revision's plan): every enabled service group is unknown and the dynamic rows
 *   dropped.
 * Other memberships (manual, SCIM, rules, invitations) are always known.
 */
export async function resolveSubjectGroups(
  dbs: TenantRBACDatabases,
  tenantId: string,
  subjectId: string,
  nowSeconds: number
) {
  const account = ensureDatabaseAdapter(dbs.account);
  // Dynamic rows are read past their stale_after too: one gone stale (not republished since) makes
  // its group unknown rather than disappear. Other sources keep stale_after as a validity bound.
  const rows = await account.query<{
    group_id: string | null;
    assignment_source?: string;
    source_ref?: string | null;
    stale_after?: number | string | null;
    unknown_groups_json?: string | null;
  }>(
    `SELECT m.group_id, m.assignment_source, m.source_ref, m.stale_after,
        NULL AS unknown_groups_json
       FROM group_memberships m
      WHERE m.tenant_id = ? AND m.subject_id = ?
       AND m.lifecycle_state = 'active' AND (m.starts_at IS NULL OR m.starts_at <= ?)
       AND (m.expires_at IS NULL OR m.expires_at > ?)
       AND (m.stale_after IS NULL OR m.stale_after > ? OR m.assignment_source = 'dynamic')
     UNION ALL
     SELECT NULL, '${PUBLICATION_RECORD}', p.publication_generation, NULL, p.unknown_groups_json
       FROM dynamic_group_evaluations p
      WHERE p.tenant_id = ? AND p.eval_kind = 'user_evaluation' AND p.eval_key = ?
        AND p.publication_generation IS NOT NULL`,
    [tenantId, subjectId, nowSeconds, nowSeconds, nowSeconds, tenantId, subjectId]
  );
  const record = rows.find((row) => row.assignment_source === PUBLICATION_RECORD);
  const memberships = rows.filter(
    (row): row is typeof row & { group_id: string } =>
      row.assignment_source !== PUBLICATION_RECORD && typeof row.group_id === 'string'
  );
  const dynamic = memberships.filter((row) => row.assignment_source === 'dynamic');
  let unknown = new Set<string>();
  // Every enabled service group (and every dynamic row's group). When not even those can be
  // read, the read fails: the caller treats the memberships as unreadable.
  const allDynamicUnknown = async () => {
    unknown = new Set([
      ...(await enabledDynamicGroupIds(dbs.metadata, tenantId)),
      ...dynamic.map((row) => row.group_id),
    ]);
  };
  const recorded = record?.source_ref ? String(record.source_ref) : null;
  const parsed = recorded ? parseDynamicMembershipSourceRef(recorded) : null;
  // The groups the publication recorded as undecided for the subject (unknown evaluation, or left
  // out on purpose); null when the record cannot be read.
  let undecided: string[] | null = [];
  try {
    // A record written before unknown_groups_json existed (NULL) says nothing of what it left
    // undecided: every service group is unknown until it is republished.
    const raw: unknown =
      record && record.unknown_groups_json === null
        ? null
        : record?.unknown_groups_json
          ? JSON.parse(record.unknown_groups_json)
          : [];
    undecided = Array.isArray(raw) && raw.every((id) => typeof id === 'string') ? raw : null;
  } catch {
    undecided = null;
  }
  if (!recorded || undecided === null) {
    await allDynamicUnknown();
  } else if (!parsed || dynamic.some((row) => row.source_ref !== recorded)) {
    await allDynamicUnknown();
  } else {
    try {
      const metadata = ensureDatabaseAdapter(dbs.metadata);
      const catalog = await metadata.queryOne<{
        revision: number | string;
        plan_json: string;
        revisions_json?: string | null;
      }>(
        'SELECT revision, plan_json, revisions_json FROM dynamic_group_rules WHERE tenant_id = ?',
        [tenantId]
      );
      if (!catalog) {
        await allDynamicUnknown();
      } else if (Number(catalog.revision) !== parsed.ruleVersion) {
        const changed = await groupsChangedSince(dbs.metadata, tenantId, parsed.ruleVersion, {
          revision: Number(catalog.revision),
          plan_json: catalog.plan_json,
          revisions_json: catalog.revisions_json,
        });
        // A copy: the cached difference is shared by every subject of these revisions.
        if (changed) unknown = new Set(changed);
        else await allDynamicUnknown();
      }
    } catch {
      await allDynamicUnknown();
    }
  }
  for (const id of undecided ?? []) unknown.add(id);
  // A dynamic row past its stale_after: not republished since, so its group is unknown.
  for (const row of dynamic)
    if (
      row.stale_after !== null &&
      row.stale_after !== undefined &&
      Number(row.stale_after) <= nowSeconds
    )
      unknown.add(row.group_id);
  const groupIds = memberships
    .filter((row) => row.assignment_source !== 'dynamic' || !unknown.has(row.group_id))
    .map((row) => row.group_id);
  const resolved = await resolveGroupAncestors(dbs.metadata, tenantId, groupIds);
  // An unknown group's ancestors are unknown too, except those known through another membership
  // (in effectiveGroupIds): the unknown set holds only what is neither known member nor known not.
  const unknownGroupIds = new Set(unknown);
  if (unknown.size) {
    for (const id of (await resolveGroupAncestors(dbs.metadata, tenantId, unknown))
      .effectiveGroupIds)
      unknownGroupIds.add(id);
  }
  for (const id of resolved.effectiveGroupIds) unknownGroupIds.delete(id);
  return {
    ...resolved,
    unknownGroupIds,
    uncertain: unknownGroupIds.size > 0,
  };
}

/**
 * The ReBAC resolver of a subject's groups (group usersets, rebac/userset.ts): resolveSubjectGroups
 * on the subject's account, under the id its rows are stored with. It throws when the account or
 * its memberships cannot be read (a userset is then undecided and grants nothing).
 */
export function subjectGroupsResolver(
  metadata: DatabaseSource,
  subjectAccount: (
    tenantId: string,
    subjectId: string
  ) => Promise<{ db: DatabaseSource; subjectId: string }>
): SubjectGroupsResolver {
  return async (tenantId, subjectId) => {
    const account = await subjectAccount(tenantId, subjectId);
    const { effectiveGroupIds, unknownGroupIds } = await resolveSubjectGroups(
      { metadata, account: account.db },
      tenantId,
      account.subjectId,
      Math.floor(Date.now() / 1000)
    );
    return { effectiveGroupIds, unknownGroupIds };
  };
}

export type MembershipSource = 'manual' | 'scim' | 'rule' | 'dynamic' | 'invitation';
export interface MembershipKey {
  groupId: string;
  source: MembershipSource;
  sourceRef?: string;
}
interface MembershipTimes {
  startsAt?: number | null;
  expiresAt?: number | null;
  staleAfter?: number | null;
}

/** The shared membership writer's refusal: the group hands out a role below its wildcard tier. */
export class RoleTierBelowWildcardError extends Error {
  readonly code = ROLE_TIER_BELOW_WILDCARD;
  constructor() {
    super(ROLE_TIER_BELOW_WILDCARD);
    this.name = 'RoleTierBelowWildcardError';
  }
}

/**
 * Whether the group, or a group above it, has an unexpired grant of a role whose stored grant
 * tier is below what its wildcards need (roleTierCoversWildcards): a membership would hand that
 * role out, so no path adds one. The same rule as the admin delegation check (unexpired grants
 * only); an expired grant gives nothing, and the read-time check in tenant-rbac ignores such a
 * role however it is reached. Removing a membership is never refused.
 */
export async function groupCarriesUnderTierWildcardRole(
  metadata: DatabaseSource,
  tenantId: string,
  groupId: string,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  const roles = await ensureDatabaseAdapter(metadata).query<{
    grant_tier: number | string | null;
    permissions_json: string | null;
  }>(
    `WITH RECURSIVE ancestors(id, parent_group_id, depth) AS (
       SELECT id, parent_group_id, 0 FROM "groups" WHERE tenant_id = ? AND id = ?
       UNION SELECT g.id, g.parent_group_id, a.depth + 1 FROM "groups" g
         JOIN ancestors a ON g.id = a.parent_group_id
        WHERE g.tenant_id = ? AND a.depth < ${MAX_GROUP_DEPTH}
     ) SELECT DISTINCT r.grant_tier AS grant_tier, r.permissions_json AS permissions_json
         FROM ancestors a
         JOIN group_role_assignments ga ON ga.group_id = a.id AND ga.tenant_id = ?
         JOIN roles r ON r.id = ga.role_id AND r.tenant_id = ga.tenant_id
        WHERE ga.expires_at IS NULL OR ga.expires_at > ?`,
    [tenantId, groupId, tenantId, tenantId, nowSeconds]
  );
  return roles.some((role) => !roleTierCoversWildcards(role));
}

/** Throws RoleTierBelowWildcardError when a membership of the group would hand one out. */
export async function assertGroupMembershipMayBeAdded(
  metadata: DatabaseSource,
  tenantId: string,
  groupId: string
): Promise<void> {
  if (await groupCarriesUnderTierWildcardRole(metadata, tenantId, groupId)) {
    throw new RoleTierBelowWildcardError();
  }
}

async function requireGroups(metadata: DatabaseSource, tenantId: string, groupIds: string[]) {
  if ((await loadGroups(metadata, tenantId, groupIds)).size !== new Set(groupIds).size)
    throw new Error('group_not_found');
}

function membershipStatement(
  tenantId: string,
  subjectId: string,
  input: MembershipKey & MembershipTimes,
  now: number = Math.floor(Date.now() / 1000)
): PreparedStatement {
  // K3: written only for a live subject; the batch it is in puts the subject's S0 first.
  return {
    sql: `INSERT INTO group_memberships (id, tenant_id, group_id, subject_id, assignment_source,
          source_ref, starts_at, expires_at, stale_after, created_at, updated_at)
          SELECT ?, ?, ?, ?, ?, ?, CAST(? AS BIGINT), CAST(? AS BIGINT), CAST(? AS BIGINT),
          CAST(? AS BIGINT), CAST(? AS BIGINT) WHERE ${LIVE_SUBJECT_EXISTS_SQL}
          ON CONFLICT (tenant_id, group_id, subject_id, assignment_source, source_ref) DO UPDATE SET
          lifecycle_state = 'active', starts_at = excluded.starts_at, expires_at = excluded.expires_at,
          stale_after = excluded.stale_after, updated_at = excluded.updated_at`,
    params: [
      crypto.randomUUID(),
      tenantId,
      input.groupId,
      subjectId,
      input.source,
      input.sourceRef ?? '',
      input.startsAt ?? null,
      input.expiresAt ?? null,
      input.staleAfter ?? null,
      now,
      now,
      tenantId,
      subjectId,
    ],
  };
}

const isDynamicGroupInputSource = (source: MembershipSource): boolean =>
  source === 'manual' || source === 'scim';

/**
 * K3 for a revocation. A removed subject (absent, deleting or deleted) is a no-op by design, not
 * an error: the revocation only marks existing rows of that subject revoked (it creates no row
 * and moves none to another subject), and the deletion removes those rows anyway. The only
 * row-creating statement is the input-revision bump, which is gated on a live subject and runs
 * after the subject's S0 in the same batch, so it writes nothing for a removed subject.
 */
async function executeRevocationWithInputRevisionBump(
  account: DatabaseAdapter,
  tenantId: string,
  subjectId: string,
  statement: PreparedStatement,
  bump: PreparedStatement | null
) {
  if (!bump) {
    // Reduction only (no row is created): no lock needed.
    await account.execute(statement.sql, statement.params ?? []);
    return;
  }
  await batchForLiveSubjects(account, tenantId, [subjectId], [statement, bump]);
}

export async function upsertGroupMembership(
  dbs: TenantRBACDatabases,
  tenantId: string,
  subjectId: string,
  input: MembershipKey & MembershipTimes,
  cache?: KVNamespace
) {
  await requireGroups(dbs.metadata, tenantId, [input.groupId]);
  // Every path that adds a membership (admin, SCIM, invitations, JIT rules) writes through here.
  await assertGroupMembershipMayBeAdded(dbs.metadata, tenantId, input.groupId);
  const statement = membershipStatement(tenantId, subjectId, input);
  const account = ensureDatabaseAdapter(dbs.account);
  const bump = isDynamicGroupInputSource(input.source)
    ? bumpGroupInputRevisionStatement(tenantId, subjectId)
    : null;
  // K3: S0 first, then the gated membership (and revision); a removed subject gets
  // `SubjectRemovedError` and nothing is written.
  await batchForLiveSubjects(
    account,
    tenantId,
    [subjectId],
    bump ? [statement, bump] : [statement],
    {
      requireLive: true,
    }
  );
  if (cache) await invalidateSubjectRBACCache(cache, tenantId, subjectId);
}

/**
 * Writes the membership and says, from the write itself, what it did: the row's id, its
 * updated_at, and whether this request changed it (`changed`: made it, or made it active again,
 * stamping `updatedAt`), so the caller can take back exactly this write
 * (`... WHERE id = ? AND updated_at = ?`). Two conditional statements, each RETURNING the row:
 * an INSERT that does nothing on the unique key, then an UPDATE of a row that is not active. A
 * row already active is left as it is (`changed: false`, read without writing). The RBAC cache
 * is left to the caller.
 */
export async function writeGroupMembership(
  dbs: TenantRBACDatabases,
  tenantId: string,
  subjectId: string,
  input: MembershipKey & MembershipTimes
): Promise<{ id: string; updatedAt: number; changed: boolean }> {
  await requireGroups(dbs.metadata, tenantId, [input.groupId]);
  await assertGroupMembershipMayBeAdded(dbs.metadata, tenantId, input.groupId);
  const account = ensureDatabaseAdapter(dbs.account);
  const now = Math.floor(Date.now() / 1000);
  const sourceRef = input.sourceRef ?? '';
  const key = [tenantId, input.groupId, subjectId, input.source, sourceRef];
  const keyWhere =
    'tenant_id=? AND group_id=? AND subject_id=? AND assignment_source=? AND source_ref=?';
  const returned = (rows: { id: string; updated_at: number | string }[]) =>
    rows[0] ? { id: rows[0].id, updatedAt: Number(rows[0].updated_at) } : null;
  // K3: S0 first, then the insert gated on a live subject; a removed subject gets
  // `SubjectRemovedError` and nothing is written.
  const guard = liveSubjectGuard(tenantId, subjectId);
  const insert: PreparedStatement = {
    sql: `INSERT INTO group_memberships (id, tenant_id, group_id, subject_id, assignment_source,
          source_ref, starts_at, expires_at, stale_after, created_at, updated_at)
        SELECT ?, ?, ?, ?, ?, ?, CAST(? AS BIGINT), CAST(? AS BIGINT), CAST(? AS BIGINT),
          CAST(? AS BIGINT), CAST(? AS BIGINT) WHERE ${guard.existsSql}
        ON CONFLICT (tenant_id, group_id, subject_id, assignment_source, source_ref) DO NOTHING
        RETURNING id, updated_at`,
    params: [
      crypto.randomUUID(),
      ...key,
      input.startsAt ?? null,
      input.expiresAt ?? null,
      input.staleAfter ?? null,
      now,
      now,
      ...guard.existsParams,
    ],
  };
  // The reactivation of a row that is not active, gated on a live subject like the insert.
  const reactivate: PreparedStatement = {
    sql: `UPDATE group_memberships SET lifecycle_state='active', starts_at=?, expires_at=?,
          stale_after=?, updated_at=?
        WHERE ${keyWhere} AND lifecycle_state<>'active' AND ${guard.existsSql}
        RETURNING id, updated_at`,
    params: [
      input.startsAt ?? null,
      input.expiresAt ?? null,
      input.staleAfter ?? null,
      now,
      ...key,
      ...guard.existsParams,
    ],
  };
  // The input revision moves only when this write makes or reactivates the row: it runs before
  // them, when no active row exists. S0 serialises the subject's writers, so the insert or the
  // reactivation that follows in the same transaction is the change it counts.
  const bump = isDynamicGroupInputSource(input.source)
    ? bumpGroupInputRevisionStatement(tenantId, subjectId, Date.now(), {
        sql: `NOT EXISTS (SELECT 1 FROM group_memberships WHERE ${keyWhere}
                 AND lifecycle_state='active')`,
        params: key,
      })
    : null;
  // K3: S0, the revision bump, the insert and the reactivation in ONE batch, so a deletion
  // accepted meanwhile either waits for all of them or makes every one of them write nothing.
  const statements = [guard.lockStatement, ...(bump ? [bump] : []), insert, reactivate];
  const at = bump ? 2 : 1;
  type Written = { id: string; updated_at: number | string };
  const fail = (): never => {
    throw new Error('group_membership_write_lost');
  };
  let insertedRows: Written[];
  let reactivatedRows: Written[];
  if (typeof account.batchWithResults === 'function') {
    const results = await account.batchWithResults<Written>(statements);
    const [locked, written, revived] = [results[0], results[at], results[at + 1]];
    if (!locked || !written || !revived) fail();
    if (locked.rowsAffected < 1) throw new SubjectRemovedError();
    insertedRows = written.rows;
    reactivatedRows = revived.rows;
  } else {
    const results = await account.batch(statements);
    const [locked, written, revived] = [results[0], results[at], results[at + 1]];
    if (!locked || !written || !revived) fail();
    if (locked.rowsAffected < 1) throw new SubjectRemovedError();
    const row = async () =>
      (await account.queryOne<Written>(
        `SELECT id, updated_at FROM group_memberships WHERE ${keyWhere}`,
        key
      )) ?? null;
    insertedRows = written.rowsAffected > 0 ? [(await row()) ?? fail()] : [];
    reactivatedRows = revived.rowsAffected > 0 ? [(await row()) ?? fail()] : [];
  }
  const inserted = returned(insertedRows);
  if (inserted) return { ...inserted, changed: true };
  const reactivated = returned(reactivatedRows);
  if (reactivated) return { ...reactivated, changed: true };
  const existing = await account.queryOne<{ id: string; updated_at: number | string }>(
    `SELECT id, updated_at FROM group_memberships WHERE ${keyWhere}`,
    key
  );
  if (!existing) throw new Error('group_membership_write_lost');
  return { id: existing.id, updatedAt: Number(existing.updated_at), changed: false };
}

export async function revokeGroupMembership(
  dbs: TenantRBACDatabases,
  tenantId: string,
  subjectId: string,
  input: MembershipKey,
  cache?: KVNamespace
) {
  const account = ensureDatabaseAdapter(dbs.account);
  const statement: PreparedStatement = {
    sql: `UPDATE group_memberships SET lifecycle_state='revoked', updated_at=?
     WHERE tenant_id=? AND subject_id=? AND group_id=? AND assignment_source=? AND source_ref=?`,
    params: [
      Math.floor(Date.now() / 1000),
      tenantId,
      subjectId,
      input.groupId,
      input.source,
      input.sourceRef ?? '',
    ],
  };
  const bump = isDynamicGroupInputSource(input.source)
    ? bumpGroupInputRevisionStatement(tenantId, subjectId)
    : null;
  await executeRevocationWithInputRevisionBump(account, tenantId, subjectId, statement, bump);
  if (input.source === 'manual') {
    await expireDerivedDynamicMemberships(dbs, tenantId, subjectId, cache);
    return;
  }
  if (cache) await invalidateSubjectRBACCache(cache, tenantId, subjectId);
}

/**
 * After a manual membership is taken away: the subject's published dynamic memberships may derive
 * from it (member(<group>)), so they stop granting now (stale_after = now) and the cached claims
 * are dropped; the next evaluation publishes them again from the changed input.
 */
async function expireDerivedDynamicMemberships(
  dbs: TenantRBACDatabases,
  tenantId: string,
  subjectId: string,
  cache?: KVNamespace
) {
  await markDynamicMembershipsStale(ensureDatabaseAdapter(dbs.account), tenantId, subjectId, cache);
}

/**
 * Revokes every `manual` row of the subject in the group with one statement (whatever its
 * `source_ref`), then drops the subject's cached claims once.
 */
export async function revokeManualGroupMemberships(
  dbs: TenantRBACDatabases,
  tenantId: string,
  subjectId: string,
  groupId: string,
  cache?: KVNamespace
) {
  const account = ensureDatabaseAdapter(dbs.account);
  await executeRevocationWithInputRevisionBump(
    account,
    tenantId,
    subjectId,
    {
      sql: `UPDATE group_memberships SET lifecycle_state='revoked', updated_at=?
     WHERE tenant_id=? AND subject_id=? AND group_id=? AND assignment_source='manual'`,
      params: [Math.floor(Date.now() / 1000), tenantId, subjectId, groupId],
    },
    bumpGroupInputRevisionStatement(tenantId, subjectId)
  );
  await expireDerivedDynamicMemberships(dbs, tenantId, subjectId, cache);
}

export async function replaceSourceMemberships(
  dbs: TenantRBACDatabases,
  tenantId: string,
  subjectId: string,
  source: MembershipSource,
  sourceRef: string,
  groupIds: Iterable<string>,
  times: MembershipTimes = {},
  cache?: KVNamespace
) {
  const groups = [...new Set(groupIds)];
  await requireGroups(dbs.metadata, tenantId, groups);
  const account = ensureDatabaseAdapter(dbs.account);
  const sourceWhere = 'tenant_id=? AND subject_id=? AND assignment_source=? AND source_ref=?';
  const params = [tenantId, subjectId, source, sourceRef];
  // Keep stable membership IDs where the new set overlaps the old set (ownership records name them).
  // K3: the subject's S0 first (before the advisory lock, the order every K3 writer uses); the
  // inserts are gated on a live subject, and a removed subject gets `SubjectRemovedError` (the
  // revocations of the batch only reduce).
  const guard = liveSubjectGuard(tenantId, subjectId);
  const [locked] = await account.batch([
    guard.lockStatement,
    ...(account.getType() === 'postgres'
      ? [
          {
            sql: 'SELECT pg_advisory_xact_lock(hashtextextended(?, 0))',
            params: [JSON.stringify(params)],
          },
        ]
      : []),
    { sql: `UPDATE group_memberships SET lifecycle_state='revoked' WHERE ${sourceWhere}`, params },
    ...groups.map((groupId) =>
      membershipStatement(tenantId, subjectId, { groupId, source, sourceRef, ...times })
    ),
    {
      sql: `DELETE FROM group_memberships WHERE ${sourceWhere} AND lifecycle_state='revoked'`,
      params,
    },
    ...(isDynamicGroupInputSource(source)
      ? [bumpGroupInputRevisionStatement(tenantId, subjectId)]
      : []),
  ]);
  if (locked.rowsAffected < 1) throw new SubjectRemovedError();
  if (cache) await invalidateSubjectRBACCache(cache, tenantId, subjectId);
}
