import type { Context, Hono, Next } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import { capabilityRefusal } from './capability-authorization';
import {
  ADMIN_PERMISSIONS,
  getLogger,
  hasAdminPermission,
  hasMalformedPercentEscape,
  hasGlobalAdminRole,
  ADMIN_ROLE_GROUPS,
  type AdminAuthContext,
  type TenantCapability,
} from '@authrim/ar-lib-core';

export type AdminRouteMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface AdminRouteAccessRule {
  pattern: string;
  methods: AdminRouteMethod[];
  permissions?: string[];
  anyPermissions?: string[];
  roles?: string[];
  authenticated?: boolean;
  /**
   * The capability the platform can turn off for tenants (category `tenant-capabilities`): while it
   * is off, a caller without global platform authority is refused (403 capability_disabled).
   */
  capability?: TenantCapability;
  description: string;
}

type RuleInput = Omit<AdminRouteAccessRule, 'methods'> & {
  methods?: AdminRouteMethod[];
};

const READ_METHODS: AdminRouteMethod[] = ['GET'];
const WRITE_METHODS: AdminRouteMethod[] = ['POST', 'PUT', 'PATCH'];
const DELETE_METHODS: AdminRouteMethod[] = ['DELETE'];
const ALL_METHODS: AdminRouteMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const TENANT_ADMIN_ROLES = [...ADMIN_ROLE_GROUPS.tenantAdmin];
const PLATFORM_ADMIN_ROLES = [...ADMIN_ROLE_GROUPS.platform];

function rule(input: RuleInput): AdminRouteAccessRule {
  return {
    ...input,
    methods: input.methods ?? ALL_METHODS,
  };
}

/**
 * The rules with a capability set. `onlyMethods` limits it to the rules whose methods all lie in
 * that list (a family whose reads stay open while its writes need the capability).
 */
function forCapability(
  capability: TenantCapability,
  rules: AdminRouteAccessRule[],
  onlyMethods?: readonly AdminRouteMethod[]
): AdminRouteAccessRule[] {
  return rules.map((accessRule) =>
    !onlyMethods || accessRule.methods.every((method) => onlyMethods.includes(method))
      ? { ...accessRule, capability }
      : accessRule
  );
}

function authenticated(pattern: string, description: string): AdminRouteAccessRule {
  return rule({
    pattern,
    authenticated: true,
    description,
  });
}

function byMethod(
  pattern: string,
  readPermission: string,
  writePermission: string,
  deletePermission: string = writePermission,
  description: string,
  roles?: string[]
): AdminRouteAccessRule[] {
  return [
    rule({
      pattern,
      methods: READ_METHODS,
      permissions: [readPermission],
      roles,
      description: `${description} read`,
    }),
    rule({
      pattern,
      methods: WRITE_METHODS,
      permissions: [writePermission],
      roles,
      description: `${description} write`,
    }),
    rule({
      pattern,
      methods: DELETE_METHODS,
      permissions: [deletePermission],
      roles,
      description: `${description} delete`,
    }),
  ];
}

function readOnly(pattern: string, permission: string, description: string): AdminRouteAccessRule {
  return rule({
    pattern,
    methods: READ_METHODS,
    permissions: [permission],
    description,
  });
}

function writeOnly(pattern: string, permission: string, description: string): AdminRouteAccessRule {
  return rule({
    pattern,
    methods: [...WRITE_METHODS, ...DELETE_METHODS],
    permissions: [permission],
    description,
  });
}

/**
 * The seven tenant routes an automation machine principal may run on its own permission, without
 * `admin:*`: create, read one tenant, follow and clean up a provisioning, delete, and cancel a
 * failed deletion (on the deletion permission). Each is admitted by what it
 * accepted before (the settings permission, or the platform role) or by its own permission; no
 * other method or path under `/api/admin/tenants` is touched. They sit ahead of the tenant
 * catch-alls (first match wins), and the Worker's system-admin guard asks the same table which
 * permission a request is on (`tenantProvisioningRoutePermission`), so the two cannot drift.
 */
const TENANT_PROVISIONING_PERMISSION = new Map<AdminRouteAccessRule, string>();

function tenantProvisioningRule(
  pattern: string,
  method: AdminRouteMethod,
  existingPermission: string,
  ownPermission: string,
  description: string
): AdminRouteAccessRule {
  const accessRule = rule({
    pattern,
    methods: [method],
    anyPermissions: [existingPermission, ownPermission],
    roles: PLATFORM_ADMIN_ROLES,
    description,
  });
  TENANT_PROVISIONING_PERMISSION.set(accessRule, ownPermission);
  return accessRule;
}

const TENANT_PROVISIONING_RULES: AdminRouteAccessRule[] = [
  tenantProvisioningRule(
    '/api/admin/tenants',
    'POST',
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.TENANT_PROVISION,
    'tenant administration create'
  ),
  tenantProvisioningRule(
    '/api/admin/tenants/:tenantId',
    'GET',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.TENANT_PROVISION,
    'tenant read'
  ),
  tenantProvisioningRule(
    '/api/admin/tenants/:tenantId/provisioning',
    'GET',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.TENANT_PROVISION,
    'tenant provisioning status'
  ),
  tenantProvisioningRule(
    '/api/admin/tenants/:tenantId/provisioning/retry',
    'POST',
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.TENANT_PROVISION,
    'tenant provisioning retry'
  ),
  tenantProvisioningRule(
    '/api/admin/tenants/:tenantId/provisioning/cleanup',
    'POST',
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.TENANT_PROVISION,
    'tenant provisioning cleanup'
  ),
  tenantProvisioningRule(
    '/api/admin/tenants/:tenantId',
    'DELETE',
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.TENANT_DELETE,
    'tenant deletion'
  ),
  tenantProvisioningRule(
    '/api/admin/tenants/:tenantId/deletion/cancel',
    'POST',
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.TENANT_DELETE,
    'tenant deletion cancel'
  ),
];

/**
 * Routes that moved out of /api/admin/field-mapping, declared one by one: [pattern, methods,
 * description]. Nothing here is a wildcard, so a method or a path that is not routed has no rule.
 */
const MOVED_MAPPING_ROUTES: ReadonlyArray<readonly [string, AdminRouteMethod[], string]> = [
  ['/api/admin/identity-mapping/preview/csv', ['POST'], 'identity mapping'],
  ['/api/admin/identity-mapping/preview/saml', ['POST'], 'identity mapping'],
  ['/api/admin/identity-mapping/preview/oidc', ['POST'], 'identity mapping'],
  ['/api/admin/identity-mapping/oidc-scopes', ['GET', 'POST'], 'identity mapping'],
  ['/api/admin/identity-mapping/oidc-scopes/:id', ['PUT', 'DELETE'], 'identity mapping'],
  ['/api/admin/identifiers/stores', ['GET'], 'persistent identifiers'],
  ['/api/admin/identifiers/stores/:name/import', ['POST'], 'persistent identifiers'],
  ['/api/admin/identifiers/sources', ['GET'], 'persistent identifiers'],
  ['/api/admin/identifiers/sources/:name/import', ['POST'], 'persistent identifiers'],
  ['/api/admin/identifiers/exceptions', ['GET'], 'persistent identifiers'],
  ['/api/admin/identifiers/exceptions/:name/import', ['POST'], 'persistent identifiers'],
  ['/api/admin/identifiers/hash-key', ['GET'], 'persistent identifiers'],
  ['/api/admin/identifiers/hash-key/rotate', ['POST'], 'persistent identifiers'],
  ['/api/admin/identifiers/salts', ['GET'], 'persistent identifiers'],
  ['/api/admin/identifiers/salts/:name', ['PUT'], 'persistent identifiers'],
  ['/api/admin/identity-mapping/catalogs', ['GET', 'POST'], 'identity mapping'],
  ['/api/admin/identity-mapping/protocol-schemas', ['GET', 'POST'], 'identity mapping'],
  ['/api/admin/identity-mapping/external-schemas', ['GET', 'POST'], 'identity mapping'],
  ['/api/admin/identity-mapping/source-profiles', ['GET', 'POST'], 'identity mapping'],
  ['/api/admin/identity-mapping/source-profiles/csv/parse', ['POST'], 'identity mapping'],
  [
    '/api/admin/identity-mapping/source-profiles/:sourceProfileId',
    ['PUT', 'DELETE'],
    'identity mapping',
  ],
  [
    '/api/admin/identity-mapping/source-profiles/:sourceProfileId/versions/:sourceProfileVersionId/review',
    ['POST'],
    'identity mapping',
  ],
  [
    '/api/admin/identity-mapping/source-profiles/:sourceProfileId/versions/:sourceProfileVersionId/activate',
    ['POST'],
    'identity mapping',
  ],
  ['/api/admin/identity-mapping/destination-profiles', ['GET', 'POST'], 'identity mapping'],
  [
    '/api/admin/identity-mapping/destination-profiles/:destinationProfileId',
    ['PUT', 'DELETE'],
    'identity mapping',
  ],
  [
    '/api/admin/identity-mapping/destination-profiles/:destinationProfileId/versions/:destinationProfileVersionId/review',
    ['POST'],
    'identity mapping',
  ],
  [
    '/api/admin/identity-mapping/destination-profiles/:destinationProfileId/versions/:destinationProfileVersionId/activate',
    ['POST'],
    'identity mapping',
  ],
  ['/api/admin/identity-mapping/attribute-groups', ['GET', 'POST'], 'identity mapping'],
  ['/api/admin/identity-mapping/attribute-fields', ['GET', 'POST'], 'identity mapping'],
  ['/api/admin/identity-mapping/templates', ['GET', 'POST'], 'identity mapping'],
  ['/api/admin/identity-mapping/source-authority-contracts', ['GET', 'POST'], 'identity mapping'],
  ['/api/admin/identity-mapping/source-authority-contracts/evaluate', ['POST'], 'identity mapping'],
  ['/api/admin/identity-mapping/schema-readiness', ['GET'], 'identity mapping'],
  ['/api/admin/identity-mapping/review-tasks', ['GET', 'POST'], 'identity mapping'],
  [
    '/api/admin/identity-mapping/review-tasks/:reviewTaskId/transition',
    ['POST'],
    'identity mapping',
  ],
  ['/api/admin/identity-mapping/review-task-groups', ['POST'], 'identity mapping'],
  ['/api/admin/identity-mapping/operational-notifications', ['POST'], 'identity mapping'],
  [
    '/api/admin/identity-mapping/operational-notification-states/:stateId/acknowledge',
    ['POST'],
    'identity mapping',
  ],
  [
    '/api/admin/identity-mapping/operational-notification-states/:stateId/resolve',
    ['POST'],
    'identity mapping',
  ],
  ['/api/admin/identity-mapping/entitlements', ['POST'], 'identity mapping'],
  ['/api/admin/identity-mapping/provisioning-assignment-rules', ['POST'], 'identity mapping'],
  [
    '/api/admin/identity-mapping/provisioning-assignment-rules/:ruleId/evaluate',
    ['POST'],
    'identity mapping',
  ],
  ['/api/admin/identity-mapping/lifecycle-signals', ['POST'], 'identity mapping'],
  ['/api/admin/identifiers/key-registries', ['POST', 'GET'], 'persistent identifiers'],
  [
    '/api/admin/identifiers/key-registries/:keyRegistryId/rotate',
    ['POST'],
    'persistent identifiers',
  ],
  [
    '/api/admin/identifiers/key-registries/:keyRegistryId/access-events',
    ['POST'],
    'persistent identifiers',
  ],
  ['/api/admin/federation/trust-sources', ['POST', 'GET'], 'federation trust sources'],
  [
    '/api/admin/federation/trust-sources/:trustSourceId',
    ['PUT', 'DELETE', 'GET'],
    'federation trust sources',
  ],
  [
    '/api/admin/federation/trust-sources/:trustSourceId/metadata-documents',
    ['GET'],
    'federation trust sources',
  ],
  [
    '/api/admin/federation/trust-sources/:trustSourceId/entities',
    ['GET'],
    'federation trust sources',
  ],
  [
    '/api/admin/federation/trust-sources/:trustSourceId/entity-keywords',
    ['GET'],
    'federation trust sources',
  ],
  [
    '/api/admin/federation/trust-sources/:trustSourceId/requested-attributes',
    ['GET'],
    'federation trust sources',
  ],
  [
    '/api/admin/federation/trust-sources/:trustSourceId/refresh-history',
    ['GET'],
    'federation trust sources',
  ],
  ['/api/admin/federation/metadata-documents', ['POST'], 'federation trust sources'],
];

function mappedRoute(
  pattern: string,
  methods: AdminRouteMethod[],
  description: string
): AdminRouteAccessRule[] {
  const reads = methods.filter((method) => method === 'GET');
  const writes = methods.filter((method) => method !== 'GET');
  return [
    ...(reads.length
      ? [
          rule({
            pattern,
            methods: reads,
            permissions: [ADMIN_PERMISSIONS.SETTINGS_READ],
            description: `${description} read`,
          }),
        ]
      : []),
    ...(writes.length
      ? [
          rule({
            pattern,
            methods: writes,
            permissions: [ADMIN_PERMISSIONS.SETTINGS_WRITE],
            description: `${description} write`,
          }),
        ]
      : []),
  ];
}

export const ADMIN_ROUTE_ACCESS_RULES: AdminRouteAccessRule[] = [
  rule({
    pattern: '/api/internal/versions/:workerName',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.CONTROL_PLANE_PROVISION],
    description: 'internal Worker version registration',
  }),
  readOnly(
    '/api/internal/version-manager/status',
    ADMIN_PERMISSIONS.CONTROL_PLANE_READ,
    'internal Worker version status'
  ),
  authenticated('/api/admin/me/session', 'current admin session'),
  authenticated('/api/admin/me/api-surface', 'Admin API routes this deployment serves'),
  authenticated('/api/admin/logout', 'current admin logout'),
  authenticated('/api/admin/sessions/me', 'removed legacy session endpoint'),
  authenticated('/api/admin/me/passkeys', 'current admin passkey management'),
  authenticated('/api/admin/me/passkeys/*', 'current admin passkey management'),
  authenticated('/api/admin/me/reauth/*', 'current admin session re-authentication'),
  authenticated(
    '/api/admin/me/step-up/*',
    'current admin session step-up requirements and receipts'
  ),
  authenticated('/api/admin/me/second-factors', 'current admin step-up second factors'),
  authenticated('/api/admin/me/second-factors/*', 'current admin step-up second factors'),
  authenticated(
    '/api/admin/me/keyring/*',
    'current admin Keyring second factor (step-up, enrolment)'
  ),
  authenticated('/api/admin/me/second-factor-recovery', 'current admin second-factor recovery'),
  authenticated('/api/admin/me/second-factor-recovery/*', 'current admin second-factor recovery'),
  authenticated('/api/admin/me/notice-preferences', 'current admin notice email preferences'),
  authenticated('/api/admin/me/onboarding', 'current admin first-steps checklist progress'),
  authenticated('/api/admin/me/onboarding/*', 'current admin first-steps checklist progress'),
  authenticated('/api/admin/me/agent-consents', 'current admin Agent consent management'),
  authenticated('/api/admin/me/agent-consents/*', 'current admin Agent consent management'),
  authenticated('/api/admin/me/wallet-credentials', 'current admin wallet credential list'),
  authenticated(
    '/api/admin/me/wallet-credentials/haip-offer',
    'current admin wallet credential HAIP offer'
  ),
  // Before the catch-all below (the first matching rule decides): the record of wallets the
  // tenant refused is tenant configuration data, not the administrator's own.
  ...byMethod(
    '/api/admin/me/wallet-credentials/refusals',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'refused wallet attestations'
  ),
  ...byMethod(
    '/api/admin/me/wallet-credentials/refusals/capture',
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'refused wallet attestations capture'
  ),
  authenticated('/api/admin/me/wallet-credentials/*', 'current admin wallet credential revocation'),

  ...byMethod(
    '/api/admin/tenant-backups',
    ADMIN_PERMISSIONS.BACKUPS_READ,
    ADMIN_PERMISSIONS.BACKUPS_MANAGE,
    ADMIN_PERMISSIONS.BACKUPS_MANAGE,
    'tenant backup operations'
  ),
  ...byMethod(
    '/api/admin/tenant-backups/*',
    ADMIN_PERMISSIONS.BACKUPS_READ,
    ADMIN_PERMISSIONS.BACKUPS_MANAGE,
    ADMIN_PERMISSIONS.BACKUPS_MANAGE,
    'tenant backup operations'
  ),

  rule({
    pattern: '/api/admin/replication-environments/grants',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.BACKUPS_MANAGE],
    description: 'authorize metadata-only environment inventory delegation',
  }),
  rule({
    pattern: '/api/admin/replication-environments/grants/:grantId/revoke',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.BACKUPS_MANAGE],
    description: 'revoke metadata-only environment inventory delegation',
  }),

  rule({
    pattern: '/api/admin/replication-backups/grants',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.BACKUPS_MANAGE, ADMIN_PERMISSIONS.BACKUPS_EXPORT],
    description: 'authorize scoped automated backup export',
  }),
  rule({
    pattern: '/api/admin/replication-backups/grants/:grantId/revoke',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.BACKUPS_MANAGE, ADMIN_PERMISSIONS.BACKUPS_EXPORT],
    description: 'revoke scoped automated backup export',
  }),

  rule({
    pattern: '/api/admin/agent-write/clients/:id/metadata',
    methods: ['PUT'],
    permissions: [ADMIN_PERMISSIONS.CLIENTS_UPDATE],
    description: 'Agent OAuth client display metadata update',
  }),
  rule({
    pattern: '/api/admin/agent-write/clients/:id/protocol-security',
    methods: ['PUT'],
    permissions: [ADMIN_PERMISSIONS.CLIENTS_UPDATE],
    description: 'Agent operation-bound OAuth client protocol security update',
  }),
  rule({
    pattern: '/api/admin/agent-write/clients/public',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.CLIENTS_CREATE],
    description: 'Agent operation-bound public OAuth client creation',
  }),
  rule({
    pattern: '/api/admin/clients',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.CLIENTS_CREATE],
    description: 'Create OAuth client',
  }),
  rule({
    pattern: '/api/admin/clients/:id',
    methods: ['PUT', 'PATCH'],
    permissions: [ADMIN_PERMISSIONS.CLIENTS_UPDATE],
    description:
      'Update OAuth client settings and public keys (the client management gate also requires clients:write)',
  }),
  rule({
    pattern: '/api/admin/clients/:id/regenerate-secret',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.CLIENTS_SECRET_ROTATE],
    description: 'Rotate OAuth client secret',
  }),
  rule({
    pattern: '/api/admin/policies/simulate',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.POLICY_SIMULATE],
    description: 'Simulate authorization policy',
  }),
  rule({
    // A read: evaluates the end-user check for a subject (debug details), writes nothing.
    pattern: '/api/admin/access-check',
    methods: ['POST'],
    anyPermissions: [ADMIN_PERMISSIONS.ROLES_READ, ADMIN_PERMISSIONS.GROUPS_READ],
    description: 'Check an end user’s access (unified check, server contract, debug)',
  }),
  rule({
    pattern: '/api/admin/flows/:id/validate',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.FLOWS_VALIDATE],
    description: 'Validate authentication Flow',
  }),
  rule({
    pattern: '/api/admin/flows/:id/compile',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.FLOWS_COMPILE],
    description: 'Compile authentication Flow',
  }),
  rule({
    pattern: '/api/admin/flows/:id/publish',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.FLOWS_PUBLISH],
    description: 'Publish authentication Flow',
  }),
  rule({
    pattern: '/api/admin/test/*',
    permissions: [ADMIN_PERMISSIONS.SECURITY_WRITE],
    roles: PLATFORM_ADMIN_ROLES,
    description: 'gated admin test endpoints',
  }),

  ...byMethod(
    '/api/admin/users/:id/roles',
    ADMIN_PERMISSIONS.ROLES_READ,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    'end-user role assignments'
  ),
  ...byMethod(
    '/api/admin/users/:id/roles/*',
    ADMIN_PERMISSIONS.ROLES_READ,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    'end-user role assignments'
  ),
  ...byMethod(
    '/api/admin/users/:id/relationships',
    ADMIN_PERMISSIONS.ROLES_READ,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    'end-user access graph relationships'
  ),
  ...byMethod(
    '/api/admin/users/:id/relationships/*',
    ADMIN_PERMISSIONS.ROLES_READ,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    'end-user access graph relationships'
  ),
  readOnly(
    '/api/admin/users/:id/effective-permissions',
    ADMIN_PERMISSIONS.ROLES_READ,
    'end-user effective permissions'
  ),
  ...byMethod(
    '/api/admin/service-groups',
    ADMIN_PERMISSIONS.USERS_READ,
    ADMIN_PERMISSIONS.USERS_WRITE,
    ADMIN_PERMISSIONS.USERS_WRITE,
    'service user membership computation'
  ),
  ...byMethod(
    '/api/admin/service-groups/*',
    ADMIN_PERMISSIONS.USERS_READ,
    ADMIN_PERMISSIONS.USERS_WRITE,
    ADMIN_PERMISSIONS.USERS_WRITE,
    'service user membership computation'
  ),
  ...byMethod(
    '/api/admin/roles',
    ADMIN_PERMISSIONS.ROLES_READ,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    ADMIN_PERMISSIONS.ROLES_DELETE,
    'end-user roles'
  ),
  ...byMethod(
    '/api/admin/roles/*',
    ADMIN_PERMISSIONS.ROLES_READ,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    ADMIN_PERMISSIONS.ROLES_DELETE,
    'end-user roles'
  ),
  // Granting or removing a role through a group, and changing who is in a group that carries
  // roles, also needs the role-grant permission and grant ceiling: the handlers check both.
  ...byMethod(
    '/api/admin/groups',
    ADMIN_PERMISSIONS.GROUPS_READ,
    ADMIN_PERMISSIONS.GROUPS_WRITE,
    ADMIN_PERMISSIONS.GROUPS_WRITE,
    'end-user groups'
  ),
  ...byMethod(
    '/api/admin/groups/*',
    ADMIN_PERMISSIONS.GROUPS_READ,
    ADMIN_PERMISSIONS.GROUPS_WRITE,
    ADMIN_PERMISSIONS.GROUPS_WRITE,
    'end-user groups'
  ),
  readOnly(
    '/api/admin/users/:id/groups',
    ADMIN_PERMISSIONS.GROUPS_READ,
    'end-user group memberships'
  ),
  ...byMethod(
    '/api/admin/policies',
    ADMIN_PERMISSIONS.ROLES_READ,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    'authorization policies'
  ),
  ...byMethod(
    '/api/admin/policies/*',
    ADMIN_PERMISSIONS.ROLES_READ,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    'authorization policies'
  ),
  ...byMethod(
    '/api/admin/role-assignment-rules',
    ADMIN_PERMISSIONS.ROLES_READ,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    'role assignment rules'
  ),
  ...byMethod(
    '/api/admin/role-assignment-rules/*',
    ADMIN_PERMISSIONS.ROLES_READ,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    'role assignment rules'
  ),
  ...byMethod(
    '/api/admin/resource-permissions',
    ADMIN_PERMISSIONS.ROLES_READ,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    'resource permissions'
  ),
  ...byMethod(
    '/api/admin/resource-permissions/*',
    ADMIN_PERMISSIONS.ROLES_READ,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    'resource permissions'
  ),

  ...byMethod(
    '/api/admin/users/:id/sessions',
    ADMIN_PERMISSIONS.SESSIONS_READ,
    ADMIN_PERMISSIONS.SESSIONS_REVOKE,
    ADMIN_PERMISSIONS.SESSIONS_REVOKE,
    'user session management'
  ),
  ...byMethod(
    '/api/admin/users/:id/refresh-tokens',
    ADMIN_PERMISSIONS.SESSIONS_READ,
    ADMIN_PERMISSIONS.SESSIONS_REVOKE,
    ADMIN_PERMISSIONS.SESSIONS_REVOKE,
    'user refresh-token revocation'
  ),
  ...byMethod(
    '/api/admin/users/:userId/device-secrets',
    ADMIN_PERMISSIONS.SESSIONS_READ,
    ADMIN_PERMISSIONS.SESSIONS_REVOKE,
    ADMIN_PERMISSIONS.SESSIONS_REVOKE,
    'native SSO user device secrets'
  ),
  ...byMethod(
    '/api/admin/users/:userId/device-secrets/*',
    ADMIN_PERMISSIONS.SESSIONS_READ,
    ADMIN_PERMISSIONS.SESSIONS_REVOKE,
    ADMIN_PERMISSIONS.SESSIONS_REVOKE,
    'native SSO user device secrets'
  ),
  ...byMethod(
    '/api/admin/sessions',
    ADMIN_PERMISSIONS.SESSIONS_READ,
    ADMIN_PERMISSIONS.SESSIONS_REVOKE,
    ADMIN_PERMISSIONS.SESSIONS_REVOKE,
    'admin-visible sessions'
  ),
  ...byMethod(
    '/api/admin/sessions/*',
    ADMIN_PERMISSIONS.SESSIONS_READ,
    ADMIN_PERMISSIONS.SESSIONS_REVOKE,
    ADMIN_PERMISSIONS.SESSIONS_REVOKE,
    'admin-visible sessions'
  ),
  ...byMethod(
    '/api/admin/device-secrets',
    ADMIN_PERMISSIONS.SESSIONS_READ,
    ADMIN_PERMISSIONS.SESSIONS_REVOKE,
    ADMIN_PERMISSIONS.SESSIONS_REVOKE,
    'native SSO device secrets'
  ),
  ...byMethod(
    '/api/admin/device-secrets/*',
    ADMIN_PERMISSIONS.SESSIONS_READ,
    ADMIN_PERMISSIONS.SESSIONS_REVOKE,
    ADMIN_PERMISSIONS.SESSIONS_REVOKE,
    'native SSO device secrets'
  ),

  ...byMethod(
    '/api/admin/email-deliveries',
    ADMIN_PERMISSIONS.EMAIL_DELIVERIES_READ,
    ADMIN_PERMISSIONS.EMAIL_DELIVERIES_READ,
    ADMIN_PERMISSIONS.EMAIL_DELIVERIES_READ,
    'email delivery diagnostics',
    TENANT_ADMIN_ROLES
  ),
  readOnly(
    '/api/admin/users/:id/email-deliveries',
    ADMIN_PERMISSIONS.EMAIL_DELIVERIES_READ,
    'user email delivery diagnostics'
  ),
  ...byMethod(
    '/api/admin/users/:id/support-context',
    ADMIN_PERMISSIONS.ACCOUNT_SUPPORT_CONTEXT_READ,
    ADMIN_PERMISSIONS.ACCOUNT_SUPPORT_CONTEXT_WRITE,
    ADMIN_PERMISSIONS.ACCOUNT_SUPPORT_CONTEXT_WRITE,
    'account support context'
  ),
  ...byMethod(
    '/api/admin/users/:id/legal-holds',
    ADMIN_PERMISSIONS.ACCOUNT_LEGAL_HOLDS_READ,
    ADMIN_PERMISSIONS.ACCOUNT_LEGAL_HOLDS_WRITE,
    ADMIN_PERMISSIONS.ACCOUNT_LEGAL_HOLDS_WRITE,
    'account legal holds'
  ),
  writeOnly(
    '/api/admin/users/:id/legal-holds/*',
    ADMIN_PERMISSIONS.ACCOUNT_LEGAL_HOLDS_WRITE,
    'account legal hold lifecycle'
  ),
  readOnly(
    '/api/admin/users/:id/assurance',
    ADMIN_PERMISSIONS.ACCOUNT_ASSURANCE_READ,
    'identity assurance of a person'
  ),
  writeOnly(
    '/api/admin/users/:id/assurance/*',
    ADMIN_PERMISSIONS.ACCOUNT_ASSURANCE_WRITE,
    'identity assurance evidence'
  ),
  // The entry point named by the handle adds its own requirement (admin-investigations.ts).
  readOnly(
    '/api/admin/investigations/subjects/:handle/status',
    ADMIN_PERMISSIONS.USERS_STATUS_READ,
    'end-user account status without personal data'
  ),
  ...byMethod(
    '/api/admin/users',
    ADMIN_PERMISSIONS.USERS_READ,
    ADMIN_PERMISSIONS.USERS_WRITE,
    ADMIN_PERMISSIONS.USERS_DELETE,
    'end users'
  ),
  // Sends e-mail to a user on an administrator's request: needs the admin_sent_email capability.
  // Same permission as the catch-all below.
  ...forCapability('admin_sent_email', [
    rule({
      pattern: '/api/admin/users/:id/send-email',
      methods: ['POST'],
      permissions: [ADMIN_PERMISSIONS.USERS_WRITE],
      description: 'end user e-mail sent on an administrator request',
    }),
  ]),
  rule({
    pattern: '/api/admin/users/:id/profile',
    methods: ['GET'],
    permissions: [ADMIN_PERMISSIONS.USERS_READ, ADMIN_PERMISSIONS.USERS_WRITE],
    description: 'end user profile editing schema',
  }),
  // A passkey enrolment link is issued and revoked with the users write permission: revoking one
  // is not deleting the user, so the users delete permission does not open it.
  ...[
    '/api/admin/users/:id/passkey-enrolment-links',
    '/api/admin/users/:id/passkey-enrolment-links/current',
  ].flatMap((pattern) =>
    byMethod(
      pattern,
      ADMIN_PERMISSIONS.USERS_READ,
      ADMIN_PERMISSIONS.USERS_WRITE,
      ADMIN_PERMISSIONS.USERS_WRITE,
      'end user passkey enrolment link'
    )
  ),
  ...byMethod(
    '/api/admin/users/*',
    ADMIN_PERMISSIONS.USERS_READ,
    ADMIN_PERMISSIONS.USERS_WRITE,
    ADMIN_PERMISSIONS.USERS_DELETE,
    'end users'
  ),
  rule({
    pattern: '/api/admin/assets/login-ui/presets',
    methods: ['GET'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ],
    description: 'List the Login UI background presets',
  }),
  ...byMethod(
    '/api/admin/assets/login-ui',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'Login UI public assets'
  ),
  rule({
    pattern: '/api/admin/account-lifecycle/guests',
    methods: ['GET'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ],
    description: 'Inspect guest lifecycle progress',
  }),
  rule({
    pattern: '/api/admin/account-lifecycle/guest-retention/preview',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ],
    description: 'Preview existing guest retention',
  }),
  rule({
    pattern: '/api/admin/account-lifecycle/guest-retention/apply',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_WRITE],
    description: 'Apply reviewed guest retention',
  }),
  ...byMethod(
    '/api/admin/guest-users',
    ADMIN_PERMISSIONS.USERS_READ,
    ADMIN_PERMISSIONS.USERS_WRITE,
    ADMIN_PERMISSIONS.USERS_DELETE,
    'anonymous users'
  ),
  ...byMethod(
    '/api/admin/guest-users/*',
    ADMIN_PERMISSIONS.USERS_READ,
    ADMIN_PERMISSIONS.USERS_WRITE,
    ADMIN_PERMISSIONS.USERS_DELETE,
    'anonymous users'
  ),

  ...byMethod(
    '/api/admin/clients',
    ADMIN_PERMISSIONS.CLIENTS_READ,
    ADMIN_PERMISSIONS.CLIENTS_WRITE,
    ADMIN_PERMISSIONS.CLIENTS_DELETE,
    'OAuth clients'
  ),
  rule({
    pattern: '/api/admin/clients/:id/service-flow',
    methods: ['GET'],
    permissions: [ADMIN_PERMISSIONS.CLIENTS_READ, ADMIN_PERMISSIONS.SETTINGS_READ],
    description: 'Read RP service-flow definition',
  }),
  rule({
    pattern: '/api/admin/clients/:id/service-flow',
    methods: ['PUT'],
    permissions: [ADMIN_PERMISSIONS.CLIENTS_WRITE, ADMIN_PERMISSIONS.SETTINGS_WRITE],
    roles: TENANT_ADMIN_ROLES,
    description: 'Save RP service-flow definition',
  }),
  ...byMethod(
    '/api/admin/clients/*',
    ADMIN_PERMISSIONS.CLIENTS_READ,
    ADMIN_PERMISSIONS.CLIENTS_WRITE,
    ADMIN_PERMISSIONS.CLIENTS_DELETE,
    'OAuth clients'
  ),
  ...byMethod(
    '/api/admin/iat-tokens',
    ADMIN_PERMISSIONS.CLIENTS_READ,
    ADMIN_PERMISSIONS.CLIENTS_WRITE,
    ADMIN_PERMISSIONS.CLIENTS_WRITE,
    'initial access tokens'
  ),
  ...byMethod(
    '/api/admin/iat-tokens/*',
    ADMIN_PERMISSIONS.CLIENTS_READ,
    ADMIN_PERMISSIONS.CLIENTS_WRITE,
    ADMIN_PERMISSIONS.CLIENTS_WRITE,
    'initial access tokens'
  ),

  ...byMethod(
    '/api/admin/settings',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'tenant settings'
  ),
  // The same settings for several tenants: platform authority (the handler asks for it in full:
  // a global assignment with a global tenant scope), then each tenant's own edit right.
  rule({
    pattern: '/api/admin/settings/bulk-apply',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_WRITE],
    roles: PLATFORM_ADMIN_ROLES,
    description: 'bulk apply of tenant settings',
  }),
  ...byMethod(
    '/api/admin/settings/agent',
    ADMIN_PERMISSIONS.AGENT_SETTINGS_READ,
    ADMIN_PERMISSIONS.AGENT_SETTINGS_WRITE,
    ADMIN_PERMISSIONS.AGENT_SETTINGS_WRITE,
    'Agent Access settings'
  ),
  ...byMethod(
    '/api/admin/settings/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'tenant settings'
  ),
  ...byMethod(
    '/api/admin/launchers',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'application launchers'
  ),
  ...byMethod(
    '/api/admin/launchers/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'application launchers'
  ),
  ...byMethod(
    '/api/admin/platform/authentication-method-profiles',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'platform authentication method profiles',
    PLATFORM_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/platform/authentication-method-profiles/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'platform authentication method profile',
    PLATFORM_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/platform/session-profiles',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'platform session profiles',
    PLATFORM_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/platform/launchers',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'platform application launchers',
    PLATFORM_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/platform/launchers/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'platform application launcher',
    PLATFORM_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/platform/session-profiles/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'platform session profile',
    PLATFORM_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/platform/settings/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'platform settings',
    PLATFORM_ADMIN_ROLES
  ),
  rule({
    pattern: '/api/admin/tenants/:tenantId/settings/assurance',
    methods: ['PATCH'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_ASSURANCE_UPDATE],
    description: 'tenant assurance settings update',
  }),
  rule({
    pattern: '/api/admin/tenants/:tenantId/settings/security',
    methods: ['PATCH'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_SECURITY_UPDATE],
    description: 'tenant protocol security settings update',
  }),
  rule({
    pattern: '/api/admin/tenants/:tenantId/settings/tokens',
    methods: ['PATCH'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_TOKEN_EXCHANGE_UPDATE],
    description: 'tenant token settings update',
  }),
  rule({
    pattern: '/api/admin/tenants/:tenantId/settings/oauth',
    methods: ['PATCH'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_OAUTH_UPDATE],
    description: 'tenant OAuth settings update',
  }),
  rule({
    pattern: '/api/admin/tenants/:tenantId/settings/session',
    methods: ['PATCH'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_SESSION_UPDATE],
    description: 'tenant session and logout settings update',
  }),
  rule({
    pattern: '/api/admin/tenants/:tenantId/settings/login-ui',
    methods: ['PATCH'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_LOGIN_UI_UPDATE],
    description: 'tenant login UI settings update',
  }),
  // Saved Login UI themes: reading is settings read; saving, deleting and applying one is the
  // same authority as the login-ui settings PATCH (applying writes that document).
  // The lite Login UI switch: reading is settings read; switching changes the Login UI and the
  // human verification provider, so it needs settings write (the route checks both categories).
  rule({
    pattern: '/api/admin/login-ui/lite-mode',
    methods: READ_METHODS,
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ],
    description: 'lite login UI policy and readiness read',
  }),
  rule({
    pattern: '/api/admin/login-ui/lite-mode',
    methods: ['PUT'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_WRITE],
    description: 'lite login UI switch',
  }),
  rule({
    pattern: '/api/admin/login-ui/themes',
    methods: READ_METHODS,
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ],
    description: 'saved login UI themes read',
  }),
  rule({
    pattern: '/api/admin/authentication-method-profiles',
    methods: READ_METHODS,
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ],
    description: 'authentication method profiles read',
  }),
  rule({
    pattern: '/api/admin/authentication-method-profiles/*',
    methods: READ_METHODS,
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ],
    description: 'authentication method profile read',
  }),
  rule({
    pattern: '/api/admin/authentication-method-profiles',
    methods: [...WRITE_METHODS, ...DELETE_METHODS],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_WRITE],
    description: 'authentication method profiles write',
  }),
  rule({
    pattern: '/api/admin/authentication-method-profiles/*',
    methods: [...WRITE_METHODS, ...DELETE_METHODS],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_WRITE],
    description: 'authentication method profile write and delete',
  }),
  rule({
    pattern: '/api/admin/session-profiles',
    methods: READ_METHODS,
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ],
    description: 'session profiles read',
  }),
  rule({
    pattern: '/api/admin/session-profiles/*',
    methods: READ_METHODS,
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ],
    description: 'session profile read',
  }),
  rule({
    pattern: '/api/admin/session-profiles',
    methods: [...WRITE_METHODS, ...DELETE_METHODS],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_WRITE],
    description: 'session profiles write',
  }),
  rule({
    pattern: '/api/admin/session-profiles/*',
    methods: [...WRITE_METHODS, ...DELETE_METHODS],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_WRITE],
    description: 'session profile write and delete',
  }),
  rule({
    pattern: '/api/admin/login-ui/themes/*',
    methods: READ_METHODS,
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ],
    description: 'saved login UI theme read',
  }),
  rule({
    pattern: '/api/admin/login-ui/themes',
    methods: [...WRITE_METHODS, ...DELETE_METHODS],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_LOGIN_UI_UPDATE],
    description: 'saved login UI themes write',
  }),
  rule({
    pattern: '/api/admin/login-ui/themes/*',
    methods: [...WRITE_METHODS, ...DELETE_METHODS],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_LOGIN_UI_UPDATE],
    description: 'saved login UI theme write, delete and apply',
  }),
  // The settings of a capability change only while the platform has it on: the same permissions as
  // the catch-all below (reads are not tagged and fall through to it).
  ...forCapability('dynamic_client_registration', [
    rule({
      pattern: '/api/admin/tenants/:tenantId/settings/dcr',
      methods: [...WRITE_METHODS, ...DELETE_METHODS],
      permissions: [ADMIN_PERMISSIONS.SETTINGS_WRITE],
      description: 'scoped tenant settings write (dynamic client registration)',
    }),
  ]),
  ...forCapability('external_plugins', [
    rule({
      pattern: '/api/admin/tenants/:tenantId/settings/plugin',
      methods: [...WRITE_METHODS, ...DELETE_METHODS],
      permissions: [ADMIN_PERMISSIONS.SETTINGS_WRITE],
      description: 'scoped tenant settings write (external plugins)',
    }),
  ]),
  ...byMethod(
    '/api/admin/tenants/:tenantId/settings/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'scoped tenant settings'
  ),
  // Which provider the tenant's mail goes through: writes need the email_provider_config
  // capability; reading stays open.
  ...forCapability(
    'email_provider_config',
    byMethod(
      '/api/admin/tenants/:tenantId/email-settings',
      ADMIN_PERMISSIONS.SETTINGS_READ,
      ADMIN_PERMISSIONS.SETTINGS_WRITE,
      ADMIN_PERMISSIONS.SETTINGS_WRITE,
      'tenant email settings'
    ),
    [...WRITE_METHODS, ...DELETE_METHODS]
  ),
  // A tenant Admin reaches these for the tenant the handler resolves from the path (see
  // requireTenantResourceAccess); the catch-all below stays platform-only for everything else.
  rule({
    pattern: '/api/admin/tenants/:tenantId/invitations',
    methods: READ_METHODS,
    permissions: [ADMIN_PERMISSIONS.USERS_READ],
    description: 'tenant sign-up invitations read',
  }),
  rule({
    // An invitation can carry a role, so creating one needs the same authority as assigning it.
    pattern: '/api/admin/tenants/:tenantId/invitations',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.USERS_WRITE, ADMIN_PERMISSIONS.ROLES_WRITE],
    description: 'tenant sign-up invitations create',
  }),
  rule({
    pattern: '/api/admin/tenants/:tenantId/invitations/*',
    methods: DELETE_METHODS,
    permissions: [ADMIN_PERMISSIONS.USERS_WRITE, ADMIN_PERMISSIONS.ROLES_WRITE],
    description: 'tenant sign-up invitations cancel',
  }),
  readOnly(
    '/api/admin/tenants/:tenantId/runtime-profiles',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    'tenant effective runtime profiles'
  ),
  // What makes the platform reach an endpoint the tenant chose (connector secrets, the health
  // check) needs the directory_connectors capability. Saving the connector settings (PUT) is
  // judged by its handler, which still lets a save that only removes or switches off through;
  // reads, the pending users and the fleet stay open.
  ...forCapability('directory_connectors', [
    rule({
      pattern: '/api/admin/tenants/:tenantId/directory-connectors/:connectorId/secret',
      methods: ['POST'],
      permissions: [ADMIN_PERMISSIONS.DIRECTORY_AUTH_WRITE],
      description: 'tenant directory connector secret issue',
    }),
    rule({
      pattern: '/api/admin/tenants/:tenantId/directory-connectors/:connectorId/secret/rotate',
      methods: ['POST'],
      permissions: [ADMIN_PERMISSIONS.DIRECTORY_AUTH_WRITE],
      description: 'tenant directory connector secret rotate',
    }),
    rule({
      pattern: '/api/admin/tenants/:tenantId/directory-connectors/:connectorId/health',
      methods: ['POST'],
      permissions: [ADMIN_PERMISSIONS.DIRECTORY_AUTH_WRITE],
      description: 'tenant directory connector health check',
    }),
  ]),
  ...byMethod(
    '/api/admin/tenants/:tenantId/directory-connectors',
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_READ,
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_WRITE,
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_WRITE,
    'tenant directory connectors'
  ),
  ...byMethod(
    '/api/admin/tenants/:tenantId/directory-connectors/*',
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_READ,
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_WRITE,
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_WRITE,
    'tenant directory connector operations'
  ),
  readOnly(
    '/api/admin/tenants/:tenantId/directory-auth/overview',
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_READ,
    'tenant directory authentication overview'
  ),
  ...byMethod(
    '/api/admin/tenants/:tenantId/directory-auth/policy',
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_READ,
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_WRITE,
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_WRITE,
    'tenant directory authentication policy'
  ),
  readOnly(
    '/api/admin/tenants/:tenantId/directory-auth/migration/campaigns',
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_READ,
    'tenant directory authentication migration campaigns'
  ),
  writeOnly(
    '/api/admin/tenants/:tenantId/directory-auth/migration/campaigns',
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_MIGRATION_WRITE,
    'tenant directory authentication migration campaign changes'
  ),
  writeOnly(
    '/api/admin/tenants/:tenantId/directory-auth/migration/campaigns/*',
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_MIGRATION_WRITE,
    'tenant directory authentication migration campaign changes'
  ),
  readOnly(
    '/api/admin/tenants/:tenantId/directory-auth/migration/user-states',
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_READ,
    'tenant directory authentication migration user states'
  ),
  writeOnly(
    '/api/admin/tenants/:tenantId/directory-auth/migration/user-states/*',
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_MIGRATION_WRITE,
    'tenant directory authentication migration user state changes'
  ),
  ...byMethod(
    '/api/admin/tenants/:tenantId/directory-auth/compliance/retention',
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_READ,
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_WRITE,
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_WRITE,
    'tenant directory authentication retention policy'
  ),
  readOnly(
    '/api/admin/tenants/:tenantId/directory-auth/compliance/config-history',
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_READ,
    'tenant directory authentication config history'
  ),
  readOnly(
    '/api/admin/tenants/:tenantId/directory-auth/compliance/evidence-exports',
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_EVIDENCE_EXPORT_CREATE,
    'tenant directory authentication evidence exports'
  ),
  writeOnly(
    '/api/admin/tenants/:tenantId/directory-auth/compliance/evidence-exports',
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_EVIDENCE_EXPORT_CREATE,
    'tenant directory authentication evidence export creation'
  ),
  readOnly(
    '/api/admin/tenants/:tenantId/directory-auth/compliance/evidence-exports/*',
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_EVIDENCE_EXPORT_CREATE,
    'tenant directory authentication evidence export artifacts'
  ),
  ...byMethod(
    '/api/admin/tenants/:tenantId/directory-auth/support/bundles',
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_READ,
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_WRITE,
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_WRITE,
    'tenant directory authentication support bundles'
  ),
  readOnly(
    '/api/admin/tenants/:tenantId/directory-auth/support/bundles/*',
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_WRITE,
    'tenant directory authentication support bundle artifacts'
  ),
  readOnly(
    '/api/admin/tenants/:tenantId/directory-auth/managed/advisories',
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_READ,
    'tenant directory authentication managed advisories'
  ),
  rule({
    pattern: '/api/admin/tenants/:tenantId/directory-auth/maintenance/cleanup',
    methods: [...WRITE_METHODS, ...DELETE_METHODS],
    roles: TENANT_ADMIN_ROLES,
    description: 'tenant directory authentication maintenance cleanup',
  }),
  readOnly(
    '/api/admin/tenants/:tenantId/directory-auth/managed/connectors',
    ADMIN_PERMISSIONS.DIRECTORY_AUTH_READ,
    'tenant directory authentication managed connectors'
  ),
  ...byMethod(
    '/api/admin/tenants/:tenantId/audit/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'tenant audit settings'
  ),
  ...TENANT_PROVISIONING_RULES,
  rule({
    pattern: '/api/admin/tenant-flow-presets',
    methods: ['GET'],
    permissions: [ADMIN_PERMISSIONS.TENANT_PROVISION],
    description: 'select published service flows for tenant provisioning',
  }),
  ...byMethod(
    '/api/admin/tenants',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'tenant administration',
    PLATFORM_ADMIN_ROLES
  ),
  rule({
    pattern: '/api/admin/tenants/:tenantId/clone',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.TENANT_LIFECYCLE_STANDARD],
    description: 'clone tenant configuration',
  }),
  ...byMethod(
    '/api/admin/tenants/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'tenant administration',
    PLATFORM_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/runtime-profiles',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'runtime profiles',
    PLATFORM_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/runtime-profiles/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'runtime profiles',
    PLATFORM_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/tenant-policy',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'contract tenant policy',
    TENANT_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/tenant-policy/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'contract tenant policy',
    TENANT_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/client-profile-presets',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'client profile presets'
  ),
  readOnly('/api/admin/effective-policy', ADMIN_PERMISSIONS.SETTINGS_READ, 'effective policy'),
  readOnly('/api/admin/effective-policy/*', ADMIN_PERMISSIONS.SETTINGS_READ, 'effective policy'),

  ...byMethod(
    '/api/admin/tenant-vanity-domains',
    ADMIN_PERMISSIONS.TENANT_DOMAINS_READ,
    ADMIN_PERMISSIONS.TENANT_DOMAINS_WRITE,
    ADMIN_PERMISSIONS.TENANT_DOMAINS_DELETE,
    'tenant vanity domains'
  ),
  ...byMethod(
    '/api/admin/tenant-vanity-domains/*',
    ADMIN_PERMISSIONS.TENANT_DOMAINS_READ,
    ADMIN_PERMISSIONS.TENANT_DOMAINS_WRITE,
    ADMIN_PERMISSIONS.TENANT_DOMAINS_DELETE,
    'tenant vanity domains'
  ),
  ...byMethod(
    '/api/admin/platform/tenant-domain-mappings',
    ADMIN_PERMISSIONS.TENANT_DOMAINS_READ,
    ADMIN_PERMISSIONS.TENANT_DOMAINS_WRITE,
    ADMIN_PERMISSIONS.TENANT_DOMAINS_DELETE,
    'platform tenant domain mappings',
    PLATFORM_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/platform/tenant-domain-mappings/*',
    ADMIN_PERMISSIONS.TENANT_DOMAINS_READ,
    ADMIN_PERMISSIONS.TENANT_DOMAINS_WRITE,
    ADMIN_PERMISSIONS.TENANT_DOMAINS_DELETE,
    'platform tenant domain mappings',
    PLATFORM_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/platform/tenant-vanity-domains',
    ADMIN_PERMISSIONS.TENANT_DOMAINS_READ,
    ADMIN_PERMISSIONS.TENANT_DOMAINS_WRITE,
    ADMIN_PERMISSIONS.TENANT_DOMAINS_DELETE,
    'platform tenant vanity domains',
    PLATFORM_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/platform/tenant-vanity-domains/*',
    ADMIN_PERMISSIONS.TENANT_DOMAINS_READ,
    ADMIN_PERMISSIONS.TENANT_DOMAINS_WRITE,
    ADMIN_PERMISSIONS.TENANT_DOMAINS_DELETE,
    'platform tenant vanity domains',
    PLATFORM_ADMIN_ROLES
  ),

  ...byMethod(
    '/api/admin/attributes',
    ADMIN_PERMISSIONS.USERS_READ,
    ADMIN_PERMISSIONS.USERS_WRITE,
    ADMIN_PERMISSIONS.USERS_WRITE,
    'ABAC attributes',
    TENANT_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/attributes/*',
    ADMIN_PERMISSIONS.USERS_READ,
    ADMIN_PERMISSIONS.USERS_WRITE,
    ADMIN_PERMISSIONS.USERS_WRITE,
    'ABAC attributes',
    TENANT_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/custom-claims',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'custom claims',
    TENANT_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/custom-claims/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'custom claims',
    TENANT_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/token-claim-rules',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'token claim rules'
  ),
  ...byMethod(
    '/api/admin/token-claim-rules/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'token claim rules'
  ),
  // The routes that moved out of /api/admin/field-mapping: each is declared as it is routed, so a
  // method or a path that is not routed has no rule (deny by default). Settings read for GET and
  // settings write for the rest, as before.
  ...MOVED_MAPPING_ROUTES.flatMap(([pattern, methods, description]) =>
    mappedRoute(pattern, methods, description)
  ),
  rule({
    pattern: '/api/admin/identity-mapping/inbound/op/:id',
    methods: ['GET'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ, ADMIN_PERMISSIONS.EXTERNAL_PROVIDERS_READ],
    description: 'incoming connection mapping',
  }),
  rule({
    pattern: '/api/admin/identity-mapping/inbound/op/:id',
    methods: ['PUT'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_WRITE, ADMIN_PERMISSIONS.EXTERNAL_PROVIDERS_WRITE],
    capability: 'external_identity_providers',
    description: 'incoming connection mapping',
  }),
  rule({
    pattern: '/api/admin/identity-mapping/inbound/op/:id/preview',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ, ADMIN_PERMISSIONS.EXTERNAL_PROVIDERS_READ],
    description: 'incoming connection mapping',
  }),
  rule({
    pattern: '/api/admin/identity-mapping/inbound/idp/:id',
    methods: ['GET'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ, ADMIN_PERMISSIONS.SAML_PROVIDERS_READ],
    description: 'incoming connection mapping',
  }),
  rule({
    pattern: '/api/admin/identity-mapping/inbound/idp/:id',
    methods: ['PUT'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_WRITE, ADMIN_PERMISSIONS.SAML_PROVIDERS_UPDATE],
    description: 'incoming connection mapping',
  }),
  rule({
    pattern: '/api/admin/identity-mapping/inbound/idp/:id/preview',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ, ADMIN_PERMISSIONS.SAML_PROVIDERS_READ],
    description: 'incoming connection mapping',
  }),
  ...byMethod(
    '/api/admin/identity-mapping/sets',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'identity mapping sets'
  ),
  // Writes nothing: what a change of the content would do, app by app (so the apps' read too).
  rule({
    pattern: '/api/admin/identity-mapping/sets/:id/preview-change',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ, ADMIN_PERMISSIONS.CLIENTS_READ],
    description: 'identity mapping set change preview',
  }),
  readOnly(
    '/api/admin/identity-mapping/sets/compare',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    'identity mapping set comparison'
  ),
  ...byMethod(
    '/api/admin/identity-mapping/sets/:id',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'identity mapping set'
  ),
  readOnly(
    '/api/admin/identity-mapping/usage',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    'identity mapping set usage'
  ),
  readOnly(
    '/api/admin/identity-mapping/effective',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    'identity mapping effective selection'
  ),
  readOnly(
    '/api/admin/identity-mapping/history',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    'identity mapping level history'
  ),
  readOnly(
    '/api/admin/identity-mapping/failures',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    'identity mapping failure records'
  ),
  rule({
    pattern: '/api/admin/identity-mapping/history/:id/restore',
    methods: ['POST'],
    anyPermissions: [ADMIN_PERMISSIONS.SETTINGS_WRITE, ADMIN_PERMISSIONS.CLIENTS_UPDATE],
    description: 'identity mapping level restore (the handler checks the entry level)',
  }),
  ...byMethod(
    '/api/admin/identity-mapping/test-users',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'identity mapping test users'
  ).filter((accessRule) => !accessRule.methods.includes('DELETE')),
  // Trials and comparisons write nothing; a trial for an app also asks for the clients read.
  rule({
    pattern: '/api/admin/identity-mapping/preview-effective',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ],
    description: 'identity mapping choice preview',
  }),
  // Reads the app and the settings, writes nothing: both read permissions.
  rule({
    pattern: '/api/admin/identity-mapping/explain',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ, ADMIN_PERMISSIONS.CLIENTS_READ],
    description: 'identity mapping claim explanation',
  }),
  // Every tenant's source and app counts: platform authority (the handler asks for the settings
  // read permission held for every tenant).
  rule({
    pattern: '/api/admin/platform/identity-mapping/tenants',
    methods: READ_METHODS,
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ],
    roles: PLATFORM_ADMIN_ROLES,
    description: 'identity mapping sources of every tenant',
  }),
  rule({
    pattern: '/api/admin/platform/identity-mapping/preview-default',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ],
    roles: PLATFORM_ADMIN_ROLES,
    description: 'platform identity mapping default inspection',
  }),
  readOnly(
    '/api/admin/credential-profiles',
    ADMIN_PERMISSIONS.VC_CREDENTIAL_PROFILES_READ,
    'credential profiles'
  ),
  writeOnly(
    '/api/admin/credential-profiles',
    ADMIN_PERMISSIONS.VC_CREDENTIAL_PROFILES_WRITE,
    'credential profiles'
  ),
  readOnly(
    '/api/admin/credential-profiles/:id',
    ADMIN_PERMISSIONS.VC_CREDENTIAL_PROFILES_READ,
    'credential profile'
  ),
  writeOnly(
    '/api/admin/credential-profiles/:id',
    ADMIN_PERMISSIONS.VC_CREDENTIAL_PROFILES_WRITE,
    'credential profile'
  ),
  writeOnly(
    '/api/admin/credential-profiles/:id/versions',
    ADMIN_PERMISSIONS.VC_CREDENTIAL_PROFILES_WRITE,
    'credential profile versions'
  ),
  writeOnly(
    '/api/admin/credential-profiles/:id/versions/:versionId/publish',
    ADMIN_PERMISSIONS.VC_CREDENTIAL_PROFILES_PUBLISH,
    'credential profile publication'
  ),
  writeOnly(
    '/api/admin/credential-profiles/:id/offers',
    ADMIN_PERMISSIONS.VC_CREDENTIAL_OFFERS_CREATE,
    'credential offer creation'
  ),
  ...byMethod(
    '/api/admin/flows',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'flow definitions',
    TENANT_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/flows/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'flow definitions',
    TENANT_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/screens',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'screens',
    TENANT_ADMIN_ROLES
  ),
  // Before `/api/admin/screens/*`: the answers people gave are theirs (personal data).
  rule({
    pattern: '/api/admin/screens/:id/responses',
    methods: READ_METHODS,
    permissions: [ADMIN_PERMISSIONS.USERS_READ],
    roles: TENANT_ADMIN_ROLES,
    description: 'screen response records read',
  }),
  ...byMethod(
    '/api/admin/screens/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'screens',
    TENANT_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/flow-assignments',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'flow assignments',
    TENANT_ADMIN_ROLES
  ),

  ...byMethod(
    '/api/admin/signing-keys',
    ADMIN_PERMISSIONS.SECURITY_READ,
    ADMIN_PERMISSIONS.SECURITY_WRITE,
    ADMIN_PERMISSIONS.SECURITY_WRITE,
    'signing keys'
  ),
  ...byMethod(
    '/api/admin/signing-keys/*',
    ADMIN_PERMISSIONS.SECURITY_READ,
    ADMIN_PERMISSIONS.SECURITY_WRITE,
    ADMIN_PERMISSIONS.SECURITY_WRITE,
    'signing keys'
  ),
  ...forCapability(
    'machine_credentials',
    byMethod(
      '/api/admin/scim-tokens',
      ADMIN_PERMISSIONS.SECURITY_READ,
      ADMIN_PERMISSIONS.SECURITY_WRITE,
      ADMIN_PERMISSIONS.SECURITY_WRITE,
      'SCIM bearer tokens'
    ),
    WRITE_METHODS
  ),
  ...forCapability(
    'machine_credentials',
    byMethod(
      '/api/admin/scim-tokens/*',
      ADMIN_PERMISSIONS.SECURITY_READ,
      ADMIN_PERMISSIONS.SECURITY_WRITE,
      ADMIN_PERMISSIONS.SECURITY_WRITE,
      'SCIM bearer tokens'
    ),
    WRITE_METHODS
  ),
  ...byMethod(
    '/api/admin/scim-settings',
    ADMIN_PERMISSIONS.SECURITY_READ,
    ADMIN_PERMISSIONS.SECURITY_WRITE,
    ADMIN_PERMISSIONS.SECURITY_WRITE,
    'SCIM inbound settings'
  ),
  ...byMethod(
    '/api/admin/certification-profiles',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'certification profiles'
  ),
  ...byMethod(
    '/api/admin/certification-profiles/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'certification profiles'
  ),
  ...byMethod(
    '/api/admin/rate-limits/profile-override',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'rate limit profile override'
  ),
  ...byMethod(
    '/api/admin/logout-failures',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'logout notification failures'
  ),
  ...byMethod(
    '/api/admin/logout-failures/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'logout notification failures'
  ),
  ...forCapability(
    'machine_credentials',
    byMethod(
      '/api/admin/check-api-keys',
      ADMIN_PERMISSIONS.SECURITY_READ,
      ADMIN_PERMISSIONS.SECURITY_WRITE,
      ADMIN_PERMISSIONS.SECURITY_WRITE,
      'check API keys'
    ),
    WRITE_METHODS
  ),
  ...forCapability(
    'machine_credentials',
    byMethod(
      '/api/admin/check-api-keys/*',
      ADMIN_PERMISSIONS.SECURITY_READ,
      ADMIN_PERMISSIONS.SECURITY_WRITE,
      ADMIN_PERMISSIONS.SECURITY_WRITE,
      'check API keys'
    ),
    WRITE_METHODS
  ),
  ...byMethod(
    '/api/admin/security',
    ADMIN_PERMISSIONS.SECURITY_READ,
    ADMIN_PERMISSIONS.SECURITY_WRITE,
    ADMIN_PERMISSIONS.SECURITY_WRITE,
    'security monitoring',
    TENANT_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/security/*',
    ADMIN_PERMISSIONS.SECURITY_READ,
    ADMIN_PERMISSIONS.SECURITY_WRITE,
    ADMIN_PERMISSIONS.SECURITY_WRITE,
    'security monitoring',
    TENANT_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/vc',
    ADMIN_PERMISSIONS.SECURITY_READ,
    ADMIN_PERMISSIONS.SECURITY_WRITE,
    ADMIN_PERMISSIONS.SECURITY_WRITE,
    'verifiable credential status'
  ),
  ...byMethod(
    '/api/admin/vc/*',
    ADMIN_PERMISSIONS.SECURITY_READ,
    ADMIN_PERMISSIONS.SECURITY_WRITE,
    ADMIN_PERMISSIONS.SECURITY_WRITE,
    'verifiable credential status'
  ),

  // Adding or changing an external identity provider (create, update, OIDC discovery, dynamic
  // registration at the provider) needs the external_identity_providers capability; reads and
  // deletes stay open.
  ...forCapability(
    'external_identity_providers',
    byMethod(
      '/api/admin/external-providers',
      ADMIN_PERMISSIONS.EXTERNAL_PROVIDERS_READ,
      ADMIN_PERMISSIONS.EXTERNAL_PROVIDERS_WRITE,
      ADMIN_PERMISSIONS.EXTERNAL_PROVIDERS_DELETE,
      'external identity providers'
    ),
    WRITE_METHODS
  ),
  ...forCapability(
    'external_identity_providers',
    byMethod(
      '/api/admin/external-providers/*',
      ADMIN_PERMISSIONS.EXTERNAL_PROVIDERS_READ,
      ADMIN_PERMISSIONS.EXTERNAL_PROVIDERS_WRITE,
      ADMIN_PERMISSIONS.EXTERNAL_PROVIDERS_DELETE,
      'external identity providers'
    ),
    WRITE_METHODS
  ),
  ...byMethod(
    '/api/admin/external-token-refresh',
    ADMIN_PERMISSIONS.EXTERNAL_TOKEN_REFRESH_READ,
    ADMIN_PERMISSIONS.EXTERNAL_TOKEN_REFRESH_WRITE,
    ADMIN_PERMISSIONS.EXTERNAL_TOKEN_REFRESH_WRITE,
    'external token refresh'
  ),
  rule({
    pattern: '/api/admin/external-token-refresh/run',
    methods: WRITE_METHODS,
    permissions: [ADMIN_PERMISSIONS.EXTERNAL_TOKEN_REFRESH_RUN],
    description: 'external token refresh manual run',
  }),
  ...byMethod(
    '/api/admin/external-token-refresh/*',
    ADMIN_PERMISSIONS.EXTERNAL_TOKEN_REFRESH_READ,
    ADMIN_PERMISSIONS.EXTERNAL_TOKEN_REFRESH_WRITE,
    ADMIN_PERMISSIONS.EXTERNAL_TOKEN_REFRESH_WRITE,
    'external token refresh'
  ),

  ...byMethod(
    '/api/admin/admins',
    ADMIN_PERMISSIONS.ADMIN_USERS_READ,
    ADMIN_PERMISSIONS.ADMIN_USERS_WRITE,
    ADMIN_PERMISSIONS.ADMIN_USERS_DELETE,
    'admin users'
  ),
  // Another admin's security keys: read with admin users read, revoke with admin users write
  // (and L2 in the handler); ahead of the generic rule, whose DELETE means deleting the admin.
  rule({
    pattern: '/api/admin/admins/:id/second-factors',
    methods: READ_METHODS,
    permissions: [ADMIN_PERMISSIONS.ADMIN_USERS_READ],
    description: "another admin's second factors read",
  }),
  rule({
    pattern: '/api/admin/admins/:id/second-factors/:factorId',
    methods: DELETE_METHODS,
    permissions: [ADMIN_PERMISSIONS.ADMIN_USERS_WRITE],
    description: "another admin's second factor revoke",
  }),
  ...byMethod(
    '/api/admin/admins/*',
    ADMIN_PERMISSIONS.ADMIN_USERS_READ,
    ADMIN_PERMISSIONS.ADMIN_USERS_WRITE,
    ADMIN_PERMISSIONS.ADMIN_USERS_DELETE,
    'admin users'
  ),
  rule({
    pattern: '/api/admin/admin-second-factor-recoveries',
    methods: READ_METHODS,
    permissions: [ADMIN_PERMISSIONS.ADMIN_USERS_READ],
    description: 'admin second-factor recovery requests read',
  }),
  rule({
    pattern: '/api/admin/admin-second-factor-recoveries/*',
    methods: WRITE_METHODS,
    permissions: [ADMIN_PERMISSIONS.ADMIN_USERS_WRITE],
    description: 'admin second-factor recovery request cancel',
  }),
  // Notices: each admin reads their own audience's; the handlers check resolving against it.
  rule({
    pattern: '/api/admin/notices',
    methods: READ_METHODS,
    authenticated: true,
    description: 'admin console notices read',
  }),
  rule({
    pattern: '/api/admin/notices',
    methods: WRITE_METHODS,
    permissions: [ADMIN_PERMISSIONS.SETTINGS_WRITE],
    description: 'admin console announcement publish',
  }),
  rule({
    pattern: '/api/admin/notices/:id/deliveries',
    methods: READ_METHODS,
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ],
    description: 'admin console notice delivery status',
  }),
  authenticated('/api/admin/notices/*', 'admin console notice read, dismiss and resolve'),
  ...byMethod(
    '/api/admin/notice-channels',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'admin notice Slack channels'
  ),
  ...byMethod(
    '/api/admin/notice-channels/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'admin notice Slack channel'
  ),
  rule({
    pattern: '/api/admin/admin-invitations',
    methods: READ_METHODS,
    permissions: [ADMIN_PERMISSIONS.ADMIN_USERS_READ],
    description: 'admin invitations read',
  }),
  rule({
    pattern: '/api/admin/admin-invitations',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.ADMIN_USERS_WRITE, ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE],
    description: 'admin invitations create',
  }),
  rule({
    pattern: '/api/admin/admin-invitations/*',
    methods: ['POST', 'DELETE'],
    permissions: [ADMIN_PERMISSIONS.ADMIN_USERS_WRITE, ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE],
    description: 'admin invitations resend or revoke',
  }),
  ...byMethod(
    '/api/admin/admin-roles',
    ADMIN_PERMISSIONS.ADMIN_ROLES_READ,
    ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE,
    ADMIN_PERMISSIONS.ADMIN_ROLES_DELETE,
    'admin roles'
  ),
  ...byMethod(
    '/api/admin/admin-roles/*',
    ADMIN_PERMISSIONS.ADMIN_ROLES_READ,
    ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE,
    ADMIN_PERMISSIONS.ADMIN_ROLES_DELETE,
    'admin roles'
  ),
  // Admin groups: read with admin users read; every change gives or takes roles away, so it is
  // held to admin roles write as a direct assignment is (and to the role checks in the handler).
  ...byMethod(
    '/api/admin/admin-groups',
    ADMIN_PERMISSIONS.ADMIN_USERS_READ,
    ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE,
    ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE,
    'admin groups'
  ),
  ...byMethod(
    '/api/admin/admin-groups/*',
    ADMIN_PERMISSIONS.ADMIN_USERS_READ,
    ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE,
    ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE,
    'admin groups'
  ),
  ...byMethod(
    '/api/admin/ip-allowlist',
    ADMIN_PERMISSIONS.IP_ALLOWLIST_READ,
    ADMIN_PERMISSIONS.IP_ALLOWLIST_WRITE,
    ADMIN_PERMISSIONS.IP_ALLOWLIST_DELETE,
    'admin IP allowlist'
  ),
  ...byMethod(
    '/api/admin/ip-allowlist/*',
    ADMIN_PERMISSIONS.IP_ALLOWLIST_READ,
    ADMIN_PERMISSIONS.IP_ALLOWLIST_WRITE,
    ADMIN_PERMISSIONS.IP_ALLOWLIST_DELETE,
    'admin IP allowlist'
  ),
  ...byMethod(
    '/api/admin/admin-audit-log',
    ADMIN_PERMISSIONS.ADMIN_AUDIT_READ,
    ADMIN_PERMISSIONS.ADMIN_AUDIT_READ,
    ADMIN_PERMISSIONS.ADMIN_AUDIT_READ,
    'admin audit log'
  ),
  ...byMethod(
    '/api/admin/admin-audit-log/*',
    ADMIN_PERMISSIONS.ADMIN_AUDIT_READ,
    ADMIN_PERMISSIONS.ADMIN_AUDIT_DETAIL_READ,
    ADMIN_PERMISSIONS.ADMIN_AUDIT_DETAIL_READ,
    'admin audit log'
  ),
  ...byMethod(
    '/api/admin/admin-attributes',
    ADMIN_PERMISSIONS.ADMIN_USERS_READ,
    ADMIN_PERMISSIONS.ADMIN_USERS_WRITE,
    ADMIN_PERMISSIONS.ADMIN_USERS_DELETE,
    'admin ABAC attributes'
  ),
  ...byMethod(
    '/api/admin/admin-attributes/*',
    ADMIN_PERMISSIONS.ADMIN_USERS_READ,
    ADMIN_PERMISSIONS.ADMIN_USERS_WRITE,
    ADMIN_PERMISSIONS.ADMIN_USERS_DELETE,
    'admin ABAC attributes'
  ),
  ...byMethod(
    '/api/admin/admin-relationships',
    ADMIN_PERMISSIONS.ADMIN_ROLES_READ,
    ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE,
    ADMIN_PERMISSIONS.ADMIN_ROLES_DELETE,
    'admin ReBAC relationships'
  ),
  ...byMethod(
    '/api/admin/admin-relationships/*',
    ADMIN_PERMISSIONS.ADMIN_ROLES_READ,
    ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE,
    ADMIN_PERMISSIONS.ADMIN_ROLES_DELETE,
    'admin ReBAC relationships'
  ),
  ...byMethod(
    '/api/admin/admin-rebac-definitions',
    ADMIN_PERMISSIONS.ADMIN_ROLES_READ,
    ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE,
    ADMIN_PERMISSIONS.ADMIN_ROLES_DELETE,
    'admin ReBAC definitions'
  ),
  ...byMethod(
    '/api/admin/admin-rebac-definitions/*',
    ADMIN_PERMISSIONS.ADMIN_ROLES_READ,
    ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE,
    ADMIN_PERMISSIONS.ADMIN_ROLES_DELETE,
    'admin ReBAC definitions'
  ),
  ...byMethod(
    '/api/admin/admin-policies',
    ADMIN_PERMISSIONS.ADMIN_ROLES_READ,
    ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE,
    ADMIN_PERMISSIONS.ADMIN_ROLES_DELETE,
    'admin access policies'
  ),
  ...byMethod(
    '/api/admin/admin-policies/*',
    ADMIN_PERMISSIONS.ADMIN_ROLES_READ,
    ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE,
    ADMIN_PERMISSIONS.ADMIN_ROLES_DELETE,
    'admin access policies'
  ),
  readOnly(
    '/api/admin/admin-access-control',
    ADMIN_PERMISSIONS.ADMIN_ROLES_READ,
    'admin access control hub'
  ),
  readOnly(
    '/api/admin/admin-access-control/*',
    ADMIN_PERMISSIONS.ADMIN_ROLES_READ,
    'admin access control hub'
  ),
  rule({
    pattern: '/api/admin/approvals/:requestId/evidence',
    methods: READ_METHODS,
    anyPermissions: [ADMIN_PERMISSIONS.APPROVALS_DETAIL_READ, ADMIN_PERMISSIONS.APPROVALS_READ],
    description: 'admin approval transport detail read',
  }),
  rule({
    pattern: '/api/admin/approvals/:requestId/receipts',
    methods: READ_METHODS,
    anyPermissions: [ADMIN_PERMISSIONS.APPROVALS_DETAIL_READ, ADMIN_PERMISSIONS.APPROVALS_READ],
    description: 'admin approval decision receipts read',
  }),
  rule({
    pattern: '/api/admin/approvals/:requestId/grants/:grantId/subject-token',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.APPROVALS_GRANT_ISSUE],
    description: 'admin approval grant subject token issue',
  }),
  rule({
    pattern: '/api/admin/approvals/:requestId/grants/:grantId/revoke',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.APPROVALS_GRANT_ISSUE],
    description: 'admin approval grant revoke',
  }),
  rule({
    pattern: '/api/admin/approvals/:requestId/steps/:approvalId/approve',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.APPROVALS_APPROVE],
    description: 'admin approval step approve',
  }),
  rule({
    pattern: '/api/admin/approvals/:requestId/steps/:approvalId/deny',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.APPROVALS_APPROVE],
    description: 'admin approval step deny',
  }),
  rule({
    pattern: '/api/admin/approvals/:requestId/steps/:approvalId/artifacts',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.APPROVALS_APPROVE],
    description: 'admin approval step completion artifact issue',
  }),
  ...byMethod(
    '/api/admin/approvals',
    ADMIN_PERMISSIONS.APPROVALS_READ,
    ADMIN_PERMISSIONS.APPROVALS_WRITE,
    ADMIN_PERMISSIONS.APPROVALS_WRITE,
    'admin approvals'
  ),
  ...byMethod(
    '/api/admin/approvals/*',
    ADMIN_PERMISSIONS.APPROVALS_READ,
    ADMIN_PERMISSIONS.APPROVALS_WRITE,
    ADMIN_PERMISSIONS.APPROVALS_WRITE,
    'admin approvals'
  ),
  ...byMethod(
    '/api/admin/operational-logs',
    ADMIN_PERMISSIONS.OPERATIONAL_LOGS_READ,
    ADMIN_PERMISSIONS.OPERATIONAL_LOGS_DETAIL_READ,
    ADMIN_PERMISSIONS.OPERATIONAL_LOGS_DETAIL_READ,
    'operational logs'
  ),
  ...byMethod(
    '/api/admin/operational-logs/*',
    ADMIN_PERMISSIONS.OPERATIONAL_LOGS_READ,
    ADMIN_PERMISSIONS.OPERATIONAL_LOGS_DETAIL_READ,
    ADMIN_PERMISSIONS.OPERATIONAL_LOGS_DETAIL_READ,
    'operational logs'
  ),
  ...byMethod(
    '/api/admin/system-logs',
    ADMIN_PERMISSIONS.SYSTEM_LOGS_READ,
    ADMIN_PERMISSIONS.SYSTEM_LOGS_READ,
    ADMIN_PERMISSIONS.SYSTEM_LOGS_READ,
    'system logs'
  ),
  ...byMethod(
    '/api/admin/system-logs/*',
    ADMIN_PERMISSIONS.SYSTEM_LOGS_READ,
    ADMIN_PERMISSIONS.SYSTEM_LOGS_READ,
    ADMIN_PERMISSIONS.SYSTEM_LOGS_READ,
    'system logs'
  ),
  ...byMethod(
    '/api/admin/storage-destinations',
    ADMIN_PERMISSIONS.STORAGE_DESTINATIONS_LIST,
    ADMIN_PERMISSIONS.STORAGE_DESTINATIONS_CREATE,
    ADMIN_PERMISSIONS.STORAGE_DESTINATIONS_DELETE,
    'storage destinations'
  ),
  ...byMethod(
    '/api/admin/storage-destinations/*',
    ADMIN_PERMISSIONS.STORAGE_DESTINATIONS_READ,
    ADMIN_PERMISSIONS.STORAGE_DESTINATIONS_UPDATE,
    ADMIN_PERMISSIONS.STORAGE_DESTINATIONS_DELETE,
    'storage destinations'
  ),
  ...byMethod(
    '/api/admin/database-connections',
    ADMIN_PERMISSIONS.DATABASE_CONNECTIONS_LIST,
    ADMIN_PERMISSIONS.DATABASE_CONNECTIONS_CREATE,
    ADMIN_PERMISSIONS.DATABASE_CONNECTIONS_DELETE,
    'database connections'
  ),
  ...byMethod(
    '/api/admin/database-connections/*',
    ADMIN_PERMISSIONS.DATABASE_CONNECTIONS_READ,
    ADMIN_PERMISSIONS.DATABASE_CONNECTIONS_UPDATE,
    ADMIN_PERMISSIONS.DATABASE_CONNECTIONS_DELETE,
    'database connections'
  ),
  ...byMethod(
    '/api/admin/platform/read-replication',
    ADMIN_PERMISSIONS.DATABASE_CONNECTIONS_READ,
    ADMIN_PERMISSIONS.DATABASE_CONNECTIONS_UPDATE,
    ADMIN_PERMISSIONS.DATABASE_CONNECTIONS_UPDATE,
    'platform D1 read replication',
    PLATFORM_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/platform/service-site',
    ADMIN_PERMISSIONS.CONTROL_PLANE_READ,
    ADMIN_PERMISSIONS.CONTROL_PLANE_PROVISION,
    ADMIN_PERMISSIONS.CONTROL_PLANE_PROVISION,
    'platform service site attachment',
    PLATFORM_ADMIN_ROLES
  ),
  rule({
    pattern: '/api/admin/platform/control-plane/capacity/preview',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.CONTROL_PLANE_READ],
    roles: PLATFORM_ADMIN_ROLES,
    description: 'platform control plane capacity preview',
  }),
  rule({
    pattern: '/api/admin/platform/control-plane/lookup-hmac/rotations',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.CONTROL_PLANE_ROTATE],
    roles: PLATFORM_ADMIN_ROLES,
    description: 'platform control plane lookup HMAC rotation start',
  }),
  rule({
    pattern: '/api/admin/platform/control-plane/lookup-hmac/rotations/:operationId/activate',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.CONTROL_PLANE_ROTATE],
    roles: PLATFORM_ADMIN_ROLES,
    description: 'platform control plane lookup HMAC rotation activation',
  }),
  rule({
    pattern:
      '/api/admin/platform/control-plane/lookup-hmac/rotations/:operationId/observe-generation',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.CONTROL_PLANE_ROTATE],
    roles: PLATFORM_ADMIN_ROLES,
    description: 'platform control plane lookup HMAC generation observation',
  }),
  // The last-resort second-factor recovery: only the exact permission, which the setup tool's
  // short-lived principal holds (no role, no wildcard); the handler also requires a machine token.
  rule({
    pattern: '/api/admin/platform/last-resort-recovery/second-factors',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.ADMIN_LAST_RESORT_RECOVERY],
    description: 'last-resort admin second-factor recovery',
  }),
  ...byMethod(
    '/api/admin/platform/control-plane/*',
    ADMIN_PERMISSIONS.CONTROL_PLANE_READ,
    ADMIN_PERMISSIONS.CONTROL_PLANE_PROVISION,
    ADMIN_PERMISSIONS.CONTROL_PLANE_PROVISION,
    'platform control plane operations',
    PLATFORM_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/machine-access',
    ADMIN_PERMISSIONS.ADMIN_MACHINE_ACCESS_READ,
    ADMIN_PERMISSIONS.ADMIN_MACHINE_ACCESS_WRITE,
    ADMIN_PERMISSIONS.ADMIN_MACHINE_ACCESS_DELETE,
    'admin machine access'
  ),
  ...byMethod(
    '/api/admin/machine-access/*',
    ADMIN_PERMISSIONS.ADMIN_MACHINE_ACCESS_READ,
    ADMIN_PERMISSIONS.ADMIN_MACHINE_ACCESS_WRITE,
    ADMIN_PERMISSIONS.ADMIN_MACHINE_ACCESS_DELETE,
    'admin machine access'
  ),

  ...byMethod(
    '/api/admin/destinations',
    ADMIN_PERMISSIONS.STORAGE_DESTINATIONS_LIST,
    ADMIN_PERMISSIONS.STORAGE_DESTINATIONS_CREATE,
    ADMIN_PERMISSIONS.STORAGE_DESTINATIONS_DELETE,
    'logging destinations'
  ),
  ...byMethod(
    '/api/admin/destinations/*',
    ADMIN_PERMISSIONS.STORAGE_DESTINATIONS_READ,
    ADMIN_PERMISSIONS.STORAGE_DESTINATIONS_UPDATE,
    ADMIN_PERMISSIONS.STORAGE_DESTINATIONS_DELETE,
    'logging destinations'
  ),
  ...byMethod(
    '/api/admin/logging-policies',
    ADMIN_PERMISSIONS.LOGGING_OVERVIEW_READ,
    ADMIN_PERMISSIONS.LOGGING_PLATFORM_DEFAULTS_UPDATE,
    ADMIN_PERMISSIONS.LOGGING_PLATFORM_DEFAULTS_UPDATE,
    'logging policies'
  ),
  ...byMethod(
    '/api/admin/logging-policies/*',
    ADMIN_PERMISSIONS.LOGGING_OVERVIEW_READ,
    ADMIN_PERMISSIONS.LOGGING_PLATFORM_DEFAULTS_UPDATE,
    ADMIN_PERMISSIONS.LOGGING_PLATFORM_DEFAULTS_UPDATE,
    'logging policies'
  ),
  ...byMethod(
    '/api/admin/admin-logging',
    ADMIN_PERMISSIONS.ADMIN_LOGGING_OVERVIEW_READ,
    ADMIN_PERMISSIONS.ADMIN_LOGGING_REPAIR_RUN,
    ADMIN_PERMISSIONS.ADMIN_LOGGING_REPAIR_RUN,
    'admin logging operations'
  ),
  ...byMethod(
    '/api/admin/admin-logging/*',
    ADMIN_PERMISSIONS.ADMIN_LOGGING_OVERVIEW_READ,
    ADMIN_PERMISSIONS.ADMIN_LOGGING_REPAIR_RUN,
    ADMIN_PERMISSIONS.ADMIN_LOGGING_REPAIR_RUN,
    'admin logging operations'
  ),
  ...byMethod(
    '/api/admin/notifications',
    ADMIN_PERMISSIONS.LOGGING_DELIVERY_EVENTS_READ,
    ADMIN_PERMISSIONS.LOGGING_PLATFORM_DEFAULTS_UPDATE,
    ADMIN_PERMISSIONS.LOGGING_PLATFORM_DEFAULTS_UPDATE,
    'logging notifications'
  ),
  ...byMethod(
    '/api/admin/notifications/*',
    ADMIN_PERMISSIONS.LOGGING_DELIVERY_EVENTS_READ,
    ADMIN_PERMISSIONS.LOGGING_PLATFORM_DEFAULTS_UPDATE,
    ADMIN_PERMISSIONS.LOGGING_PLATFORM_DEFAULTS_UPDATE,
    'logging notifications'
  ),
  ...byMethod(
    '/api/admin/diagnostic-logging',
    ADMIN_PERMISSIONS.LOGGING_OVERVIEW_READ,
    ADMIN_PERMISSIONS.LOGGING_EXPORT_CREATE,
    ADMIN_PERMISSIONS.LOGGING_EXPORT_CREATE,
    'diagnostic logging'
  ),
  ...byMethod(
    '/api/admin/diagnostic-logging/*',
    ADMIN_PERMISSIONS.LOGGING_OVERVIEW_READ,
    ADMIN_PERMISSIONS.LOGGING_EXPORT_CREATE,
    ADMIN_PERMISSIONS.LOGGING_EXPORT_CREATE,
    'diagnostic logging'
  ),

  ...forCapability('webhooks', [
    ...byMethod(
      '/api/admin/webhooks',
      ADMIN_PERMISSIONS.WEBHOOKS_READ,
      ADMIN_PERMISSIONS.WEBHOOKS_WRITE,
      ADMIN_PERMISSIONS.WEBHOOKS_DELETE,
      'webhooks'
    ),
    ...byMethod(
      '/api/admin/webhooks/*',
      ADMIN_PERMISSIONS.WEBHOOKS_READ,
      ADMIN_PERMISSIONS.WEBHOOKS_WRITE,
      ADMIN_PERMISSIONS.WEBHOOKS_DELETE,
      'webhooks'
    ),
  ]),

  // Every write (POST/PUT/PATCH) under the jobs prefix creates bulk work (user import and its
  // upload, bulk update, report generation): it needs the bulk_jobs
  // capability. Reads and DELETE stay open while it is off.
  ...forCapability(
    'bulk_jobs',
    byMethod(
      '/api/admin/jobs',
      ADMIN_PERMISSIONS.JOBS_READ,
      ADMIN_PERMISSIONS.JOBS_WRITE,
      ADMIN_PERMISSIONS.JOBS_WRITE,
      'admin jobs',
      TENANT_ADMIN_ROLES
    ),
    WRITE_METHODS
  ),
  rule({
    pattern: '/api/admin/jobs/schedules',
    methods: READ_METHODS,
    roles: PLATFORM_ADMIN_ROLES,
    description: 'platform R2 maintenance schedules and storage metrics',
  }),
  ...forCapability(
    'bulk_jobs',
    byMethod(
      '/api/admin/jobs/*',
      ADMIN_PERMISSIONS.JOBS_READ,
      ADMIN_PERMISSIONS.JOBS_WRITE,
      ADMIN_PERMISSIONS.JOBS_WRITE,
      'admin jobs',
      TENANT_ADMIN_ROLES
    ),
    WRITE_METHODS
  ),
  ...byMethod(
    '/api/admin/support-ops',
    ADMIN_PERMISSIONS.SUPPORT_OPS_REGISTRY_READ,
    ADMIN_PERMISSIONS.SUPPORT_OPS_ACTIONS_REQUEST,
    ADMIN_PERMISSIONS.SUPPORT_OPS_ACTIONS_REQUEST,
    'privacy-preserving support operations'
  ),
  ...byMethod(
    '/api/admin/support-ops/*',
    ADMIN_PERMISSIONS.SUPPORT_OPS_REGISTRY_READ,
    ADMIN_PERMISSIONS.SUPPORT_OPS_ACTIONS_REQUEST,
    ADMIN_PERMISSIONS.SUPPORT_OPS_ACTIONS_REQUEST,
    'privacy-preserving support operations'
  ),

  rule({
    pattern: '/api/admin/stats',
    methods: READ_METHODS,
    anyPermissions: [
      ADMIN_PERMISSIONS.USERS_READ,
      ADMIN_PERMISSIONS.CLIENTS_READ,
      ADMIN_PERMISSIONS.AUDIT_READ,
    ],
    description: 'admin dashboard stats',
  }),
  rule({
    pattern: '/api/admin/stats/*',
    methods: READ_METHODS,
    anyPermissions: [
      ADMIN_PERMISSIONS.USERS_READ,
      ADMIN_PERMISSIONS.CLIENTS_READ,
      ADMIN_PERMISSIONS.AUDIT_READ,
    ],
    roles: TENANT_ADMIN_ROLES,
    description: 'admin dashboard stats',
  }),
  ...byMethod(
    '/api/admin/access-trace',
    ADMIN_PERMISSIONS.AUDIT_READ,
    ADMIN_PERMISSIONS.AUDIT_READ,
    ADMIN_PERMISSIONS.AUDIT_READ,
    'access trace',
    TENANT_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/access-trace/*',
    ADMIN_PERMISSIONS.AUDIT_READ,
    ADMIN_PERMISSIONS.AUDIT_READ,
    ADMIN_PERMISSIONS.AUDIT_READ,
    'access trace',
    TENANT_ADMIN_ROLES
  ),
  readOnly(
    '/api/admin/access-control/*',
    ADMIN_PERMISSIONS.ROLES_READ,
    'access control aggregate stats'
  ),
  ...byMethod(
    '/api/admin/agent-grants',
    ADMIN_PERMISSIONS.AGENT_GRANTS_READ,
    ADMIN_PERMISSIONS.AGENT_GRANTS_WRITE,
    ADMIN_PERMISSIONS.AGENT_GRANTS_REVOKE,
    'Agent Access grants'
  ),
  readOnly(
    '/api/admin/agent-grants/eligible-permissions',
    ADMIN_PERMISSIONS.AGENT_GRANTS_WRITE,
    'Agent Access grant permission eligibility'
  ),
  ...byMethod(
    '/api/admin/agent-grants/*',
    ADMIN_PERMISSIONS.AGENT_GRANTS_READ,
    ADMIN_PERMISSIONS.AGENT_GRANTS_WRITE,
    ADMIN_PERMISSIONS.AGENT_GRANTS_REVOKE,
    'Agent Access grants'
  ),
  // The handler decides the permission: a handoff resuming an Admin Agent authorization needs
  // AGENT_USE, one resuming an administrator credential request needs an admin session only.
  rule({
    pattern: '/api/admin/agent-login-handoffs/:id/approve',
    methods: ['POST'],
    authenticated: true,
    description: 'Approve an Admin login handoff on the central Admin origin',
  }),
  ...byMethod(
    '/api/admin/agent-elevations/*',
    ADMIN_PERMISSIONS.AGENT_USE,
    ADMIN_PERMISSIONS.AGENT_USE,
    ADMIN_PERMISSIONS.AGENT_ELEVATION_RECONCILE,
    'Agent elevation review and decision'
  ),
  ...byMethod(
    '/api/admin/agent-task-sets',
    ADMIN_PERMISSIONS.AGENT_TASK_SETS_READ,
    ADMIN_PERMISSIONS.AGENT_TASK_SETS_WRITE,
    ADMIN_PERMISSIONS.AGENT_TASK_SETS_WRITE,
    'Agent Task Sets'
  ),
  ...byMethod(
    '/api/admin/agent-task-sets/*',
    ADMIN_PERMISSIONS.AGENT_TASK_SETS_READ,
    ADMIN_PERMISSIONS.AGENT_TASK_SETS_WRITE,
    ADMIN_PERMISSIONS.AGENT_TASK_SETS_WRITE,
    'Agent Task Sets'
  ),
  ...byMethod(
    '/api/admin/agent-scope-policies',
    ADMIN_PERMISSIONS.AGENT_SCOPE_POLICIES_READ,
    ADMIN_PERMISSIONS.AGENT_SCOPE_POLICIES_WRITE,
    ADMIN_PERMISSIONS.AGENT_SCOPE_POLICIES_WRITE,
    'Agent Scope Policies'
  ),
  ...byMethod(
    '/api/admin/agent-scope-policies/*',
    ADMIN_PERMISSIONS.AGENT_SCOPE_POLICIES_READ,
    ADMIN_PERMISSIONS.AGENT_SCOPE_POLICIES_WRITE,
    ADMIN_PERMISSIONS.AGENT_SCOPE_POLICIES_WRITE,
    'Agent Scope Policies'
  ),
  ...byMethod(
    '/api/admin/agent-templates',
    ADMIN_PERMISSIONS.AGENT_TEMPLATES_PUBLISH,
    ADMIN_PERMISSIONS.AGENT_TEMPLATES_PUBLISH,
    ADMIN_PERMISSIONS.AGENT_TEMPLATES_PUBLISH,
    'Agent configuration templates'
  ),
  ...byMethod(
    '/api/admin/agent-templates/*',
    ADMIN_PERMISSIONS.AGENT_TEMPLATES_PUBLISH,
    ADMIN_PERMISSIONS.AGENT_TEMPLATES_PUBLISH,
    ADMIN_PERMISSIONS.AGENT_TEMPLATES_PUBLISH,
    'Agent configuration template copies'
  ),
  ...byMethod(
    '/api/admin/agent-baselines',
    ADMIN_PERMISSIONS.AGENT_BASELINES_READ,
    ADMIN_PERMISSIONS.AGENT_BASELINES_WRITE,
    ADMIN_PERMISSIONS.AGENT_BASELINES_APPLY,
    'Agent baselines'
  ),
  ...byMethod(
    '/api/admin/agent-baselines/*',
    ADMIN_PERMISSIONS.AGENT_BASELINES_READ,
    ADMIN_PERMISSIONS.AGENT_BASELINES_APPLY,
    ADMIN_PERMISSIONS.AGENT_BASELINES_APPLY,
    'Agent baseline assignments and exceptions'
  ),
  ...byMethod(
    '/api/admin/agent-bulk-plans',
    ADMIN_PERMISSIONS.BULK_PLANS_READ,
    ADMIN_PERMISSIONS.BULK_PLANS_CREATE,
    ADMIN_PERMISSIONS.BULK_PLANS_APPLY,
    'Agent Bulk Plans'
  ),
  rule({
    pattern: '/api/admin/agent-bulk-plans/:id/:version/start',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.BULK_PLANS_APPLY],
    description: 'Start Agent Bulk Plan',
  }),
  rule({
    pattern: '/api/admin/agent-bulk-plans/:id/:version/pause',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.BULK_PLANS_PAUSE],
    description: 'Pause Agent Bulk Plan',
  }),
  rule({
    pattern: '/api/admin/agent-bulk-plans/:id/:version/resume',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.BULK_PLANS_RESUME],
    description: 'Resume Agent Bulk Plan',
  }),
  rule({
    pattern: '/api/admin/agent-bulk-plans/:id/:version/cancel',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.BULK_PLANS_APPLY],
    description: 'Cancel Agent Bulk Plan',
  }),
  ...byMethod(
    '/api/admin/agent-bulk-plans/*',
    ADMIN_PERMISSIONS.BULK_PLANS_READ,
    ADMIN_PERMISSIONS.BULK_PLANS_CREATE,
    ADMIN_PERMISSIONS.BULK_PLANS_APPLY,
    'Agent Bulk Plans'
  ),
  rule({
    pattern: '/api/admin/agent-config-plans/:id/:version/confirm',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.AUTH_CONFIG_PLANS_APPLY],
    description: 'Agent configuration Plan confirmation',
  }),
  rule({
    pattern: '/api/admin/agent-config-plans/:id/:version/cancel',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.AUTH_CONFIG_PLANS_CANCEL],
    description: 'Cancel Agent configuration Plan',
  }),
  ...byMethod(
    '/api/admin/agent-config-plans/*',
    ADMIN_PERMISSIONS.AUTH_CONFIG_PLANS_READ,
    ADMIN_PERMISSIONS.AUTH_CONFIG_PLANS_CREATE,
    ADMIN_PERMISSIONS.AUTH_CONFIG_PLANS_CANCEL,
    'Agent configuration Plans'
  ),
  ...byMethod(
    '/api/admin/agent-config-plans',
    ADMIN_PERMISSIONS.AUTH_CONFIG_PLANS_READ,
    ADMIN_PERMISSIONS.AUTH_CONFIG_PLANS_CREATE,
    ADMIN_PERMISSIONS.AUTH_CONFIG_PLANS_CANCEL,
    'Agent configuration Plans'
  ),
  ...byMethod(
    '/api/admin/agent-secret-refs',
    ADMIN_PERMISSIONS.AUTH_CONFIG_PLANS_READ,
    ADMIN_PERMISSIONS.AUTH_CONFIG_PLANS_CREATE,
    ADMIN_PERMISSIONS.AUTH_CONFIG_PLANS_CANCEL,
    'Agent opaque secret references'
  ),
  rule({
    pattern: '/api/admin/agent-secret-refs/:id/revoke',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.AUTH_CONFIG_PLANS_CREATE],
    description: 'Revoke an Agent opaque secret reference',
  }),
  readOnly('/api/admin/agent-read/users', ADMIN_PERMISSIONS.USERS_READ, 'Agent-safe user search'),
  readOnly('/api/admin/agent-read/users/*', ADMIN_PERMISSIONS.USERS_READ, 'Agent-safe user detail'),
  readOnly(
    '/api/admin/agent-read/clients',
    ADMIN_PERMISSIONS.CLIENTS_READ,
    'Agent-safe client list'
  ),
  readOnly(
    '/api/admin/agent-read/clients/*',
    ADMIN_PERMISSIONS.CLIENTS_READ,
    'Agent-safe client detail'
  ),
  readOnly(
    '/api/admin/agent-read/session-posture',
    ADMIN_PERMISSIONS.SESSIONS_READ,
    'Agent-safe aggregate session posture'
  ),
  rule({
    pattern: '/api/admin/agent-write/users/:id/suspend',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.USERS_SUSPEND],
    description: 'Agent operation-bound user suspension',
  }),
  readOnly(
    '/api/admin/agent-read/admin-audit-log',
    ADMIN_PERMISSIONS.ADMIN_AUDIT_READ,
    'Agent-safe Admin audit search'
  ),
  // The resource registry of self-contract checks: changes also need a tenant administrator
  // role (requireTenantAdminForChanges in index.ts); registered resources are read only here.
  ...byMethod(
    '/api/admin/check-resource-types',
    ADMIN_PERMISSIONS.ROLES_READ,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    ADMIN_PERMISSIONS.ROLES_DELETE,
    'check resource types'
  ),
  ...byMethod(
    '/api/admin/check-resource-types/*',
    ADMIN_PERMISSIONS.ROLES_READ,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    ADMIN_PERMISSIONS.ROLES_DELETE,
    'check resource types'
  ),
  readOnly(
    '/api/admin/check-resources',
    ADMIN_PERMISSIONS.ROLES_READ,
    'registered check resources'
  ),
  ...byMethod(
    '/api/admin/rebac',
    ADMIN_PERMISSIONS.ROLES_READ,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    ADMIN_PERMISSIONS.ROLES_DELETE,
    'ReBAC definitions',
    TENANT_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/rebac/*',
    ADMIN_PERMISSIONS.ROLES_READ,
    ADMIN_PERMISSIONS.ROLES_WRITE,
    ADMIN_PERMISSIONS.ROLES_DELETE,
    'ReBAC definitions',
    TENANT_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/compliance',
    ADMIN_PERMISSIONS.AUDIT_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'compliance operations',
    TENANT_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/compliance/*',
    ADMIN_PERMISSIONS.AUDIT_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'compliance operations',
    TENANT_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/data-retention',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'data retention'
  ),
  ...byMethod(
    '/api/admin/data-retention/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'data retention'
  ),
  readOnly('/api/admin/audit-logs', ADMIN_PERMISSIONS.AUDIT_READ, 'end-user audit logs'),
  readOnly('/api/admin/audit-logs/*', ADMIN_PERMISSIONS.AUDIT_READ, 'end-user audit logs'),
  ...byMethod(
    '/api/admin/consent-statements',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'consent statements'
  ),
  ...byMethod(
    '/api/admin/consent-statements/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'consent statements'
  ),
  ...byMethod(
    '/api/admin/client-trust-policies',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'client trust policies'
  ),
  ...byMethod(
    '/api/admin/wallet-attestation-allowlist',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'wallet attestation allowlist'
  ),
  ...byMethod(
    '/api/admin/credential-issuance/end-user',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'end-user credential issuance'
  ),
  ...byMethod(
    '/api/admin/credential-issuance/pre-authorized',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'pre-authorized credential issuance'
  ),
  rule({
    pattern: '/api/admin/credential-issuance/end-user/wallets',
    methods: READ_METHODS,
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ],
    description: 'end-user credential wallets read',
  }),
  rule({
    pattern: '/api/admin/credential-issuance/end-user/revoke-by-wallet',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_WRITE],
    description: 'end-user credential revoke by wallet',
  }),
  rule({
    pattern: '/api/admin/credential-issuance/end-user/events',
    methods: READ_METHODS,
    permissions: [ADMIN_PERMISSIONS.SETTINGS_READ],
    description: 'end-user credential revocation dead letters read',
  }),
  rule({
    pattern: '/api/admin/credential-issuance/end-user/events/:id/requeue',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_WRITE],
    description: 'end-user credential revocation event requeue',
  }),
  rule({
    pattern: '/api/admin/credential-issuance/end-user/reevaluate',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.SETTINGS_WRITE],
    description: 'end-user credential re-evaluation',
  }),
  ...byMethod(
    '/api/admin/sign-in-confirmation-policies',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'sign-in confirmation policies'
  ),
  ...byMethod(
    '/api/admin/plugins',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'tenant plugins'
  ),
  ...byMethod(
    '/api/admin/plugins/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'tenant plugins'
  ),
  ...byMethod(
    '/api/admin/platform/plugins',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'platform plugins',
    PLATFORM_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/platform/plugins/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'platform plugins',
    PLATFORM_ADMIN_ROLES
  ),
  rule({
    pattern: '/api/admin/tombstones/email-check',
    methods: ['POST'],
    permissions: [ADMIN_PERMISSIONS.USERS_READ],
    description: 'Check whether an email address was deleted (address in the body)',
  }),
  ...byMethod(
    '/api/admin/tombstones',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'tombstones'
  ),
  ...byMethod(
    '/api/admin/tombstones/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'tombstones'
  ),
  ...byMethod(
    '/api/admin/platform/tombstones',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'platform tombstones',
    PLATFORM_ADMIN_ROLES
  ),
  ...byMethod(
    '/api/admin/platform/tombstones/*',
    ADMIN_PERMISSIONS.SETTINGS_READ,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ADMIN_PERMISSIONS.SETTINGS_WRITE,
    'platform tombstones',
    PLATFORM_ADMIN_ROLES
  ),
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function patternToRegExp(pattern: string): RegExp {
  const segments = pattern.split('/').map((segment) => {
    if (segment === '*') return '.*';
    if (segment.startsWith(':')) return '[^/]+';
    return escapeRegExp(segment);
  });

  return new RegExp(`^${segments.join('/')}$`);
}

const compiledRules = ADMIN_ROUTE_ACCESS_RULES.map((accessRule) => ({
  accessRule,
  regex: patternToRegExp(accessRule.pattern),
}));

export function findAdminRouteAccessRule(
  method: string,
  pathname: string
): AdminRouteAccessRule | null {
  const normalizedMethod = method.toUpperCase();
  return (
    compiledRules.find(
      ({ accessRule, regex }) =>
        accessRule.methods.includes(normalizedMethod as AdminRouteMethod) && regex.test(pathname)
    )?.accessRule ?? null
  );
}

/**
 * The permission a request runs on when it is one of the seven tenant provisioning and deletion
 * routes, otherwise null. `pathname` is the router's own path (`c.req.path`), matched by the same
 * compiled patterns as the declared gate: an escaped, longer or trailing-slash spelling, or
 * another method, is not one of them.
 */
export function tenantProvisioningRoutePermission(method: string, pathname: string): string | null {
  const matched = findAdminRouteAccessRule(method, pathname);
  return (matched && TENANT_PROVISIONING_PERMISSION.get(matched)) || null;
}

function hasAnyPermission(permissions: string[], required: string[]): boolean {
  return required.some((permission) => hasAdminPermission(permissions, permission));
}

function hasAnyRole(roles: string[], required: string[]): boolean {
  return required.some((role) => roles.includes(role));
}

function isAllowedByRule(authContext: AdminAuthContext, accessRule: AdminRouteAccessRule): boolean {
  if (accessRule.authenticated) {
    return true;
  }

  const permissions = authContext.permissions || [];
  const roles = authContext.roles || [];

  if (accessRule.permissions?.every((permission) => hasAdminPermission(permissions, permission))) {
    return true;
  }

  if (accessRule.anyPermissions && hasAnyPermission(permissions, accessRule.anyPermissions)) {
    return true;
  }

  // A rule that names the platform roles guards a platform-wide operation, so the role has to come
  // from a global assignment: `roles` also holds what is given for one tenant only.
  if (
    accessRule.roles &&
    (accessRule.roles === PLATFORM_ADMIN_ROLES
      ? hasGlobalAdminRole(authContext, accessRule.roles)
      : hasAnyRole(roles, accessRule.roles))
  ) {
    return true;
  }

  return false;
}

function insufficientPermissionsResponse(
  c: Context<{ Bindings: Env }>,
  accessRule?: AdminRouteAccessRule
): Response {
  const authContext = (c as unknown as { get: (key: string) => unknown }).get('adminAuth') as
    | AdminAuthContext
    | undefined;
  getLogger(c)
    .module('ADMIN-ROUTE-ACCESS')
    .warn('Declared Admin route access denied', {
      method: c.req.method,
      path: c.req.path,
      authMethod: authContext?.authMethod,
      requiredPermissions: accessRule?.permissions ?? accessRule?.anyPermissions ?? [],
      actualPermissions: authContext?.permissions ?? [],
    });
  return c.json(
    {
      error: 'insufficient_permissions',
      error_description: 'You do not have the required permissions for this operation.',
    },
    403
  );
}

function capabilityRefusedResponse(
  c: Context<{ Bindings: Env }>,
  refusal: NonNullable<Awaited<ReturnType<typeof capabilityRefusal>>>
): Response {
  getLogger(c).module('ADMIN-ROUTE-ACCESS').warn('Admin route refused by a capability switch', {
    method: c.req.method,
    path: c.req.path,
    capability: refusal.body.capability,
    reason: refusal.body.error,
  });
  return c.json(refusal.body, refusal.status, refusal.status === 503 ? { 'Retry-After': '5' } : {});
}

/**
 * The gate decides on the path the router dispatches on: Hono's own `c.req.path` (escapes of
 * ordinary characters decoded; an escaped reserved character such as %2F stays escaped and stays
 * inside its segment; `%25` stays `%25`). Matching the raw URL pathname instead let an escaped
 * static segment (`/users/x/%6cegal-holds`) miss the specific rule of its route and fall to a
 * weaker catch-all while the router still reached the specific handler.
 *
 * A raw path with a malformed escape is refused first (see `hasMalformedPercentEscape` for why a
 * decision on `c.req.path` alone could be fooled by Hono repairing it). Double-encoded text such
 * as `report%2520final` is allowed: it is one segment for the gate and the router, the handler's
 * param is the once-decoded `report%20final`, and `%2564cr` never becomes the name `dcr`.
 */
export function enforceDeclaredAdminRouteAccess() {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    const authContext = (c as unknown as { get: (key: string) => unknown }).get('adminAuth') as
      | AdminAuthContext
      | undefined;

    if (!authContext) {
      return c.json(
        {
          error: 'invalid_token',
          error_description: 'Admin authentication required.',
        },
        401
      );
    }

    if (hasMalformedPercentEscape(c.req.url)) {
      return c.json(
        { error: 'invalid_request', error_description: 'The request path is malformed.' },
        400
      );
    }
    const pathname = c.req.path;
    const accessRule = findAdminRouteAccessRule(c.req.method, pathname);
    if (!accessRule) {
      return insufficientPermissionsResponse(c);
    }

    // A capability the platform has turned off is closed to everyone but a caller with global
    // platform authority. It is judged before the permission, so the caller learns the real reason
    // (the list of disabled capabilities is in the admin session for any signed-in caller anyway).
    // When the switch cannot be read, a caller who would be allowed gets 503 (never "enabled");
    // one the rule refuses anyway is refused as before.
    const allowedByRule = isAllowedByRule(authContext, accessRule);
    if (accessRule.capability) {
      const refusal = await capabilityRefusal(c.env, authContext, accessRule.capability, {
        permitted: allowedByRule,
      });
      if (refusal) return capabilityRefusedResponse(c, refusal);
    }

    if (!allowedByRule) {
      return insufficientPermissionsResponse(c, accessRule);
    }

    return next();
  };
}

export function registerDeclaredAdminRouteAccessMiddleware(app: Hono<any, any, any>): void {
  app.use('/api/admin/*', enforceDeclaredAdminRouteAccess());
}
