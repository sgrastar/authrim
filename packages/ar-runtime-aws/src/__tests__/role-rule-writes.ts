// What an administrator changes of the role assignment rules, over the HTTP runtime of a fresh
// environment, for the SQLite and the PostgreSQL test of it: a rule made, changed, tried out and
// deleted, with what the evaluator sign-in uses then reads. Not a test file itself.
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createRuleEvaluator, generateEmailDomainHash } from '@authrim/ar-lib-core';
import { loadAdminAuditDetail } from '../../../ar-management/src/admin-shared';
import type { UserRoleAssignmentsContext } from './user-role-assignments';

const TENANT = 'default';
const FIRST_ADMIN = 'first-admin';
const RULES = '/api/admin/role-assignment-rules';

/** Many requests each, over real connections in the PostgreSQL test. */
const TIMEOUT_MS = 60_000;

type Json = Record<string, unknown>;

export interface RoleRuleWritesContext extends UserRoleAssignmentsContext {
  /**
   * The secret the tenant's sign-in hashes an address's domain with, where the profile tries rules
   * out; absent where it does not.
   */
  emailDomainHashSecret?: () => Promise<string>;
}

export function testRoleRuleWrites(
  context: () => RoleRuleWritesContext,
  options: { triesRulesOut: boolean }
): void {
  async function call(status: number, method: string, path: string, body?: unknown): Promise<Json> {
    const response = await context().send(path, { method, body });
    expect(response.status, `${method} ${path}: ${JSON.stringify(response.body)}`).toBe(status);
    return response.body;
  }

  async function createRole(fields: Json = {}): Promise<string> {
    const created = await call(201, 'POST', '/api/admin/roles', {
      name: `r-${randomUUID()}`,
      permissions: ['report:read'],
      ...fields,
    });
    return created.role_id as string;
  }
  /** A rule for one identity provider only, so that no other test's sign-in matches it. */
  function ruleFor(roleId: string, fields: Json = {}): Json & { name: string } {
    return {
      name: `rule-${randomUUID()}`,
      role_id: roleId,
      condition: { field: 'provider_id', operator: 'eq', value: `idp-${roleId}` },
      actions: [{ type: 'assign_role', role_id: roleId }],
      ...fields,
    };
  }

  /** What a first sign-in of this person would be given, by the evaluator it uses. */
  async function atSignIn(person: {
    provider: string;
    claims?: Json;
    emailDomainHash?: string;
  }): Promise<{ matched_rules: string[]; roles: string[] }> {
    const { core, adminEnv } = context();
    const result = await createRuleEvaluator(core, adminEnv().SETTINGS).evaluate({
      email_domain_hash: person.emailDomainHash,
      email_verified: true,
      idp_claims: person.claims ?? {},
      provider_id: person.provider,
      user_type: 'end_user',
      tenant_id: TENANT,
    });
    return {
      matched_rules: result.matched_rules,
      roles: result.roles_to_assign.map((role) => role.role_id),
    };
  }

  /** The admin audit records of a rule by action, each with its stored metadata. */
  async function audited(ruleId: string): Promise<Array<{ action: unknown; metadata: Json }>> {
    const { items } = await call(
      200,
      'GET',
      `/api/admin/admin-audit-log?limit=100&resource_id=${encodeURIComponent(ruleId)}`
    );
    const records = [];
    for (const item of items as Json[]) {
      expect(item).toMatchObject({
        resource_type: 'role_assignment_rule',
        resource_id: ruleId,
        admin_user_id: FIRST_ADMIN,
        result: 'success',
      });
      const detail = await loadAdminAuditDetail(
        { env: context().adminEnv() } as Parameters<typeof loadAdminAuditDetail>[0],
        TENANT,
        String(item.id)
      );
      records.push({ action: item.action, metadata: detail?.metadata ?? {} });
    }
    return records;
  }

  it(
    'creates a role rule, changes it and deletes it, each recorded and in force at the next sign-in',
    async () => {
      const [first, second] = [await createRole(), await createRole()];
      const provider = `idp-${first}`;
      const rule = ruleFor(first, {
        description: 'Staff of the partner',
        condition: {
          type: 'and',
          conditions: [
            { field: 'provider_id', operator: 'eq', value: provider },
            { field: 'idp_claim', claim_path: 'email', operator: 'eq', value: 'who@example.test' },
          ],
        },
        priority: 20,
        stop_processing: true,
        valid_until: Math.floor(Date.now() / 1000) + 3600,
      });
      const person = { provider, claims: { email: 'who@example.test' } };
      expect(await atSignIn(person)).toEqual({ matched_rules: [], roles: [] });

      const created = await call(201, 'POST', RULES, rule);
      const id = created.id as string;
      const path = `${RULES}/${id}`;
      expect(await call(200, 'GET', path)).toMatchObject({
        ...rule,
        id,
        scope_type: 'global',
        scope_target: '',
        is_active: true,
      });
      expect(await atSignIn(person)).toEqual({ matched_rules: [id], roles: [first] });
      expect(await atSignIn({ provider })).toEqual({ matched_rules: [], roles: [] });

      // Every field at once, then the rule switched off.
      const changed = {
        name: `${rule.name}-changed`,
        description: 'Changed',
        role_id: second,
        scope_type: 'tenant',
        scope_target: TENANT,
        condition: { field: 'provider_id', operator: 'eq', value: provider },
        actions: [{ type: 'assign_role' }],
        priority: 5,
        stop_processing: false,
        valid_from: 1,
        valid_until: null,
      };
      const updated = await call(200, 'PUT', path, {
        ...changed,
        is_active: true,
        expected_updated_at: created.updated_at,
      });
      const { valid_until: _none, ...kept } = changed;
      expect(updated).toMatchObject(kept);
      expect(await call(200, 'GET', path)).toEqual(updated);
      expect(await atSignIn({ provider })).toEqual({ matched_rules: [id], roles: [second] });
      await call(200, 'PUT', path, { is_active: false });
      expect(await atSignIn({ provider })).toEqual({ matched_rules: [], roles: [] });
      await call(200, 'PUT', path, { is_active: true });
      expect(await atSignIn({ provider })).toEqual({ matched_rules: [id], roles: [second] });

      // A change or a delete made on an older copy, and one of nothing.
      const stale = `expected_updated_at=${String(created.updated_at)}`;
      expect(
        await call(409, 'PUT', path, { priority: 1, expected_updated_at: created.updated_at })
      ).toMatchObject({ reason: 'version_conflict' });
      expect(await call(409, 'DELETE', `${path}?${stale}`)).toMatchObject({
        reason: 'version_conflict',
      });
      await call(200, 'PUT', path, {});

      await call(200, 'DELETE', path);
      expect(await atSignIn({ provider })).toEqual({ matched_rules: [], roles: [] });
      await call(404, 'GET', path);
      await call(404, 'PUT', path, { priority: 1 });
      await call(404, 'DELETE', path);

      const records = await audited(id);
      const after = {
        name: changed.name,
        role_id: second,
        scope_type: 'tenant',
        scope_target: TENANT,
        priority: 5,
      };
      const expected: Array<[string, Json]> = [
        [
          'created',
          {
            name: rule.name,
            role_id: first,
            scope_type: 'global',
            scope_target: '',
            priority: 20,
            is_active: true,
          },
        ],
        [
          'updated',
          {
            ...after,
            is_active: true,
            changed_fields: Object.keys(changed),
            previous_role_id: first,
            previous_scope_type: 'global',
            previous_scope_target: '',
          },
        ],
        ['updated', { ...after, is_active: false, changed_fields: ['is_active'] }],
        ['updated', { ...after, is_active: true, changed_fields: ['is_active'] }],
        ['deleted', { ...after, is_active: true }],
      ];
      expect(records).toHaveLength(expected.length);
      for (const [action, { changed_fields: fields, ...metadata }] of expected)
        expect(records).toContainEqual({
          action: `role_assignment_rule.${action}`,
          metadata: expect.objectContaining({
            ...metadata,
            ...(fields
              ? { changed_fields: expect.toSatisfy(sameMembers(fields as string[])) as unknown }
              : {}),
          }) as unknown,
        });
      // What the rule compares a person with is not in the log.
      expect(JSON.stringify(records)).not.toContain('who@example.test');
    },
    TIMEOUT_MS
  );

  it(
    'refuses a role rule it may not save',
    async () => {
      const roleId = await createRole();
      const saved = await call(201, 'POST', RULES, ruleFor(roleId));
      const above = randomUUID();
      const now = Math.floor(Date.now() / 1000);
      await context().core.execute(
        `INSERT INTO roles (id, tenant_id, name, permissions_json, grant_tier, is_system, created_at, updated_at)
         VALUES (?, ?, ?, '["report:read"]', 4, 0, ?, ?)`,
        [above, TENANT, `r-${above}`, now, now]
      );
      for (const [status, body] of [
        [400, { ...ruleFor(roleId), name: '' }],
        [400, { ...ruleFor(roleId), condition: undefined }],
        [400, { ...ruleFor(roleId), actions: [] }],
        [400, ruleFor(roleId, { scope_type: 'group', scope_target: 'no-prefix' })],
        [400, ruleFor(randomUUID())],
        [400, ruleFor(roleId, { actions: [{ type: 'join_group', group_id: randomUUID() }] })],
        [403, ruleFor(above)],
        [409, { ...ruleFor(roleId), name: saved.name }],
      ] as const)
        await call(status, 'POST', RULES, body);
      const path = `${RULES}/${String(saved.id)}`;
      await call(400, 'PUT', path, { scope_type: 'other' });
      await call(400, 'PUT', path, { priority: 1, expected_updated_at: 'yesterday' });
      await call(403, 'PUT', path, { role_id: above });
      await call(400, 'DELETE', `${path}?expected_updated_at=yesterday`);
      expect(await call(200, 'GET', path)).toEqual(
        expect.objectContaining({ name: saved.name, role_id: roleId, priority: 0 })
      );
      expect((await audited(String(saved.id))).map(({ action }) => action)).toEqual([
        'role_assignment_rule.created',
      ]);
      await call(200, 'DELETE', path);
    },
    TIMEOUT_MS
  );

  if (!options.triesRulesOut) {
    it('does not try a role rule out where the key of the domain hash cannot be read', async () => {
      const body = { context: { email: 'who@partner.example' } };
      await call(404, 'POST', `${RULES}/evaluate`, body);
      await call(404, 'POST', `${RULES}/rar_1/test`, body);
    });
    return;
  }

  it(
    'tries role rules out as sign-in applies them, the domain of an address included',
    async () => {
      const secret = await context().emailDomainHashSecret?.();
      if (!secret) throw new Error('the tenant has no key');
      const domain = `${randomUUID()}.example`;
      const email = `Who@${domain}`;
      const emailDomainHash = await generateEmailDomainHash(email, secret);
      const [byDomain, byProvider] = [await createRole(), await createRole()];
      const domainRule = await call(
        201,
        'POST',
        RULES,
        ruleFor(byDomain, {
          condition: { field: 'email_domain_hash', operator: 'eq', value: emailDomainHash },
          priority: 2,
        })
      );
      const providerRule = await call(201, 'POST', RULES, ruleFor(byProvider, { priority: 1 }));
      const provider = `idp-${byProvider}`;

      expect(
        await call(200, 'POST', `${RULES}/${String(domainRule.id)}/test`, { context: { email } })
      ).toMatchObject({
        matched: true,
        condition_results: [{ field: 'email_domain_hash', actual: emailDomainHash, matched: true }],
        would_apply_actions: [{ type: 'assign_role', role_id: byDomain }],
      });
      expect(
        await call(200, 'POST', `${RULES}/${String(domainRule.id)}/test`, {
          context: { email: 'who@elsewhere.example' },
        })
      ).toMatchObject({ matched: false, would_apply_actions: [] });
      await call(404, 'POST', `${RULES}/rar_unknown/test`, { context: {} });

      const expected = {
        matched_rules: [domainRule.id, providerRule.id],
        roles: [byDomain, byProvider],
      };
      const evaluated = await call(200, 'POST', `${RULES}/evaluate`, {
        context: { email, email_verified: true, provider_id: provider },
      });
      expect(evaluated).toMatchObject({ matched_rules: expected.matched_rules, denied: false });
      expect((evaluated.final_roles as Json[]).map((role) => role.role_id)).toEqual(expected.roles);
      expect(await atSignIn({ provider, emailDomainHash })).toEqual(expected);

      for (const rule of [domainRule, providerRule]) {
        // Trying a rule out leaves no record.
        expect((await audited(String(rule.id))).map(({ action }) => action)).toEqual([
          'role_assignment_rule.created',
        ]);
        await call(200, 'DELETE', `${RULES}/${String(rule.id)}`);
      }
      expect(
        await call(200, 'POST', `${RULES}/evaluate`, { context: { email, provider_id: provider } })
      ).toMatchObject({ matched_rules: [], final_roles: [] });
    },
    TIMEOUT_MS
  );
}

/** Whether a list holds exactly these names, in any order. */
function sameMembers(expected: string[]): (actual: unknown) => boolean {
  return (actual) =>
    Array.isArray(actual) &&
    JSON.stringify([...(actual as string[])].sort()) === JSON.stringify([...expected].sort());
}
