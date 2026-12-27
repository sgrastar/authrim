import { beforeEach, describe, expect, it, vi } from 'vitest';

const stepUp = vi.hoisted(() => ({ gate: vi.fn(async (): Promise<Response | null> => null) }));
vi.mock('../admin-step-up-gate', () => ({
  requireAdminStepUp: stepUp.gate,
  refuseAdminFreshAuth: vi.fn(),
}));
import { Hono } from 'hono';
import type { D1Database } from '@cloudflare/workers-types';
import type { Env } from '@authrim/ar-lib-core';

const repoMocks = vi.hoisted(() => ({
  getRolesByTenant: vi.fn(),
  getSystemRoles: vi.fn(),
  getRole: vi.fn(),
  findByName: vi.fn(),
  createRole: vi.fn(),
  updateRole: vi.fn(),
  deleteRole: vi.fn(),
  getUsersByRole: vi.fn(),
  getAssignmentsByRole: vi.fn(),
  assignRole: vi.fn(),
  assignmentExists: vi.fn(),
  getAssignment: vi.fn(),
  updateAssignment: vi.fn(),
  removeAssignmentById: vi.fn(),
  findAdminUserByTenantAndId: vi.fn(),
  getEffectivePermissions: vi.fn(),
  createAuditLog: vi.fn(),
  adminAdapterQueryOne: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  const mockAdminAdapter = {
    queryOne: repoMocks.adminAdapterQueryOne,
    // Roles and the global assignments and invitations that lead to them: none by default.
    query: vi.fn().mockResolvedValue([]),
  };

  class MockAdminRoleRepository {
    getRolesByTenant = repoMocks.getRolesByTenant;
    getSystemRoles = repoMocks.getSystemRoles;
    getRole = repoMocks.getRole;
    findByName = repoMocks.findByName;
    createRole = repoMocks.createRole;
    updateRole = repoMocks.updateRole;
    deleteRole = repoMocks.deleteRole;
    getEffectivePermissions = repoMocks.getEffectivePermissions;
  }

  class MockAdminRoleAssignmentRepository {
    getUsersByRole = repoMocks.getUsersByRole;
    getAssignmentsByRole = repoMocks.getAssignmentsByRole;
    assignRole = repoMocks.assignRole;
    assignmentExists = repoMocks.assignmentExists;
    getAssignment = repoMocks.getAssignment;
    updateAssignment = repoMocks.updateAssignment;
    removeAssignmentById = repoMocks.removeAssignmentById;
  }

  class MockAdminUserRepository {
    findByTenantAndId = repoMocks.findAdminUserByTenantAndId;
  }

  class MockAdminAuditLogRepository {
    createAuditLog = repoMocks.createAuditLog;
  }

  const statusByCode: Record<string, number> = {
    [actual.AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS]: 403,
    [actual.AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND]: 404,
    [actual.AR_ERROR_CODES.ADMIN_INVALID_REQUEST]: 400,
    [actual.AR_ERROR_CODES.ADMIN_CONFLICT]: 409,
    [actual.AR_ERROR_CODES.INTERNAL_ERROR]: 500,
  };

  return {
    ...actual,
    requireDedicatedAdminDatabaseAdapter: vi.fn().mockReturnValue(mockAdminAdapter),
    AdminUserRepository: MockAdminUserRepository,
    AdminRoleRepository: MockAdminRoleRepository,
    AdminRoleAssignmentRepository: MockAdminRoleAssignmentRepository,
    AdminAuditLogRepository: MockAdminAuditLogRepository,
    adminAuthMiddleware:
      () =>
      async (
        c: {
          req: { header: (name: string) => string | undefined };
          set: (key: string, value: unknown) => void;
        },
        next: () => Promise<void>
      ) => {
        c.set('adminAuth', {
          userId: c.req.header('x-test-user-id') ?? 'admin_1',
          email: 'admin@example.com',
          permissions: (c.req.header('x-test-permissions') ?? '').split(',').filter(Boolean),
          globalPermissions: (c.req.header('x-test-global-permissions') ?? '')
            .split(',')
            .filter(Boolean),
          tenantScope: (c.req.header('x-test-tenant-scope') ?? '').split(',').filter(Boolean),
          roles: (c.req.header('x-test-roles') ?? 'admin').split(',').filter(Boolean),
          hierarchyLevel: c.req.header('x-test-hierarchy-level')
            ? Number(c.req.header('x-test-hierarchy-level'))
            : undefined,
          globalHierarchyLevel: c.req.header('x-test-global-hierarchy-level')
            ? Number(c.req.header('x-test-global-hierarchy-level'))
            : undefined,
        });
        c.set('tenantId', c.req.header('x-test-tenant-id') ?? 'tenant_123');
        await next();
      },
    getTenantIdFromContext: vi.fn((c: { get: (key: string) => unknown }) => c.get('tenantId')),
    createErrorResponse: vi.fn(
      (c: { json: (body: unknown, status?: number) => Response }, errorCode: string) =>
        c.json({ error: 'error', error_code: errorCode }, statusByCode[errorCode] ?? 500)
    ),
  };
});

import { ADMIN_PERMISSIONS, AR_ERROR_CODES } from '@authrim/ar-lib-core';
import { adminRolesRouter } from '../routes/admin-management/admin-roles';

type ErrorResponseBody = {
  error_code?: string;
  assigned_user_count?: number;
  scope_type?: string;
  scope_id?: string;
  total?: number;
};

type RoleListResponseBody = {
  items: Array<{
    id: string;
    tenant_id: string;
    name: string;
    hierarchy_level: number;
    is_system: boolean;
  }>;
  total: number;
};

function createTestApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.route('/api/admin/admin-roles', adminRolesRouter);
  return {
    app,
    env: {
      DB_ADMIN: {} as D1Database,
      DEFAULT_TENANT_ID: 'tenant_123',
    } as unknown as Env,
  };
}

describe('adminRolesRouter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repoMocks.adminAdapterQueryOne.mockResolvedValue(null);
  });

  it('should hide tenant-scoped system role copies when listing roles', async () => {
    repoMocks.getRolesByTenant.mockResolvedValue([
      {
        id: 'role_super_admin__first',
        tenant_id: 'first',
        name: 'ar_super_admin',
        hierarchy_level: 100,
        is_system: true,
      },
      {
        id: 'role_security_admin__first',
        tenant_id: 'first',
        name: 'ar_tenant_admin',
        hierarchy_level: 90,
        is_system: true,
      },
      {
        id: 'role_custom_billing',
        tenant_id: 'first',
        name: 'billing_admin',
        hierarchy_level: 30,
        is_system: false,
      },
    ]);
    repoMocks.getSystemRoles.mockResolvedValue([
      {
        id: 'role_ar_super_admin',
        tenant_id: 'default',
        name: 'ar_super_admin',
        hierarchy_level: 100,
        is_system: true,
      },
      {
        id: 'role_ar_tenant_admin',
        tenant_id: 'default',
        name: 'ar_tenant_admin',
        hierarchy_level: 90,
        is_system: true,
      },
      {
        id: 'role_ar_viewer',
        tenant_id: 'default',
        name: 'viewer',
        hierarchy_level: 20,
        is_system: true,
      },
    ]);

    const { app, env } = createTestApp();
    const response = await app.request(
      '/api/admin/admin-roles',
      {
        headers: {
          'x-test-tenant-id': 'first',
        },
      },
      env
    );
    const body = (await response.json()) as RoleListResponseBody;

    expect(response.status).toBe(200);
    expect(body.total).toBe(4);
    expect(body.items.map((role) => role.name)).toEqual([
      'ar_super_admin',
      'ar_tenant_admin',
      'billing_admin',
      'viewer',
    ]);
    expect(body.items.find((role) => role.name === 'ar_super_admin')?.id).toBe(
      'role_ar_super_admin'
    );
    expect(body.items.find((role) => role.name === 'ar_tenant_admin')?.id).toBe(
      'role_ar_tenant_admin'
    );
  });

  it('should return 404 for a custom role from another tenant', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_foreign',
      tenant_id: 'tenant_other',
      is_system: false,
    });

    const { app, env } = createTestApp();
    const response = await app.request('/api/admin/admin-roles/role_foreign', {}, env);
    const body = (await response.json()) as ErrorResponseBody;

    expect(response.status).toBe(404);
    expect(body.error_code).toBe(AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
  });

  it('should allow reading a system role across tenants', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_system',
      tenant_id: 'system',
      is_system: true,
      permissions: ['*'],
      name: 'ar_super_admin',
    });
    repoMocks.getUsersByRole.mockResolvedValue(['admin_1']);

    const { app, env } = createTestApp();
    const response = await app.request('/api/admin/admin-roles/role_system', {}, env);
    const body = (await response.json()) as ErrorResponseBody;

    expect(response.status).toBe(200);
    expect(body.assigned_user_count).toBe(1);
  });

  it('should list role assignments inside the caller tenant scope', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_ar_support',
      tenant_id: 'tenant_123',
      is_system: false,
      permissions: ['admin:users:read'],
      name: 'support',
    });
    repoMocks.getAssignmentsByRole.mockResolvedValue([
      {
        id: 'assignment_1',
        tenant_id: 'tenant_123',
        admin_user_id: 'admin_1',
        admin_role_id: 'role_ar_support',
        scope_type: 'tenant',
        scope_id: 'tenant_123',
        expires_at: null,
        assigned_by: 'admin_root',
        created_at: 1000,
        user: {
          id: 'admin_1',
          email: 'admin@example.com',
          name: null,
          status: 'active',
          is_active: true,
        },
      },
    ]);

    const { app, env } = createTestApp();
    const response = await app.request(
      '/api/admin/admin-roles/role_ar_support/assignments',
      {},
      env
    );
    const body = (await response.json()) as ErrorResponseBody;

    expect(response.status).toBe(200);
    expect(body.total).toBe(1);
    expect(repoMocks.getAssignmentsByRole).toHaveBeenCalledWith('role_ar_support', false);
  });

  it('should create a tenant-scoped role assignment', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_ar_support',
      tenant_id: 'tenant_123',
      is_system: false,
      permissions: ['admin:users:read'],
      hierarchy_level: 10,
      name: 'support',
    });
    repoMocks.findAdminUserByTenantAndId.mockResolvedValue({
      id: 'admin_2',
      tenant_id: 'tenant_123',
      email: 'support@example.com',
    });
    repoMocks.assignmentExists.mockResolvedValue(false);
    repoMocks.assignRole.mockResolvedValue({
      id: 'assignment_1',
      tenant_id: 'tenant_123',
      admin_user_id: 'admin_2',
      admin_role_id: 'role_ar_support',
      scope_type: 'tenant',
      scope_id: 'tenant_123',
      expires_at: null,
      assigned_by: 'admin_1',
      created_at: 1000,
    });

    const { app, env } = createTestApp();
    const response = await app.request(
      '/api/admin/admin-roles/role_ar_support/assignments',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-permissions': `${ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE},${ADMIN_PERMISSIONS.ADMIN_ROLES_READ}`,
          'x-test-hierarchy-level': '50',
        },
        body: JSON.stringify({
          admin_user_id: 'admin_2',
          scope_type: 'tenant',
        }),
      },
      env
    );
    const body = (await response.json()) as ErrorResponseBody;

    expect(response.status).toBe(201);
    expect(body.scope_type).toBe('tenant');
    expect(body.scope_id).toBe('tenant_123');
    expect(repoMocks.assignRole).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: 'tenant_123',
        admin_user_id: 'admin_2',
        admin_role_id: 'role_ar_support',
        scope_type: 'tenant',
        scope_id: 'tenant_123',
      })
    );
  });

  it('should reject duplicate role assignments for the same scope binding', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_ar_support',
      tenant_id: 'tenant_123',
      is_system: false,
      permissions: ['admin:users:read'],
      hierarchy_level: 10,
      name: 'support',
    });
    repoMocks.findAdminUserByTenantAndId.mockResolvedValue({
      id: 'admin_2',
      tenant_id: 'tenant_123',
      email: 'support@example.com',
    });
    repoMocks.assignmentExists.mockResolvedValue(true);

    const { app, env } = createTestApp();
    const response = await app.request(
      '/api/admin/admin-roles/role_ar_support/assignments',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-permissions': `${ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE},${ADMIN_PERMISSIONS.ADMIN_ROLES_READ}`,
          'x-test-hierarchy-level': '50',
        },
        body: JSON.stringify({
          admin_user_id: 'admin_2',
          scope_type: 'tenant',
        }),
      },
      env
    );
    const body = (await response.json()) as ErrorResponseBody;

    expect(response.status).toBe(409);
    expect(body.error_code).toBe(AR_ERROR_CODES.ADMIN_CONFLICT);
    expect(repoMocks.assignRole).not.toHaveBeenCalled();
  });

  it('should reject tenant-scoped role assignment for another tenant', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_ar_support',
      tenant_id: 'tenant_123',
      is_system: false,
      permissions: ['admin:users:read'],
      hierarchy_level: 10,
      name: 'support',
    });
    repoMocks.findAdminUserByTenantAndId.mockResolvedValue({
      id: 'admin_2',
      tenant_id: 'tenant_123',
      email: 'support@example.com',
    });

    const { app, env } = createTestApp();
    const response = await app.request(
      '/api/admin/admin-roles/role_ar_support/assignments',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-permissions': `${ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE},${ADMIN_PERMISSIONS.ADMIN_ROLES_READ}`,
          'x-test-hierarchy-level': '50',
        },
        body: JSON.stringify({
          admin_user_id: 'admin_2',
          scope_type: 'tenant',
          scope_id: 'tenant_other',
        }),
      },
      env
    );
    const body = (await response.json()) as ErrorResponseBody;

    expect(response.status).toBe(400);
    expect(body.error_code).toBe(AR_ERROR_CODES.ADMIN_INVALID_REQUEST);
    expect(repoMocks.assignRole).not.toHaveBeenCalled();
  });

  it('should reject global role assignment without platform authority', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_ar_support',
      tenant_id: 'tenant_123',
      is_system: false,
      permissions: ['admin:users:read'],
      hierarchy_level: 10,
      name: 'support',
    });
    repoMocks.findAdminUserByTenantAndId.mockResolvedValue({
      id: 'admin_2',
      tenant_id: 'tenant_123',
      email: 'support@example.com',
    });

    const { app, env } = createTestApp();
    const response = await app.request(
      '/api/admin/admin-roles/role_ar_support/assignments',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-permissions': `${ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE},${ADMIN_PERMISSIONS.ADMIN_ROLES_READ}`,
          'x-test-hierarchy-level': '50',
        },
        body: JSON.stringify({
          admin_user_id: 'admin_2',
          scope_type: 'global',
        }),
      },
      env
    );
    const body = (await response.json()) as ErrorResponseBody;

    expect(response.status).toBe(403);
    expect(body.error_code).toBe(AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
    expect(repoMocks.assignRole).not.toHaveBeenCalled();
  });

  it('should allow global role assignment with platform authority', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_ar_support',
      tenant_id: 'tenant_123',
      is_system: false,
      permissions: ['admin:users:read'],
      hierarchy_level: 10,
      name: 'support',
    });
    repoMocks.findAdminUserByTenantAndId.mockResolvedValue({
      id: 'admin_2',
      tenant_id: 'tenant_123',
      email: 'support@example.com',
    });
    repoMocks.assignmentExists.mockResolvedValue(false);
    repoMocks.assignRole.mockResolvedValue({
      id: 'assignment_global',
      tenant_id: 'tenant_123',
      admin_user_id: 'admin_2',
      admin_role_id: 'role_ar_support',
      scope_type: 'global',
      scope_id: null,
      expires_at: null,
      assigned_by: 'admin_1',
      created_at: 1000,
    });

    const { app, env } = createTestApp();
    const response = await app.request(
      '/api/admin/admin-roles/role_ar_support/assignments',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-permissions': `*,${ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE},${ADMIN_PERMISSIONS.ADMIN_ROLES_READ}`,
          'x-test-global-permissions': '*',
          'x-test-tenant-scope': '*',
          'x-test-hierarchy-level': '50',
          'x-test-global-hierarchy-level': '50',
        },
        body: JSON.stringify({
          admin_user_id: 'admin_2',
          scope_type: 'global',
        }),
      },
      env
    );
    const body = (await response.json()) as ErrorResponseBody;

    expect(response.status).toBe(201);
    expect(body.scope_type).toBe('global');
    expect(repoMocks.assignRole).toHaveBeenCalledWith(
      expect.objectContaining({
        scope_type: 'global',
        scope_id: undefined,
      })
    );
  });

  it('should reject org-scoped admin role assignment creation for now', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_ar_support',
      tenant_id: 'tenant_123',
      is_system: false,
      permissions: ['admin:users:read'],
      hierarchy_level: 10,
      name: 'support',
    });
    repoMocks.findAdminUserByTenantAndId.mockResolvedValue({
      id: 'admin_2',
      tenant_id: 'tenant_123',
      email: 'support@example.com',
    });

    const { app, env } = createTestApp();
    const response = await app.request(
      '/api/admin/admin-roles/role_ar_support/assignments',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-permissions': `${ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE},${ADMIN_PERMISSIONS.ADMIN_ROLES_READ}`,
          'x-test-hierarchy-level': '50',
        },
        body: JSON.stringify({
          admin_user_id: 'admin_2',
          scope_type: 'org',
          scope_id: 'org_1',
        }),
      },
      env
    );
    const body = (await response.json()) as ErrorResponseBody;

    expect(response.status).toBe(400);
    expect(body.error_code).toBe(AR_ERROR_CODES.ADMIN_INVALID_REQUEST);
    expect(repoMocks.assignRole).not.toHaveBeenCalled();
  });

  it('should update role assignment scope binding', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_ar_support',
      tenant_id: 'tenant_123',
      is_system: false,
      permissions: ['admin:users:read'],
      hierarchy_level: 10,
      name: 'support',
    });
    repoMocks.getAssignment.mockResolvedValue({
      id: 'assignment_1',
      tenant_id: 'tenant_123',
      admin_user_id: 'admin_2',
      admin_role_id: 'role_ar_support',
      scope_type: 'tenant',
      scope_id: 'tenant_123',
      expires_at: null,
      assigned_by: 'admin_1',
      created_at: 1000,
    });
    repoMocks.assignmentExists.mockResolvedValue(false);
    repoMocks.updateAssignment.mockResolvedValue({
      id: 'assignment_1',
      tenant_id: 'tenant_123',
      admin_user_id: 'admin_2',
      admin_role_id: 'role_ar_support',
      scope_type: 'tenant',
      scope_id: 'tenant_123',
      expires_at: 2000,
      assigned_by: 'admin_1',
      created_at: 1000,
    });

    const { app, env } = createTestApp();
    const response = await app.request(
      '/api/admin/admin-roles/role_ar_support/assignments/assignment_1',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-test-permissions': `${ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE},${ADMIN_PERMISSIONS.ADMIN_ROLES_READ}`,
          'x-test-hierarchy-level': '50',
        },
        body: JSON.stringify({
          scope_type: 'tenant',
          scope_id: 'tenant_123',
          expires_at: 2000,
        }),
      },
      env
    );

    expect(response.status).toBe(200);
    expect(repoMocks.updateAssignment).toHaveBeenCalledWith(
      'assignment_1',
      expect.objectContaining({
        scope_type: 'tenant',
        scope_id: 'tenant_123',
        expires_at: 2000,
      }),
      undefined
    );
  });

  describe('cross-tenant placement (global scope only for admins homed in the default tenant)', () => {
    const platformHeaders = {
      'Content-Type': 'application/json',
      'x-test-permissions': `*,${ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE},${ADMIN_PERMISSIONS.ADMIN_ROLES_READ}`,
      'x-test-global-permissions': '*',
      'x-test-tenant-scope': '*',
      'x-test-hierarchy-level': '50',
      'x-test-global-hierarchy-level': '50',
    };

    beforeEach(() => {
      repoMocks.getRole.mockResolvedValue({
        id: 'role_ar_support',
        tenant_id: 'tenant_123',
        is_system: false,
        permissions: ['admin:users:read'],
        hierarchy_level: 10,
        name: 'support',
      });
      repoMocks.findAdminUserByTenantAndId.mockResolvedValue({
        id: 'admin_2',
        tenant_id: 'tenant_123',
      });
      repoMocks.assignmentExists.mockResolvedValue(false);
    });

    it('refuses a global assignment for an admin homed in another tenant', async () => {
      const { app, env } = createTestApp();
      const response = await app.request(
        '/api/admin/admin-roles/role_ar_support/assignments',
        {
          method: 'POST',
          headers: platformHeaders,
          body: JSON.stringify({ admin_user_id: 'admin_2', scope_type: 'global' }),
        },
        { ...env, DEFAULT_TENANT_ID: 'platform' }
      );

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: 'cross_tenant_admin_requires_default_home',
      });
      expect(repoMocks.assignRole).not.toHaveBeenCalled();
    });

    it('still allows a tenant-scoped assignment for an admin homed in another tenant', async () => {
      repoMocks.assignRole.mockResolvedValue({ id: 'assignment_t', scope_type: 'tenant' });
      const { app, env } = createTestApp();
      const response = await app.request(
        '/api/admin/admin-roles/role_ar_support/assignments',
        {
          method: 'POST',
          headers: platformHeaders,
          body: JSON.stringify({ admin_user_id: 'admin_2', scope_type: 'tenant' }),
        },
        { ...env, DEFAULT_TENANT_ID: 'platform' }
      );

      expect(response.status).toBe(201);
    });

    it('refuses widening a tenant assignment to global for an admin homed elsewhere', async () => {
      repoMocks.getAssignment.mockResolvedValue({
        id: 'assignment_1',
        admin_role_id: 'role_ar_support',
        admin_user_id: 'admin_2',
        scope_type: 'tenant',
        scope_id: 'tenant_123',
      });
      const { app, env } = createTestApp();
      const response = await app.request(
        '/api/admin/admin-roles/role_ar_support/assignments/assignment_1',
        {
          method: 'PATCH',
          headers: platformHeaders,
          body: JSON.stringify({ scope_type: 'global' }),
        },
        { ...env, DEFAULT_TENANT_ID: 'platform' }
      );

      expect(response.status).toBe(409);
      expect(repoMocks.updateAssignment).not.toHaveBeenCalled();
    });

    it('keeps an existing global assignment updatable (expiry only) wherever the admin is homed', async () => {
      repoMocks.getAssignment.mockResolvedValue({
        id: 'assignment_g',
        admin_role_id: 'role_ar_support',
        admin_user_id: 'admin_2',
        scope_type: 'global',
        scope_id: null,
      });
      repoMocks.updateAssignment.mockResolvedValue({ id: 'assignment_g', scope_type: 'global' });
      const { app, env } = createTestApp();
      const response = await app.request(
        '/api/admin/admin-roles/role_ar_support/assignments/assignment_g',
        {
          method: 'PATCH',
          headers: platformHeaders,
          body: JSON.stringify({ expires_at: Date.now() + 86_400_000 }),
        },
        { ...env, DEFAULT_TENANT_ID: 'platform' }
      );

      expect(response.status).toBe(200);
      expect(repoMocks.updateAssignment).toHaveBeenCalled();
    });
  });

  describe('a global scope takes the wildcard from a global assignment', () => {
    // `permissions` adds up every assignment, so a wildcard held for the tenant is in it.
    const summedOnly = {
      'x-test-permissions': `*,${ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE},${ADMIN_PERMISSIONS.ADMIN_ROLES_READ}`,
      'x-test-global-permissions': ADMIN_PERMISSIONS.ADMIN_ROLES_READ,
      'x-test-tenant-scope': '*',
      'x-test-hierarchy-level': '50',
    };
    const wildcardWithoutGlobalScope = {
      ...summedOnly,
      'x-test-global-permissions': '*',
      'x-test-tenant-scope': 'tenant_123',
    };

    beforeEach(() => {
      repoMocks.getRole.mockResolvedValue({
        id: 'role_ar_support',
        tenant_id: 'tenant_123',
        is_system: false,
        permissions: ['admin:users:read'],
        hierarchy_level: 10,
        name: 'support',
      });
      repoMocks.findAdminUserByTenantAndId.mockResolvedValue({
        id: 'admin_2',
        tenant_id: 'tenant_123',
      });
      repoMocks.getAssignment.mockResolvedValue({
        id: 'assignment_1',
        admin_role_id: 'role_ar_support',
        admin_user_id: 'admin_2',
        scope_type: 'tenant',
        scope_id: 'tenant_123',
      });
      repoMocks.assignmentExists.mockResolvedValue(false);
    });

    it.each([
      ['a wildcard that is not a global one', summedOnly],
      ['a global wildcard under a tenant scope', wildcardWithoutGlobalScope],
    ])('refuses %s to create a global assignment', async (_name, headers) => {
      const { app, env } = createTestApp();
      const response = await app.request(
        '/api/admin/admin-roles/role_ar_support/assignments',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ admin_user_id: 'admin_2', scope_type: 'global' }),
        },
        env
      );

      expect(response.status).toBe(403);
      expect(repoMocks.assignRole).not.toHaveBeenCalled();
    });

    it.each([
      ['a wildcard that is not a global one', summedOnly],
      ['a global wildcard under a tenant scope', wildcardWithoutGlobalScope],
    ])('refuses %s to widen an assignment to global', async (_name, headers) => {
      const { app, env } = createTestApp();
      const response = await app.request(
        '/api/admin/admin-roles/role_ar_support/assignments/assignment_1',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ scope_type: 'global' }),
        },
        env
      );

      expect(response.status).toBe(403);
      expect(repoMocks.updateAssignment).not.toHaveBeenCalled();
    });

    it('lets a global wildcard widen an assignment to global', async () => {
      repoMocks.updateAssignment.mockResolvedValue({ id: 'assignment_1', scope_type: 'global' });
      const { app, env } = createTestApp();
      const response = await app.request(
        '/api/admin/admin-roles/role_ar_support/assignments/assignment_1',
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            ...summedOnly,
            'x-test-global-permissions': '*',
            'x-test-global-hierarchy-level': '50',
          },
          body: JSON.stringify({ scope_type: 'global' }),
        },
        env
      );

      expect(response.status).toBe(200);
    });
  });

  it('should reject creating a role at or above the caller hierarchy level', async () => {
    repoMocks.findByName.mockResolvedValue(null);

    const { app, env } = createTestApp();
    const response = await app.request(
      '/api/admin/admin-roles',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-permissions': `${ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE},${ADMIN_PERMISSIONS.ADMIN_ROLES_READ}`,
          'x-test-hierarchy-level': '10',
        },
        body: JSON.stringify({
          name: 'peer-admin',
          permissions: [ADMIN_PERMISSIONS.ADMIN_USERS_READ],
          hierarchy_level: 10,
        }),
      },
      env
    );
    const body = (await response.json()) as ErrorResponseBody;

    expect(response.status).toBe(403);
    expect(body.error_code).toBe(AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
    expect(repoMocks.createRole).not.toHaveBeenCalled();
  });

  it('should not create a role for a caller whose hierarchy is unknown', async () => {
    repoMocks.findByName.mockResolvedValue(null);

    const { app, env } = createTestApp();
    const response = await app.request(
      '/api/admin/admin-roles',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-permissions': `${ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE},${ADMIN_PERMISSIONS.ADMIN_ROLES_READ}`,
        },
        body: JSON.stringify({
          name: 'unranked',
          permissions: [ADMIN_PERMISSIONS.ADMIN_ROLES_READ],
          hierarchy_level: 1,
        }),
      },
      env
    );

    expect(response.status).toBe(403);
    expect(repoMocks.createRole).not.toHaveBeenCalled();
  });

  it('should reject granting permissions the caller does not possess', async () => {
    repoMocks.findByName.mockResolvedValue(null);

    const { app, env } = createTestApp();
    const response = await app.request(
      '/api/admin/admin-roles',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-permissions': `${ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE},${ADMIN_PERMISSIONS.ADMIN_ROLES_READ}`,
          'x-test-hierarchy-level': '50',
        },
        body: JSON.stringify({
          name: 'dangerous-admin',
          permissions: [ADMIN_PERMISSIONS.SECURITY_WRITE],
          hierarchy_level: 1,
        }),
      },
      env
    );
    const body = (await response.json()) as ErrorResponseBody;

    expect(response.status).toBe(403);
    expect(body.error_code).toBe(AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
    expect(repoMocks.createRole).not.toHaveBeenCalled();
  });

  it('should reject privilege-escalating role updates', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_custom',
      tenant_id: 'tenant_123',
      is_system: false,
      role_type: 'custom',
    });

    const { app, env } = createTestApp();
    const response = await app.request(
      '/api/admin/admin-roles/role_custom',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-test-permissions': `${ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE},${ADMIN_PERMISSIONS.ADMIN_ROLES_READ}`,
          'x-test-hierarchy-level': '50',
        },
        body: JSON.stringify({
          permissions: [ADMIN_PERMISSIONS.SECURITY_WRITE],
        }),
      },
      env
    );
    const body = (await response.json()) as ErrorResponseBody;

    expect(response.status).toBe(403);
    expect(body.error_code).toBe(AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
    expect(repoMocks.updateRole).not.toHaveBeenCalled();
  });

  it('should reject deleting builtin or system roles', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_builtin',
      tenant_id: 'tenant_123',
      is_system: true,
      role_type: 'builtin',
      name: 'ar_super_admin',
    });

    const { app, env } = createTestApp();
    const response = await app.request(
      '/api/admin/admin-roles/role_builtin',
      {
        method: 'DELETE',
        headers: {
          'x-test-permissions': `${ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE},${ADMIN_PERMISSIONS.ADMIN_ROLES_READ}`,
        },
      },
      env
    );
    const body = (await response.json()) as ErrorResponseBody;

    expect(response.status).toBe(403);
    expect(body.error_code).toBe(AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
    expect(repoMocks.deleteRole).not.toHaveBeenCalled();
  });

  it('should list tenant-only roles deterministically when system roles are excluded', async () => {
    repoMocks.getRolesByTenant.mockResolvedValue([
      { id: 'b', name: 'beta', hierarchy_level: 10 },
      { id: 'a', name: 'alpha', hierarchy_level: 10 },
      { id: 'top', name: 'top', hierarchy_level: 20 },
    ]);
    const { app, env } = createTestApp();

    const response = await app.request('/api/admin/admin-roles?include_system=false', {}, env);
    const body = (await response.json()) as RoleListResponseBody;

    expect(response.status).toBe(200);
    expect(body.items.map((role) => role.name)).toEqual(['top', 'alpha', 'beta']);
    expect(repoMocks.getSystemRoles).not.toHaveBeenCalled();
  });

  it('should expose the permission catalog as a stable public contract', async () => {
    const { app, env } = createTestApp();

    const response = await app.request('/api/admin/admin-roles/permissions/list', {}, env);
    const body = (await response.json()) as { items: Array<{ key: string }>; total: number };

    expect(response.status).toBe(200);
    expect(body.total).toBe(body.items.length);
    expect(body.items.map((item) => item.key)).toEqual(
      expect.arrayContaining([
        '*',
        ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE,
        ADMIN_PERMISSIONS.GROUPS_READ,
        ADMIN_PERMISSIONS.GROUPS_WRITE,
      ])
    );
  });

  it('should return effective permissions only for a tenant-accessible role', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_ar_support',
      tenant_id: 'tenant_123',
      is_system: false,
      name: 'support',
      permissions: ['admin:users:read'],
      inherits_from: 'role_ar_viewer',
    });
    repoMocks.getEffectivePermissions.mockResolvedValue(['admin:users:read', 'admin:clients:read']);
    const { app, env } = createTestApp();

    const response = await app.request(
      '/api/admin/admin-roles/role_ar_support/effective-permissions',
      {},
      env
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body.effective_permissions).toEqual(['admin:users:read', 'admin:clients:read']);
  });

  it.each([
    ['missing role', null],
    ['foreign custom role', { id: 'foreign', tenant_id: 'other', is_system: false }],
  ])('should hide effective permissions for a %s', async (_label, role) => {
    repoMocks.getRole.mockResolvedValue(role);
    const { app, env } = createTestApp();

    const response = await app.request(
      '/api/admin/admin-roles/foreign/effective-permissions',
      {},
      env
    );

    expect(response.status).toBe(404);
    expect(repoMocks.getEffectivePermissions).not.toHaveBeenCalled();
  });

  it('should create a custom role without exceeding the caller permissions', async () => {
    repoMocks.findByName.mockResolvedValue(null);
    repoMocks.createRole.mockResolvedValue({
      id: 'role_auditor',
      tenant_id: 'tenant_123',
      name: 'auditor',
      permissions: [ADMIN_PERMISSIONS.ADMIN_USERS_READ],
      hierarchy_level: 5,
    });
    const { app, env } = createTestApp();

    const response = await app.request(
      '/api/admin/admin-roles',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-permissions': `${ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE},${ADMIN_PERMISSIONS.ADMIN_USERS_READ}`,
          'x-test-hierarchy-level': '10',
        },
        body: JSON.stringify({
          name: 'auditor',
          permissions: [ADMIN_PERMISSIONS.ADMIN_USERS_READ],
          hierarchy_level: 5,
        }),
      },
      env
    );

    expect(response.status).toBe(201);
    expect(repoMocks.createRole).toHaveBeenCalledWith(
      expect.objectContaining({ tenant_id: 'tenant_123', role_type: 'custom' })
    );
    expect(repoMocks.createAuditLog).toHaveBeenCalled();
  });

  it.each([
    ['missing name', { permissions: [] }, 400],
    ['non-array permissions', { name: 'bad', permissions: 'admin:users:read' }, 400],
    ['duplicate name', { name: 'duplicate', permissions: [] }, 409],
  ])('should reject role creation with %s', async (_label, body, status) => {
    repoMocks.findByName.mockResolvedValue({ id: 'existing' });
    const { app, env } = createTestApp();

    const response = await app.request(
      '/api/admin/admin-roles',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-permissions': '*',
        },
        body: JSON.stringify(body),
      },
      env
    );

    expect(response.status).toBe(status);
    expect(repoMocks.createRole).not.toHaveBeenCalled();
  });

  it('should update a tenant custom role and audit the exact changes', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_custom',
      tenant_id: 'tenant_123',
      is_system: false,
      role_type: 'custom',
      hierarchy_level: 5,
      permissions: ['admin:users:read'],
    });
    repoMocks.updateRole.mockResolvedValue({ id: 'role_custom', display_name: 'Updated' });
    const { app, env } = createTestApp();

    const response = await app.request(
      '/api/admin/admin-roles/role_custom',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-test-permissions': '*',
          'x-test-hierarchy-level': '50',
        },
        body: JSON.stringify({ display_name: 'Updated', hierarchy_level: 10 }),
      },
      env
    );

    expect(response.status).toBe(200);
    expect(repoMocks.updateRole).toHaveBeenCalledWith(
      'role_custom',
      expect.objectContaining({ display_name: 'Updated', hierarchy_level: 10 }),
      // Written only while the role still grants what the decision was made against.
      { expected: expect.objectContaining({ hierarchy_level: 5 }) as unknown }
    );
    expect(repoMocks.createAuditLog).toHaveBeenCalled();
  });

  it.each([
    ['missing role', null, 404],
    ['foreign role', { id: 'role_foreign', tenant_id: 'other', is_system: false }, 404],
    ['system role', { id: 'role_system', tenant_id: 'tenant_123', is_system: true }, 403],
  ])('should reject updates to a %s', async (_label, role, status) => {
    repoMocks.getRole.mockResolvedValue(role);
    const { app, env } = createTestApp();

    const response = await app.request(
      '/api/admin/admin-roles/role_target',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-test-permissions': '*' },
        body: JSON.stringify({ display_name: 'Updated' }),
      },
      env
    );

    expect(response.status).toBe(status);
    expect(repoMocks.updateRole).not.toHaveBeenCalled();
  });

  it('should delete only an unassigned tenant custom role and audit it', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_custom',
      tenant_id: 'tenant_123',
      is_system: false,
      role_type: 'custom',
      name: 'custom',
    });
    repoMocks.getUsersByRole.mockResolvedValue([]);
    const { app, env } = createTestApp();

    const response = await app.request(
      '/api/admin/admin-roles/role_custom',
      { method: 'DELETE', headers: { 'x-test-permissions': ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE } },
      env
    );

    expect(response.status).toBe(200);
    expect(repoMocks.deleteRole).toHaveBeenCalledWith('role_custom');
    expect(repoMocks.createAuditLog).toHaveBeenCalled();
  });

  it('should reject deletion while a custom role remains assigned', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_custom',
      tenant_id: 'tenant_123',
      is_system: false,
      role_type: 'custom',
    });
    repoMocks.getUsersByRole.mockResolvedValue(['admin_2']);
    const { app, env } = createTestApp();

    const response = await app.request(
      '/api/admin/admin-roles/role_custom',
      { method: 'DELETE', headers: { 'x-test-permissions': ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE } },
      env
    );

    expect(response.status).toBe(409);
    expect(repoMocks.deleteRole).not.toHaveBeenCalled();
  });

  it('should reject deletion while a pending invitation still targets the role', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_custom',
      tenant_id: 'tenant_123',
      is_system: false,
      role_type: 'custom',
    });
    repoMocks.getUsersByRole.mockResolvedValue([]);
    repoMocks.adminAdapterQueryOne.mockResolvedValue({ id: 'invitation_1' });
    const { app, env } = createTestApp();

    const response = await app.request(
      '/api/admin/admin-roles/role_custom',
      { method: 'DELETE', headers: { 'x-test-permissions': ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE } },
      env
    );

    expect(response.status).toBe(409);
    expect(repoMocks.adminAdapterQueryOne).toHaveBeenCalledWith(
      expect.stringContaining("status = 'pending'"),
      ['tenant_123', 'role_custom', expect.any(Number)]
    );
    expect(repoMocks.deleteRole).not.toHaveBeenCalled();
  });

  it('should remove a non-platform assignment and leave audit evidence', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_ar_support',
      tenant_id: 'tenant_123',
      is_system: false,
      name: 'support',
    });
    repoMocks.getAssignment.mockResolvedValue({
      id: 'assignment_1',
      admin_role_id: 'role_ar_support',
      admin_user_id: 'admin_2',
      scope_type: 'tenant',
      scope_id: 'tenant_123',
    });
    repoMocks.removeAssignmentById.mockResolvedValue(true);
    const { app, env } = createTestApp();

    const response = await app.request(
      '/api/admin/admin-roles/role_ar_support/assignments/assignment_1',
      { method: 'DELETE', headers: { 'x-test-permissions': ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE } },
      env
    );

    expect(response.status).toBe(200);
    expect(repoMocks.removeAssignmentById).toHaveBeenCalledWith('assignment_1', undefined);
    expect(repoMocks.createAuditLog).toHaveBeenCalled();
  });

  it('should protect the final platform role assignment from deletion', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_ar_super_admin',
      tenant_id: 'default',
      is_system: true,
      name: 'ar_super_admin',
    });
    repoMocks.getAssignment.mockResolvedValue({
      id: 'assignment_1',
      admin_role_id: 'role_ar_super_admin',
      admin_user_id: 'admin_2',
    });
    repoMocks.adminAdapterQueryOne.mockResolvedValue({ count: 1 });
    const { app, env } = createTestApp();

    const response = await app.request(
      '/api/admin/admin-roles/role_ar_super_admin/assignments/assignment_1',
      { method: 'DELETE', headers: { 'x-test-permissions': ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE } },
      env
    );

    expect(response.status).toBe(409);
    expect(repoMocks.removeAssignmentById).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', '/api/admin/admin-roles/role_ar_support/assignments'],
    ['PATCH', '/api/admin/admin-roles/role_ar_support/assignments/assignment_1'],
    ['DELETE', '/api/admin/admin-roles/role_ar_support/assignments/assignment_1'],
    ['POST', '/api/admin/admin-roles'],
    ['PATCH', '/api/admin/admin-roles/role_ar_support'],
    ['DELETE', '/api/admin/admin-roles/role_ar_support'],
  ])('should reject %s %s without role-write authority', async (method, path) => {
    const { app, env } = createTestApp();
    const response = await app.request(
      path,
      {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: method === 'POST' || method === 'PATCH' ? '{}' : undefined,
      },
      env
    );

    expect(response.status).toBe(403);
  });

  it.each([
    ['missing role', null, { admin_user_id: 'admin_2' }, { id: 'admin_2' }, 404],
    [
      'foreign role',
      { id: 'foreign', tenant_id: 'other', is_system: false },
      { admin_user_id: 'admin_2' },
      { id: 'admin_2' },
      404,
    ],
    [
      'missing user id',
      { id: 'role_ar_support', tenant_id: 'tenant_123', hierarchy_level: 1 },
      {},
      null,
      400,
    ],
    [
      'foreign user',
      { id: 'role_ar_support', tenant_id: 'tenant_123', hierarchy_level: 1 },
      { admin_user_id: 'admin_foreign' },
      null,
      404,
    ],
    [
      'peer hierarchy role',
      { id: 'role_ar_support', tenant_id: 'tenant_123', hierarchy_level: 50 },
      { admin_user_id: 'admin_2' },
      { id: 'admin_2' },
      403,
    ],
    [
      'invalid expiry',
      { id: 'role_ar_support', tenant_id: 'tenant_123', hierarchy_level: 1 },
      { admin_user_id: 'admin_2', expires_at: 0 },
      { id: 'admin_2' },
      400,
    ],
  ])('should reject assignment creation for %s', async (_label, role, body, user, status) => {
    repoMocks.getRole.mockResolvedValue(role);
    repoMocks.findAdminUserByTenantAndId.mockResolvedValue(user);
    const { app, env } = createTestApp();

    const response = await app.request(
      '/api/admin/admin-roles/role_ar_support/assignments',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-permissions': ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE,
          'x-test-hierarchy-level': '50',
        },
        body: JSON.stringify(body),
      },
      env
    );

    expect(response.status).toBe(status);
    expect(repoMocks.assignRole).not.toHaveBeenCalled();
  });

  it.each([
    ['missing role', null, null, {}, 404],
    [
      'assignment for another role',
      { id: 'role_ar_support', tenant_id: 'tenant_123' },
      { id: 'assignment_1', admin_role_id: 'other', admin_user_id: 'admin_2' },
      {},
      404,
    ],
    [
      'foreign tenant scope',
      { id: 'role_ar_support', tenant_id: 'tenant_123' },
      {
        id: 'assignment_1',
        admin_role_id: 'role_ar_support',
        admin_user_id: 'admin_2',
        scope_type: 'tenant',
        scope_id: 'tenant_123',
      },
      { scope_id: 'other' },
      400,
    ],
    [
      'global escalation',
      { id: 'role_ar_support', tenant_id: 'tenant_123' },
      {
        id: 'assignment_1',
        admin_role_id: 'role_ar_support',
        admin_user_id: 'admin_2',
        scope_type: 'tenant',
        scope_id: 'tenant_123',
      },
      { scope_type: 'global' },
      403,
    ],
    [
      'invalid expiry',
      { id: 'role_ar_support', tenant_id: 'tenant_123' },
      {
        id: 'assignment_1',
        admin_role_id: 'role_ar_support',
        admin_user_id: 'admin_2',
        scope_type: 'tenant',
        scope_id: 'tenant_123',
      },
      { expires_at: -1 },
      400,
    ],
  ])('should reject assignment update for %s', async (_label, role, assignment, body, status) => {
    repoMocks.getRole.mockResolvedValue(role);
    repoMocks.getAssignment.mockResolvedValue(assignment);
    const { app, env } = createTestApp();

    const response = await app.request(
      '/api/admin/admin-roles/role_ar_support/assignments/assignment_1',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-test-permissions': ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE,
        },
        body: JSON.stringify(body),
      },
      env
    );

    expect(response.status).toBe(status);
    expect(repoMocks.updateAssignment).not.toHaveBeenCalled();
  });

  it('should reject an assignment update that duplicates another scope binding', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_ar_support',
      tenant_id: 'tenant_123',
      hierarchy_level: 10,
    });
    repoMocks.getAssignment.mockResolvedValue({
      id: 'assignment_1',
      admin_role_id: 'role_ar_support',
      admin_user_id: 'admin_2',
      scope_type: 'tenant',
      scope_id: 'tenant_123',
    });
    repoMocks.assignmentExists.mockResolvedValue(true);
    const { app, env } = createTestApp();

    const response = await app.request(
      '/api/admin/admin-roles/role_ar_support/assignments/assignment_1',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-test-permissions': ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE,
          'x-test-hierarchy-level': '50',
        },
        body: JSON.stringify({ expires_at: null }),
      },
      env
    );

    expect(response.status).toBe(409);
    expect(repoMocks.updateAssignment).not.toHaveBeenCalled();
  });

  it('should pass the explicit expired-assignment flag to the tenant-scoped repository', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_ar_support',
      tenant_id: 'tenant_123',
      is_system: false,
    });
    repoMocks.getAssignmentsByRole.mockResolvedValue([]);
    const { app, env } = createTestApp();

    const response = await app.request(
      '/api/admin/admin-roles/role_ar_support/assignments?include_expired=true',
      {},
      env
    );

    expect(response.status).toBe(200);
    expect(repoMocks.getAssignmentsByRole).toHaveBeenCalledWith('role_ar_support', true);
  });

  it('should report a concurrently removed assignment instead of claiming an update', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_ar_support',
      tenant_id: 'tenant_123',
      hierarchy_level: 10,
    });
    repoMocks.getAssignment.mockResolvedValue({
      id: 'assignment_1',
      admin_role_id: 'role_ar_support',
      admin_user_id: 'admin_2',
      scope_type: 'tenant',
      scope_id: 'tenant_123',
    });
    repoMocks.assignmentExists.mockResolvedValue(false);
    repoMocks.updateAssignment.mockResolvedValue(null);
    const { app, env } = createTestApp();

    const response = await app.request(
      '/api/admin/admin-roles/role_ar_support/assignments/assignment_1',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-test-permissions': ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE,
          'x-test-hierarchy-level': '50',
        },
        body: JSON.stringify({ expires_at: null }),
      },
      env
    );

    expect(response.status).toBe(404);
    expect(repoMocks.createAuditLog).not.toHaveBeenCalled();
  });

  it('should map repository-protected role deletion to insufficient permissions', async () => {
    repoMocks.getRole.mockResolvedValue({
      id: 'role_protected',
      tenant_id: 'tenant_123',
      is_system: false,
      role_type: 'custom',
      name: 'protected',
    });
    repoMocks.getUsersByRole.mockResolvedValue([]);
    repoMocks.deleteRole.mockRejectedValue(new Error('Cannot delete protected role'));
    const { app, env } = createTestApp();

    const response = await app.request(
      '/api/admin/admin-roles/role_protected',
      { method: 'DELETE', headers: { 'x-test-permissions': ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE } },
      env
    );

    expect(response.status).toBe(403);
    expect(repoMocks.createAuditLog).not.toHaveBeenCalled();
  });
  describe('admin step-up on assignment changes', () => {
    const refusal = () =>
      new Response(JSON.stringify({ error: 'step_up_required' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    const headers = {
      'Content-Type': 'application/json',
      'x-test-permissions': `${ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE},${ADMIN_PERMISSIONS.ADMIN_ROLES_READ}`,
      'x-test-hierarchy-level': '50',
    };
    const base = '/api/admin/admin-roles/role_ar_support/assignments';

    beforeEach(() => {
      repoMocks.getRole.mockResolvedValue({
        id: 'role_ar_support',
        tenant_id: 'tenant_123',
        is_system: false,
        hierarchy_level: 10,
        name: 'support',
      });
      repoMocks.findAdminUserByTenantAndId.mockResolvedValue({ id: 'admin_2' });
      repoMocks.assignmentExists.mockResolvedValue(false);
      repoMocks.assignRole.mockResolvedValue({ id: 'assignment_1' });
      repoMocks.getAssignment.mockResolvedValue({
        id: 'assignment_1',
        admin_role_id: 'role_ar_support',
        admin_user_id: 'admin_2',
        scope_type: 'tenant',
        scope_id: 'tenant_123',
      });
      repoMocks.updateAssignment.mockResolvedValue({ id: 'assignment_1' });
      repoMocks.removeAssignmentById.mockResolvedValue(true);
    });

    const post = (body: unknown) => {
      const { app, env } = createTestApp();
      return app.request(base, { method: 'POST', headers, body: JSON.stringify(body) }, env);
    };

    it('grants only with step-up, naming the user, role, scope and expiry', async () => {
      const response = await post({ admin_user_id: 'admin_2', expires_at: 4102444800000 });

      expect(response.status).toBe(201);
      expect(stepUp.gate).toHaveBeenCalledTimes(1);
      expect(stepUp.gate).toHaveBeenCalledWith(expect.anything(), {
        operation: 'admin.role.grant',
        targetTenantId: 'tenant_123',
        targetIds: ['admin_2', 'role_ar_support'],
        params: {
          role: 'role_ar_support',
          scope_type: 'tenant',
          scope_id: 'tenant_123',
          expires_at: 4102444800000,
        },
      });
    });

    it('does not grant when step-up is refused', async () => {
      stepUp.gate.mockResolvedValueOnce(refusal());

      const response = await post({ admin_user_id: 'admin_2' });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'step_up_required' });
      expect(repoMocks.assignRole).not.toHaveBeenCalled();
    });

    it('does not spend a receipt on a grant that fails validation', async () => {
      expect((await post({})).status).toBe(400);
      expect((await post({ admin_user_id: 'admin_2', expires_at: -5 })).status).toBe(400);
      repoMocks.assignmentExists.mockResolvedValueOnce(true);
      expect((await post({ admin_user_id: 'admin_2' })).status).toBe(409);

      expect(stepUp.gate).not.toHaveBeenCalled();
    });

    it('treats a change to an assignment as a grant, after its checks', async () => {
      const { app, env } = createTestApp();
      const patch = (body: unknown) =>
        app.request(
          `${base}/assignment_1`,
          { method: 'PATCH', headers, body: JSON.stringify(body) },
          env
        );

      expect((await patch({ expires_at: -1 })).status).toBe(400);
      expect(stepUp.gate).not.toHaveBeenCalled();

      stepUp.gate.mockResolvedValueOnce(refusal());
      expect((await patch({ expires_at: 2000 })).status).toBe(403);
      expect(repoMocks.updateAssignment).not.toHaveBeenCalled();

      expect((await patch({ expires_at: 2000 })).status).toBe(200);
      expect(stepUp.gate).toHaveBeenLastCalledWith(expect.anything(), {
        operation: 'admin.role.grant',
        targetTenantId: 'tenant_123',
        targetIds: ['admin_2', 'role_ar_support', 'assignment_1'],
        params: {
          role: 'role_ar_support',
          scope_type: 'tenant',
          scope_id: 'tenant_123',
          expires_at: 2000,
        },
        alsoCovers: ['admin.role_assignment.shorten'],
        onlyAffectsAdminId: 'admin_2',
        approvalSummary: expect.any(Function) as unknown,
      });
      // Text or a later end takes nothing away.
      repoMocks.getAssignment.mockResolvedValue({
        id: 'assignment_1',
        admin_user_id: 'admin_2',
        admin_role_id: 'role_ar_support',
        scope_type: 'tenant',
        scope_id: 'tenant_123',
        expires_at: 2000,
      });
      expect((await patch({ expires_at: 3000 })).status).toBe(200);
      expect(stepUp.gate).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ operation: 'admin.role.grant', alsoCovers: undefined })
      );
    });

    it('removes an assignment only with step-up', async () => {
      const { app, env } = createTestApp();
      stepUp.gate.mockResolvedValueOnce(refusal());

      const refused = await app.request(`${base}/assignment_1`, { method: 'DELETE', headers }, env);
      expect(refused.status).toBe(403);
      expect(repoMocks.removeAssignmentById).not.toHaveBeenCalled();

      const allowed = await app.request(`${base}/assignment_1`, { method: 'DELETE', headers }, env);
      expect(allowed.status).toBe(200);
      expect(stepUp.gate).toHaveBeenLastCalledWith(expect.anything(), {
        operation: 'admin.role.revoke',
        targetTenantId: 'tenant_123',
        targetIds: ['admin_2', 'role_ar_support', 'assignment_1'],
        params: { role: 'role_ar_support', scope_type: 'tenant', scope_id: 'tenant_123' },
        onlyAffectsAdminId: 'admin_2',
        approvalSummary: expect.any(Function) as unknown,
      });
    });

    it('keeps refusing the last platform admin before the gate', async () => {
      repoMocks.getRole.mockResolvedValue({
        id: 'role_ar_support',
        tenant_id: 'default',
        is_system: true,
        name: 'ar_super_admin',
      });
      repoMocks.adminAdapterQueryOne.mockResolvedValue({ count: 1 });
      const { app, env } = createTestApp();

      const response = await app.request(
        `${base}/assignment_1`,
        { method: 'DELETE', headers },
        env
      );

      expect(response.status).toBe(409);
      expect(stepUp.gate).not.toHaveBeenCalled();
      expect(repoMocks.removeAssignmentById).not.toHaveBeenCalled();
    });
  });

  describe('admin step-up on role definition changes', () => {
    const refusal = () =>
      new Response(JSON.stringify({ error: 'step_up_required' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    const headers = {
      'Content-Type': 'application/json',
      'x-test-permissions': '*',
      'x-test-hierarchy-level': '50',
    };
    const patch = (body: unknown) => {
      const { app, env } = createTestApp();
      return app.request(
        '/api/admin/admin-roles/role_custom',
        { method: 'PATCH', headers, body: JSON.stringify(body) },
        env
      );
    };

    beforeEach(() => {
      stepUp.gate.mockReset();
      stepUp.gate.mockResolvedValue(null);
      repoMocks.getRole.mockResolvedValue({
        id: 'role_custom',
        tenant_id: 'tenant_123',
        is_system: false,
        role_type: 'custom',
        hierarchy_level: 5,
        permissions: ['admin:users:read'],
        inherits_from: null,
      });
      repoMocks.updateRole.mockResolvedValue({ id: 'role_custom' });
    });

    it('adding permissions is gated, bound to the role and the sorted new permissions', async () => {
      const response = await patch({ permissions: ['admin:users:write', 'admin:users:read'] });

      expect(response.status).toBe(200);
      expect(stepUp.gate).toHaveBeenCalledTimes(1);
      expect(stepUp.gate).toHaveBeenCalledWith(expect.anything(), {
        operation: 'admin.role.grant',
        targetTenantId: 'tenant_123',
        targetIds: ['role_custom'],
        params: {
          role_definition: 'role_custom',
          permissions: ['admin:users:read', 'admin:users:write'],
          inherits_from: null,
          hierarchy_level: 5,
        },
        approvalSummary: expect.objectContaining({
          role_id: 'role_custom',
          permissions: 'admin:users:read, admin:users:write',
        }) as unknown,
      });
    });

    it('does not change the role when the step-up is refused', async () => {
      stepUp.gate.mockResolvedValueOnce(refusal());

      const response = await patch({ permissions: ['admin:users:write'] });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'step_up_required' });
      expect(repoMocks.updateRole).not.toHaveBeenCalled();
    });

    it('changing inherits_from is gated and bound to the new parent', async () => {
      repoMocks.getRole.mockImplementation(async (id: string) =>
        id === 'role_custom'
          ? {
              id: 'role_custom',
              tenant_id: 'tenant_123',
              is_system: false,
              hierarchy_level: 5,
              permissions: [],
              inherits_from: null,
            }
          : { id, tenant_id: 'tenant_123', is_system: false, hierarchy_level: 5, permissions: [] }
      );
      stepUp.gate.mockResolvedValueOnce(refusal());

      const response = await patch({ inherits_from: 'role_parent' });

      expect(response.status).toBe(403);
      expect(repoMocks.updateRole).not.toHaveBeenCalled();
      expect(stepUp.gate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          operation: 'admin.role.grant',
          params: {
            role_definition: 'role_custom',
            permissions: [],
            inherits_from: 'role_parent',
            hierarchy_level: 5,
          },
        })
      );
    });

    it('raising hierarchy_level is gated and bound to the new level', async () => {
      stepUp.gate.mockResolvedValueOnce(refusal());

      const response = await patch({ hierarchy_level: 20 });

      expect(response.status).toBe(403);
      expect(repoMocks.updateRole).not.toHaveBeenCalled();
      expect(stepUp.gate).toHaveBeenCalledWith(expect.anything(), {
        operation: 'admin.role.grant',
        targetTenantId: 'tenant_123',
        targetIds: ['role_custom'],
        params: {
          role_definition: 'role_custom',
          permissions: ['admin:users:read'],
          inherits_from: null,
          hierarchy_level: 20,
        },
        alsoCovers: ['admin.role.update'],
        approvalSummary: expect.objectContaining({
          role_id: 'role_custom',
          hierarchy_level: 20,
        }) as unknown,
      });
    });

    it('binds the whole resulting role, so a receipt for one shape does not save another', async () => {
      stepUp.gate.mockResolvedValue(refusal());
      const paramsOf = async (body: unknown) => {
        stepUp.gate.mockClear();
        await patch(body);
        return (stepUp.gate.mock.calls as unknown as [unknown, { params: unknown }][])[0]?.[1]
          .params;
      };
      const lowered = await paramsOf({ permissions: ['admin:users:write'], hierarchy_level: 1 });
      const kept = await paramsOf({ permissions: ['admin:users:write'] });
      expect(lowered).not.toEqual(kept);
    });

    it('lowering hierarchy_level is a role update, keeping it is ungated', async () => {
      expect((await patch({ hierarchy_level: 5 })).status).toBe(200);
      expect(stepUp.gate).not.toHaveBeenCalled();
      expect((await patch({ hierarchy_level: 1 })).status).toBe(200);
      expect(stepUp.gate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          operation: 'admin.role.update',
          alsoCovers: undefined,
          params: expect.objectContaining({ hierarchy_level: 1 }) as unknown,
        })
      );
    });

    it('a role changed by another request since it was read is a conflict, not overwritten', async () => {
      const { AdminRoleChangedError } = await import('@authrim/ar-lib-core');
      repoMocks.updateRole.mockRejectedValueOnce(new AdminRoleChangedError());
      const response = await patch({ permissions: [] });
      expect(response.status).toBe(409);
    });

    it('removing permissions is a role update, editing text is ungated', async () => {
      expect((await patch({ permissions: ['admin:users:read'] })).status).toBe(200);
      expect((await patch({ display_name: 'Renamed' })).status).toBe(200);
      expect(stepUp.gate).not.toHaveBeenCalled();
      expect((await patch({ permissions: [] })).status).toBe(200);
      expect(stepUp.gate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          operation: 'admin.role.update',
          params: expect.objectContaining({
            permissions: [],
            removes_permissions: ['admin:users:read'],
          }) as unknown,
        })
      );
    });

    it('does not call the gate when validation fails', async () => {
      expect((await patch({ permissions: 'admin:users:write' })).status).toBe(400);
      expect(stepUp.gate).not.toHaveBeenCalled();
      expect(repoMocks.updateRole).not.toHaveBeenCalled();
    });
  });
});
