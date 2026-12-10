-- Migration: 001_admin_identity.sql
-- Logical stream: admin-postgresql
-- Description: PostgreSQL shape of the twelve Admin tables and one view that a read-only Admin API
--              needs (admin sign-in, session check, console boot), translated from their D1
--              definitions in migrations/admin/d1/001_0_5_0_admin_baseline.sql with the changes of
--              migrations/admin/d1/002_0_5_1_admin_delta.sql applied (003 does not change them):
--              admin_sessions gains passkey_verified_at, passkey_credential_id, second_factor_id and
--              second_factor_verified_at; admin_users gains second_factor_grace_started_at and
--              second_factor_reenroll_until; admin_groups, admin_group_members,
--              admin_group_role_grants, the view admin_effective_role_assignments, admin_notices
--              (with delivery_planned_at), admin_notice_dismissals and admin_onboarding_progress are
--              new in 0.5.1.
--
-- Translation rules:
-- - Every INTEGER column is BIGINT (SQLite INTEGER is 64-bit; epoch columns need it). Boolean-like
--   0/1 columns stay BIGINT 0/1, because the shared repositories bind 1 and 0.
-- - Identifier columns (row ids, tenant ids, the ids of other rows, credential ids, and the text
--   columns of primary keys and UNIQUE constraints) use COLLATE "C", the byte order of SQLite's
--   default BINARY collation, so uniqueness, joins and ordering behave the same on both databases.
-- - Column order follows the D1 table, including the columns D1 added with ALTER TABLE.
-- - CHECK, UNIQUE, partial indexes and foreign keys between these tables are kept as in D1. No
--   foreign key of these tables points outside them, so none is left out.
-- - No triggers. The one D1 trigger on these tables, trg_admin_passkeys_not_second_factor (BEFORE
--   INSERT ON admin_passkeys: refuse a credential_id already registered in admin_second_factors, so
--   one credential is never both a sign-in passkey and a step-up second factor), is left out:
--   admin_second_factors is not part of this stream.
-- - Schema only. The D1 baseline's seed rows (the built-in roles in admin_roles) and the 0.5.1
--   delta's data updates (role permission lists, back-filled second_factor_grace_started_at and
--   delivery_planned_at) are not here: data arrives through a separate carry step.
-- - Nothing here depends on SERIALIZABLE isolation.

CREATE TABLE admin_users (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  email TEXT COLLATE "C" NOT NULL,
  email_verified BIGINT DEFAULT 0,
  name TEXT,
  password_hash TEXT,
  is_active BIGINT DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  mfa_enabled BIGINT DEFAULT 0,
  mfa_method TEXT,
  totp_secret_encrypted TEXT,
  last_login_at BIGINT,
  last_login_ip TEXT,
  failed_login_count BIGINT DEFAULT 0,
  locked_until BIGINT,
  created_by TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  passkey_setup_completed BIGINT DEFAULT 0,
  second_factor_grace_started_at BIGINT,
  second_factor_reenroll_until BIGINT,
  UNIQUE (tenant_id, email)
);

CREATE INDEX idx_admin_users_active ON admin_users(tenant_id, is_active);
CREATE INDEX idx_admin_users_last_login ON admin_users(last_login_at);
CREATE INDEX idx_admin_users_status ON admin_users(tenant_id, status);
CREATE INDEX idx_admin_users_tenant_email ON admin_users(tenant_id, email);

CREATE TABLE admin_roles (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  name TEXT COLLATE "C" NOT NULL,
  display_name TEXT,
  description TEXT,
  permissions_json TEXT NOT NULL DEFAULT '[]',
  hierarchy_level BIGINT DEFAULT 0,
  role_type TEXT NOT NULL DEFAULT 'custom',
  is_system BIGINT DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  inherits_from TEXT COLLATE "C" DEFAULT NULL,
  UNIQUE (tenant_id, name)
);

CREATE INDEX idx_admin_roles_hierarchy ON admin_roles(hierarchy_level);
CREATE INDEX idx_admin_roles_inherits ON admin_roles(inherits_from);
CREATE INDEX idx_admin_roles_name ON admin_roles(tenant_id, name);
CREATE INDEX idx_admin_roles_type ON admin_roles(role_type);
CREATE INDEX idx_admin_roles_tenant ON admin_roles(tenant_id, id);

CREATE TABLE admin_role_assignments (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  admin_user_id TEXT COLLATE "C" NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  admin_role_id TEXT COLLATE "C" NOT NULL REFERENCES admin_roles(id) ON DELETE CASCADE,
  scope_type TEXT COLLATE "C" NOT NULL DEFAULT 'tenant',
  scope_id TEXT COLLATE "C",
  expires_at BIGINT,
  assigned_by TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  UNIQUE (admin_user_id, admin_role_id, scope_type, scope_id)
);

CREATE INDEX idx_admin_role_assignments_expires ON admin_role_assignments(expires_at);
CREATE INDEX idx_admin_role_assignments_role ON admin_role_assignments(admin_role_id);
CREATE INDEX idx_admin_role_assignments_scope ON admin_role_assignments(scope_type, scope_id);
CREATE INDEX idx_admin_role_assignments_user ON admin_role_assignments(admin_user_id);
CREATE INDEX idx_admin_role_assignments_tenant ON admin_role_assignments(tenant_id, id);

CREATE TABLE admin_passkeys (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  admin_user_id TEXT COLLATE "C" NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  credential_id TEXT COLLATE "C" UNIQUE NOT NULL,
  public_key TEXT NOT NULL,
  counter BIGINT DEFAULT 0,
  device_name TEXT,
  transports_json TEXT,
  attestation_type TEXT,
  aaguid TEXT,
  created_at BIGINT NOT NULL,
  last_used_at BIGINT
);

CREATE INDEX idx_admin_passkeys_credential ON admin_passkeys(credential_id);
CREATE INDEX idx_admin_passkeys_user ON admin_passkeys(admin_user_id);

CREATE TABLE admin_sessions (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  admin_user_id TEXT COLLATE "C" NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  ip_address TEXT,
  user_agent TEXT,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  last_activity_at BIGINT,
  mfa_verified BIGINT DEFAULT 0,
  mfa_verified_at BIGINT,
  parent_session_id TEXT COLLATE "C",
  derived_target_tenant_id TEXT COLLATE "C",
  passkey_verified_at BIGINT,
  passkey_credential_id TEXT COLLATE "C",
  second_factor_id TEXT COLLATE "C",
  second_factor_verified_at BIGINT
);

CREATE INDEX idx_admin_sessions_activity ON admin_sessions(last_activity_at);
CREATE INDEX idx_admin_sessions_derived_target
  ON admin_sessions(derived_target_tenant_id, expires_at);
CREATE INDEX idx_admin_sessions_expires ON admin_sessions(expires_at);
CREATE INDEX idx_admin_sessions_parent
  ON admin_sessions(parent_session_id, expires_at);
CREATE INDEX idx_admin_sessions_tenant ON admin_sessions(tenant_id);
CREATE INDEX idx_admin_sessions_user ON admin_sessions(admin_user_id);

CREATE TABLE admin_ip_allowlist (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  ip_range TEXT COLLATE "C" NOT NULL,
  ip_version BIGINT NOT NULL DEFAULT 4,
  description TEXT,
  enabled BIGINT DEFAULT 1,
  created_by TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (tenant_id, ip_range)
);

CREATE INDEX idx_admin_ip_allowlist_enabled ON admin_ip_allowlist(enabled, tenant_id);
CREATE INDEX idx_admin_ip_allowlist_tenant ON admin_ip_allowlist(tenant_id, enabled);
CREATE INDEX idx_admin_ip_allowlist_version ON admin_ip_allowlist(tenant_id, ip_version, enabled);

CREATE TABLE admin_groups (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  group_key TEXT COLLATE "C" NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT,
  revision BIGINT NOT NULL DEFAULT 1,
  created_by TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (tenant_id, group_key)
);

CREATE TABLE admin_group_members (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  admin_group_id TEXT COLLATE "C" NOT NULL,
  member_type TEXT NOT NULL DEFAULT 'admin_user' CHECK (member_type = 'admin_user'),
  admin_user_id TEXT COLLATE "C" NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  added_by TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  UNIQUE (admin_group_id, admin_user_id),
  FOREIGN KEY (admin_group_id) REFERENCES admin_groups(id) ON DELETE CASCADE
);

CREATE TABLE admin_group_role_grants (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  admin_group_id TEXT COLLATE "C" NOT NULL,
  admin_role_id TEXT COLLATE "C" NOT NULL REFERENCES admin_roles(id) ON DELETE CASCADE,
  scope_type TEXT COLLATE "C" NOT NULL DEFAULT 'tenant' CHECK (scope_type = 'tenant'),
  scope_id TEXT COLLATE "C" NOT NULL,
  expires_at BIGINT,
  assigned_by TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (admin_group_id, admin_role_id, scope_type, scope_id),
  CHECK (scope_id = tenant_id),
  -- The platform role is held through a global assignment only, never through a group.
  CHECK (admin_role_id <> 'role_ar_super_admin'),
  FOREIGN KEY (admin_group_id) REFERENCES admin_groups(id) ON DELETE CASCADE
);

CREATE INDEX idx_admin_group_members_user ON admin_group_members(admin_user_id);
CREATE INDEX idx_admin_group_members_tenant ON admin_group_members(tenant_id, admin_group_id);
CREATE INDEX idx_admin_group_role_grants_group ON admin_group_role_grants(admin_group_id);
CREATE INDEX idx_admin_group_role_grants_role ON admin_group_role_grants(admin_role_id);
CREATE INDEX idx_admin_group_role_grants_tenant ON admin_group_role_grants(tenant_id, id);

-- Every assignment an administrator holds: their own (source 'direct', the row of
-- admin_role_assignments) and one per membership and grant of their groups (source 'group').
-- Expiry is not applied here; readers compare expires_at with the clock in milliseconds.
CREATE VIEW admin_effective_role_assignments AS
  SELECT ra.id AS id,
         ra.tenant_id AS tenant_id,
         ra.admin_user_id AS admin_user_id,
         ra.admin_role_id AS admin_role_id,
         ra.scope_type AS scope_type,
         ra.scope_id AS scope_id,
         ra.expires_at AS expires_at,
         ra.assigned_by AS assigned_by,
         ra.created_at AS created_at,
         'direct' AS source,
         NULL AS admin_group_id,
         NULL AS group_member_id,
         NULL AS group_grant_id
    FROM admin_role_assignments ra
  UNION ALL
  SELECT 'group:' || m.id || ':' || g.id AS id,
         g.tenant_id AS tenant_id,
         m.admin_user_id AS admin_user_id,
         g.admin_role_id AS admin_role_id,
         g.scope_type AS scope_type,
         g.scope_id AS scope_id,
         g.expires_at AS expires_at,
         g.assigned_by AS assigned_by,
         g.created_at AS created_at,
         'group' AS source,
         g.admin_group_id AS admin_group_id,
         m.id AS group_member_id,
         g.id AS group_grant_id
    FROM admin_group_members m
    -- Only the group's own tenant's administrators, whatever a row says
    JOIN admin_users au
      ON au.id = m.admin_user_id
     AND au.tenant_id = m.tenant_id
    JOIN admin_groups grp
      ON grp.id = m.admin_group_id
     AND grp.tenant_id = m.tenant_id
    JOIN admin_group_role_grants g
      ON g.admin_group_id = grp.id
     AND g.tenant_id = grp.tenant_id
   WHERE m.member_type = 'admin_user';

CREATE TABLE admin_notices (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('platform', 'tenant', 'client', 'admin_user')),
  tenant_id TEXT COLLATE "C",
  client_id TEXT COLLATE "C",
  admin_user_id TEXT COLLATE "C" REFERENCES admin_users(id) ON DELETE CASCADE,
  severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'caution', 'info')),
  source TEXT NOT NULL CHECK (source IN ('system', 'announcement')),
  category TEXT NOT NULL,
  message_key TEXT,
  params_json TEXT,
  title TEXT NOT NULL,
  body TEXT,
  link TEXT,
  required_permission TEXT,
  source_ref TEXT COLLATE "C",
  deduplication_key TEXT COLLATE "C",
  created_by TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  expires_at BIGINT,
  resolved_at BIGINT,
  resolved_by TEXT COLLATE "C",
  delivery_planned_at BIGINT,
  CHECK (
    (scope_type = 'platform' AND tenant_id IS NULL AND client_id IS NULL AND admin_user_id IS NULL)
    OR (scope_type = 'tenant' AND tenant_id IS NOT NULL AND client_id IS NULL AND admin_user_id IS NULL)
    OR (scope_type = 'client' AND tenant_id IS NOT NULL AND client_id IS NOT NULL AND admin_user_id IS NULL)
    OR (scope_type = 'admin_user' AND tenant_id IS NOT NULL AND client_id IS NULL AND admin_user_id IS NOT NULL)
  )
);

-- One open notice per deduplication key; a resolved one may be raised again.
CREATE UNIQUE INDEX idx_admin_notices_open_dedup
  ON admin_notices(deduplication_key) WHERE deduplication_key IS NOT NULL AND resolved_at IS NULL;
CREATE INDEX idx_admin_notices_tenant_open ON admin_notices(tenant_id, resolved_at, created_at);
CREATE INDEX idx_admin_notices_admin_open ON admin_notices(admin_user_id, resolved_at);
CREATE INDEX idx_admin_notices_scope_open ON admin_notices(scope_type, resolved_at, created_at);
CREATE INDEX idx_admin_notices_source_ref ON admin_notices(source_ref);
CREATE INDEX idx_admin_notices_resolved_handled
  ON admin_notices(resolved_at, id) WHERE resolved_at IS NOT NULL;
CREATE INDEX idx_admin_notices_expired_open
  ON admin_notices(expires_at, id) WHERE resolved_at IS NULL AND expires_at IS NOT NULL;
CREATE INDEX idx_admin_notices_delivery_unplanned
  ON admin_notices(created_at, id) WHERE delivery_planned_at IS NULL;

CREATE TABLE admin_notice_dismissals (
  notice_id TEXT COLLATE "C" NOT NULL REFERENCES admin_notices(id) ON DELETE CASCADE,
  admin_user_id TEXT COLLATE "C" NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  dismissed_at BIGINT NOT NULL,
  PRIMARY KEY (notice_id, admin_user_id)
);

CREATE INDEX idx_admin_notice_dismissals_admin ON admin_notice_dismissals(admin_user_id);

CREATE TABLE admin_onboarding_progress (
  admin_user_id TEXT COLLATE "C" NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  tenant_id TEXT COLLATE "C" NOT NULL,
  item_id TEXT COLLATE "C" NOT NULL,
  completed_at BIGINT NOT NULL,
  PRIMARY KEY (admin_user_id, tenant_id, item_id)
);
