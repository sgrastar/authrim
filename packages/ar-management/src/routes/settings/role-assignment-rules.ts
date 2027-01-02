/**
 * Role Assignment Rules Admin API
 *
 * CRUD operations for automatic role assignment rules based on IdP claims.
 *
 * POST   /api/admin/role-assignment-rules           - Create rule
 * GET    /api/admin/role-assignment-rules           - List rules
 * GET    /api/admin/role-assignment-rules/:id       - Get rule
 * PUT    /api/admin/role-assignment-rules/:id       - Update rule
 * DELETE /api/admin/role-assignment-rules/:id       - Delete rule
 * POST   /api/admin/role-assignment-rules/:id/test  - Test single rule
 * POST   /api/admin/role-assignment-rules/evaluate  - Evaluate all rules
 */

import type { Context } from 'hono';
import {
  getLogger,
  type Env,
  type RoleAssignmentRule,
  type RoleAssignmentRuleRow,
  type RoleAssignmentRuleInput,
  type RuleCondition,
  type CompoundCondition,
  type RuleAction,
  type RuleEvaluationContext,
  createRuleEvaluator,
  testRuleAgainstContext,
  generateEmailDomainHash,
  getEmailDomainHashSecret,
  roleScopeTargetError,
} from '@authrim/ar-lib-core';
import { recordAdminOperationAudit } from '../../admin-operation-audit';
import { resolveSettingsCoreAdapter, resolveSettingsTenantId } from './tenant-resolver';
import {
  actionGroupIds,
  actionRoleIds,
  refuseUndelegableGroupJoins,
  refuseUndelegableRoles,
} from './role-grant-guard';

// =============================================================================
// Constants
// =============================================================================

const MAX_RULES_PER_PAGE = 100;

/**
 * The table also holds the identity-mapping provisioning rules, which have their own API and
 * their own shape. This API reads and writes the role rules only.
 */
const RBAC_RULES = "rule_kind = 'rbac'";

/**
 * `expected_updated_at`: the `updated_at` the caller read. Absent means "whatever is stored".
 * Returns the number, undefined when absent, or null when it is not a timestamp.
 */
function expectedUpdatedAt(value: unknown): number | undefined | null {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = typeof value === 'string' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

const INVALID_EXPECTED_UPDATED_AT = {
  error: 'invalid_request',
  error_description: 'expected_updated_at must be an integer timestamp',
} as const;

const VERSION_CONFLICT = {
  error: 'conflict',
  reason: 'version_conflict',
  error_description: 'The rule changed; read it again',
} as const;

// =============================================================================
// Helpers
// =============================================================================

function rowToRule(row: RoleAssignmentRuleRow): RoleAssignmentRule {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    name: row.name,
    description: row.description ?? undefined,
    role_id: row.role_id,
    scope_type: row.scope_type,
    scope_target: row.scope_target,
    condition: JSON.parse(row.conditions_json) as RuleCondition | CompoundCondition,
    actions: JSON.parse(row.actions_json) as RuleAction[],
    priority: row.priority,
    is_active: Number(row.is_active) === 1,
    stop_processing: Number(row.stop_processing) === 1,
    valid_from: row.valid_from ?? undefined,
    valid_until: row.valid_until ?? undefined,
    created_by: row.created_by ?? undefined,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function validateRuleInput(input: RoleAssignmentRuleInput): string[] {
  const errors: string[] = [];

  if (!input.name || input.name.trim().length === 0) {
    errors.push('name is required');
  }

  if (!input.role_id || input.role_id.trim().length === 0) {
    errors.push('role_id is required');
  }

  if (!input.condition) {
    errors.push('condition is required');
  }

  if (!input.actions || !Array.isArray(input.actions) || input.actions.length === 0) {
    errors.push('actions is required and must be a non-empty array');
  }

  return errors;
}

/**
 * The scope errors of a rule as it will be: its own scope and target, and those of each
 * assign_role action (its own, or the rule's when it names none), checked as the readers read
 * them (roleScopeTargetError). A removed scope (`org`) is refused.
 */
function ruleScopeErrors(
  rule: { scope_type?: unknown; scope_target?: unknown },
  actions: unknown,
  tenantId: string
): string[] {
  const scopeType = rule.scope_type || 'global';
  const scopeTarget = rule.scope_target || '';
  const errors: string[] = [];
  const own = roleScopeTargetError(scopeType, scopeTarget, tenantId);
  if (own) errors.push(own);
  if (Array.isArray(actions)) {
    actions.forEach((action: unknown, index) => {
      if (!action || typeof action !== 'object') return;
      const entry = action as { type?: unknown; scope_type?: unknown; scope_target?: unknown };
      if (entry.type !== 'assign_role') return;
      const error = roleScopeTargetError(
        entry.scope_type ?? scopeType,
        entry.scope_target ?? scopeTarget,
        tenantId
      );
      if (error) errors.push(`actions[${index}]: ${error}`);
    });
  }
  return errors;
}

/** The fields of a rule an update may change, as the API names them, with their columns. */
const CHANGEABLE_FIELDS = {
  name: 'name',
  description: 'description',
  role_id: 'role_id',
  scope_type: 'scope_type',
  scope_target: 'scope_target',
  condition: 'conditions_json',
  actions: 'actions_json',
  priority: 'priority',
  is_active: 'is_active',
  stop_processing: 'stop_processing',
  valid_from: 'valid_from',
  valid_until: 'valid_until',
} as const satisfies Partial<Record<keyof RoleAssignmentRule, keyof RoleAssignmentRuleRow>>;

/** Whether two values of a column are the same; a number may be read as a string. */
function sameValue(before: string | number | null, after: string | number | null): boolean {
  if (before === null || after === null) return before === after;
  return String(before) === String(after);
}

/**
 * The names of the fields whose value differs between two states of a rule. The columns are
 * compared: a rule whose stored JSON cannot be read can still be repaired by an update.
 */
function changedFields(before: RoleAssignmentRuleRow, after: RoleAssignmentRuleRow): string[] {
  return Object.entries(CHANGEABLE_FIELDS)
    .filter(([, column]) => !sameValue(before[column] ?? null, after[column] ?? null))
    .map(([field]) => field);
}

/** What a rule gave, and where, before an update: only the parts that changed. */
function previousTarget(
  before: RoleAssignmentRuleRow,
  after: RoleAssignmentRuleRow
): Record<string, string> {
  return {
    ...(before.role_id !== after.role_id && { previous_role_id: before.role_id }),
    ...(before.scope_type !== after.scope_type && { previous_scope_type: before.scope_type }),
    ...(before.scope_target !== after.scope_target && {
      previous_scope_target: before.scope_target,
    }),
  };
}

/**
 * Records a change of a rule in the admin audit log. The condition, the actions and the description
 * are left out: a condition may compare any claim of a person (`idp_claim`) with a value, and an
 * attribute an action sets, or a description, is free text. An update names them when they changed.
 */
async function recordRuleAudit(
  c: Context,
  action: 'created' | 'updated' | 'deleted',
  rule: Pick<
    RoleAssignmentRule,
    'id' | 'name' | 'role_id' | 'scope_type' | 'scope_target' | 'priority' | 'is_active'
  >,
  details: Record<string, unknown> = {}
): Promise<void> {
  await recordAdminOperationAudit(c, {
    action: `role_assignment_rule.${action}`,
    resourceType: 'role_assignment_rule',
    resourceId: rule.id,
    metadata: {
      name: rule.name,
      role_id: rule.role_id,
      scope_type: rule.scope_type,
      scope_target: rule.scope_target,
      priority: Number(rule.priority),
      is_active: rule.is_active,
      ...details,
    },
  });
}

/**
 * The hash sign-in compares an `email_domain_hash` condition with, for an address that is tried
 * out. Undefined when there is no secret to hash with.
 */
async function emailDomainHashOf(
  c: Context,
  tenantId: string,
  email: string | undefined
): Promise<string | undefined> {
  if (!email || !email.includes('@')) return undefined;
  const env = c.env as Env;
  if (env.EMAIL_DOMAIN_HASH_SECRETS) {
    // A failed read is thrown: without the hash the rule would be shown not to match.
    const secret = await env.EMAIL_DOMAIN_HASH_SECRETS.getEmailDomainHashSecret({ tenantId });
    return secret === null ? undefined : generateEmailDomainHash(email, secret);
  }
  try {
    return await generateEmailDomainHash(email, await getEmailDomainHashSecret(env));
  } catch {
    // If no secret configured, skip hash generation
    return undefined;
  }
}

// =============================================================================
// Handlers
// =============================================================================

/**
 * POST /api/admin/role-assignment-rules
 * Create a new role assignment rule
 */
export async function createRoleAssignmentRule(c: Context) {
  const log = getLogger(c).module('RoleAssignmentRulesAPI');
  const body = await c.req.json<RoleAssignmentRuleInput>();
  const tenantId = resolveSettingsTenantId(c);

  // Validate input
  const errors = validateRuleInput(body);
  if (errors.length === 0) errors.push(...ruleScopeErrors(body, body.actions, tenantId));
  if (errors.length > 0) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: errors.join(', '),
      },
      400
    );
  }

  const id = `rar_${crypto.randomUUID().replace(/-/g, '')}`;
  const now = Math.floor(Date.now() / 1000);

  const coreAdapter = resolveSettingsCoreAdapter(c);

  try {
    // The rule grants its roles later without an administrator: the one saving it must be
    // allowed to grant each of them.
    const refused = await refuseUndelegableRoles(c, coreAdapter, tenantId, [
      body.role_id,
      ...actionRoleIds(body.actions),
    ]);
    if (refused) return refused;
    const refusedJoin = await refuseUndelegableGroupJoins(
      c,
      coreAdapter,
      tenantId,
      actionGroupIds(body.actions)
    );
    if (refusedJoin) return refusedJoin;

    // Check if name already exists
    const existing = await coreAdapter.queryOne<{ id: string }>(
      'SELECT id FROM role_assignment_rules WHERE tenant_id = ? AND name = ?',
      [tenantId, body.name]
    );

    if (existing) {
      return c.json(
        {
          error: 'conflict',
          error_description: `Rule with name "${body.name}" already exists`,
        },
        409
      );
    }

    // Insert rule
    await coreAdapter.execute(
      `INSERT INTO role_assignment_rules (
        id, tenant_id, name, description, role_id, scope_type, scope_target,
        conditions_json, actions_json, priority, is_active, stop_processing,
        valid_from, valid_until, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        tenantId,
        body.name,
        body.description || null,
        body.role_id,
        body.scope_type || 'global',
        body.scope_target || '',
        JSON.stringify(body.condition),
        JSON.stringify(body.actions),
        body.priority ?? 0,
        body.is_active !== false ? 1 : 0,
        body.stop_processing ? 1 : 0,
        body.valid_from || null,
        body.valid_until || null,
        null, // created_by - TODO: get from context
        now,
        now,
      ]
    );

    // Invalidate cache
    if (c.env.SETTINGS) {
      try {
        await c.env.SETTINGS.delete(`role_assignment_rules_cache:${tenantId}`);
      } catch {
        // Ignore cache invalidation errors
      }
    }

    // Return created rule
    const rule: RoleAssignmentRule = {
      id,
      tenant_id: tenantId,
      name: body.name,
      description: body.description,
      role_id: body.role_id,
      scope_type: body.scope_type || 'global',
      scope_target: body.scope_target || '',
      condition: body.condition,
      actions: body.actions,
      priority: body.priority ?? 0,
      is_active: body.is_active !== false,
      stop_processing: body.stop_processing ?? false,
      valid_from: body.valid_from,
      valid_until: body.valid_until,
      created_at: now,
      updated_at: now,
    };

    await recordRuleAudit(c, 'created', rule);

    return c.json(rule, 201);
  } catch (error) {
    log.error('Create error', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to create rule',
      },
      500
    );
  }
}

/**
 * GET /api/admin/role-assignment-rules
 * List all role assignment rules
 */
export async function listRoleAssignmentRules(c: Context) {
  const log = getLogger(c).module('RoleAssignmentRulesAPI');
  const tenantId = resolveSettingsTenantId(c);
  const limit = Math.min(parseInt(c.req.query('limit') || '50', 10), MAX_RULES_PER_PAGE);
  const offset = parseInt(c.req.query('offset') || '0', 10);
  const isActive = c.req.query('is_active');

  const coreAdapter = resolveSettingsCoreAdapter(c);

  try {
    let whereClause = `WHERE tenant_id = ? AND ${RBAC_RULES}`;
    const values: unknown[] = [tenantId];

    if (isActive !== undefined) {
      whereClause += ' AND is_active = ?';
      values.push(isActive === 'true' ? 1 : 0);
    }

    // Get total count
    const countResult = await coreAdapter.queryOne<{ count: number }>(
      `SELECT COUNT(*) as count FROM role_assignment_rules ${whereClause}`,
      values
    );
    const total = countResult?.count ?? 0;

    const rows = await coreAdapter.query<RoleAssignmentRuleRow>(
      `SELECT * FROM role_assignment_rules ${whereClause}
       ORDER BY priority DESC, created_at DESC
       LIMIT ? OFFSET ?`,
      [...values, limit, offset]
    );

    return c.json({
      rules: rows.map(rowToRule),
      total,
      limit,
      offset,
    });
  } catch (error) {
    log.error('List error', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to list rules',
      },
      500
    );
  }
}

/**
 * GET /api/admin/role-assignment-rules/:id
 * Get a single rule by ID
 */
export async function getRoleAssignmentRule(c: Context) {
  const log = getLogger(c).module('RoleAssignmentRulesAPI');
  const id = c.req.param('id')!;
  const tenantId = resolveSettingsTenantId(c);

  const coreAdapter = resolveSettingsCoreAdapter(c);

  try {
    const row = await coreAdapter.queryOne<RoleAssignmentRuleRow>(
      `SELECT * FROM role_assignment_rules WHERE id = ? AND tenant_id = ? AND ${RBAC_RULES}`,
      [id, tenantId]
    );

    if (!row) {
      return c.json(
        {
          error: 'not_found',
          error_description: `Rule ${id} not found`,
        },
        404
      );
    }

    return c.json(rowToRule(row));
  } catch (error) {
    log.error('Get error', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to get rule',
      },
      500
    );
  }
}

/**
 * PUT /api/admin/role-assignment-rules/:id
 * Update a rule
 */
export async function updateRoleAssignmentRule(c: Context) {
  const log = getLogger(c).module('RoleAssignmentRulesAPI');
  const id = c.req.param('id')!;
  const tenantId = resolveSettingsTenantId(c);
  const body = await c.req.json<
    Partial<RoleAssignmentRuleInput> & { expected_updated_at?: unknown }
  >();
  const expected = expectedUpdatedAt(body.expected_updated_at);
  if (expected === null) return c.json(INVALID_EXPECTED_UPDATED_AT, 400);

  const coreAdapter = resolveSettingsCoreAdapter(c);

  try {
    // Check if rule exists
    const existing = await coreAdapter.queryOne<RoleAssignmentRuleRow>(
      `SELECT * FROM role_assignment_rules WHERE id = ? AND tenant_id = ? AND ${RBAC_RULES}`,
      [id, tenantId]
    );

    if (!existing) {
      return c.json(
        {
          error: 'not_found',
          error_description: `Rule ${id} not found`,
        },
        404
      );
    }

    // The caller's copy is older than the stored rule: its change was made on other values.
    if (expected !== undefined && expected !== Number(existing.updated_at)) {
      return c.json(VERSION_CONFLICT, 409);
    }

    // Build update query
    const setClauses: string[] = [];
    const values: unknown[] = [];

    if (body.name !== undefined) {
      setClauses.push('name = ?');
      values.push(body.name);
    }
    if (body.description !== undefined) {
      setClauses.push('description = ?');
      values.push(body.description);
    }
    if (body.role_id !== undefined) {
      setClauses.push('role_id = ?');
      values.push(body.role_id);
    }
    if (body.scope_type !== undefined) {
      setClauses.push('scope_type = ?');
      values.push(body.scope_type);
    }
    if (body.scope_target !== undefined) {
      setClauses.push('scope_target = ?');
      values.push(body.scope_target);
    }
    if (body.condition !== undefined) {
      setClauses.push('conditions_json = ?');
      values.push(JSON.stringify(body.condition));
    }
    if (body.actions !== undefined) {
      setClauses.push('actions_json = ?');
      values.push(JSON.stringify(body.actions));
    }
    if (body.priority !== undefined) {
      setClauses.push('priority = ?');
      values.push(body.priority);
    }
    if (body.is_active !== undefined) {
      setClauses.push('is_active = ?');
      values.push(body.is_active ? 1 : 0);
    }
    if (body.stop_processing !== undefined) {
      setClauses.push('stop_processing = ?');
      values.push(body.stop_processing ? 1 : 0);
    }
    if (body.valid_from !== undefined) {
      setClauses.push('valid_from = ?');
      values.push(body.valid_from);
    }
    if (body.valid_until !== undefined) {
      setClauses.push('valid_until = ?');
      values.push(body.valid_until);
    }

    if (setClauses.length === 0) {
      return c.json(rowToRule(existing));
    }

    // The rule's scopes as they will be after the change.
    const scopeErrors = ruleScopeErrors(
      {
        scope_type: body.scope_type ?? existing.scope_type,
        scope_target: body.scope_target ?? existing.scope_target,
      },
      body.actions ?? (JSON.parse(existing.actions_json) as unknown),
      tenantId
    );
    if (scopeErrors.length > 0) {
      return c.json({ error: 'invalid_request', error_description: scopeErrors.join(', ') }, 400);
    }

    // Any change of a rule that stays (or becomes) active needs the standing to grant every role
    // the rule will grant: its role and those of its actions, as they are after the change.
    const active = body.is_active !== undefined ? body.is_active : Number(existing.is_active) === 1;
    if (active) {
      const actions = body.actions ?? (JSON.parse(existing.actions_json) as unknown);
      const refused = await refuseUndelegableRoles(c, coreAdapter, tenantId, [
        body.role_id ?? existing.role_id,
        ...actionRoleIds(actions),
      ]);
      if (refused) return refused;
      const refusedJoin = await refuseUndelegableGroupJoins(
        c,
        coreAdapter,
        tenantId,
        actionGroupIds(actions)
      );
      if (refusedJoin) return refusedJoin;
    }

    // updated_at is the rule's revision: it moves forward on every write, also within one second.
    const now = Math.max(Math.floor(Date.now() / 1000), Number(existing.updated_at) + 1);
    setClauses.push('updated_at = ?');
    values.push(now, id, tenantId, existing.updated_at);

    // Only the rule as it was read and checked (its updated_at) is written.
    const written = await coreAdapter.execute(
      `UPDATE role_assignment_rules SET ${setClauses.join(', ')}
        WHERE id = ? AND tenant_id = ? AND ${RBAC_RULES} AND updated_at = ?`,
      values
    );
    if (!written.rowsAffected) {
      const still = await coreAdapter.queryOne<{ id: string }>(
        `SELECT id FROM role_assignment_rules WHERE id = ? AND tenant_id = ? AND ${RBAC_RULES}`,
        [id, tenantId]
      );
      return still
        ? c.json(VERSION_CONFLICT, 409)
        : c.json({ error: 'not_found', error_description: `Rule ${id} not found` }, 404);
    }

    // Invalidate cache
    if (c.env.SETTINGS) {
      try {
        await c.env.SETTINGS.delete(`role_assignment_rules_cache:${tenantId}`);
      } catch {
        // Ignore cache invalidation errors
      }
    }

    // The rule as this request wrote it (what was read, with what was sent), not a later read: a
    // change made right after this write must not hand its revision to this caller, whose next
    // save would then pass the check on values it never saw.
    const saved: RoleAssignmentRuleRow = {
      ...existing,
      ...(body.name !== undefined && { name: body.name }),
      ...(body.description !== undefined && { description: body.description }),
      ...(body.role_id !== undefined && { role_id: body.role_id }),
      ...(body.scope_type !== undefined && { scope_type: body.scope_type }),
      ...(body.scope_target !== undefined && { scope_target: body.scope_target }),
      ...(body.condition !== undefined && { conditions_json: JSON.stringify(body.condition) }),
      ...(body.actions !== undefined && { actions_json: JSON.stringify(body.actions) }),
      ...(body.priority !== undefined && { priority: body.priority }),
      ...(body.is_active !== undefined && { is_active: body.is_active ? 1 : 0 }),
      ...(body.stop_processing !== undefined && { stop_processing: body.stop_processing ? 1 : 0 }),
      ...(body.valid_from !== undefined && { valid_from: body.valid_from }),
      ...(body.valid_until !== undefined && { valid_until: body.valid_until }),
      updated_at: now,
    };

    const rule = rowToRule(saved);
    await recordRuleAudit(c, 'updated', rule, {
      changed_fields: changedFields(existing, saved),
      ...previousTarget(existing, saved),
    });

    return c.json(rule);
  } catch (error) {
    log.error('Update error', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to update rule',
      },
      500
    );
  }
}

/**
 * DELETE /api/admin/role-assignment-rules/:id
 * Delete a rule
 */
export async function deleteRoleAssignmentRule(c: Context) {
  const log = getLogger(c).module('RoleAssignmentRulesAPI');
  const id = c.req.param('id')!;
  const tenantId = resolveSettingsTenantId(c);

  const expected = expectedUpdatedAt(c.req.query('expected_updated_at'));
  if (expected === null) return c.json(INVALID_EXPECTED_UPDATED_AT, 400);

  const coreAdapter = resolveSettingsCoreAdapter(c);

  try {
    // Read first: the audit record says which rule it was.
    const existing = await coreAdapter.queryOne<RoleAssignmentRuleRow>(
      `SELECT * FROM role_assignment_rules WHERE id = ? AND tenant_id = ? AND ${RBAC_RULES}`,
      [id, tenantId]
    );
    if (!existing) {
      return c.json({ error: 'not_found', error_description: `Rule ${id} not found` }, 404);
    }

    if (expected !== undefined && expected !== Number(existing.updated_at)) {
      return c.json(VERSION_CONFLICT, 409);
    }

    // Only the rule as it was read (its updated_at) is deleted, so the record describes it.
    const result = await coreAdapter.execute(
      `DELETE FROM role_assignment_rules
        WHERE id = ? AND tenant_id = ? AND ${RBAC_RULES} AND updated_at = ?`,
      [id, tenantId, existing.updated_at]
    );

    if (result.rowsAffected === 0) {
      const still = await coreAdapter.queryOne<{ id: string }>(
        `SELECT id FROM role_assignment_rules WHERE id = ? AND tenant_id = ? AND ${RBAC_RULES}`,
        [id, tenantId]
      );
      if (still) return c.json(VERSION_CONFLICT, 409);
      return c.json(
        {
          error: 'not_found',
          error_description: `Rule ${id} not found`,
        },
        404
      );
    }

    // Invalidate cache
    if (c.env.SETTINGS) {
      try {
        await c.env.SETTINGS.delete(`role_assignment_rules_cache:${tenantId}`);
      } catch {
        // Ignore cache invalidation errors
      }
    }

    // From the row: a rule whose stored JSON cannot be read can still be deleted.
    await recordRuleAudit(c, 'deleted', {
      ...existing,
      is_active: Number(existing.is_active) === 1,
    });

    return c.json({ success: true });
  } catch (error) {
    log.error('Delete error', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to delete rule',
      },
      500
    );
  }
}

/**
 * POST /api/admin/role-assignment-rules/:id/test
 * Test a single rule against a provided context
 */
export async function testRoleAssignmentRule(c: Context) {
  const log = getLogger(c).module('RoleAssignmentRulesAPI');
  const id = c.req.param('id')!;
  const tenantId = resolveSettingsTenantId(c);
  const body = await c.req.json<{
    context: {
      email?: string;
      email_verified?: boolean;
      provider_id?: string;
      idp_claims?: Record<string, unknown>;
      user_type?: string;
    };
  }>();

  const coreAdapter = resolveSettingsCoreAdapter(c);

  try {
    // Get rule
    const row = await coreAdapter.queryOne<RoleAssignmentRuleRow>(
      `SELECT * FROM role_assignment_rules WHERE id = ? AND tenant_id = ? AND ${RBAC_RULES}`,
      [id, tenantId]
    );

    if (!row) {
      return c.json(
        {
          error: 'not_found',
          error_description: `Rule ${id} not found`,
        },
        404
      );
    }

    const rule = rowToRule(row);

    const emailDomainHash = await emailDomainHashOf(c, tenantId, body.context.email);

    // Build evaluation context
    const evalContext: RuleEvaluationContext = {
      email_domain_hash: emailDomainHash,
      email_verified: body.context.email_verified ?? false,
      idp_claims: body.context.idp_claims ?? {},
      provider_id: body.context.provider_id ?? '',
      user_type: body.context.user_type,
      tenant_id: tenantId,
    };

    // Test rule
    const result = testRuleAgainstContext(rule, evalContext);

    return c.json(result);
  } catch (error) {
    log.error('Test error', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to test rule',
      },
      500
    );
  }
}

/**
 * POST /api/admin/role-assignment-rules/evaluate
 * Evaluate all rules against a provided context
 */
export async function evaluateRoleAssignmentRules(c: Context) {
  const log = getLogger(c).module('RoleAssignmentRulesAPI');
  const tenantId = resolveSettingsTenantId(c);
  const body = await c.req.json<{
    context: {
      email?: string;
      email_verified?: boolean;
      provider_id?: string;
      idp_claims?: Record<string, unknown>;
      user_type?: string;
    };
  }>();

  try {
    const emailDomainHash = await emailDomainHashOf(c, tenantId, body.context.email);

    // Build evaluation context
    const evalContext: RuleEvaluationContext = {
      email_domain_hash: emailDomainHash,
      email_verified: body.context.email_verified ?? false,
      idp_claims: body.context.idp_claims ?? {},
      provider_id: body.context.provider_id ?? '',
      user_type: body.context.user_type,
      tenant_id: tenantId,
    };

    // Create evaluator and run
    const evaluator = createRuleEvaluator(resolveSettingsCoreAdapter(c), c.env.SETTINGS);
    const result = await evaluator.evaluate(evalContext);

    return c.json({
      matched_rules: result.matched_rules,
      final_roles: result.roles_to_assign,
      final_groups: result.groups_to_join.map((join) => join.group_id),
      attributes_to_set: result.attributes_to_set,
      denied: result.denied,
      deny_code: result.deny_code,
      deny_description: result.deny_description,
    });
  } catch (error) {
    log.error('Evaluate error', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to evaluate rules',
      },
      500
    );
  }
}
