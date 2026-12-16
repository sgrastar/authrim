import { sqliteAdapter } from '../../../packages/ar-lib-core/src/repositories/__tests__/sqlite-core-schema';
import { createUnifiedCheckService } from '../../../packages/ar-lib-core/src/services/unified-check-service';
import type { UnifiedCheckService } from '../../../packages/ar-lib-core/src/services/unified-check-service';
import { createGroup, updateGroup } from '../../../packages/ar-lib-core/src/services/group-catalog';
import { upsertGroupMembership } from '../../../packages/ar-lib-core/src/services/group-membership';
import { assignGroupRole } from '../../../packages/ar-lib-core/src/services/group-role-assignments';
import { ReBACService } from '../../../packages/ar-lib-core/src/rebac/rebac-service';
import type { IStorageAdapter } from '../../../packages/ar-lib-core/src/storage/interfaces';
import type {
  CheckApiRequest,
  ResourceContextResolver,
  TenantPolicySettings,
} from '../../../packages/ar-lib-core/src/types/check-api';
import {
  createTenantRuleEvaluator,
  readTenantPolicyRules,
} from '../../../packages/ar-lib-policy/src/tenant-rules';
import { installFrozenNow, restoreRealClock } from '../fixtures/deterministic-clock';
import { PERMISSION_STRINGS, ROLE_NAME } from './oracles';

export const TENANT = 'tenant-eua';
export const USER = 'user-eua';
export const NOW = 1_800_000_000;
export const ROLE_ID = 'role-main';
export const SCOPE_GROUP = 'g-scope';
export const OTHER_GROUP = 'g-elsewhere';
export const DOCUMENT = 'doc-1';

const RESET_TABLES = [
  'role_assignments',
  'group_role_assignments',
  'group_memberships',
  'roles',
  '"groups"',
  'relationships',
  'relation_definitions',
  'resource_permissions',
  'policy_rules',
];

/**
 * Two long-lived executable-schema databases (the tenant's metadata and the subject's account)
 * that every case resets, since building the schema costs far more than the case itself.
 */
export class World {
  readonly meta = sqliteAdapter('core');
  readonly account = sqliteAdapter('core');

  get dbs() {
    return { metadata: this.meta.adapter, account: this.account.adapter };
  }

  begin(): void {
    installFrozenNow(NOW * 1000);
    for (const fixture of [this.meta, this.account]) {
      for (const table of RESET_TABLES) fixture.db.exec(`DELETE FROM ${table}`);
    }
    // The subject's live account: a membership or role is written only for one (K3).
    this.account.db
      .prepare(
        `INSERT INTO identity_accounts (id, tenant_id, user_id, account_type, lifecycle_state,
           registration_state, directory_publication_state, created_at, updated_at)
         VALUES (?, ?, ?, 'user', 'active', 'registered', 'active', 1, 1)
         ON CONFLICT (id) DO NOTHING`
      )
      .run(`account:${USER}`, TENANT, USER);
  }

  end(): void {
    this.restoreReads();
    this.restoreReads = () => {};
    restoreRealClock();
  }

  close(): void {
    this.meta.db.close();
    this.account.db.close();
  }

  /** A wildcard permission needs a grant tier; the matrix role has the highest tier by default. */
  addRole(permission: string, grantTier = 3, id = ROLE_ID, name = ROLE_NAME): void {
    this.meta.db
      .prepare(
        `INSERT INTO roles (id, tenant_id, name, permissions_json, grant_tier, created_at)
         VALUES (?, ?, ?, ?, ?, 1)`
      )
      .run(id, TENANT, name, JSON.stringify([permission]), grantTier);
  }

  addRoleForPerm(perm: string): void {
    this.addRole(PERMISSION_STRINGS[perm]);
  }

  assignDirect(
    scopeType: string,
    scopeTarget: string,
    expiresAt: number | null = null,
    roleId = ROLE_ID
  ): void {
    this.account.db
      .prepare(
        `INSERT INTO role_assignments (id, tenant_id, subject_id, role_id, scope_type,
           scope_target, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)`
      )
      .run(`ra-${roleId}`, TENANT, USER, roleId, scopeType, scopeTarget, expiresAt);
  }

  async group(id: string, key: string, parent?: string): Promise<void> {
    await createGroup(this.meta.adapter, TENANT, {
      id,
      groupKey: key,
      displayName: key,
      parentGroupId: parent,
    });
  }

  /** The subject's memberships cannot be read (the account database fails on them). */
  failMembershipReads(): void {
    const adapter = this.account.adapter;
    const original = adapter.query.bind(adapter);
    adapter.query = async (sql: string, params?: unknown[]) => {
      if (sql.includes('group_memberships')) throw new Error('account database unavailable');
      return original(sql, params);
    };
    this.restoreReads = () => {
      adapter.query = original;
    };
  }

  restoreReads: () => void = () => {};

  suspend(id: string): Promise<void> {
    return updateGroup(this.meta.adapter, TENANT, id, { lifecycleState: 'suspended' });
  }

  async join(groupId: string, times: { startsAt?: number; expiresAt?: number } = {}) {
    await upsertGroupMembership(this.dbs, TENANT, USER, {
      groupId,
      source: 'manual',
      ...times,
    });
  }

  async assignToGroup(
    groupId: string,
    scopeType: string,
    scopeTarget: string,
    expiresAt: number | null = null,
    roleId = ROLE_ID
  ) {
    await assignGroupRole(this.meta.adapter, TENANT, {
      groupId,
      roleId,
      scopeType: scopeType as 'global',
      scopeTarget,
      expiresAt,
    });
  }

  tuple(
    id: string,
    from: [string, string, string?],
    relation: string,
    to: [string, string],
    expiresAt: number | null = null
  ): void {
    this.meta.db
      .prepare(
        `INSERT INTO relationships (id, tenant_id, relationship_type, from_type, from_id,
           from_relation, to_type, to_id, permission_level, expires_at, is_bidirectional,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'full', ?, 0, 0, 0)`
      )
      .run(id, TENANT, relation, from[0], from[1], from[2] ?? null, to[0], to[1], expiresAt);
  }

  relationDefinition(id: string, objectType: string, relation: string, expression: unknown) {
    this.meta.db
      .prepare(
        `INSERT INTO relation_definitions (id, tenant_id, object_type, relation_name,
           definition_json, priority, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 1, 0, 0)`
      )
      .run(id, TENANT, objectType, relation, JSON.stringify(expression));
  }

  idGrant(action: string, options: { active?: boolean; expiresAt?: number | null } = {}): void {
    this.meta.db
      .prepare(
        `INSERT INTO resource_permissions (id, tenant_id, subject_type, subject_id, resource_type,
           resource_id, actions_json, expires_at, is_active, created_at, updated_at)
         VALUES ('rp-1', ?, 'user', ?, 'documents', ?, ?, ?, ?, 1, 1)`
      )
      .run(
        TENANT,
        USER,
        DOCUMENT,
        JSON.stringify([action]),
        options.expiresAt ?? null,
        options.active === false ? 0 : 1
      );
  }

  rule(
    id: string,
    effect: 'allow' | 'deny',
    priority: number,
    actions: string[],
    conditions: unknown[]
  ): void {
    this.meta.db
      .prepare(
        `INSERT INTO policy_rules (id, tenant_id, name, priority, effect, resource_types, actions,
           conditions, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '["documents"]', ?, ?, 1, 1, 1)`
      )
      .run(id, TENANT, id, priority, effect, JSON.stringify(actions), JSON.stringify(conditions));
  }

  private storage(): IStorageAdapter {
    const adapter = this.meta.adapter;
    return {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
      query: <T = unknown>(sql: string, params?: unknown[]) => adapter.query<T>(sql, params),
      execute: async (sql: string, params?: unknown[]) => {
        const result = await adapter.execute(sql, params);
        return { success: result.success, meta: { changes: result.rowsAffected, last_row_id: 0 } };
      },
    };
  }

  /**
   * The tenant's policy: its flags, and the rules read from SQL. The evaluator is built whether or
   * not the ABAC flag is on, which the route would not do: the service must not use rules of a
   * tenant that has switched attribute-based policy off, whatever it was handed.
   */
  async policy(flags: { abac: boolean; rebac: boolean }): Promise<TenantPolicySettings> {
    const { rules } = await readTenantPolicyRules(this.meta.adapter, TENANT);
    return {
      abac: flags.abac,
      verifiedAttributes: false,
      rebac: flags.rebac,
      logDecisions: false,
      evaluator: rules.length ? createTenantRuleEvaluator(rules) : undefined,
    };
  }

  checkService(options: {
    policy?: TenantPolicySettings;
    resolver?: ResourceContextResolver;
  }): UnifiedCheckService {
    const policy = options.policy ?? {
      abac: false,
      verifiedAttributes: false,
      logDecisions: false,
    };
    return createUnifiedCheckService({
      db: this.meta.adapter,
      subjectAccount: async (_tenantId, subjectId) => ({
        db: this.account.adapter,
        subjectId,
      }),
      rebacService: new ReBACService(this.storage()),
      tenantPolicy: async () => policy,
      resourceContextResolver: options.resolver,
    });
  }
}

export function request(permission: string, extra: Partial<CheckApiRequest> = {}): CheckApiRequest {
  return { subject_id: USER, tenant_id: TENANT, permission, ...extra };
}
