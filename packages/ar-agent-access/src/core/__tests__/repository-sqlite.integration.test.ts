import { recordingAdminAgentAuditWriter } from './helpers/admin-audit-writer';
import { readCurrentStreamSql } from '../../../../../test/helpers/migration-source.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  DatabaseAdapter,
  ExecuteResult,
  HealthStatus,
  PreparedStatement,
  QueryOptions,
  TransactionContext,
} from '@authrim/ar-lib-core/db/adapter';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveAgentBulkPlan } from '../bulk';
import { canonicalizeJson, sha256Base64Url } from '../canonical-json';
import {
  AdminAgentAccessRepository,
  AgentConfigurationRepository,
  AgentBaselineRepository,
  AgentBulkRepository,
} from '../repositories';

function findSqlite3(): string | null {
  try {
    return execFileSync('which', ['sqlite3'], { encoding: 'utf8' }).trim() || null;
  } catch {
    return null;
  }
}

function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Non-finite SQLite parameter');
    return String(value);
  }
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`;
  return sqlLiteral(JSON.stringify(value));
}

function bindSql(sql: string, params: unknown[] = []): string {
  let index = 0;
  const bound = sql.replaceAll('?', () => {
    if (index >= params.length) throw new TypeError('Missing SQLite parameter');
    return sqlLiteral(params[index++]);
  });
  if (index !== params.length) throw new TypeError('Unused SQLite parameter');
  return bound;
}

class SqliteCliAdapter implements DatabaseAdapter {
  constructor(
    private readonly sqlite3Path: string,
    private readonly databasePath: string
  ) {}

  private runJson<T>(sql: string): T[] {
    const output = execFileSync(this.sqlite3Path, ['-json', this.databasePath, sql], {
      encoding: 'utf8',
    }).trim();
    return output ? (JSON.parse(output) as T[]) : [];
  }

  query<T>(sql: string, params?: unknown[], _options?: QueryOptions): Promise<T[]> {
    return Promise.resolve(this.runJson<T>(bindSql(sql, params)));
  }

  async queryOne<T>(sql: string, params?: unknown[], _options?: QueryOptions): Promise<T | null> {
    return (await this.query<T>(sql, params))[0] ?? null;
  }

  execute(sql: string, params?: unknown[]): Promise<ExecuteResult> {
    const rows = this.runJson<{ rowsAffected: number }>(
      `${bindSql(sql, params)}; SELECT changes() AS rowsAffected;`
    );
    return Promise.resolve({
      rowsAffected: rows.at(-1)?.rowsAffected ?? 0,
      success: true,
    });
  }

  transaction<T>(fn: (tx: TransactionContext) => Promise<T>): Promise<T> {
    return fn({
      query: (sql, params) => this.query(sql, params),
      queryOne: (sql, params) => this.queryOne(sql, params),
      execute: (sql, params) => this.execute(sql, params),
    });
  }

  batch(statements: PreparedStatement[]): Promise<ExecuteResult[]> {
    if (statements.length === 0) return Promise.resolve([]);
    const script = [
      'BEGIN IMMEDIATE;',
      'CREATE TEMP TABLE _agent_batch_results (position INTEGER, rows_affected INTEGER);',
      ...statements.flatMap((statement, position) => [
        `${bindSql(statement.sql, statement.params)};`,
        `INSERT INTO _agent_batch_results VALUES (${position}, changes());`,
      ]),
      'COMMIT;',
      'SELECT rows_affected AS rowsAffected FROM _agent_batch_results ORDER BY position;',
    ].join('\n');
    const execution = spawnSync(this.sqlite3Path, ['-json', '-bail', this.databasePath], {
      // -bail stops at the failed statement when SQL is read from stdin; a command-line
      // SQL argument can continue through COMMIT on some SQLite CLI versions.
      input: script,
      encoding: 'utf8',
    });
    if (execution.error) throw execution.error;
    if (execution.status !== 0 || execution.stderr.trim().length > 0) {
      throw new Error(execution.stderr.trim() || `sqlite3 exited with ${execution.status}`);
    }
    const output = execution.stdout.trim();
    const rows = output ? (JSON.parse(output) as Array<{ rowsAffected: number }>) : [];
    return Promise.resolve(rows.map((row) => ({ rowsAffected: row.rowsAffected, success: true })));
  }

  isHealthy(): Promise<HealthStatus> {
    return Promise.resolve({ healthy: true, latencyMs: 0, type: 'sqlite-cli' });
  }

  getType(): string {
    return 'sqlite-cli';
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

function applyCurrentAdminStream(sqlite3Binary: string, databasePath: string): void {
  const rootCandidate = path.resolve(process.cwd(), 'migrations/admin/d1');
  const migrationDirectory = existsSync(rootCandidate)
    ? rootCandidate
    : path.resolve(process.cwd(), '../../migrations/admin/d1');
  const migrationSql = readCurrentStreamSql(migrationDirectory).join('\n');
  execFileSync(sqlite3Binary, ['-bail', databasePath], {
    encoding: 'utf8',
    input: migrationSql,
  });
}

const sqlite3Path = findSqlite3();
const describeWithSqlite = sqlite3Path ? describe : describe.skip;

describeWithSqlite('AdminAgentAccessRepository SQLite fences', () => {
  let temporaryDirectory: string;
  let adapter: SqliteCliAdapter;
  let repository: AdminAgentAccessRepository;
  let configurationRepository: AgentConfigurationRepository;

  beforeEach(() => {
    temporaryDirectory = mkdtempSync(path.join(tmpdir(), 'authrim-agent-access-'));
    const databasePath = path.join(temporaryDirectory, 'test.db');
    adapter = new SqliteCliAdapter(sqlite3Path!, databasePath);
    repository = new AdminAgentAccessRepository(adapter, recordingAdminAgentAuditWriter);
    configurationRepository = new AgentConfigurationRepository(
      adapter,
      recordingAdminAgentAuditWriter
    );
    applyCurrentAdminStream(sqlite3Path!, databasePath);
  }, 30_000);

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it('resolves a home-tenant global role for a cross-tenant Agent Grant', async () => {
    await adapter.execute(
      `INSERT INTO admin_users (id, tenant_id, email, is_active, status, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'active', 1, 1)`,
      ['admin-global', 'home-tenant', 'global@example.test']
    );
    await adapter.execute(
      `INSERT INTO admin_roles (id, tenant_id, name, permissions_json, inherits_from, is_system, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, 0, 1, 1)`,
      ['role-global', 'home-tenant', 'role_global', '["admin:agent:use","admin:clients:read"]']
    );
    await adapter.execute(
      `INSERT INTO admin_role_assignments (
         id, tenant_id, admin_user_id, admin_role_id, scope_type, scope_id, expires_at, created_at
       ) VALUES (?, ?, ?, ?, 'global', NULL, NULL, 1)`,
      ['assignment-global', 'home-tenant', 'admin-global', 'role-global']
    );

    await expect(
      repository.getActiveDelegatorPermissions('target-tenant', 'admin-global', Date.now())
    ).resolves.toEqual(['admin:agent:use', 'admin:clients:read']);
  });

  it('counts what an admin group gives the delegator, for its tenant, until the membership ends', async () => {
    await adapter.execute(
      `INSERT INTO admin_users (id, tenant_id, email, is_active, status, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'active', 1, 1)`,
      ['admin-grouped', 'home-tenant', 'grouped@example.test']
    );
    await adapter.execute(
      `INSERT INTO admin_roles (id, tenant_id, name, permissions_json, inherits_from, is_system, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, 0, 1, 1)`,
      ['role-grouped', 'home-tenant', 'role_grouped', '["admin:clients:read"]']
    );
    await adapter.execute(
      `INSERT INTO admin_groups (id, tenant_id, group_key, display_name, created_at, updated_at)
       VALUES ('group-1', 'home-tenant', 'ops', 'Ops', 1, 1)`
    );
    await adapter.execute(
      `INSERT INTO admin_group_role_grants
         (id, tenant_id, admin_group_id, admin_role_id, scope_id, created_at, updated_at)
       VALUES ('grant-1', 'home-tenant', 'group-1', 'role-grouped', 'home-tenant', 1, 1)`
    );
    await adapter.execute(
      `INSERT INTO admin_group_members (id, tenant_id, admin_group_id, admin_user_id, created_at)
       VALUES ('member-1', 'home-tenant', 'group-1', 'admin-grouped', 1)`
    );

    await expect(
      repository.getActiveDelegatorPermissions('home-tenant', 'admin-grouped', Date.now())
    ).resolves.toEqual(['admin:clients:read']);
    await expect(
      repository.getActiveDelegatorPermissions('target-tenant', 'admin-grouped', Date.now())
    ).resolves.toEqual([]);

    await adapter.execute("DELETE FROM admin_group_members WHERE id = 'member-1'");
    await expect(
      repository.getActiveDelegatorPermissions('home-tenant', 'admin-grouped', Date.now())
    ).resolves.toEqual([]);
  });

  it('does not apply a home-tenant-only assignment to another target tenant', async () => {
    await adapter.execute(
      `INSERT INTO admin_users (id, tenant_id, email, is_active, status, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'active', 1, 1)`,
      ['admin-local', 'home-tenant', 'local@example.test']
    );
    await adapter.execute(
      `INSERT INTO admin_roles (id, tenant_id, name, permissions_json, inherits_from, is_system, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, 0, 1, 1)`,
      ['role-local', 'home-tenant', 'role_local', '["admin:clients:read"]']
    );
    await adapter.execute(
      `INSERT INTO admin_role_assignments (
         id, tenant_id, admin_user_id, admin_role_id, scope_type, scope_id, expires_at, created_at
       ) VALUES (?, ?, ?, ?, 'tenant', NULL, NULL, 1)`,
      ['assignment-local', 'home-tenant', 'admin-local', 'role-local']
    );

    await expect(
      repository.getActiveDelegatorPermissions('target-tenant', 'admin-local', Date.now())
    ).resolves.toEqual([]);
    await expect(
      repository.getActiveDelegatorPermissions('home-tenant', 'admin-local', Date.now())
    ).resolves.toEqual(['admin:clients:read']);
  });

  it('applies an explicitly target-scoped home assignment only to that target tenant', async () => {
    await adapter.execute(
      `INSERT INTO admin_users (id, tenant_id, email, is_active, status, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'active', 1, 1)`,
      ['admin-targeted', 'home-tenant', 'targeted@example.test']
    );
    await adapter.execute(
      `INSERT INTO admin_roles (id, tenant_id, name, permissions_json, inherits_from, is_system, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, 0, 1, 1)`,
      ['role-targeted', 'home-tenant', 'role_targeted', '["admin:clients:read"]']
    );
    await adapter.execute(
      `INSERT INTO admin_role_assignments (
         id, tenant_id, admin_user_id, admin_role_id, scope_type, scope_id, expires_at, created_at
       ) VALUES (?, ?, ?, ?, 'tenant', ?, NULL, 1)`,
      ['assignment-targeted', 'home-tenant', 'admin-targeted', 'role-targeted', 'target-tenant']
    );

    await expect(
      repository.getActiveDelegatorPermissions('target-tenant', 'admin-targeted', Date.now())
    ).resolves.toEqual(['admin:clients:read']);
    await expect(
      repository.getActiveDelegatorPermissions('other-tenant', 'admin-targeted', Date.now())
    ).resolves.toEqual([]);
  });

  it('rejects inactive cross-tenant delegators before resolving their roles', async () => {
    await adapter.execute(
      `INSERT INTO admin_users (id, tenant_id, email, is_active, status, created_at, updated_at)
       VALUES (?, ?, ?, 0, 'suspended', 1, 1)`,
      ['admin-inactive', 'home-tenant', 'inactive@example.test']
    );

    await expect(
      repository.getActiveDelegatorPermissions('target-tenant', 'admin-inactive', Date.now())
    ).resolves.toBeNull();
  });

  async function seedCurrentGrant(): Promise<void> {
    await repository.createGrant({
      grantId: 'grant-1',
      tenantId: 'tenant-1',
      clientId: 'client-1',
      grantorId: 'grantor-1',
      delegatorId: 'admin-1',
      permissions: ['admin:users:read'],
      scopes: ['agent:read'],
      resolvedScopeConstraints: { tenantIds: ['tenant-1'] },
      consentVersion: 4,
      generation: 3,
      status: 'active',
      delegationMode: 'user_consent',
      taskSetId: 'ats-seed',
      taskSetVersion: 1,
      scopePolicyId: 'asp-seed',
      scopePolicyVersion: 1,
      resolvedTools: [
        {
          toolId: 'admin.read.users.get',
          toolName: 'get_user',
          contractVersion: '1',
          schemaDigest: 'digest',
          permissions: ['admin:users:read'],
          requiredScope: 'agent:read',
          riskLevel: 'low',
          requiresElevation: false,
        },
      ],
      accessSnapshotHash: 's'.repeat(43),
      expiresAt: 3_600_100,
      createdAt: 100,
    });
    for (const [id, type] of [
      ['consent-1', 'delegation'],
      ['consent-2', 'oauth_client'],
    ] as const) {
      await repository.upsertConsent({
        id,
        tenantId: 'tenant-1',
        type,
        grantId: 'grant-1',
        userId: 'admin-1',
        clientId: 'client-1',
        consentVersion: 4,
        scopes: ['agent:read'],
        grantedAt: 100,
      });
    }
  }

  async function createPendingFamily(): Promise<void> {
    await repository.createPendingTokenFamily({
      familyId: 'family-1',
      familyJti: 'jti-1',
      tenantId: 'tenant-1',
      grantId: 'grant-1',
      grantGeneration: 3,
      adminUserId: 'admin-1',
      clientId: 'client-1',
      consentVersion: 4,
      finalizationNonce: 'nonce-1',
      createdAt: 100,
      expiresAt: 1000,
    });
  }

  it('issues and consumes a browser-bound Admin login handoff exactly once', async () => {
    const audit = (action: string, id: string, createdAt: number) => ({
      id,
      tenantId: 'tenant-1',
      action,
      resourceType: 'admin_agent_login_handoff',
      resourceId: 'alh-1',
      severity: 'info' as const,
      actorType: 'admin_user' as const,
      actorSub: action.endsWith('created') ? 'admin-agent-authorize' : 'admin-1',
      adminUserId: action.endsWith('created') ? undefined : 'admin-1',
      metadata: { target_origin: 'https://tenant.example.com' },
      createdAt,
    });

    await repository.createLoginHandoff({
      id: 'alh-1',
      targetTenantId: 'tenant-1',
      targetOrigin: 'https://tenant.example.com',
      authorizationPath: '/oauth/admin-agent/authorize?request_uri=urn%3Atest',
      browserBindingHash: 'browser-hash',
      transitionId: 'transition-created',
      createdAt: 100,
      expiresAt: 400,
      audit: audit('agent.login_handoff.created', 'audit-created', 100),
    });

    expect(
      await repository.issueLoginHandoff({
        id: 'alh-1',
        targetTenantId: 'tenant-1',
        sourceSessionId: 'admin-session-secret',
        sourceSessionHash: 'session-hash',
        adminUserId: 'admin-1',
        codeHash: 'code-hash',
        transitionId: 'transition-issued',
        issuedAt: 200,
        expiresAt: 260,
        audit: audit('agent.login_handoff.issued', 'audit-issued', 200),
      })
    ).toBe(true);

    expect(
      await repository.issueLoginHandoff({
        id: 'alh-1',
        targetTenantId: 'tenant-1',
        sourceSessionId: 'replacement-session',
        sourceSessionHash: 'replacement-hash',
        adminUserId: 'admin-2',
        codeHash: 'replacement-code-hash',
        transitionId: 'transition-issued-replay',
        issuedAt: 201,
        expiresAt: 261,
        audit: audit('agent.login_handoff.issued', 'audit-issued-replay', 201),
      })
    ).toBe(false);

    const issued = await repository.getLoginHandoffByCodeHash('code-hash');
    expect(issued).toMatchObject({
      status: 'issued',
      browserBindingHash: 'browser-hash',
      sourceSessionId: 'admin-session-secret',
      sourceSessionHash: 'session-hash',
      adminUserId: 'admin-1',
    });

    expect(
      await repository.consumeLoginHandoff({
        id: 'alh-1',
        targetTenantId: 'tenant-1',
        codeHash: 'code-hash',
        transitionId: 'transition-wrong-parent',
        consumedAt: 219,
        targetSession: {
          id: 'target-session-wrong-parent',
          tenantId: 'tenant-home',
          adminUserId: 'admin-1',
          parentSessionId: 'attacker-session',
          parentSessionHash: 'attacker-session-hash',
          createdAt: 150,
          expiresAt: 1000,
          mfaVerifiedAt: 150,
        },
        audit: audit('agent.login_handoff.consumed', 'audit-wrong-parent', 219),
      })
    ).toBe(false);

    expect(
      await repository.consumeLoginHandoff({
        id: 'alh-1',
        targetTenantId: 'tenant-1',
        codeHash: 'code-hash',
        transitionId: 'transition-consumed',
        consumedAt: 220,
        targetSession: {
          id: 'target-session-1',
          tenantId: 'tenant-home',
          adminUserId: 'admin-1',
          parentSessionId: 'admin-session-secret',
          parentSessionHash: 'session-hash',
          createdAt: 150,
          expiresAt: 1000,
          mfaVerifiedAt: 150,
          passkeyCredentialId: 'credential-1',
        },
        audit: audit('agent.login_handoff.consumed', 'audit-consumed', 220),
      })
    ).toBe(true);
    expect(
      await repository.consumeLoginHandoff({
        id: 'alh-1',
        targetTenantId: 'tenant-1',
        codeHash: 'code-hash',
        transitionId: 'transition-consumed-replay',
        consumedAt: 221,
        targetSession: {
          id: 'target-session-replay',
          tenantId: 'tenant-home',
          adminUserId: 'admin-1',
          parentSessionId: 'admin-session-secret',
          parentSessionHash: 'session-hash',
          createdAt: 150,
          expiresAt: 1000,
          mfaVerifiedAt: 150,
        },
        audit: audit('agent.login_handoff.consumed', 'audit-consumed-replay', 221),
      })
    ).toBe(false);

    expect(await repository.getLoginHandoffById('alh-1')).toMatchObject({
      status: 'consumed',
      sourceSessionId: undefined,
      sourceSessionHash: 'session-hash',
      codeHash: 'code-hash',
    });
    const audits = await adapter.query<{ action: string }>(
      'SELECT action FROM admin_audit_log ORDER BY created_at'
    );
    expect(audits.map(({ action }) => action)).toEqual([
      'agent.login_handoff.created',
      'agent.login_handoff.issued',
      'agent.login_handoff.consumed',
    ]);
    expect(
      await adapter.query<{
        id: string;
        parent_session_id: string;
        derived_target_tenant_id: string;
        passkey_verified_at: number;
        passkey_credential_id: string;
      }>(
        `SELECT id, parent_session_id, derived_target_tenant_id, passkey_verified_at,
                passkey_credential_id FROM admin_sessions`
      )
    ).toEqual([
      {
        id: 'target-session-1',
        parent_session_id: 'admin-session-secret',
        derived_target_tenant_id: 'tenant-1',
        // The handoff session carries the source session's passkey evidence, not a new one.
        passkey_verified_at: 150,
        passkey_credential_id: 'credential-1',
      },
    ]);
  });

  it('creates a Grant and its admin audit atomically and lists the persisted contract', async () => {
    await repository.createGrantWithAudit({
      grant: {
        grantId: 'grant-created',
        tenantId: 'tenant-1',
        clientId: 'client-created',
        grantorId: 'grantor-1',
        delegatorId: 'delegator-1',
        permissions: ['admin:users:read'],
        scopes: ['agent:read'],
        authorizationDetails: [{ type: 'authrim_admin_agent' }],
        resolvedScopeConstraints: { tenantIds: ['tenant-1'], maxPerCall: 50 },
        purpose: 'integration test',
        consentVersion: 1,
        generation: 1,
        status: 'active',
        delegationMode: 'user_consent',
        taskSetId: 'ats-read-only',
        taskSetVersion: 1,
        scopePolicyId: 'asp-tenant-1',
        scopePolicyVersion: 1,
        resolvedTools: [
          {
            toolId: 'admin.read.users.get',
            toolName: 'get_user',
            contractVersion: '1',
            schemaDigest: 'digest',
            permissions: ['admin:users:read'],
            requiredScope: 'agent:read',
            riskLevel: 'low',
            requiresElevation: false,
          },
        ],
        accessSnapshotHash: 'a'.repeat(43),
        expiresAt: 3_600_100,
        createdAt: 100,
      },
      audit: {
        id: 'audit-created',
        tenantId: 'tenant-1',
        adminUserId: 'grantor-1',
        action: 'agent.grant.created',
        resourceType: 'admin_agent_grant',
        resourceId: 'grant-created',
        severity: 'info',
        actorType: 'admin_user',
        actorSub: 'admin_user:grantor-1',
        grantId: 'grant-created',
        metadata: {},
        createdAt: 100,
      },
    });

    await expect(repository.getGrantRecord('tenant-1', 'grant-created')).resolves.toMatchObject({
      grantId: 'grant-created',
      authorizationDetails: [{ type: 'authrim_admin_agent' }],
      purpose: 'integration test',
      resolvedScopeConstraints: { tenantIds: ['tenant-1'], maxPerCall: 50 },
    });
    await expect(repository.listGrants({ tenantId: 'tenant-1' })).resolves.toMatchObject({
      total: 1,
      grants: [{ grantId: 'grant-created' }],
    });
    await expect(repository.listGrantAudit('tenant-1', 'grant-created')).resolves.toMatchObject([
      { id: 'audit-created', action: 'agent.grant.created', metadata: {} },
    ]);
    await expect(
      adapter.queryOne<{ count: number }>(
        `SELECT COUNT(*) AS count FROM admin_audit_log WHERE id = 'audit-created'`
      )
    ).resolves.toEqual({ count: 1 });
  });

  it('atomically creates a Mode B Grant, both authorization records, and audit evidence', async () => {
    const consentBase = {
      tenantId: 'tenant-1',
      grantId: 'grant-mode-b',
      userId: 'delegator-1',
      clientId: 'client-mode-b',
      consentVersion: 1,
      scopes: ['agent:read'] as const,
      grantedAt: 100,
    };
    await repository.createGrantWithPreauthorization({
      grant: {
        grantId: 'grant-mode-b',
        tenantId: 'tenant-1',
        clientId: 'client-mode-b',
        machinePrincipalId: 'amp-1',
        grantorId: 'grantor-1',
        delegatorId: 'delegator-1',
        permissions: ['admin:users:read'],
        scopes: ['agent:read'],
        resolvedScopeConstraints: { tenantIds: ['tenant-1'] },
        consentVersion: 1,
        generation: 1,
        status: 'active',
        delegationMode: 'admin_pre_authorized',
        taskSetId: 'ats-read-only',
        taskSetVersion: 1,
        scopePolicyId: 'asp-tenant-1',
        scopePolicyVersion: 1,
        resolvedTools: [
          {
            toolId: 'admin.read.users.get',
            toolName: 'get_user',
            contractVersion: '1',
            schemaDigest: 'digest',
            permissions: ['admin:users:read'],
            requiredScope: 'agent:read',
            riskLevel: 'low',
            requiresElevation: false,
          },
        ],
        accessSnapshotHash: 'b'.repeat(43),
        expiresAt: 3_600_100,
        createdAt: 100,
      },
      delegationConsent: { ...consentBase, id: 'consent-mode-b-1', type: 'delegation' },
      oauthClientConsent: { ...consentBase, id: 'consent-mode-b-2', type: 'oauth_client' },
      audit: {
        id: 'audit-mode-b-grant',
        tenantId: 'tenant-1',
        adminUserId: 'grantor-1',
        action: 'agent.grant.created',
        resourceType: 'admin_agent_grant',
        resourceId: 'grant-mode-b',
        severity: 'info',
        actorType: 'admin_user',
        actorSub: 'admin_user:grantor-1',
        grantId: 'grant-mode-b',
        metadata: {},
        createdAt: 100,
      },
      consentAudit: {
        id: 'audit-mode-b-consent',
        tenantId: 'tenant-1',
        adminUserId: 'grantor-1',
        action: 'agent.consent.granted',
        resourceType: 'admin_agent_grant',
        resourceId: 'grant-mode-b',
        severity: 'info',
        actorType: 'admin_user',
        actorSub: 'admin_user:grantor-1',
        grantId: 'grant-mode-b',
        metadata: { authorization_basis: 'admin_pre_authorized' },
        createdAt: 100,
      },
    });

    await expect(
      repository.hasCurrentConsent('tenant-1', 'grant-mode-b', 'delegator-1', 'client-mode-b', 1)
    ).resolves.toBe(true);
    await expect(repository.listGrantAudit('tenant-1', 'grant-mode-b')).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'agent.grant.created' }),
        expect.objectContaining({ action: 'agent.consent.granted' }),
      ])
    );
  });

  it('creates and scope-updates one system-managed self-service authorization atomically', async () => {
    const readTool = {
      toolId: 'admin.read.clients.list',
      toolName: 'list_clients',
      contractVersion: '1',
      schemaDigest: 'read-digest',
      permissions: ['admin:clients:read'],
      requiredScope: 'agent:read' as const,
      riskLevel: 'low' as const,
      requiresElevation: false,
    };
    const policy = {
      tenantIds: ['tenant-1'],
      environmentIds: [],
      domains: [],
      resourceIds: [],
      selectors: [],
      allowedFields: [],
      piiMode: 'masked' as const,
      maxPerCall: 50,
      maxPlanOperations: 25,
      maxBulkTenants: 1,
    };
    const taskResolved1 = {
      catalogVersion: 'catalog-v1',
      tools: [readTool],
      permissions: ['admin:clients:read'],
    };
    const taskDigest1 = await sha256Base64Url(canonicalizeJson(taskResolved1));
    const policyDigest = await sha256Base64Url(canonicalizeJson(policy));
    const accessHash1 = await sha256Base64Url(
      canonicalizeJson({
        purpose: 'authrim-agent-self-service-snapshot-v1',
        tenant_id: 'tenant-1',
        admin_user_id: 'admin-1',
        client_id: 'client-self-service',
        grant_id: 'grant-self-service',
        expires_at: 3_600_100,
        scopes: ['agent:read'],
        task_set: { id: 'system-task-1', version: 1, digest: taskDigest1 },
        scope_policy: { id: 'system-policy-1', version: 1, digest: policyDigest },
        tools: [readTool],
      } as never)
    );
    const consentBase = {
      tenantId: 'tenant-1',
      grantId: 'grant-self-service',
      userId: 'admin-1',
      clientId: 'client-self-service',
      consentVersion: 1,
      scopes: ['agent:read'] as const,
      grantedAt: 100,
    };
    const auditBase = {
      tenantId: 'tenant-1',
      adminUserId: 'admin-1',
      resourceType: 'admin_agent_grant',
      resourceId: 'grant-self-service',
      severity: 'info' as const,
      actorType: 'admin_user' as const,
      actorSub: 'admin_user:admin-1',
      grantId: 'grant-self-service',
      createdAt: 100,
    };
    const initialAuthorization = {
      grant: {
        grantId: 'grant-self-service',
        tenantId: 'tenant-1',
        clientId: 'client-self-service',
        grantorId: 'admin-1',
        delegatorId: 'admin-1',
        permissions: ['admin:clients:read'],
        scopes: ['agent:read'],
        authorizationDetails: [{ type: 'authrim_admin_agent', max_subjects_per_call: 50 }],
        resolvedScopeConstraints: {
          tenantIds: ['tenant-1'],
          piiMode: 'masked',
          maxPerCall: 50,
          maxPerPlan: 25,
          maxPerBulkPlan: 1,
        },
        consentVersion: 1,
        generation: 1,
        status: 'active',
        delegationMode: 'user_consent',
        taskSetId: 'system-task-1',
        taskSetVersion: 1,
        scopePolicyId: 'system-policy-1',
        scopePolicyVersion: 1,
        resolvedTools: [readTool],
        accessSnapshotHash: accessHash1,
        purpose: 'interactive_self_service',
        managementMode: 'system_managed',
        expiresAt: 3_600_100,
        createdAt: 100,
      },
      taskSet: {
        id: 'system-task-1',
        version: 1,
        digest: taskDigest1,
        resolved: {
          ...taskResolved1,
          digest: taskDigest1,
        },
      },
      scopePolicy: {
        id: 'system-policy-1',
        version: 1,
        digest: policyDigest,
        definition: policy,
        selectorCatalogVersion: 'selectors-v1',
      },
      delegationConsent: { ...consentBase, id: 'self-consent-1', type: 'delegation' },
      oauthClientConsent: { ...consentBase, id: 'self-consent-2', type: 'oauth_client' },
      audit: {
        ...auditBase,
        id: 'self-audit-create',
        action: 'agent.grant.created',
        metadata: { management_mode: 'system_managed' },
      },
      consentAudit: {
        ...auditBase,
        id: 'self-audit-consent',
        action: 'agent.consent.granted',
        metadata: { scopes: ['agent:read'] },
      },
    } satisfies Parameters<AdminAgentAccessRepository['createSelfServiceAuthorization']>[0];
    await repository.createSelfServiceAuthorization(initialAuthorization);
    await repository.createSelfServiceAuthorization(initialAuthorization);
    await expect(
      repository.createSelfServiceAuthorization({
        ...initialAuthorization,
        delegationConsent: {
          ...initialAuthorization.delegationConsent,
          grantedAt: initialAuthorization.delegationConsent.grantedAt + 1,
        },
      })
    ).rejects.toThrow();
    await expect(
      adapter.queryOne<{ granted_at: number }>(
        `SELECT granted_at FROM agent_baseline_assignments
         WHERE record_kind = 'agent_consent' AND grant_id = 'grant-self-service' AND consent_type = 'delegation'`
      )
    ).resolves.toEqual({ granted_at: 100 });
    await repository.createPendingTokenFamily({
      familyId: 'self-family-1',
      familyJti: 'self-jti-1',
      tenantId: 'tenant-1',
      grantId: 'grant-self-service',
      grantGeneration: 1,
      adminUserId: 'admin-1',
      clientId: 'client-self-service',
      consentVersion: 1,
      finalizationNonce: 'self-nonce-1',
      createdAt: 110,
      expiresAt: 1000,
    });
    const userTool = {
      toolId: 'admin.read.users.get',
      toolName: 'get_user',
      contractVersion: '1',
      schemaDigest: 'user-digest',
      permissions: ['admin:users:read'],
      requiredScope: 'agent:user-data:read' as const,
      riskLevel: 'low' as const,
      requiresElevation: false,
    };
    const replacementConsent = {
      ...consentBase,
      consentVersion: 2,
      scopes: ['agent:read', 'agent:user-data:read'] as const,
      grantedAt: 200,
    };
    const taskResolved2 = {
      catalogVersion: 'catalog-v1',
      tools: [readTool, userTool],
      permissions: ['admin:clients:read', 'admin:users:read'],
    };
    const taskDigest2 = await sha256Base64Url(canonicalizeJson(taskResolved2));
    const replacementPolicy = { ...policy, maxPerCall: 2 };
    const replacementPolicyDigest = await sha256Base64Url(canonicalizeJson(replacementPolicy));
    const accessHash2 = await sha256Base64Url(
      canonicalizeJson({
        purpose: 'authrim-agent-self-service-snapshot-v1',
        tenant_id: 'tenant-1',
        admin_user_id: 'admin-1',
        client_id: 'client-self-service',
        grant_id: 'grant-self-service',
        expires_at: 3_600_200,
        scopes: ['agent:read', 'agent:user-data:read'],
        task_set: { id: 'system-task-2', version: 1, digest: taskDigest2 },
        scope_policy: { id: 'system-policy-2', version: 1, digest: replacementPolicyDigest },
        tools: [readTool, userTool],
      } as never)
    );
    const replacement = {
      grant: {
        grantId: 'grant-self-service',
        tenantId: 'tenant-1',
        clientId: 'client-self-service',
        grantorId: 'admin-1',
        delegatorId: 'admin-1',
        permissions: ['admin:clients:read', 'admin:users:read'],
        scopes: ['agent:read', 'agent:user-data:read'],
        authorizationDetails: [{ type: 'authrim_admin_agent', max_subjects_per_call: 2 }],
        resolvedScopeConstraints: {
          tenantIds: ['tenant-1'],
          piiMode: 'masked',
          maxPerCall: 2,
          maxPerPlan: 25,
          maxPerBulkPlan: 1,
        },
        consentVersion: 2,
        generation: 2,
        status: 'active',
        delegationMode: 'user_consent',
        taskSetId: 'system-task-2',
        taskSetVersion: 1,
        scopePolicyId: 'system-policy-2',
        scopePolicyVersion: 1,
        resolvedTools: [readTool, userTool],
        accessSnapshotHash: accessHash2,
        purpose: 'interactive_self_service',
        managementMode: 'system_managed',
        expiresAt: 3_600_200,
        createdAt: 200,
      },
      expectedGeneration: 1,
      transitionId: 'self-transition-2',
      outboxId: 'outbox_self-transition-2',
      taskSet: {
        id: 'system-task-2',
        version: 1,
        digest: taskDigest2,
        resolved: {
          ...taskResolved2,
          digest: taskDigest2,
        },
      },
      scopePolicy: {
        id: 'system-policy-2',
        version: 1,
        digest: replacementPolicyDigest,
        definition: replacementPolicy,
        selectorCatalogVersion: 'selectors-v1',
      },
      delegationConsent: {
        ...replacementConsent,
        id: 'self-consent-3',
        type: 'delegation',
      },
      oauthClientConsent: {
        ...replacementConsent,
        id: 'self-consent-4',
        type: 'oauth_client',
      },
      grantAudit: {
        ...auditBase,
        id: 'self-transition-2',
        action: 'agent.grant.updated',
        metadata: { scopes: replacementConsent.scopes },
        createdAt: 200,
      },
      consentAudit: {
        ...auditBase,
        id: 'self-audit-consent-2',
        action: 'agent.consent.granted',
        metadata: { scopes: replacementConsent.scopes },
        createdAt: 200,
      },
    } satisfies Parameters<AdminAgentAccessRepository['replaceSelfServiceAuthorization']>[0];
    await expect(repository.replaceSelfServiceAuthorization(replacement)).resolves.toEqual({
      familyCount: 1,
    });
    await expect(repository.replaceSelfServiceAuthorization(replacement)).resolves.toEqual({
      familyCount: 1,
    });
    await expect(
      repository.replaceSelfServiceAuthorization({ ...replacement, outboxId: 'outbox_other' })
    ).rejects.toThrow('outbox must be transition-bound');
    await expect(
      repository.replaceSelfServiceAuthorization({
        ...replacement,
        grant: {
          ...replacement.grant,
          authorizationDetails: [
            { type: 'authrim_admin_agent', max_subjects_per_call: 2 },
            { type: 'authrim_admin_agent', max_subjects_per_call: 2 },
          ],
        },
      })
    ).rejects.toThrow('changed during consent');
    const differentExpiryHash = await sha256Base64Url(
      canonicalizeJson({
        purpose: 'authrim-agent-self-service-snapshot-v1',
        tenant_id: 'tenant-1',
        admin_user_id: 'admin-1',
        client_id: 'client-self-service',
        grant_id: 'grant-self-service',
        expires_at: 3_600_201,
        scopes: ['agent:read', 'agent:user-data:read'],
        task_set: { id: 'system-task-2', version: 1, digest: taskDigest2 },
        scope_policy: { id: 'system-policy-2', version: 1, digest: replacementPolicyDigest },
        tools: [readTool, userTool],
      } as never)
    );
    await expect(
      repository.replaceSelfServiceAuthorization({
        ...replacement,
        grant: {
          ...replacement.grant,
          expiresAt: 3_600_201,
          accessSnapshotHash: differentExpiryHash,
        },
      })
    ).rejects.toThrow('changed during consent');
    await expect(
      repository.replaceSelfServiceAuthorization({
        ...replacement,
        delegationConsent: {
          ...replacement.delegationConsent,
          grantedAt: replacement.delegationConsent.grantedAt + 1,
        },
      })
    ).rejects.toThrow();
    await expect(
      adapter.queryOne<{ granted_at: number }>(
        `SELECT granted_at FROM agent_baseline_assignments
         WHERE record_kind = 'agent_consent' AND grant_id = 'grant-self-service' AND consent_type = 'delegation'`
      )
    ).resolves.toEqual({ granted_at: 200 });

    await expect(repository.getGrant('tenant-1', 'grant-self-service')).resolves.toMatchObject({
      generation: 2,
      consentVersion: 2,
      scopes: ['agent:read', 'agent:user-data:read'],
      authorizationDetails: [{ type: 'authrim_admin_agent', max_subjects_per_call: 2 }],
      resolvedScopeConstraints: expect.objectContaining({ maxPerCall: 2 }),
      taskSetId: 'system-task-2',
    });
    await expect(
      repository.getGrantRecord('tenant-1', 'grant-self-service')
    ).resolves.toMatchObject({ managementMode: 'system_managed' });
    await expect(
      adapter.queryOne<{ management_mode: string }>(
        `SELECT management_mode FROM agent_policy_definitions
         WHERE policy_kind = 'task_set' AND tenant_id = 'tenant-1' AND id = 'system-task-2'`
      )
    ).resolves.toEqual({ management_mode: 'system_managed' });
    await expect(configurationRepository.listTaskSets('tenant-1')).resolves.toEqual([]);
    await expect(configurationRepository.listScopePolicies('tenant-1')).resolves.toEqual([]);
    await expect(
      configurationRepository.getTaskSet('tenant-1', 'system-task-2')
    ).resolves.toMatchObject({ managementMode: 'system_managed' });
    await expect(
      configurationRepository.getScopePolicy('tenant-1', 'system-policy-2')
    ).resolves.toMatchObject({ managementMode: 'system_managed' });
    await expect(
      adapter.queryOne<{ management_mode: string }>(
        `SELECT management_mode FROM agent_policy_definitions
         WHERE policy_kind = 'scope_policy' AND tenant_id = 'tenant-1' AND id = 'system-policy-2'`
      )
    ).resolves.toEqual({ management_mode: 'system_managed' });
    await expect(
      adapter.queryOne<{ status: string; revocation_outbox_id: string }>(
        `SELECT status, revocation_outbox_id FROM admin_agent_token_families
         WHERE family_id = 'self-family-1'`
      )
    ).resolves.toEqual({
      status: 'revocation_pending',
      revocation_outbox_id: 'outbox_self-transition-2',
    });
  });

  it('finalizes only while Grant generation and both consents remain current', async () => {
    await seedCurrentGrant();
    await createPendingFamily();
    await expect(
      repository.finalizeTokenFamily({
        familyId: 'family-1',
        finalizationNonce: 'nonce-1',
        tenantId: 'tenant-1',
        grantId: 'grant-1',
        grantGeneration: 3,
        adminUserId: 'admin-1',
        clientId: 'client-1',
        consentVersion: 4,
        now: 200,
      })
    ).resolves.toBe(true);
    await expect(
      adapter.queryOne<{ status: string }>(
        'SELECT status FROM admin_agent_token_families WHERE family_id = ?',
        ['family-1']
      )
    ).resolves.toEqual({ status: 'active' });
  });

  it('updates a Grant and invalidates consent and old token families in one batch', async () => {
    await seedCurrentGrant();
    await createPendingFamily();
    await repository.finalizeTokenFamily({
      familyId: 'family-1',
      finalizationNonce: 'nonce-1',
      tenantId: 'tenant-1',
      grantId: 'grant-1',
      grantGeneration: 3,
      adminUserId: 'admin-1',
      clientId: 'client-1',
      consentVersion: 4,
      now: 110,
    });

    await expect(
      repository.updateGrantAndQueueTokenRevocation({
        tenantId: 'tenant-1',
        grantId: 'grant-1',
        clientId: 'client-1',
        expectedGeneration: 3,
        permissions: ['admin:users:read'],
        scopes: ['agent:read'],
        resolvedScopeConstraints: { tenantIds: ['tenant-1'] },
        purpose: 'updated',
        expiresAt: 3_600_120,
        outboxId: 'outbox-update',
        now: 120,
        audit: {
          id: 'audit-update',
          tenantId: 'tenant-1',
          adminUserId: 'grantor-1',
          action: 'agent.grant.updated',
          resourceType: 'admin_agent_grant',
          resourceId: 'grant-1',
          severity: 'warn',
          actorType: 'admin_user',
          actorSub: 'admin_user:grantor-1',
          grantId: 'grant-1',
          metadata: { permissions: ['admin:users:read'] },
          createdAt: 120,
        },
      })
    ).resolves.toEqual({ familyCount: 1, nextGeneration: 4, nextConsentVersion: 5 });
    await expect(repository.getGrantRecord('tenant-1', 'grant-1')).resolves.toMatchObject({
      generation: 4,
      consentVersion: 5,
      permissions: ['admin:users:read'],
      purpose: 'updated',
    });
    await expect(
      adapter.queryOne<{ status: string }>(
        `SELECT status FROM admin_agent_token_families WHERE family_id = 'family-1'`
      )
    ).resolves.toEqual({ status: 'revocation_pending' });
    await expect(
      adapter.queryOne<{ active: number }>(
        `SELECT COUNT(*) AS active FROM agent_baseline_assignments
         WHERE record_kind = 'agent_consent' AND revoked_at IS NULL`
      )
    ).resolves.toEqual({ active: 0 });
  });

  it('leaves the family pending when Grant generation changed before finalization', async () => {
    await seedCurrentGrant();
    await createPendingFamily();
    await adapter.execute('UPDATE admin_agent_grants SET generation = 4 WHERE id = ?', ['grant-1']);
    await expect(
      repository.finalizeTokenFamily({
        familyId: 'family-1',
        finalizationNonce: 'nonce-1',
        tenantId: 'tenant-1',
        grantId: 'grant-1',
        grantGeneration: 3,
        adminUserId: 'admin-1',
        clientId: 'client-1',
        consentVersion: 4,
        now: 200,
      })
    ).resolves.toBe(false);
    await expect(
      adapter.queryOne<{ status: string }>(
        'SELECT status FROM admin_agent_token_families WHERE family_id = ?',
        ['family-1']
      )
    ).resolves.toEqual({ status: 'pending_finalization' });
  });

  it('resumes a suspended Grant without restoring revoked consent', async () => {
    await seedCurrentGrant();
    await repository.invalidateGrantAndQueueTokenRevocation({
      tenantId: 'tenant-1',
      grantId: 'grant-1',
      clientId: 'client-1',
      expectedGeneration: 3,
      status: 'suspended',
      reason: 'admin',
      outboxId: 'outbox-suspend',
      now: 200,
      audit: {
        id: 'audit-suspend',
        tenantId: 'tenant-1',
        adminUserId: 'admin-1',
        action: 'agent.grant.suspended',
        resourceType: 'admin_agent_grant',
        resourceId: 'grant-1',
        severity: 'warn',
        actorType: 'admin_user',
        actorSub: 'admin_user:admin-1',
        grantId: 'grant-1',
        metadata: {},
        createdAt: 200,
      },
    });
    const input = {
      tenantId: 'tenant-1',
      grantId: 'grant-1',
      clientId: 'client-1',
      expectedGeneration: 4,
      transitionId: 'audit-resume',
      expiresAt: 2_592_000_300,
      now: 300,
      audit: {
        id: 'audit-resume',
        tenantId: 'tenant-1',
        adminUserId: 'admin-1',
        action: 'agent.grant.resumed',
        resourceType: 'admin_agent_grant',
        resourceId: 'grant-1',
        severity: 'warn',
        actorType: 'admin_user',
        actorSub: 'admin_user:admin-1',
        grantId: 'grant-1',
        metadata: { consent_required: true },
        createdAt: 300,
      },
    } satisfies Parameters<AdminAgentAccessRepository['resumeGrantWithAudit']>[0];
    await expect(repository.resumeGrantWithAudit(input)).resolves.toBe(true);
    await expect(repository.resumeGrantWithAudit(input)).resolves.toBe(true);
    await expect(repository.getGrant('tenant-1', 'grant-1')).resolves.toMatchObject({
      status: 'active',
      generation: 4,
      consentVersion: 5,
      expiresAt: 2_592_000_300,
    });
    await expect(
      adapter.queryOne<{ active: number }>(
        "SELECT COUNT(*) AS active FROM agent_baseline_assignments WHERE record_kind = 'agent_consent' AND revoked_at IS NULL"
      )
    ).resolves.toEqual({ active: 0 });
  });

  it('revokes OAuth client consent and old families while leaving the Grant active', async () => {
    await seedCurrentGrant();
    await createPendingFamily();
    const input = {
      consentId: 'consent-2',
      tenantId: 'tenant-1',
      userId: 'admin-1',
      grantId: 'grant-1',
      clientId: 'client-1',
      grantGeneration: 3,
      outboxId: 'transition-consent',
      now: 200,
      audit: {
        id: 'transition-consent',
        tenantId: 'tenant-1',
        adminUserId: 'admin-1',
        action: 'agent.consent.oauth_client.revoked',
        resourceType: 'agent_consent',
        resourceId: 'consent-2',
        severity: 'warn',
        actorType: 'admin_user',
        actorSub: 'admin_user:admin-1',
        grantId: 'grant-1',
        metadata: {},
        createdAt: 200,
      },
    } satisfies Parameters<
      AdminAgentAccessRepository['revokeOauthClientConsentAndQueueTokenRevocation']
    >[0];
    await expect(
      repository.revokeOauthClientConsentAndQueueTokenRevocation(input)
    ).resolves.toEqual({ familyCount: 1 });
    await expect(
      repository.revokeOauthClientConsentAndQueueTokenRevocation(input)
    ).resolves.toEqual({ familyCount: 1 });
    await expect(repository.getGrant('tenant-1', 'grant-1')).resolves.toMatchObject({
      status: 'active',
      generation: 3,
    });
    const consents = await repository.listUserConsents('tenant-1', 'admin-1');
    expect(consents.find((consent) => consent.type === 'delegation')?.revokedAt).toBeUndefined();
    expect(consents.find((consent) => consent.type === 'oauth_client')?.revokedReason).toBe('user');
  });

  it('atomically invalidates a Grant, snapshots families, queues revocation, and audits', async () => {
    await seedCurrentGrant();
    await createPendingFamily();
    const invalidation = {
      tenantId: 'tenant-1',
      grantId: 'grant-1',
      clientId: 'client-1',
      expectedGeneration: 3,
      status: 'revoked',
      reason: 'grant_revoked',
      outboxId: 'outbox-1',
      now: 200,
      audit: {
        id: 'audit-1',
        tenantId: 'tenant-1',
        adminUserId: 'admin-1',
        action: 'agent.grant.revoked',
        resourceType: 'agent_grant',
        resourceId: 'grant-1',
        severity: 'critical',
        actorType: 'admin_user',
        actorSub: 'admin_user:admin-1',
        metadata: {},
        createdAt: 200,
      },
    } satisfies Parameters<AdminAgentAccessRepository['invalidateGrantAndQueueTokenRevocation']>[0];

    await expect(repository.invalidateGrantAndQueueTokenRevocation(invalidation)).resolves.toEqual({
      familyCount: 1,
      nextGeneration: 4,
    });
    await expect(repository.invalidateGrantAndQueueTokenRevocation(invalidation)).resolves.toEqual({
      familyCount: 1,
      nextGeneration: 4,
    });

    await expect(
      adapter.queryOne<{
        generation: number;
        consent_version: number;
        status: string;
        last_mutation_id: string;
      }>(
        `SELECT generation, consent_version, status, last_mutation_id
         FROM admin_agent_grants WHERE id = 'grant-1'`
      )
    ).resolves.toEqual({
      generation: 4,
      consent_version: 5,
      status: 'revoked',
      last_mutation_id: 'outbox-1',
    });
    await expect(
      adapter.queryOne<{ payload_json: string }>(
        `SELECT payload_json FROM admin_event_outbox
         WHERE topic = 'agent.token_revocation' AND id = 'outbox-1'`
      )
    ).resolves.toEqual({
      payload_json: '{"client_id":"client-1","reason":"grant_revoked"}',
    });
    await expect(
      repository.claimTokenRevocationOutbox({
        outboxId: 'outbox-1',
        ownerId: 'worker-1',
        now: 250,
        leaseExpiresAt: 500,
      })
    ).resolves.toMatchObject({
      id: 'outbox-1',
      clientId: 'client-1',
      familyIds: ['family-1'],
      familyJtis: ['jti-1'],
      reason: 'grant_revoked',
    });
    await expect(
      adapter.queryOne<{ status: string; revocation_outbox_id: string }>(
        `SELECT status, revocation_outbox_id FROM admin_agent_token_families
         WHERE family_id = 'family-1'`
      )
    ).resolves.toEqual({ status: 'revocation_pending', revocation_outbox_id: 'outbox-1' });
    await expect(
      adapter.queryOne<{ count: number }>(
        `SELECT COUNT(*) AS count FROM admin_audit_log WHERE id = 'audit-1'`
      )
    ).resolves.toEqual({ count: 1 });
  });

  it('leaves every dependent row unchanged when the Grant generation CAS loses', async () => {
    await seedCurrentGrant();
    await createPendingFamily();

    await expect(
      repository.invalidateGrantAndQueueTokenRevocation({
        tenantId: 'tenant-1',
        grantId: 'grant-1',
        clientId: 'client-1',
        expectedGeneration: 2,
        status: 'suspended',
        reason: 'grant_updated',
        outboxId: 'outbox-stale',
        now: 200,
        audit: {
          id: 'audit-stale',
          tenantId: 'tenant-1',
          action: 'agent.grant.suspended',
          resourceType: 'agent_grant',
          resourceId: 'grant-1',
          severity: 'warning',
          actorType: 'system',
          actorSub: 'system:test',
          metadata: {},
          createdAt: 200,
        },
      })
    ).rejects.toThrow('Agent Grant changed before invalidation');

    await expect(
      adapter.queryOne<{ generation: number; status: string }>(
        `SELECT generation, status FROM admin_agent_grants WHERE id = 'grant-1'`
      )
    ).resolves.toEqual({ generation: 3, status: 'active' });
    await expect(
      adapter.queryOne<{ revoked_at: number | null }>(
        `SELECT revoked_at FROM agent_baseline_assignments
         WHERE record_kind = 'agent_consent' AND id = 'consent-1'`
      )
    ).resolves.toEqual({ revoked_at: null });
    await expect(
      adapter.queryOne<{ status: string }>(
        `SELECT status FROM admin_agent_token_families WHERE family_id = 'family-1'`
      )
    ).resolves.toEqual({ status: 'pending_finalization' });
    await expect(
      adapter.queryOne<{ count: number }>(
        `SELECT COUNT(*) AS count FROM admin_event_outbox WHERE topic = 'agent.token_revocation'`
      )
    ).resolves.toEqual({ count: 0 });
    await expect(
      adapter.queryOne<{ count: number }>('SELECT COUNT(*) AS count FROM admin_audit_log')
    ).resolves.toEqual({ count: 0 });
  });

  it('commits a stale elevation terminal transition and its audit as one guarded batch', async () => {
    await adapter.execute(
      `INSERT INTO agent_auth_sessions (
        id, session_kind, tenant_id, grant_id, status, active_uniqueness_key,
        execution_lease_expires_at, execution_attempt, execution_fence,
        payload_json, expires_at, created_at, updated_at
      ) VALUES (
        'challenge-1', 'elevation_challenge', 'tenant-1', 'grant-1', 'executing', 'active',
        150, 2, 4,
        '{"tool_schema_version":"1","args_envelope":"env","confirm_summary_redacted":"sum","payload_key_version":"k1"}',
        500, 100, 100
      )`
    );
    const audit = {
      id: 'audit-reconcile',
      tenantId: 'tenant-1',
      action: 'agent.elevation.indeterminate',
      resourceType: 'agent_elevation_challenge',
      resourceId: 'challenge-1',
      severity: 'warning' as const,
      actorType: 'system' as const,
      actorSub: 'system:test-reconciler',
      grantId: 'grant-1',
      elevationId: 'challenge-1',
      metadata: {},
      createdAt: 201,
    };

    await expect(
      repository.reconcileStaleElevation({
        tenantId: 'tenant-1',
        challengeId: 'challenge-1',
        expectedAttempt: 2,
        expectedFence: 4,
        staleBefore: 200,
        status: 'indeterminate',
        reconciledAt: 201,
        audit,
      })
    ).resolves.toBe(true);
    // D1Adapter may retry a batch after an ambiguous transport error. Exact replay is safe.
    await expect(
      repository.reconcileStaleElevation({
        tenantId: 'tenant-1',
        challengeId: 'challenge-1',
        expectedAttempt: 2,
        expectedFence: 4,
        staleBefore: 200,
        status: 'indeterminate',
        reconciledAt: 201,
        audit,
      })
    ).resolves.toBe(true);
    await expect(
      adapter.queryOne<{ status: string; last_transition_id: string }>(
        `SELECT status, last_transition_id FROM agent_auth_sessions
         WHERE session_kind = 'elevation_challenge' AND id = 'challenge-1'`
      )
    ).resolves.toEqual({ status: 'indeterminate', last_transition_id: 'audit-reconcile' });
    await expect(
      adapter.queryOne<{ count: number }>(
        `SELECT COUNT(*) AS count FROM admin_audit_log WHERE id = 'audit-reconcile'`
      )
    ).resolves.toEqual({ count: 1 });
  });

  it('expires an unclaimed elevation and writes its audit in the same guarded batch', async () => {
    await adapter.execute(
      `INSERT INTO agent_auth_sessions (
        id, session_kind, tenant_id, grant_id, status, active_uniqueness_key,
        execution_attempt, execution_fence, expires_at, created_at, updated_at
      ) VALUES (
        'challenge-expired', 'elevation_challenge', 'tenant-1', 'grant-1', 'pending', 'active',
        0, 0, 150, 100, 100
      )`
    );
    const audit = {
      id: 'audit-expired',
      tenantId: 'tenant-1',
      action: 'agent.elevation.expired',
      resourceType: 'agent_elevation',
      resourceId: 'challenge-expired',
      severity: 'info' as const,
      actorType: 'system' as const,
      actorSub: 'system:agent-elevation-expiry',
      grantId: 'grant-1',
      elevationId: 'challenge-expired',
      metadata: { reason: 'challenge_ttl_elapsed' },
      createdAt: 200,
    };

    await expect(
      repository.expireUnclaimedElevation({
        tenantId: 'tenant-1',
        challengeId: 'challenge-expired',
        expiredAt: 200,
        audit,
      })
    ).resolves.toBe(true);
    await expect(
      repository.expireUnclaimedElevation({
        tenantId: 'tenant-1',
        challengeId: 'challenge-expired',
        expiredAt: 200,
        audit,
      })
    ).resolves.toBe(true);
    await expect(
      adapter.queryOne<{ status: string; active_uniqueness_key: string }>(
        `SELECT status, active_uniqueness_key FROM agent_auth_sessions
         WHERE session_kind = 'elevation_challenge' AND id = 'challenge-expired'`
      )
    ).resolves.toEqual({ status: 'expired', active_uniqueness_key: 'challenge-expired' });
    await expect(
      adapter.queryOne<{ count: number }>(
        `SELECT COUNT(*) AS count FROM admin_audit_log WHERE id = 'audit-expired'`
      )
    ).resolves.toEqual({ count: 1 });
  });

  it('does not emit a stale elevation audit when its attempt/fence CAS loses', async () => {
    await adapter.execute(
      `INSERT INTO agent_auth_sessions (
        id, session_kind, tenant_id, grant_id, status, active_uniqueness_key,
        execution_lease_expires_at, execution_attempt, execution_fence,
        payload_json, expires_at, created_at, updated_at
      ) VALUES (
        'challenge-1', 'elevation_challenge', 'tenant-1', 'grant-1', 'executing', 'active',
        150, 3, 5,
        '{"tool_schema_version":"1","args_envelope":"env","confirm_summary_redacted":"sum","payload_key_version":"k1"}',
        500, 100, 100
      )`
    );

    await expect(
      repository.reconcileStaleElevation({
        tenantId: 'tenant-1',
        challengeId: 'challenge-1',
        expectedAttempt: 2,
        expectedFence: 4,
        staleBefore: 200,
        status: 'indeterminate',
        reconciledAt: 201,
        audit: {
          id: 'audit-stale-reconcile',
          tenantId: 'tenant-1',
          action: 'agent.elevation.indeterminate',
          resourceType: 'agent_elevation_challenge',
          resourceId: 'challenge-1',
          severity: 'warning',
          actorType: 'system',
          actorSub: 'system:test-reconciler',
          grantId: 'grant-1',
          elevationId: 'challenge-1',
          metadata: {},
          createdAt: 201,
        },
      })
    ).resolves.toBe(false);
    await expect(
      adapter.queryOne<{ count: number }>(
        `SELECT COUNT(*) AS count FROM admin_audit_log WHERE id = 'audit-stale-reconcile'`
      )
    ).resolves.toEqual({ count: 0 });
  });

  it('completes a revocation outbox fence and its family rows atomically', async () => {
    await seedCurrentGrant();
    await createPendingFamily();
    await adapter.execute(
      `INSERT INTO admin_event_outbox (
        id, tenant_id, topic, event_type, partition_key, grant_id, grant_generation, payload_json,
        status, attempt_count, fencing_token, next_attempt_at,
        lock_owner, lock_expires_at, created_at, updated_at
      ) VALUES (?, ?, 'agent.token_revocation', ?, ?, ?, ?, ?, 'processing', 1, 3, 100, ?, 300, 100, 100)`,
      [
        'outbox-1',
        'tenant-1',
        'revoke_grant_families',
        'grant-1',
        'grant-1',
        3,
        '{"client_id":"client-1","family_ids":["family-1"],"family_jtis":["jti-1"],"reason":"grant_revoked"}',
        'owner-1',
      ]
    );

    await expect(
      repository.completeTokenRevocationOutbox({
        outboxId: 'outbox-1',
        tenantId: 'tenant-1',
        ownerId: 'owner-1',
        fence: 3,
        completionId: 'completion-1',
        familyIds: ['family-1'],
        completedAt: 200,
      })
    ).resolves.toBe(true);
    await expect(
      repository.completeTokenRevocationOutbox({
        outboxId: 'outbox-1',
        tenantId: 'tenant-1',
        ownerId: 'owner-1',
        fence: 3,
        completionId: 'completion-1',
        familyIds: ['family-1'],
        completedAt: 200,
      })
    ).resolves.toBe(true);
    await expect(
      adapter.queryOne<{ status: string; completion_transition_id: string }>(
        `SELECT status, completion_transition_id
         FROM admin_event_outbox WHERE id = 'outbox-1'`
      )
    ).resolves.toEqual({ status: 'completed', completion_transition_id: 'completion-1' });
    await expect(
      adapter.queryOne<{ status: string }>(
        `SELECT status FROM admin_agent_token_families WHERE family_id = 'family-1'`
      )
    ).resolves.toEqual({ status: 'revoked' });
  });

  it('moves the exact failed outbox attempt and its audit to dead letter atomically', async () => {
    await adapter.execute(
      `INSERT INTO admin_event_outbox (
        id, tenant_id, topic, event_type, partition_key, payload_json, status, attempt_count,
        fencing_token, next_attempt_at, lock_owner,
        lock_expires_at, created_at, updated_at
      ) VALUES (?, ?, 'agent.token_revocation', ?, ?, ?, 'processing', 8, 7, 100, ?, 300, 100, 100)`,
      [
        'outbox-dead',
        'tenant-1',
        'revoke_client_families',
        'client-1',
        '{"client_id":"client-1","family_ids":[],"family_jtis":[],"reason":"client_revoked"}',
        'owner-1',
      ]
    );

    await expect(
      repository.failTokenRevocationOutbox({
        outboxId: 'outbox-dead',
        tenantId: 'tenant-1',
        ownerId: 'owner-1',
        fence: 7,
        expectedAttempt: 8,
        nextAttemptAt: 500,
        maxAttempts: 8,
        deadLetterAudit: {
          id: 'audit-dead',
          tenantId: 'tenant-1',
          action: 'agent.token.revocation.dead_letter',
          resourceType: 'admin_event_outbox',
          resourceId: 'outbox-dead',
          severity: 'critical',
          actorType: 'system',
          actorSub: 'system:test-revoker',
          metadata: { attempt_count: 8 },
          createdAt: 500,
        },
      })
    ).resolves.toBe('dead_letter');
    await expect(
      adapter.queryOne<{ status: string; failure_transition_id: string }>(
        `SELECT status, failure_transition_id
         FROM admin_event_outbox WHERE id = 'outbox-dead'`
      )
    ).resolves.toEqual({ status: 'dead_letter', failure_transition_id: 'audit-dead' });
    await expect(
      adapter.queryOne<{ count: number }>(
        `SELECT COUNT(*) AS count FROM admin_audit_log WHERE id = 'audit-dead'`
      )
    ).resolves.toEqual({ count: 1 });
  });

  it('rolls back both consent rows when the same batch cannot append its audit', async () => {
    await adapter.execute(
      `INSERT INTO admin_audit_log (
        id, tenant_id, action, resource_type, resource_id, result, severity,
        metadata_json, created_at
      ) VALUES ('audit-conflict', 'tenant-1', 'existing', 'test', 'test',
        'success', 'info', '{}', 1)`
    );
    const base = {
      tenantId: 'tenant-1',
      grantId: 'grant-1',
      userId: 'admin-1',
      clientId: 'client-1',
      consentVersion: 1,
      scopes: ['agent:read'] as const,
      grantedAt: 100,
    };

    await expect(
      repository.grantConsentPair({
        delegation: { ...base, id: 'consent-1', type: 'delegation' },
        oauthClient: { ...base, id: 'consent-2', type: 'oauth_client' },
        audit: {
          id: 'audit-conflict',
          tenantId: 'tenant-1',
          adminUserId: 'admin-1',
          action: 'agent.consent.granted',
          resourceType: 'admin_agent_grant',
          resourceId: 'grant-1',
          severity: 'info',
          actorType: 'admin_user',
          actorSub: 'admin_user:admin-1',
          grantId: 'grant-1',
          metadata: {},
          createdAt: 100,
        },
      })
    ).rejects.toThrow();
    await expect(
      adapter.queryOne<{ count: number }>(
        "SELECT COUNT(*) AS count FROM agent_baseline_assignments WHERE record_kind = 'agent_consent'"
      )
    ).resolves.toEqual({ count: 0 });
  });

  it('enforces trigger-free active expiry and versioned snapshot invariants in TypeScript', async () => {
    const validGrant = {
      grantId: 'grant-invariant',
      tenantId: 'tenant-1',
      clientId: 'client-invariant',
      grantorId: 'grantor-1',
      delegatorId: 'delegator-1',
      permissions: ['admin:users:read'],
      scopes: ['agent:read'] as const,
      resolvedScopeConstraints: { tenantIds: ['tenant-1'] },
      consentVersion: 1,
      generation: 1,
      status: 'active' as const,
      delegationMode: 'user_consent' as const,
      taskSetId: 'ats-inv',
      taskSetVersion: 1,
      scopePolicyId: 'asp-inv',
      scopePolicyVersion: 1,
      resolvedTools: [
        {
          toolId: 'admin.read.users.get',
          toolName: 'get_user',
          contractVersion: '1',
          schemaDigest: 'digest',
          permissions: ['admin:users:read'],
          requiredScope: 'agent:read' as const,
          riskLevel: 'low' as const,
          requiresElevation: false,
        },
      ],
      accessSnapshotHash: 'z'.repeat(43),
      expiresAt: 3_600_100,
      createdAt: 100,
    };
    await expect(repository.createGrant({ ...validGrant, expiresAt: 3_600_099 })).rejects.toThrow(
      'active Agent Grant expiry must be between 1 hour and 90 days'
    );
    await expect(
      repository.createGrant({ ...validGrant, expiresAt: 100 + 7_776_000_001 })
    ).rejects.toThrow('active Agent Grant expiry must be between 1 hour and 90 days');
    await expect(repository.createGrant({ ...validGrant, resolvedTools: [] })).rejects.toThrow(
      'Agent Grant requires a complete versioned configuration snapshot'
    );
    await expect(
      repository.createGrant({
        ...validGrant,
        accessSnapshotHash: 'not+base64url/'.padEnd(43, '='),
      })
    ).rejects.toThrow('Agent Grant requires a complete versioned configuration snapshot');
  });
});

describeWithSqlite('AgentBulkRepository SQLite lifecycle', () => {
  let temporaryDirectory: string;
  let adapter: SqliteCliAdapter;
  let repository: AgentBulkRepository;

  beforeEach(() => {
    temporaryDirectory = mkdtempSync(path.join(tmpdir(), 'authrim-agent-bulk-'));
    const databasePath = path.join(temporaryDirectory, 'test.db');
    adapter = new SqliteCliAdapter(sqlite3Path!, databasePath);
    repository = new AgentBulkRepository(adapter, recordingAdminAgentAuditWriter);
    applyCurrentAdminStream(sqlite3Path!, databasePath);
  }, 30_000);

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it('persists, claims, checkpoints, and completes a tenant child with CAS fences', async () => {
    await adapter.execute(
      `INSERT INTO admin_agent_grants (
        id, tenant_id, client_id, grantor_id, delegator_id, permissions,
        resolved_scope_constraints, scopes, delegation_mode, generation,
				consent_version, status, active_uniqueness_key, created_at, updated_at,
				task_set_id, task_set_version, scope_policy_id, scope_policy_version,
				resolved_tools, access_snapshot_hash, expires_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'grant-1',
        'platform',
        'client-agent',
        'admin-1',
        'admin-1',
        '[]',
        '{"tenantIds":["platform","tenant-1"]}',
        '["agent:write"]',
        'admin_pre_authorized',
        1,
        1,
        'active',
        'active',
        1,
        1,
        'ats-bulk',
        1,
        'asp-bulk',
        1,
        '[{"toolId":"admin.write.clients.metadata"}]',
        'a'.repeat(43),
        3_600_001,
      ]
    );
    const resolved = await resolveAgentBulkPlan({
      schemaVersion: 'authrim-agent-bulk-plan-v1',
      targetTenantIds: ['tenant-1'],
      canaryTenantIds: ['tenant-1'],
      plan: {
        schemaVersion: 'authrim-agent-plan-v1',
        goal: 'Apply an approved Authrim configuration change',
        steps: [
          {
            id: 'step-1',
            operation: 'admin.write.clients.metadata',
            toolContractVersion: '1',
            input: { client_id: 'client-1', client_name: 'Updated' },
            resourcePrecondition: 'per-tenant-validation',
          },
        ],
      },
    });
    const auditBase = {
      tenantId: 'platform',
      adminUserId: 'admin-1',
      resourceType: 'agent_bulk_plan',
      severity: 'info' as const,
      actorType: 'admin_user' as const,
      actorSub: 'admin_user:admin-1',
      metadata: {},
      createdAt: 1,
    };
    await repository.create({
      id: 'bulk-1',
      version: 1,
      controlTenantId: 'platform',
      grantId: 'grant-1',
      actorSub: 'machine:principal-1',
      clientId: 'client-agent',
      delegatorId: 'admin-1',
      actorMode: 'mode_b',
      actorAssurance: 'machine_key',
      tokenBinding: 'dpop',
      machinePrincipalId: 'principal-1',
      machineCredentialId: 'credential-1',
      grantGeneration: 1,
      consentVersion: 1,
      resolved,
      expiresAt: 10_000,
      payloadPurgeAt: 20_000,
      now: 1,
      audit: {
        ...auditBase,
        id: 'audit-create',
        action: 'agent.bulk_plan.created',
        resourceId: 'bulk-1',
      },
    });
    await repository.transition({
      controlTenantId: 'platform',
      id: 'bulk-1',
      version: 1,
      from: 'draft',
      to: 'ready',
      stage: 'validate',
      now: 2,
      audit: {
        ...auditBase,
        id: 'audit-ready',
        action: 'agent.bulk_plan.validated',
        resourceId: 'bulk-1',
        createdAt: 2,
      },
    });
    await repository.startApproved({
      controlTenantId: 'platform',
      id: 'bulk-1',
      version: 1,
      definitionDigest: resolved.digest,
      targetSnapshotDigest: resolved.targetSnapshotDigest,
      canaryDigest: resolved.canaryDigest,
      approvedBy: 'admin-1',
      approvalDigest: 'approval-digest',
      now: 3,
      audit: {
        ...auditBase,
        id: 'audit-start',
        action: 'agent.bulk_plan.started',
        resourceId: 'bulk-1',
        createdAt: 3,
      },
    });

    const [child] = await repository.listRunnableTenantExecutions({
      controlTenantId: 'platform',
      bulkPlanId: 'bulk-1',
      bulkPlanVersion: 1,
    });
    expect(child).toMatchObject({ stage: 'validate', status: 'pending' });
    await expect(
      repository.claimTenant({
        controlTenantId: 'platform',
        bulkPlanId: 'bulk-1',
        bulkPlanVersion: 1,
        executionId: child.id,
        expectedStage: 'validate',
        ownerId: 'worker-1',
        leaseExpiresAt: 64_000,
        childCapabilityDigest: 'child-digest',
        childCapabilityExpiresAt: 64_000,
        now: 4_000,
      })
    ).resolves.toBe(true);
    const claimed = await repository.getTenantExecution('platform', 'bulk-1', 1, child.id);
    expect(claimed).toMatchObject({ status: 'running', executionAttempt: 1, executionFence: 1 });
    await expect(
      repository.advanceTenantStage({
        controlTenantId: 'platform',
        bulkPlanId: 'bulk-1',
        bulkPlanVersion: 1,
        executionId: child.id,
        executionAttempt: 1,
        executionFence: 1,
        from: 'validate',
        to: 'apply',
        preconditionSnapshotDigest: 'snapshot-digest',
        checkpoint: { snapshots: [{ step_id: 'step-1', resource_version: 'version-1' }] },
        checkpointDigest: 'snapshot-digest',
        now: 5_000,
        audit: {
          ...auditBase,
          id: 'audit-validated',
          action: 'agent.bulk_tenant.validated',
          resourceId: child.id,
          createdAt: 5_000,
        },
      })
    ).resolves.toBe(true);
    await expect(
      repository.claimTenant({
        controlTenantId: 'platform',
        bulkPlanId: 'bulk-1',
        bulkPlanVersion: 1,
        executionId: child.id,
        expectedStage: 'apply',
        ownerId: 'worker-2',
        leaseExpiresAt: 66_000,
        childCapabilityDigest: 'apply-digest',
        childCapabilityExpiresAt: 66_000,
        now: 6_000,
      })
    ).resolves.toBe(true);
    const applying = await repository.getTenantExecution('platform', 'bulk-1', 1, child.id);
    await expect(
      repository.completeTenant({
        controlTenantId: 'platform',
        bulkPlanId: 'bulk-1',
        bulkPlanVersion: 1,
        executionId: child.id,
        executionAttempt: applying!.executionAttempt,
        executionFence: applying!.executionFence,
        status: 'failed',
        failureKind: 'precondition_failed',
        now: 7_000,
        audit: {
          ...auditBase,
          id: 'audit-failed',
          action: 'agent.bulk_tenant.failed',
          resourceId: child.id,
          createdAt: 7_000,
        },
      })
    ).resolves.toBe(true);
    await expect(repository.get('platform', 'bulk-1', 1)).resolves.toMatchObject({
      failedCount: 1,
    });
    await adapter.execute(
      `UPDATE agent_bulk_tenant_executions SET status = 'running', failure_kind = NULL,
        completed_at = NULL WHERE id = ?`,
      [child.id]
    );
    await adapter.execute(
      `UPDATE agent_execution_plans SET failed_count = 0 WHERE plan_kind = 'bulk' AND id = ? AND version = ?`,
      ['bulk-1', 1]
    );
    await expect(
      repository.cancel({
        controlTenantId: 'platform',
        id: 'bulk-1',
        version: 1,
        cancelledBy: 'admin-1',
        reason: 'operator_requested',
        now: 8_000,
        audit: {
          ...auditBase,
          id: 'audit-cancelled',
          action: 'agent.bulk_plan.cancelled',
          resourceId: 'bulk-1',
          createdAt: 8_000,
        },
      })
    ).resolves.toBe(true);
    await expect(repository.listRunning()).resolves.toEqual([]);
    await expect(repository.get('platform', 'bulk-1', 1)).resolves.toMatchObject({
      cancelledAt: 8_000,
      cancelledBy: 'admin-1',
      cancelReason: 'operator_requested',
      indeterminateCount: 1,
    });
    await expect(
      repository.getTenantExecution('platform', 'bulk-1', 1, child.id)
    ).resolves.toMatchObject({ status: 'indeterminate', failureKind: 'plan_cancelled' });
    await expect(
      repository.transition({
        controlTenantId: 'platform',
        id: 'bulk-1',
        version: 1,
        from: 'running',
        to: 'paused',
        stage: 'apply',
        now: 9_000,
        audit: {
          ...auditBase,
          id: 'audit-after-cancel',
          action: 'agent.bulk_plan.paused',
          resourceId: 'bulk-1',
          createdAt: 9_000,
        },
      })
    ).resolves.toBe(false);
  });

  it('materializes an inactive template copy only from the exact completed Bulk Plan version', async () => {
    await adapter.execute(
      `INSERT INTO admin_agent_grants (
        id, tenant_id, client_id, grantor_id, delegator_id, permissions,
        resolved_scope_constraints, scopes, delegation_mode, generation,
				consent_version, status, active_uniqueness_key, created_at, updated_at,
				task_set_id, task_set_version, scope_policy_id, scope_policy_version,
				resolved_tools, access_snapshot_hash, expires_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'grant-template',
        'platform',
        'client-agent',
        'admin-1',
        'admin-1',
        '[]',
        '{"tenantIds":["platform","tenant-1"]}',
        '["agent:write"]',
        'admin_pre_authorized',
        1,
        1,
        'active',
        'active',
        1,
        1,
        'ats-bulk',
        1,
        'asp-bulk',
        1,
        '[{"toolId":"admin.write.clients.metadata"}]',
        'b'.repeat(43),
        3_600_001,
      ]
    );
    const resolved = await resolveAgentBulkPlan({
      schemaVersion: 'authrim-agent-bulk-plan-v1',
      targetTenantIds: ['tenant-1'],
      canaryTenantIds: ['tenant-1'],
      plan: {
        schemaVersion: 'authrim-agent-plan-v1',
        goal: 'Apply an approved Authrim configuration change',
        steps: [
          {
            id: 'step-1',
            operation: 'admin.write.clients.metadata',
            toolContractVersion: '1',
            input: { client_id: 'client-1', client_name: 'Updated' },
            resourcePrecondition: 'per-tenant-validation',
          },
        ],
      },
    });
    const auditBase = {
      tenantId: 'platform',
      adminUserId: 'admin-1',
      resourceType: 'agent_bulk_plan',
      severity: 'info' as const,
      actorType: 'admin_user' as const,
      actorSub: 'admin_user:admin-1',
      metadata: {},
      createdAt: 1,
    };
    await repository.create({
      id: 'bulk-template',
      version: 1,
      controlTenantId: 'platform',
      grantId: 'grant-template',
      actorSub: 'machine:principal-1',
      clientId: 'client-agent',
      delegatorId: 'admin-1',
      actorMode: 'mode_b',
      actorAssurance: 'machine_key',
      tokenBinding: 'dpop',
      machinePrincipalId: 'principal-1',
      machineCredentialId: 'credential-1',
      grantGeneration: 1,
      consentVersion: 1,
      resolved,
      expiresAt: 10_000,
      payloadPurgeAt: 20_000,
      now: 1,
      audit: {
        ...auditBase,
        id: 'audit-template-plan',
        action: 'agent.bulk_plan.created',
        resourceId: 'bulk-template',
      },
    });
    await adapter.execute(
      "UPDATE agent_execution_plans SET status = 'completed' WHERE plan_kind = 'bulk' AND id = 'bulk-template' AND version = 1"
    );
    await adapter.execute(
      "UPDATE agent_bulk_tenant_executions SET stage = 'verify', status = 'succeeded' WHERE bulk_plan_id = 'bulk-template' AND bulk_plan_version = 1"
    );

    const baselines = new AgentBaselineRepository(adapter, recordingAdminAgentAuditWriter);
    await baselines.publishTemplate({
      id: 'template-1',
      version: 1,
      sourceTenantId: 'platform',
      templateType: 'task_set',
      sourceObjectId: 'task-source',
      sourceObjectVersion: 3,
      definition: {
        name: 'Shared client configuration',
        description: 'Pinned template copy',
        catalog_version: 'catalog-1',
        tools: [{ toolId: 'admin.write.clients.metadata', contractVersion: '1' }],
        permissions: ['admin:clients:write'],
      },
      definitionDigest: 'template-definition-digest',
      publishedBy: 'admin-1',
      publishedAt: 2,
      audit: {
        ...auditBase,
        id: 'audit-template-publish',
        action: 'agent.template.published',
        resourceType: 'agent_configuration_template',
        resourceId: 'template-1',
        createdAt: 2,
      },
    });
    const copied = await baselines.copyTemplate({
      id: 'copy-1',
      templateId: 'template-1',
      templateVersion: 1,
      targetTenantId: 'tenant-1',
      targetObjectId: 'task-copy-1',
      bulkPlanId: 'bulk-template',
      bulkPlanVersion: 1,
      copiedBy: 'admin-1',
      copiedAt: 3,
      audit: {
        ...auditBase,
        id: 'audit-template-copy',
        action: 'agent.template.copied',
        resourceType: 'agent_template_copy',
        resourceId: 'copy-1',
        createdAt: 3,
      },
    });
    expect(copied).toBe(true);
    await expect(
      adapter.queryOne<{ tenant_id: string; status: string; kind: string }>(
        "SELECT tenant_id, status, origin_kind AS kind FROM agent_policy_definitions WHERE policy_kind = 'task_set' AND id = ?",
        ['task-copy-1']
      )
    ).resolves.toEqual({ tenant_id: 'tenant-1', status: 'archived', kind: 'template_copy' });
    await expect(
      baselines.copyTemplate({
        id: 'copy-wrong-version',
        templateId: 'template-1',
        templateVersion: 1,
        targetTenantId: 'tenant-1',
        targetObjectId: 'task-copy-wrong-version',
        bulkPlanId: 'bulk-template',
        bulkPlanVersion: 2,
        copiedBy: 'admin-1',
        copiedAt: 4,
        audit: {
          ...auditBase,
          id: 'audit-template-copy-wrong-version',
          action: 'agent.template.copied',
          resourceType: 'agent_template_copy',
          resourceId: 'copy-wrong-version',
          createdAt: 4,
        },
      })
    ).resolves.toBe(false);
    await expect(
      adapter.queryOne(
        "SELECT id FROM agent_policy_definitions WHERE policy_kind = 'task_set' AND id = ?",
        ['task-copy-wrong-version']
      )
    ).resolves.toBeNull();

    const baselineDefinition = {
      schemaVersion: 'authrim-agent-baseline-v1' as const,
      taskSet: { id: 'task-source', version: 3, digest: '1234567890abcdef' },
      configurationProfile: resolved.definition.plan,
    };
    await baselines.createBaseline({
      id: 'baseline-managed',
      version: 1,
      controlTenantId: 'platform',
      name: 'Managed client metadata',
      mode: 'managed',
      enforcement: 'standard_auto_remediation',
      definition: baselineDefinition,
      definitionDigest: 'baseline-definition-digest',
      createdBy: 'admin-1',
      createdAt: 5,
      audit: {
        ...auditBase,
        id: 'audit-baseline-create',
        action: 'agent.baseline.created',
        resourceType: 'agent_baseline',
        resourceId: 'baseline-managed',
        createdAt: 5,
      },
    });
    await expect(
      baselines.assignBaseline({
        id: 'assignment-managed',
        controlTenantId: 'platform',
        baselineId: 'baseline-managed',
        baselineVersion: 1,
        tenantId: 'tenant-1',
        sourceBulkPlanId: 'bulk-template',
        sourceBulkPlanVersion: 1,
        assignedBy: 'admin-1',
        assignedAt: 6,
        audit: {
          ...auditBase,
          id: 'audit-baseline-assign',
          action: 'agent.baseline.assigned',
          resourceType: 'agent_baseline_assignment',
          resourceId: 'assignment-managed',
          createdAt: 6,
        },
      })
    ).resolves.toBe(true);
    await expect(
      baselines.evaluateAssignment({
        controlTenantId: 'platform',
        assignmentId: 'assignment-managed',
        status: 'drifted',
        currentDigest: 'drift-digest-1',
        evaluatedAt: 7,
        audit: {
          ...auditBase,
          id: 'audit-baseline-evaluate',
          action: 'agent.baseline.drift_evaluated',
          resourceType: 'agent_baseline_assignment',
          resourceId: 'assignment-managed',
          createdAt: 7,
        },
      })
    ).resolves.toBe('drifted');
    await expect(
      baselines.reserveAutoRemediation({
        controlTenantId: 'platform',
        assignmentId: 'assignment-managed',
        driftDigest: 'drift-digest-1',
        bulkPlanId: 'remediation-1',
        bulkPlanVersion: 1,
        requestedAt: 8,
        audit: {
          ...auditBase,
          id: 'audit-remediation-1',
          action: 'agent.baseline.remediation_requested',
          resourceType: 'agent_baseline_assignment',
          resourceId: 'assignment-managed',
          createdAt: 8,
        },
      })
    ).resolves.toBe(true);
    await expect(
      baselines.reserveAutoRemediation({
        controlTenantId: 'platform',
        assignmentId: 'assignment-managed',
        driftDigest: 'drift-digest-1',
        bulkPlanId: 'remediation-duplicate',
        bulkPlanVersion: 1,
        requestedAt: 9,
        audit: {
          ...auditBase,
          id: 'audit-remediation-duplicate',
          action: 'agent.baseline.remediation_requested',
          resourceType: 'agent_baseline_assignment',
          resourceId: 'assignment-managed',
          createdAt: 9,
        },
      })
    ).resolves.toBe(false);
    await expect(
      baselines.evaluateAssignment({
        controlTenantId: 'platform',
        assignmentId: 'assignment-managed',
        status: 'drifted',
        currentDigest: 'drift-digest-2',
        evaluatedAt: 10,
        audit: {
          ...auditBase,
          id: 'audit-baseline-reevaluate',
          action: 'agent.baseline.drift_evaluated',
          resourceType: 'agent_baseline_assignment',
          resourceId: 'assignment-managed',
          createdAt: 10,
        },
      })
    ).resolves.toBe('drifted');
    await expect(
      baselines.reserveAutoRemediation({
        controlTenantId: 'platform',
        assignmentId: 'assignment-managed',
        driftDigest: 'drift-digest-2',
        bulkPlanId: 'remediation-concurrent',
        bulkPlanVersion: 1,
        requestedAt: 11,
        audit: {
          ...auditBase,
          id: 'audit-remediation-concurrent',
          action: 'agent.baseline.remediation_requested',
          resourceType: 'agent_baseline_assignment',
          resourceId: 'assignment-managed',
          createdAt: 11,
        },
      })
    ).resolves.toBe(false);
    await expect(baselines.listPendingAutoRemediations()).resolves.toEqual([
      { controlTenantId: 'platform', assignmentId: 'assignment-managed' },
    ]);
    await expect(
      baselines.createException({
        id: 'exception-during-remediation',
        controlTenantId: 'platform',
        assignmentId: 'assignment-managed',
        fields: ['client-metadata.client_name'],
        reason: 'Must not race an already approved remediation',
        approvedBy: 'admin-1',
        approvedAt: 12,
        expiresAt: 100_000,
        audit: {
          ...auditBase,
          id: 'audit-exception-during-remediation',
          action: 'agent.baseline.exception_approved',
          resourceType: 'agent_baseline_exception',
          resourceId: 'exception-during-remediation',
          createdAt: 12,
        },
      })
    ).resolves.toBe(false);
    await expect(
      adapter.queryOne<{ count: number }>(
        "SELECT COUNT(*) AS count FROM admin_audit_log WHERE action = 'agent.baseline.remediation_requested'"
      )
    ).resolves.toEqual({ count: 1 });
  });

  it('persists, resolves, lists, and revokes agent secret references in secret_key_vault', async () => {
    const configurationRepository = new AgentConfigurationRepository(
      adapter,
      recordingAdminAgentAuditWriter
    );
    const auditBase = {
      tenantId: 'tenant-1',
      severity: 'info' as const,
      actorType: 'admin_user' as const,
      actorSub: 'admin_user:admin-1',
      metadata: {},
    };

    await configurationRepository.createSecretRef({
      id: 'asr_bound_1',
      tenantId: 'tenant-1',
      resourceType: 'oidc_client',
      resourceId: 'client-1',
      purpose: 'client_auth',
      providerKey: 'tenant:tenant-1:agent:client-1',
      createdBy: 'admin-1',
      now: 100,
      expiresAt: 1_000,
      audit: {
        ...auditBase,
        id: 'audit-secret-create-1',
        action: 'agent.secret_ref.enrolled',
        resourceType: 'agent_secret_ref',
        resourceId: 'asr_bound_1',
        createdAt: 100,
      },
    });
    await configurationRepository.createSecretRef({
      id: 'asr_global_1',
      tenantId: 'tenant-1',
      resourceType: 'webhook',
      purpose: 'signing',
      providerKey: 'tenant:tenant-1:agent:webhook-signing',
      createdBy: 'admin-1',
      now: 200,
      audit: {
        ...auditBase,
        id: 'audit-secret-create-2',
        action: 'agent.secret_ref.enrolled',
        resourceType: 'agent_secret_ref',
        resourceId: 'asr_global_1',
        createdAt: 200,
      },
    });

    await expect(
      configurationRepository.resolveActiveSecretRef({
        tenantId: 'tenant-1',
        id: 'asr_bound_1',
        resourceType: 'oidc_client',
        resourceId: 'client-1',
        purpose: 'client_auth',
        now: 500,
      })
    ).resolves.toMatchObject({
      id: 'asr_bound_1',
      providerKey: 'tenant:tenant-1:agent:client-1',
      status: 'active',
    });
    await expect(
      configurationRepository.resolveActiveSecretRef({
        tenantId: 'tenant-1',
        id: 'asr_bound_1',
        resourceType: 'oidc_client',
        purpose: 'client_auth',
        now: 500,
      })
    ).resolves.toBeNull();
    await expect(
      configurationRepository.resolveActiveSecretRef({
        tenantId: 'tenant-1',
        id: 'asr_global_1',
        resourceType: 'webhook',
        purpose: 'signing',
        now: 500,
      })
    ).resolves.toMatchObject({
      id: 'asr_global_1',
      providerKey: 'tenant:tenant-1:agent:webhook-signing',
      resourceId: undefined,
    });

    const listed = await configurationRepository.listSecretRefs('tenant-1', 1_000);
    expect(listed.map((item) => ({ id: item.id, status: item.status }))).toEqual([
      { id: 'asr_global_1', status: 'active' },
      { id: 'asr_bound_1', status: 'expired' },
    ]);

    await expect(
      configurationRepository.revokeSecretRef({
        tenantId: 'tenant-1',
        id: 'asr_global_1',
        revokedBy: 'admin-2',
        now: 600,
        audit: {
          ...auditBase,
          id: 'audit-secret-revoke-1',
          action: 'agent.secret_ref.revoked',
          resourceType: 'agent_secret_ref',
          resourceId: 'asr_global_1',
          createdAt: 600,
        },
      })
    ).resolves.toBe(true);
    await expect(
      configurationRepository.revokeSecretRef({
        tenantId: 'tenant-1',
        id: 'asr_global_1',
        revokedBy: 'admin-2',
        now: 700,
        audit: {
          ...auditBase,
          id: 'audit-secret-revoke-2',
          action: 'agent.secret_ref.revoked',
          resourceType: 'agent_secret_ref',
          resourceId: 'asr_global_1',
          createdAt: 700,
        },
      })
    ).resolves.toBe(false);

    const afterRevoke = await configurationRepository.listSecretRefs('tenant-1', 700);
    expect(afterRevoke[0]).toMatchObject({
      id: 'asr_global_1',
      status: 'revoked',
      revokedAt: 600,
      revokedBy: 'admin-2',
    });
  });
});
