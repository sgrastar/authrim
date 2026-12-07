-- Authrim 0.5.1 release migration bundle.
-- Generated from unpublished migrations; do not edit after release.

-- =============================================================================
-- Consolidated from 003_admin_session_passkey_evidence.sql
-- =============================================================================
-- When, and with which passkey, an Admin session last verified a passkey (user verification
-- required): at sign-in, and again at each in-session re-authentication. Fresh-auth checks read
-- these instead of the session's creation or MFA flag time.
ALTER TABLE admin_sessions ADD COLUMN passkey_verified_at INTEGER;
ALTER TABLE admin_sessions ADD COLUMN passkey_credential_id TEXT;

-- =============================================================================
-- Consolidated from 004_admin_second_factors.sql
-- =============================================================================
-- Second factors an admin registered for step-up (L2), kept apart from the sign-in passkeys in
-- admin_passkeys. A credential is never in both tables. Revoked rows stay for the audit trail and
-- are never reactivated.
CREATE TABLE admin_second_factors (
  id TEXT PRIMARY KEY NOT NULL,
  admin_user_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  -- webauthn_credential | keyring_holder_key
  kind TEXT NOT NULL,
  -- WebAuthn: base64url credential ID
  credential_id TEXT UNIQUE,
  -- Keyring: JWK thumbprint of the holder key
  holder_jkt TEXT UNIQUE,
  -- WebAuthn: COSE public key (base64)
  public_key TEXT,
  counter INTEGER NOT NULL DEFAULT 0,
  transports_json TEXT,
  aaguid TEXT,
  -- WebAuthn authenticator data flags at registration (BE, BS)
  backup_eligible INTEGER,
  backup_state INTEGER,
  label TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);

CREATE INDEX idx_admin_second_factors_user ON admin_second_factors(admin_user_id, revoked_at);

-- One credential, one role: whichever path inserts it, a credential ID already registered in the
-- other table aborts the statement (and the batch it belongs to).
CREATE TRIGGER trg_admin_second_factors_not_passkey
BEFORE INSERT ON admin_second_factors
WHEN NEW.credential_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM admin_passkeys WHERE credential_id = NEW.credential_id)
BEGIN
  SELECT RAISE(ABORT, 'credential is registered as an admin passkey');
END;

CREATE TRIGGER trg_admin_passkeys_not_second_factor
BEFORE INSERT ON admin_passkeys
WHEN EXISTS (SELECT 1 FROM admin_second_factors WHERE credential_id = NEW.credential_id)
BEGIN
  SELECT RAISE(ABORT, 'credential is registered as an admin second factor');
END;

-- The second factor an Admin session last verified, and when. Written only by the second-factor
-- verification path; cleared when that factor is revoked.
ALTER TABLE admin_sessions ADD COLUMN second_factor_id TEXT;
ALTER TABLE admin_sessions ADD COLUMN second_factor_verified_at INTEGER;

-- Start of the one-time window in which an admin may register a first second factor with a fresh
-- passkey alone. NULL means the account's created_at. Accounts that exist now start their window
-- at this migration, so none are already past it.
ALTER TABLE admin_users ADD COLUMN second_factor_grace_started_at INTEGER;
UPDATE admin_users
  SET second_factor_grace_started_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000;

-- =============================================================================
-- Consolidated from 005_admin_second_factor_recoveries.sql
-- =============================================================================
-- Requests to replace an admin's step-up second factors after losing them. The new credential is
-- registered with the request but only becomes a second factor when the request is completed,
-- after the waiting period, during which the admin and the tenant's other admins can cancel it.
CREATE TABLE admin_second_factor_recoveries (
  id TEXT PRIMARY KEY NOT NULL,
  admin_user_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  -- The requester's home tenant: whose admins are notified and may cancel
  tenant_id TEXT NOT NULL,
  -- pending | completed | cancelled | expired
  status TEXT NOT NULL,
  -- The new WebAuthn credential, verified at request time
  credential_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  transports_json TEXT,
  aaguid TEXT,
  label TEXT,
  requested_session_id TEXT NOT NULL,
  -- Set once every notice was handed to delivery; a request without it can never be completed
  notified_at INTEGER,
  requested_at INTEGER NOT NULL,
  -- Earliest completion time (requested_at + waiting period)
  not_before INTEGER NOT NULL,
  -- After this a pending request can no longer be completed
  expires_at INTEGER NOT NULL,
  completed_at INTEGER,
  cancelled_at INTEGER,
  cancelled_by TEXT,
  -- requester | admin | notification_failed
  cancel_reason TEXT
);

-- One pending request per admin.
CREATE UNIQUE INDEX idx_admin_second_factor_recoveries_pending
  ON admin_second_factor_recoveries(admin_user_id) WHERE status = 'pending';
CREATE INDEX idx_admin_second_factor_recoveries_tenant
  ON admin_second_factor_recoveries(tenant_id, status);

-- =============================================================================
-- Consolidated from 006_admin_notices.sql
-- =============================================================================
-- Notices shown in the admin console's header: raised by the system (operational events and the
-- like) or written by an admin as an announcement. Each is addressed to one audience: the
-- platform's admins, a tenant's admins, the admins who can read a client, or one admin.
CREATE TABLE admin_notices (
  id TEXT PRIMARY KEY NOT NULL,
  -- platform | tenant | client | admin_user
  scope_type TEXT NOT NULL CHECK (scope_type IN ('platform', 'tenant', 'client', 'admin_user')),
  -- NULL only for platform; for admin_user the addressee's home tenant
  tenant_id TEXT,
  client_id TEXT,
  admin_user_id TEXT REFERENCES admin_users(id) ON DELETE CASCADE,
  -- critical | high | caution | info
  severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'caution', 'info')),
  -- system | announcement
  source TEXT NOT NULL CHECK (source IN ('system', 'announcement')),
  category TEXT NOT NULL,
  -- System notices: the console's message for them and its parameters
  message_key TEXT,
  params_json TEXT,
  -- The announcement's text, or the English fallback of a system notice
  title TEXT NOT NULL,
  body TEXT,
  -- A console path under /admin/
  link TEXT,
  -- The viewer must also hold this permission
  required_permission TEXT,
  -- What raised it, e.g. the internal_notification_events row
  source_ref TEXT,
  deduplication_key TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  resolved_at INTEGER,
  -- 'system' or the admin who resolved it
  resolved_by TEXT,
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

-- Information an admin has put away for themselves.
CREATE TABLE admin_notice_dismissals (
  notice_id TEXT NOT NULL REFERENCES admin_notices(id) ON DELETE CASCADE,
  admin_user_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  dismissed_at INTEGER NOT NULL,
  PRIMARY KEY (notice_id, admin_user_id)
);
CREATE INDEX idx_admin_notice_dismissals_admin ON admin_notice_dismissals(admin_user_id);

-- =============================================================================
-- Consolidated from 007_admin_notice_indexes.sql
-- =============================================================================
-- Indexes for admin notices. The retention job finds handled notices by when they were handled:
-- resolved ones by resolved_at, open ones by when they expired. Partial indexes keep it from
-- scanning open notices, and give each search a fixed order so a batch deletes the rows it
-- selected.
CREATE INDEX idx_admin_notices_resolved_handled
  ON admin_notices(resolved_at, id) WHERE resolved_at IS NOT NULL;
CREATE INDEX idx_admin_notices_expired_open
  ON admin_notices(expires_at, id) WHERE resolved_at IS NULL AND expires_at IS NOT NULL;

-- A notice of an operational event is raised and closed by the event's identity-mapping state,
-- looked up by event.
CREATE INDEX idx_operational_notification_states_event
  ON operational_notification_states(notification_event_id, state);

-- =============================================================================
-- Consolidated from 008_admin_notice_delivery.sql
-- =============================================================================
-- Email and Slack delivery of admin notices. A notice is planned once (delivery_planned_at): one
-- delivery row per admin to email and per Slack channel, sent by the every-minute job with
-- retries. Admins choose whether and from which severity they get email; channels are registered
-- for the platform or a tenant.
ALTER TABLE admin_notices ADD COLUMN delivery_planned_at INTEGER;
-- Notices from before delivery existed are not sent now.
UPDATE admin_notices SET delivery_planned_at = created_at;
CREATE INDEX idx_admin_notices_delivery_unplanned
  ON admin_notices(created_at, id) WHERE delivery_planned_at IS NULL;

-- One row per admin who changed the defaults (email on, high and above).
CREATE TABLE admin_notice_preferences (
  admin_user_id TEXT PRIMARY KEY NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  email_enabled INTEGER NOT NULL DEFAULT 1 CHECK (email_enabled IN (0, 1)),
  email_min_severity TEXT NOT NULL DEFAULT 'high'
    CHECK (email_min_severity IN ('critical', 'high', 'caution', 'info')),
  updated_at INTEGER NOT NULL
);

CREATE TABLE admin_notice_channels (
  id TEXT PRIMARY KEY NOT NULL,
  -- platform | tenant
  scope_type TEXT NOT NULL CHECK (scope_type IN ('platform', 'tenant')),
  tenant_id TEXT,
  -- slack
  kind TEXT NOT NULL CHECK (kind IN ('slack')),
  name TEXT NOT NULL,
  -- The Incoming Webhook URL is the secret: encrypted, never returned
  webhook_url_encrypted TEXT NOT NULL,
  -- The non-secret part shown back (e.g. hooks.slack.com/services/T0123/…)
  webhook_url_hint TEXT NOT NULL,
  min_severity TEXT NOT NULL DEFAULT 'high'
    CHECK (min_severity IN ('critical', 'high', 'caution', 'info')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    (scope_type = 'platform' AND tenant_id IS NULL)
    OR (scope_type = 'tenant' AND tenant_id IS NOT NULL)
  )
);
CREATE INDEX idx_admin_notice_channels_scope ON admin_notice_channels(scope_type, tenant_id);

CREATE TABLE admin_notice_deliveries (
  id TEXT PRIMARY KEY NOT NULL,
  notice_id TEXT NOT NULL REFERENCES admin_notices(id) ON DELETE CASCADE,
  -- email | slack
  channel TEXT NOT NULL CHECK (channel IN ('email', 'slack')),
  -- The admin (email) or the admin_notice_channels row (slack)
  target_id TEXT NOT NULL,
  -- queued | sent | failed | dead_letter | skipped
  status TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'failed', 'dead_letter', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_until INTEGER,
  lease_token TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (notice_id, channel, target_id)
);
CREATE INDEX idx_admin_notice_deliveries_due
  ON admin_notice_deliveries(next_attempt_at, id) WHERE status IN ('queued', 'failed');
CREATE INDEX idx_admin_notice_deliveries_target ON admin_notice_deliveries(target_id);

-- =============================================================================
-- Consolidated from 009_login_ui_themes.sql
-- =============================================================================
-- Saved Login UI themes: named sets of appearance settings that an admin can keep, edit and apply
-- to the tenant's Login UI. A theme only holds values; the live Login UI is the tenant's
-- login-ui settings document, which "apply" writes.
CREATE TABLE login_ui_themes (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  -- The name, lower-cased: names are unique per tenant regardless of case
  name_key TEXT NOT NULL,
  -- JSON object keyed by login-ui setting key (an allowlist of appearance keys)
  values_json TEXT NOT NULL CHECK (json_valid(values_json)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_login_ui_themes_tenant_name ON login_ui_themes(tenant_id, name_key);
CREATE INDEX idx_login_ui_themes_tenant_updated ON login_ui_themes(tenant_id, updated_at DESC);

-- =============================================================================
-- Consolidated from 010_keyring_second_factor_recoveries.sql
-- =============================================================================
-- A recovery request can name a Keyring holder key as the new second factor, not only a WebAuthn
-- credential. SQLite cannot relax NOT NULL in place, so the table is rebuilt: the WebAuthn columns
-- become nullable, `kind` says which of the two the request carries, and a CHECK keeps each kind's
-- columns complete. Existing requests are WebAuthn ones and keep every value.
CREATE TABLE admin_second_factor_recoveries_v2 (
  id TEXT PRIMARY KEY NOT NULL,
  admin_user_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  -- The requester's home tenant: whose admins are notified and may cancel
  tenant_id TEXT NOT NULL,
  -- pending | completed | cancelled | expired
  status TEXT NOT NULL,
  -- webauthn_credential | keyring_holder_key
  kind TEXT NOT NULL DEFAULT 'webauthn_credential',
  -- WebAuthn: the new credential, verified at request time
  credential_id TEXT,
  public_key TEXT,
  counter INTEGER NOT NULL DEFAULT 0,
  transports_json TEXT,
  aaguid TEXT,
  label TEXT,
  -- Keyring: JWK thumbprint of the holder key, and the admin credential it was presented with
  -- (checked again when the request is completed)
  holder_jkt TEXT,
  admin_credential_id TEXT,
  requested_session_id TEXT NOT NULL,
  -- Set once every notice was handed to delivery; a request without it can never be completed
  notified_at INTEGER,
  requested_at INTEGER NOT NULL,
  -- Earliest completion time (requested_at + waiting period)
  not_before INTEGER NOT NULL,
  -- After this a pending request can no longer be completed
  expires_at INTEGER NOT NULL,
  completed_at INTEGER,
  cancelled_at INTEGER,
  cancelled_by TEXT,
  -- requester | admin | notification_failed
  cancel_reason TEXT,
  CHECK (
    (kind = 'webauthn_credential' AND credential_id IS NOT NULL AND public_key IS NOT NULL
      AND holder_jkt IS NULL AND admin_credential_id IS NULL)
    OR (kind = 'keyring_holder_key' AND holder_jkt IS NOT NULL AND admin_credential_id IS NOT NULL
      AND credential_id IS NULL AND public_key IS NULL)
  )
);

INSERT INTO admin_second_factor_recoveries_v2 (
  id, admin_user_id, tenant_id, status, kind, credential_id, public_key, counter, transports_json,
  aaguid, label, requested_session_id, notified_at, requested_at, not_before, expires_at,
  completed_at, cancelled_at, cancelled_by, cancel_reason
)
SELECT
  id, admin_user_id, tenant_id, status, 'webauthn_credential', credential_id, public_key, counter,
  transports_json, aaguid, label, requested_session_id, notified_at, requested_at, not_before,
  expires_at, completed_at, cancelled_at, cancelled_by, cancel_reason
FROM admin_second_factor_recoveries;

DROP TABLE admin_second_factor_recoveries;
ALTER TABLE admin_second_factor_recoveries_v2 RENAME TO admin_second_factor_recoveries;

-- One pending request per admin.
CREATE UNIQUE INDEX idx_admin_second_factor_recoveries_pending
  ON admin_second_factor_recoveries(admin_user_id) WHERE status = 'pending';
CREATE INDEX idx_admin_second_factor_recoveries_tenant
  ON admin_second_factor_recoveries(tenant_id, status);

-- =============================================================================
-- Consolidated from 011_admin_second_factor_reenroll_window.sql
-- =============================================================================
-- A short window, opened by the last-resort recovery (Cloudflare authority through the setup
-- tool), in which an admin whose second factors were all revoked may register a first factor
-- again with a fresh passkey alone. Epoch milliseconds; NULL means no window. It is cleared when a
-- factor is registered through it, so it serves one registration. Revoked factors stay as rows.
ALTER TABLE admin_users ADD COLUMN second_factor_reenroll_until INTEGER;

-- =============================================================================
-- Consolidated from 012_admin_groups.sql
-- =============================================================================
-- Admin groups: a tenant's administrators gathered under one name, and the roles given to the
-- group, which every member holds as long as both the membership and the grant exist. Membership
-- is manual. A group belongs to one tenant, holds that tenant's administrators only, and gives
-- roles for that tenant only (never a global assignment).
--
-- What an administrator holds is read from the view admin_effective_role_assignments: their own
-- assignments and the ones that come through their groups, side by side. Nothing is copied into
-- admin_role_assignments, so removing a member, a grant or the group takes the roles away at once.
-- Members and grants carry the group's tenant; the view only joins rows whose tenants agree.
CREATE TABLE admin_groups (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  -- Stable name for APIs and imports, unique in the tenant
  group_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT,
  -- Raised whenever the group's grants change. Adding a member checks the version it was
  -- judged against, so a role granted meanwhile is not handed out unchecked.
  revision INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, group_key)
);

CREATE TABLE admin_group_members (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  admin_group_id TEXT NOT NULL,
  -- Only administrators for now; a group inside a group would be a later change
  member_type TEXT NOT NULL DEFAULT 'admin_user' CHECK (member_type = 'admin_user'),
  admin_user_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  added_by TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (admin_group_id, admin_user_id),
  FOREIGN KEY (admin_group_id) REFERENCES admin_groups(id) ON DELETE CASCADE
);

CREATE TABLE admin_group_role_grants (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  admin_group_id TEXT NOT NULL,
  admin_role_id TEXT NOT NULL REFERENCES admin_roles(id) ON DELETE CASCADE,
  -- A group gives roles for its own tenant only
  scope_type TEXT NOT NULL DEFAULT 'tenant' CHECK (scope_type = 'tenant'),
  scope_id TEXT NOT NULL,
  expires_at INTEGER,
  assigned_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (admin_group_id, admin_role_id, scope_type, scope_id),
  CHECK (scope_id = tenant_id),
  -- The platform role is held through a global assignment only, never through a group (also when
  -- a row arrives by restore rather than the API)
  CHECK (admin_role_id <> 'role_ar_super_admin'),
  FOREIGN KEY (admin_group_id) REFERENCES admin_groups(id) ON DELETE CASCADE
);

-- The groups an invitation adds its admin to on enrolment, with the group version the inviter
-- was judged against; a group whose grants changed since, or that was deleted, is not joined.
-- Not a foreign key to the group: the row (with the group's name then) outlives a deleted group,
-- so enrolment can still say which group was left out.
CREATE TABLE admin_invitation_groups (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  invitation_id TEXT NOT NULL REFERENCES admin_invitations(id) ON DELETE CASCADE,
  admin_group_id TEXT NOT NULL,
  group_display_name TEXT NOT NULL,
  group_revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (invitation_id, admin_group_id)
);

CREATE INDEX idx_admin_group_members_user ON admin_group_members(admin_user_id);
CREATE INDEX idx_admin_group_members_tenant ON admin_group_members(tenant_id, admin_group_id);
CREATE INDEX idx_admin_group_role_grants_group ON admin_group_role_grants(admin_group_id);
CREATE INDEX idx_admin_group_role_grants_role ON admin_group_role_grants(admin_role_id);
CREATE INDEX idx_admin_group_role_grants_tenant ON admin_group_role_grants(tenant_id, id);
CREATE INDEX idx_admin_invitation_groups_tenant ON admin_invitation_groups(tenant_id, id);
CREATE INDEX idx_admin_invitation_groups_group ON admin_invitation_groups(admin_group_id);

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

-- =============================================================================
-- Consolidated from 013_authentication_method_profiles.sql
-- =============================================================================
-- Named authentication method configurations. The built-in "default" profile continues to
-- use the tenant's authentication-methods settings document; these rows are independent drafts
-- for service flows to select when profile binding is implemented.
CREATE TABLE authentication_method_profiles (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  name_key TEXT NOT NULL,
  values_json TEXT NOT NULL CHECK (json_valid(values_json)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_auth_method_profiles_tenant_name
  ON authentication_method_profiles(tenant_id, name_key);
CREATE INDEX idx_auth_method_profiles_tenant_updated
  ON authentication_method_profiles(tenant_id, updated_at DESC);

-- =============================================================================
-- Consolidated from 014_session_profiles.sql
-- =============================================================================
-- Named session profiles: how long a person stays signed in, whether a session can be extended,
-- and whether single sign-on is on. The built-in "default" profile is the tenant's session
-- settings (and oauth.sso_enabled); these rows are the tenant's own, chosen by service flows.
CREATE TABLE session_profiles (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  name_key TEXT NOT NULL,
  values_json TEXT NOT NULL CHECK (json_valid(values_json)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_session_profiles_tenant_name
  ON session_profiles(tenant_id, name_key);
CREATE INDEX idx_session_profiles_tenant_updated
  ON session_profiles(tenant_id, updated_at DESC);

-- =============================================================================
-- Consolidated from 015_platform_profiles.sql
-- =============================================================================
-- Migration: 015_platform_profiles.sql
-- Description: Authentication method and session profiles the platform defines for every tenant,
--              and the tenant's own changes to them.
--              - platform_authentication_method_profiles / platform_session_profiles: the
--                platform's profiles (environment data, not any tenant's). `locked`: usable but
--                not changed by tenants (their changes are then set aside). `state`: 'deleting'
--                while one delete operation (`state_token`) checks that no tenant uses it (no new
--                reference is taken meanwhile); 'deleted' once it found none. A deleted profile
--                keeps its row: it is no longer listed nor named anew, but a Flow that came to
--                name it in a race still reads it rather than losing its profile.
--              - authentication_method_profiles / session_profiles gain base_profile_id and
--                base_version: a row with a base is a tenant's change to that platform profile (a
--                full copy made then, base_version the platform version it was copied from). It
--                is only ever reached through the platform profile's id; its own id is never a
--                profile of the tenant. Names and the per-tenant limit count only the tenant's own
--                profiles (no base).
-- Author: @authrim
-- Date: 2026-11-11
-- Issue: Platform profiles (PR3a)

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

CREATE TABLE platform_authentication_method_profiles (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  name_key TEXT NOT NULL,
  values_json TEXT NOT NULL CHECK (json_valid(values_json)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'deleting', 'deleted')),
  state_token TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_platform_auth_method_profiles_name
  ON platform_authentication_method_profiles(name_key) WHERE state <> 'deleted';

CREATE TABLE platform_session_profiles (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  name_key TEXT NOT NULL,
  values_json TEXT NOT NULL CHECK (json_valid(values_json)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'deleting', 'deleted')),
  state_token TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_platform_session_profiles_name
  ON platform_session_profiles(name_key) WHERE state <> 'deleted';

ALTER TABLE authentication_method_profiles ADD COLUMN base_profile_id TEXT;
ALTER TABLE authentication_method_profiles ADD COLUMN base_version INTEGER;
DROP INDEX idx_auth_method_profiles_tenant_name;
CREATE UNIQUE INDEX idx_auth_method_profiles_tenant_name
  ON authentication_method_profiles(tenant_id, name_key) WHERE base_profile_id IS NULL;
CREATE UNIQUE INDEX idx_auth_method_profiles_tenant_base
  ON authentication_method_profiles(tenant_id, base_profile_id) WHERE base_profile_id IS NOT NULL;

ALTER TABLE session_profiles ADD COLUMN base_profile_id TEXT;
ALTER TABLE session_profiles ADD COLUMN base_version INTEGER;
DROP INDEX idx_session_profiles_tenant_name;
CREATE UNIQUE INDEX idx_session_profiles_tenant_name
  ON session_profiles(tenant_id, name_key) WHERE base_profile_id IS NULL;
CREATE UNIQUE INDEX idx_session_profiles_tenant_base
  ON session_profiles(tenant_id, base_profile_id) WHERE base_profile_id IS NOT NULL;

-- =============================================================================
-- Consolidated from 016_admin_invitation_code_delivery.sql
-- =============================================================================
-- How an admin invitation's enrollment code reached the person invited: 'email' (the code is sent
-- to the invited address, the only way before) or 'response' (a trusted machine principal received
-- the code in the API response and hands it on; nothing was e-mailed). An invitation handed over
-- this way does not prove that the invited address is the person's, so accepting it creates the
-- admin with the e-mail unverified. Existing rows were all sent by e-mail.
ALTER TABLE admin_invitations
  ADD COLUMN code_delivery TEXT NOT NULL DEFAULT 'email' CHECK (code_delivery IN ('email', 'response'));

-- =============================================================================
-- Consolidated from 017_mapped_identifier_values.sql
-- =============================================================================
-- Migration: 017_mapped_identifier_values.sql
-- Description: Identifiers people already have at another identity provider, kept so a
--              persistent_identifier step can release them unchanged (`stored`: prefer or
--              require). Imported from the other IdP (Shibboleth stored IDs, a cloud IdP's
--              identifiers) where they cannot be made again from a salt.
--              - store_name: the step's `store` setting; one store holds one kind of identifier.
--              - audience: who it was issued to (the OIDC client ID or sector host, the SAML SP
--                entity ID), as the step resolves it.
--              - source_hash: SHA-256 (hex) of the value it was made from (the migrated user
--                name, the account ID); the value itself is not kept.
--              - identifier: the identifier before protocol framing (no scope, no NameQualifiers).
--              One identifier per person and audience, and no identifier for two people.
--              Holds pseudonymous identifiers: personal data, in the tenant's backups.
-- Author: @authrim
-- Date: 2026-11-14
-- Issue: Persistent identifier step PR-2

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

CREATE TABLE IF NOT EXISTS mapped_identifier_values (
  tenant_id TEXT NOT NULL,
  store_name TEXT NOT NULL,
  audience TEXT NOT NULL,
  source_hash TEXT NOT NULL CHECK (length(source_hash) = 64),
  identifier TEXT NOT NULL CHECK (length(identifier) BETWEEN 1 AND 512),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, store_name, audience, source_hash),
  UNIQUE (tenant_id, store_name, audience, identifier)
);

-- =============================================================================
-- Down Migration (Rollback) - COMMENTED OUT
-- =============================================================================
-- DROP TABLE IF EXISTS mapped_identifier_values;
-- DELETE FROM schema_migrations WHERE version = 17;

-- =============================================================================
-- Migration Complete
-- =============================================================================
-- Version: 017
-- =============================================================================

-- =============================================================================
-- Consolidated from 018_drop_persistent_identifier_profiles.sql
-- =============================================================================
-- Migration: 018_drop_persistent_identifier_profiles.sql
-- Description: The persistent_identifier mapping step replaces persistent identifier profiles.
--              - Dropped: persistent_identifier_profiles and its index. The old
--                oidc_pairwise_sub / saml_edu_person_targeted_id transform operations and their
--                profile settings are no longer read. No data is carried over (no backward
--                compatibility); the key_registries table and its secrets stay.
--              Holds no personal data.
-- Author: @authrim
-- Date: 2026-11-14
-- Issue: Persistent identifier step PR-3 (removal of the old system)

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

DROP INDEX IF EXISTS idx_persistent_identifier_profiles_tenant_state;
DROP TABLE IF EXISTS persistent_identifier_profiles;

-- =============================================================================
-- Down Migration (Rollback) - COMMENTED OUT
-- =============================================================================
-- The dropped table is not recreated (its definition stays in the baseline migration).
-- DELETE FROM schema_migrations WHERE version = 18;

-- =============================================================================
-- Migration Complete
-- =============================================================================
-- Version: 018
-- =============================================================================

-- =============================================================================
-- Consolidated from 019_mapped_identifier_values_account_binding.sql
-- =============================================================================
-- Migration: 019_mapped_identifier_values_account_binding.sql
-- Description: Identifiers kept from another identity provider are bound to the account they were
--              imported for (not to a hash of a value the person controls, such as an email
--              address, which another person could come to hold and so claim the identifier).
--              - Rebuilt: mapped_identifier_values, keyed (tenant, store, audience, account_id),
--                still UNIQUE (tenant, store, audience, identifier): one identifier per account
--                and audience, and no identifier for two accounts.
--              - account_id: the account's runtime ID (the user ID the Admin API shows as `id`),
--                the same for OIDC and SAML. The importer checks that the account exists.
--              - Rows are erased with the account (full deletion and PII-only erasure).
--              The old rows were keyed by source_hash and cannot be bound to an account: they are
--              not carried over (pre-1.0, no backward compatibility); import them again with an
--              account column.
--              Holds pseudonymous identifiers of accounts: personal data, in the tenant's backups.
-- Author: @authrim
-- Date: 2026-11-14
-- Issue: Persistent identifier step PR-3 (stored identifiers bound to accounts)

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

DROP TABLE IF EXISTS mapped_identifier_values;

CREATE TABLE mapped_identifier_values (
  tenant_id TEXT NOT NULL,
  store_name TEXT NOT NULL,
  audience TEXT NOT NULL,
  account_id TEXT NOT NULL CHECK (length(account_id) BETWEEN 1 AND 128),
  identifier TEXT NOT NULL CHECK (length(identifier) BETWEEN 1 AND 512),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, store_name, audience, account_id),
  UNIQUE (tenant_id, store_name, audience, identifier)
);

CREATE INDEX idx_mapped_identifier_values_account
  ON mapped_identifier_values (tenant_id, account_id);

-- =============================================================================
-- Down Migration (Rollback) - COMMENTED OUT
-- =============================================================================
-- DROP INDEX IF EXISTS idx_mapped_identifier_values_account;
-- DROP TABLE IF EXISTS mapped_identifier_values;
-- DELETE FROM schema_migrations WHERE version = 19;

-- =============================================================================
-- Migration Complete
-- =============================================================================
-- Version: 019
-- =============================================================================

-- =============================================================================
-- Consolidated from 020_identifier_source_values.sql
-- =============================================================================
-- Migration: 020_identifier_source_values.sql
-- Description: Dedicated identifier sources for the persistent_identifier step: values an
--              administrator imports for accounts (an employee number, a student ID, an old
--              user name) for a step to make its identifier from, instead of the account's own ID.
--              - Not a profile attribute: no user, sign-up, JIT, SCIM or profile path can write
--                it. Only the Admin API's CSV import does.
--              - source_name: the name the step's `source` parameter uses.
--              - account_id: the account's runtime ID (the user ID the Admin API shows as `id`).
--              - value: plain text; no type, no JSON parsing. One source holds one value per
--                account, and no value for two accounts.
--              Rows are erased with the account (full deletion and PII-only erasure).
--              Holds identifying values of accounts: personal data, in the tenant's backups.
--              - retired_identifier_values: a value (a stored identifier of mapped_identifier_values,
--                or a source value) that was replaced or erased with its account stays reserved: no
--                other account may be given it, or it would make the identifier the first one had.
--                account_hmac (an HMAC of the account's ID under the same key) says whose it was:
--                the same account may take its own old value back, nobody else may.
--                Only an HMAC of the value (under a key the tenant's key manager holds) is kept, so
--                erasing an account leaves no personal data here. key_id says which key made
--                the HMAC (the first 16 hex of an HMAC of a fixed text under it): the rows and the key
--                are restored by different parts of a backup, and an import refuses to run when
--                the key it has is not the one the rows were made with. kind is `stored` or `source`;
--                scope is `<store>\n<audience>` or the source's name.
-- Author: @authrim
-- Date: 2026-11-14
-- Issue: Persistent identifier step PR-3 (identifier sources)

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

CREATE TABLE IF NOT EXISTS identifier_source_values (
  tenant_id TEXT NOT NULL,
  source_name TEXT NOT NULL,
  account_id TEXT NOT NULL CHECK (length(account_id) BETWEEN 1 AND 128),
  value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 512),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, source_name, account_id),
  UNIQUE (tenant_id, source_name, value)
);

CREATE INDEX IF NOT EXISTS idx_identifier_source_values_account
  ON identifier_source_values (tenant_id, account_id);

CREATE TABLE IF NOT EXISTS retired_identifier_values (
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('stored', 'source')),
  scope TEXT NOT NULL CHECK (length(scope) BETWEEN 1 AND 2200),
  value_hmac TEXT NOT NULL CHECK (length(value_hmac) = 64),
  account_hmac TEXT NOT NULL CHECK (length(account_hmac) = 64),
  key_id TEXT NOT NULL CHECK (length(key_id) = 16),
  retired_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, kind, scope, value_hmac, account_hmac)
);

-- =============================================================================
-- Down Migration (Rollback) - COMMENTED OUT
-- =============================================================================
-- DROP TABLE IF EXISTS retired_identifier_values;
-- DROP INDEX IF EXISTS idx_identifier_source_values_account;
-- DROP TABLE IF EXISTS identifier_source_values;
-- DELETE FROM schema_migrations WHERE version = 20;

-- =============================================================================
-- Migration Complete
-- =============================================================================
-- Version: 020
-- =============================================================================

-- =============================================================================
-- Consolidated from 021_mapping_transform_step_target.sql
-- =============================================================================
-- Migration: 021_mapping_transform_step_target.sql
-- Description: A transform step that takes no input edge (the persistent_identifier step) names
--              where its value goes itself.
--              - Added: mapping_transform_steps.target_ref_json, the step's own output target.
--                Null for every other step, whose target is its edge's target.
-- Author: @authrim
-- Date: 2026-11-14
-- Issue: Persistent identifier step PR-3 (steps without an input edge)

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

ALTER TABLE mapping_transform_steps ADD COLUMN target_ref_json TEXT;

-- =============================================================================
-- Down Migration (Rollback) - COMMENTED OUT
-- =============================================================================
-- ALTER TABLE mapping_transform_steps DROP COLUMN target_ref_json;
-- DELETE FROM schema_migrations WHERE version = 21;

-- =============================================================================
-- Migration Complete
-- =============================================================================
-- Version: 021
-- =============================================================================

-- =============================================================================
-- Consolidated from 022_mapped_identifier_exceptions.sql
-- =============================================================================
-- Migration: 022_mapped_identifier_exceptions.sql
-- Description: Exceptions to a persistent_identifier step (Shibboleth's exceptionMap): per account
--              and recipient, another imported salt for the identifier, or no identifier at all.
--              - list_name: the name the step's `exceptions` parameter uses.
--              - account_id: the account's runtime ID (the user ID the Admin API shows as `id`),
--                or `*` for every account without an entry of its own.
--              - audience: the recipient (the OIDC sector, or the SAML SP's entity ID), or `*`.
--              - action: `salt` (salt_name names an imported salt) or `block` (no identifier is
--                made). The salt's value is never kept here, only its name.
--              A list is replaced whole by its import. Rows of an account are erased with the
--              account (full deletion and PII-only erasure); the `*` rows are not about one.
-- Author: @authrim
-- Date: 2026-11-15
-- Issue: Persistent identifier step PR-3 (exception map)

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

CREATE TABLE IF NOT EXISTS mapped_identifier_exceptions (
  tenant_id TEXT NOT NULL,
  list_name TEXT NOT NULL,
  account_id TEXT NOT NULL CHECK (account_id = '*' OR length(account_id) BETWEEN 1 AND 128),
  audience TEXT NOT NULL CHECK (length(audience) BETWEEN 1 AND 1024),
  action TEXT NOT NULL CHECK (action IN ('salt', 'block')),
  salt_name TEXT,
  created_at INTEGER NOT NULL,
  CHECK ((action = 'salt' AND salt_name IS NOT NULL) OR (action = 'block' AND salt_name IS NULL)),
  PRIMARY KEY (tenant_id, list_name, account_id, audience)
);

CREATE INDEX IF NOT EXISTS idx_mapped_identifier_exceptions_account
  ON mapped_identifier_exceptions (tenant_id, account_id);

-- =============================================================================
-- Down Migration (Rollback) - COMMENTED OUT
-- =============================================================================
-- DROP INDEX IF EXISTS idx_mapped_identifier_exceptions_account;
-- DROP TABLE IF EXISTS mapped_identifier_exceptions;
-- DELETE FROM schema_migrations WHERE version = 22;

-- =============================================================================
-- Migration Complete
-- =============================================================================
-- Version: 022
-- =============================================================================

-- =============================================================================
-- Consolidated from 023_mapping_rule_graph.sql
-- =============================================================================
-- Persist explicit rule graphs. Run through the manifest-aware setup runner: it prints the
-- refusal inventory and appends graph recompilation/reactivation in the same D1 transaction.
-- The SQL guard also protects callers bypassing setup. A bad JSON path contains the full list.
CREATE VIEW __mapping_graph_refusals AS
SELECT r.tenant_id, v.field_mapping_set_id AS set_id,
       r.field_mapping_version_id AS version_id, r.id AS rule_id
FROM mapping_rules r JOIN field_mapping_versions v
  ON v.tenant_id = r.tenant_id AND v.id = r.field_mapping_version_id
WHERE (SELECT count(*) FROM mapping_rule_edges e WHERE e.tenant_id = r.tenant_id AND e.rule_id = r.id) > 1
   OR (SELECT count(*) FROM mapping_transform_steps t WHERE t.tenant_id = r.tenant_id AND t.rule_id = r.id) > 1
   OR EXISTS (
     SELECT 1 FROM mapping_transform_steps t
     LEFT JOIN mapping_rule_edges e ON e.tenant_id = t.tenant_id AND e.id = t.edge_id AND e.rule_id = t.rule_id
     WHERE t.tenant_id = r.tenant_id AND t.rule_id = r.id
       AND ((t.edge_id IS NOT NULL AND (e.id IS NULL OR t.operation = 'persistent_identifier'))
         OR (t.edge_id IS NULL AND (t.operation <> 'persistent_identifier' OR t.target_ref_json IS NULL))
         OR (t.target_ref_json IS NOT NULL AND EXISTS (
           SELECT 1 FROM mapping_rule_edges re WHERE re.tenant_id = r.tenant_id AND re.rule_id = r.id
             AND (COALESCE(CASE WHEN json_type(re.target_ref_json, '$.namespace') = 'text' THEN NULLIF(json_extract(re.target_ref_json, '$.namespace'), '') END, 'unknown') IS NOT COALESCE(CASE WHEN json_type(t.target_ref_json, '$.namespace') = 'text' THEN NULLIF(json_extract(t.target_ref_json, '$.namespace'), '') END, 'unknown')
               OR COALESCE(CASE WHEN json_type(re.target_ref_json, '$.path') = 'text' THEN NULLIF(json_extract(re.target_ref_json, '$.path'), '') END, CASE WHEN json_type(re.target_ref_json, '$.fieldKey') = 'text' THEN NULLIF(json_extract(re.target_ref_json, '$.fieldKey'), '') END, CASE WHEN json_type(re.target_ref_json, '$.nodeId') = 'text' THEN NULLIF(json_extract(re.target_ref_json, '$.nodeId'), '') END, 'unknown') IS NOT COALESCE(CASE WHEN json_type(t.target_ref_json, '$.path') = 'text' THEN NULLIF(json_extract(t.target_ref_json, '$.path'), '') END, CASE WHEN json_type(t.target_ref_json, '$.fieldKey') = 'text' THEN NULLIF(json_extract(t.target_ref_json, '$.fieldKey'), '') END, CASE WHEN json_type(t.target_ref_json, '$.nodeId') = 'text' THEN NULLIF(json_extract(t.target_ref_json, '$.nodeId'), '') END, 'unknown'))))))
   OR EXISTS (
     SELECT 1 FROM mapping_conflict_rules c
     WHERE c.tenant_id = r.tenant_id AND c.field_mapping_version_id = r.field_mapping_version_id
       AND EXISTS (
         SELECT 1 FROM mapping_rule_edges e WHERE e.tenant_id = r.tenant_id AND e.rule_id = r.id
          AND COALESCE(CASE WHEN json_type(e.target_ref_json, '$.namespace') = 'text' THEN NULLIF(json_extract(e.target_ref_json, '$.namespace'), '') END, 'unknown') IS COALESCE(CASE WHEN json_type(c.target_ref_json, '$.namespace') = 'text' THEN NULLIF(json_extract(c.target_ref_json, '$.namespace'), '') END, 'unknown')
          AND COALESCE(CASE WHEN json_type(e.target_ref_json, '$.path') = 'text' THEN NULLIF(json_extract(e.target_ref_json, '$.path'), '') END, CASE WHEN json_type(e.target_ref_json, '$.fieldKey') = 'text' THEN NULLIF(json_extract(e.target_ref_json, '$.fieldKey'), '') END, CASE WHEN json_type(e.target_ref_json, '$.nodeId') = 'text' THEN NULLIF(json_extract(e.target_ref_json, '$.nodeId'), '') END, 'unknown') IS COALESCE(CASE WHEN json_type(c.target_ref_json, '$.path') = 'text' THEN NULLIF(json_extract(c.target_ref_json, '$.path'), '') END, CASE WHEN json_type(c.target_ref_json, '$.fieldKey') = 'text' THEN NULLIF(json_extract(c.target_ref_json, '$.fieldKey'), '') END, CASE WHEN json_type(c.target_ref_json, '$.nodeId') = 'text' THEN NULLIF(json_extract(c.target_ref_json, '$.nodeId'), '') END, 'unknown')
         UNION ALL
         SELECT 1 FROM mapping_transform_steps t WHERE t.tenant_id = r.tenant_id AND t.rule_id = r.id
          AND COALESCE(CASE WHEN json_type(t.target_ref_json, '$.namespace') = 'text' THEN NULLIF(json_extract(t.target_ref_json, '$.namespace'), '') END, 'unknown') IS COALESCE(CASE WHEN json_type(c.target_ref_json, '$.namespace') = 'text' THEN NULLIF(json_extract(c.target_ref_json, '$.namespace'), '') END, 'unknown')
          AND COALESCE(CASE WHEN json_type(t.target_ref_json, '$.path') = 'text' THEN NULLIF(json_extract(t.target_ref_json, '$.path'), '') END, CASE WHEN json_type(t.target_ref_json, '$.fieldKey') = 'text' THEN NULLIF(json_extract(t.target_ref_json, '$.fieldKey'), '') END, CASE WHEN json_type(t.target_ref_json, '$.nodeId') = 'text' THEN NULLIF(json_extract(t.target_ref_json, '$.nodeId'), '') END, 'unknown') IS COALESCE(CASE WHEN json_type(c.target_ref_json, '$.path') = 'text' THEN NULLIF(json_extract(c.target_ref_json, '$.path'), '') END, CASE WHEN json_type(c.target_ref_json, '$.fieldKey') = 'text' THEN NULLIF(json_extract(c.target_ref_json, '$.fieldKey'), '') END, CASE WHEN json_type(c.target_ref_json, '$.nodeId') = 'text' THEN NULLIF(json_extract(c.target_ref_json, '$.nodeId'), '') END, 'unknown'))
       AND EXISTS (
         SELECT 1 FROM mapping_rules other WHERE other.tenant_id = r.tenant_id
           AND other.field_mapping_version_id = r.field_mapping_version_id AND other.id <> r.id
           AND (EXISTS (SELECT 1 FROM mapping_rule_edges e WHERE e.tenant_id = other.tenant_id AND e.rule_id = other.id
             AND COALESCE(CASE WHEN json_type(e.target_ref_json, '$.namespace') = 'text' THEN NULLIF(json_extract(e.target_ref_json, '$.namespace'), '') END, 'unknown') IS COALESCE(CASE WHEN json_type(c.target_ref_json, '$.namespace') = 'text' THEN NULLIF(json_extract(c.target_ref_json, '$.namespace'), '') END, 'unknown')
             AND COALESCE(CASE WHEN json_type(e.target_ref_json, '$.path') = 'text' THEN NULLIF(json_extract(e.target_ref_json, '$.path'), '') END, CASE WHEN json_type(e.target_ref_json, '$.fieldKey') = 'text' THEN NULLIF(json_extract(e.target_ref_json, '$.fieldKey'), '') END, CASE WHEN json_type(e.target_ref_json, '$.nodeId') = 'text' THEN NULLIF(json_extract(e.target_ref_json, '$.nodeId'), '') END, 'unknown') IS COALESCE(CASE WHEN json_type(c.target_ref_json, '$.path') = 'text' THEN NULLIF(json_extract(c.target_ref_json, '$.path'), '') END, CASE WHEN json_type(c.target_ref_json, '$.fieldKey') = 'text' THEN NULLIF(json_extract(c.target_ref_json, '$.fieldKey'), '') END, CASE WHEN json_type(c.target_ref_json, '$.nodeId') = 'text' THEN NULLIF(json_extract(c.target_ref_json, '$.nodeId'), '') END, 'unknown'))
           OR EXISTS (SELECT 1 FROM mapping_transform_steps t WHERE t.tenant_id = other.tenant_id AND t.rule_id = other.id
             AND COALESCE(CASE WHEN json_type(t.target_ref_json, '$.namespace') = 'text' THEN NULLIF(json_extract(t.target_ref_json, '$.namespace'), '') END, 'unknown') IS COALESCE(CASE WHEN json_type(c.target_ref_json, '$.namespace') = 'text' THEN NULLIF(json_extract(c.target_ref_json, '$.namespace'), '') END, 'unknown')
             AND COALESCE(CASE WHEN json_type(t.target_ref_json, '$.path') = 'text' THEN NULLIF(json_extract(t.target_ref_json, '$.path'), '') END, CASE WHEN json_type(t.target_ref_json, '$.fieldKey') = 'text' THEN NULLIF(json_extract(t.target_ref_json, '$.fieldKey'), '') END, CASE WHEN json_type(t.target_ref_json, '$.nodeId') = 'text' THEN NULLIF(json_extract(t.target_ref_json, '$.nodeId'), '') END, 'unknown') IS COALESCE(CASE WHEN json_type(c.target_ref_json, '$.path') = 'text' THEN NULLIF(json_extract(c.target_ref_json, '$.path'), '') END, CASE WHEN json_type(c.target_ref_json, '$.fieldKey') = 'text' THEN NULLIF(json_extract(c.target_ref_json, '$.fieldKey'), '') END, CASE WHEN json_type(c.target_ref_json, '$.nodeId') = 'text' THEN NULLIF(json_extract(c.target_ref_json, '$.nodeId'), '') END, 'unknown')))));

SELECT CASE WHEN count(*) > 0 THEN json_extract('{}',
  'Mapping graph migration refused (tenant, set, version, rule): ' ||
  json_group_array(json_array(tenant_id, set_id, version_id, rule_id))) ELSE 1 END
FROM __mapping_graph_refusals;
DROP VIEW __mapping_graph_refusals;

ALTER TABLE mapping_rules ADD COLUMN output_edge_id TEXT;
ALTER TABLE mapping_rules ADD COLUMN output_step_id TEXT;
ALTER TABLE mapping_rules ADD COLUMN target_ref_json TEXT;
-- Destination-owned provenance survives even when a bundle omits every compiled snapshot.
ALTER TABLE field_mapping_versions ADD COLUMN restore_id TEXT
  CHECK (restore_id IS NULL OR length(restore_id) > 0);

UPDATE mapping_rules SET
  output_step_id = (SELECT t.id FROM mapping_transform_steps t WHERE t.tenant_id = mapping_rules.tenant_id AND t.rule_id = mapping_rules.id),
  output_edge_id = CASE WHEN NOT EXISTS (SELECT 1 FROM mapping_transform_steps t WHERE t.tenant_id = mapping_rules.tenant_id AND t.rule_id = mapping_rules.id)
    THEN (SELECT e.id FROM mapping_rule_edges e WHERE e.tenant_id = mapping_rules.tenant_id AND e.rule_id = mapping_rules.id) END,
  target_ref_json = COALESCE(
    (SELECT t.target_ref_json FROM mapping_transform_steps t WHERE t.tenant_id = mapping_rules.tenant_id AND t.rule_id = mapping_rules.id),
    (SELECT e.target_ref_json FROM mapping_rule_edges e WHERE e.tenant_id = mapping_rules.tenant_id AND e.rule_id = mapping_rules.id));

-- Rebuild before creating the input FK, so dropping the legacy table cannot cascade inputs.
CREATE TABLE __mapping_step_inputs_legacy AS
  SELECT tenant_id, id AS step_id, edge_id FROM mapping_transform_steps WHERE edge_id IS NOT NULL;
CREATE TABLE __mapping_transform_steps_graph (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  rule_id TEXT NOT NULL,
  step_order INTEGER NOT NULL,
  operation TEXT NOT NULL,
  parameters_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, rule_id, step_order),
  FOREIGN KEY (rule_id) REFERENCES mapping_rules(id) ON DELETE CASCADE
);
INSERT INTO __mapping_transform_steps_graph
  SELECT id, tenant_id, rule_id, step_order, operation, parameters_json, created_at, updated_at FROM mapping_transform_steps;
DROP TABLE mapping_transform_steps;
ALTER TABLE __mapping_transform_steps_graph RENAME TO mapping_transform_steps;
CREATE INDEX idx_mapping_transform_steps_rule ON mapping_transform_steps(tenant_id, rule_id);

CREATE TABLE mapping_transform_step_inputs (
  tenant_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  edge_id TEXT,
  input_step_id TEXT,
  name TEXT CHECK (name IS NULL OR length(trim(name)) > 0),
  CHECK ((edge_id IS NOT NULL) <> (input_step_id IS NOT NULL)),
  PRIMARY KEY (tenant_id, step_id, position),
  FOREIGN KEY (tenant_id, step_id) REFERENCES mapping_transform_steps(tenant_id, id) ON DELETE CASCADE
);
INSERT INTO mapping_transform_step_inputs (tenant_id, step_id, position, edge_id)
  SELECT tenant_id, step_id, 0, edge_id FROM __mapping_step_inputs_legacy;
DROP TABLE __mapping_step_inputs_legacy;

-- Imported inputs cannot reference a different rule, including when SQLite FKs are disabled.
CREATE TRIGGER mapping_step_inputs_owner_insert BEFORE INSERT ON mapping_transform_step_inputs
WHEN NOT EXISTS (
  SELECT 1 FROM mapping_transform_steps owner
  WHERE owner.tenant_id = NEW.tenant_id AND owner.id = NEW.step_id
    AND ((NEW.edge_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM mapping_rule_edges e WHERE e.tenant_id = owner.tenant_id
        AND e.rule_id = owner.rule_id AND e.id = NEW.edge_id))
      OR (NEW.input_step_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM mapping_transform_steps input WHERE input.tenant_id = owner.tenant_id
          AND input.rule_id = owner.rule_id AND input.id = NEW.input_step_id))))
BEGIN SELECT RAISE(ABORT, 'invalid_reference: step inputs must belong to the same tenant and rule'); END;
CREATE TRIGGER mapping_step_inputs_owner_update BEFORE UPDATE ON mapping_transform_step_inputs
WHEN NOT EXISTS (
  SELECT 1 FROM mapping_transform_steps owner
  WHERE owner.tenant_id = NEW.tenant_id AND owner.id = NEW.step_id
    AND ((NEW.edge_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM mapping_rule_edges e WHERE e.tenant_id = owner.tenant_id
        AND e.rule_id = owner.rule_id AND e.id = NEW.edge_id))
      OR (NEW.input_step_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM mapping_transform_steps input WHERE input.tenant_id = owner.tenant_id
          AND input.rule_id = owner.rule_id AND input.id = NEW.input_step_id))))
BEGIN SELECT RAISE(ABORT, 'invalid_reference: step inputs must belong to the same tenant and rule'); END;

-- A policy-only rule has no value graph. Value graphs always carry exactly one output and target.
CREATE TRIGGER mapping_rules_graph_insert BEFORE INSERT ON mapping_rules
WHEN (NEW.output_edge_id IS NOT NULL AND NEW.output_step_id IS NOT NULL)
  OR ((NEW.output_edge_id IS NOT NULL OR NEW.output_step_id IS NOT NULL) <> (NEW.target_ref_json IS NOT NULL))
BEGIN SELECT RAISE(ABORT, 'invalid_reference: rule requires exactly one output and a target'); END;
CREATE TRIGGER mapping_rules_graph_update BEFORE UPDATE ON mapping_rules
WHEN (NEW.output_edge_id IS NOT NULL AND NEW.output_step_id IS NOT NULL)
  OR ((NEW.output_edge_id IS NOT NULL OR NEW.output_step_id IS NOT NULL) <> (NEW.target_ref_json IS NOT NULL))
BEGIN SELECT RAISE(ABORT, 'invalid_reference: rule requires exactly one output and a target'); END;

-- =============================================================================
-- Consolidated from 024_admin_onboarding_progress.sql
-- =============================================================================
-- Which first-steps checklist items an admin has finished in the admin console, per tenant. One
-- row per finished item; an item that was never finished (or was reopened) has no row. Only the
-- progress is kept here: what the items are and what they point at is the console's.
CREATE TABLE admin_onboarding_progress (
  admin_user_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  completed_at INTEGER NOT NULL,
  PRIMARY KEY (admin_user_id, tenant_id, item_id)
);

-- =============================================================================
-- Consolidated from 025_tenant_admin_saml_dr_bundle.sql
-- =============================================================================
-- The tenant administrator may now export and import the DR bundle of the tenant's own SAML
-- signing keys (Authentication → SAML in the admin console). The bundle holds only that tenant's
-- keys and imports only into the tenant it was made for, so it is a tenant operation, not a
-- platform one. The permission list is the whole list of ar-lib-core's ADMIN_ROLE_DEFINITIONS for
-- ar_tenant_admin, as the baseline seeds it, with the two permissions added after retire_backup.
-- Only the canonical built-in row changes; custom roles that inherit from it see the new
-- permissions through inheritance.
UPDATE admin_roles
   SET permissions_json = '["admin:users:*", "admin:sessions:*", "admin:account_support_context:*", "admin:account_legal_holds:*", "admin:account_assurance:*", "admin:clients:*", "admin:scopes:*", "admin:roles:*", "admin:settings:read", "admin:settings:write", "admin:policy:simulate", "admin:policy:rebac:write", "admin:flows:validate", "admin:flows:compile", "admin:flows:publish", "admin:security:*", "admin:ip_allowlist:*", "admin:external_providers:*", "admin:external_token_refresh:*", "admin:directory_auth:*", "admin:saml_attribute_presets:*", "admin:saml_providers:list", "admin:saml_providers:read", "admin:saml_providers:create", "admin:saml_providers:update", "admin:saml_providers:delete", "admin:saml_providers:metadata:import", "admin:saml_providers:metadata:refresh", "admin:saml_providers:signing:publish_next", "admin:saml_providers:signing:promote", "admin:saml_providers:signing:retire_backup", "admin:saml_providers:signing:dr_bundle:export", "admin:saml_providers:signing:dr_bundle:import", "admin:webhooks:*", "admin:vc:*", "admin:auth_config_plans:*", "admin:bulk_plans:*", "admin:machine_access:*", "admin:agent_grants:*", "admin:agent_settings:*", "admin:agent_elevation:reconcile", "admin:agent_task_sets:*", "admin:agent_scope_policies:*", "admin:agent_templates:publish", "admin:agent_baselines:*", "admin:jobs:read", "admin:jobs:write", "admin:jobs:artifact:read", "admin:audit:*", "admin:admin_audit:*", "admin:operational_logs:*", "admin:logging:overview:read", "admin:logging:delivery_events:read", "admin:logging:exports:create", "admin:logging:tenant_overrides:read", "admin:logging:tenant_overrides:update", "admin:admin_logging:overview:read", "admin:admin_logging:coverage:read", "admin:admin_logging:repair:read", "admin:email_deliveries:read", "admin:email_deliveries:recipient:masked:read", "admin:email_deliveries:recipient:full:read", "admin:support_ops:registry:read", "admin:support_ops:aggregate:read", "admin:support_ops:cohorts:preview", "admin:support_ops:cohorts:create", "admin:support_ops:actions:request", "admin:support_ops:actions:read", "admin:support_ops:actions:approve", "admin:support_ops:actions:execute", "admin:approvals:read", "admin:approvals:detail:read", "admin:approvals:write", "admin:approvals:approve", "admin:approvals:grant:issue", "admin:admin_users:read", "admin:admin_users:write", "admin:admin_users:delete", "admin:admin_roles:read", "admin:admin_roles:write", "admin:admin_roles:delete"]',
       updated_at = __AUTHRIM_NOW_EPOCH_MILLISECONDS__
 WHERE id = 'role_ar_tenant_admin'
   AND tenant_id = 'default'
   AND is_system = 1
   AND permissions_json NOT LIKE '%admin:saml_providers:signing:dr_bundle:export%';

-- =============================================================================
-- Consolidated from 026_platform_launchers.sql
-- =============================================================================
-- Migration: 026_platform_launchers.sql
-- Description: Application launchers the platform defines and shares with tenants.
--              - platform_launchers: the platform's launchers (environment data, not any
--                tenant's). `config_json` is the launcher itself (a plain link shown to everyone:
--                it names no tenant's application, user or group). `share_mode`: 'none' (not
--                shared yet), 'all' (every tenant) or 'selected' (the tenants in
--                platform_launcher_tenants). `tenant_change_allowed` off: tenants may neither
--                change nor hide it (a copy a tenant made earlier is kept, set aside). `version`
--                counts every change of the launcher itself (a move in the platform's
--                order, `sort_order`, is not one: tenants' copies are not of their place);
--                `write_token` is the last change's, so the rows a change
--                writes beside it are written only by the change that won.
--              - platform_launcher_tenants: the tenants a 'selected' launcher is shared with.
--              A tenant's own state of a shared launcher (its copy, whether it hides it, its place
--              in the order) is the tenant's: core shared_launcher_states (core migration 014).
-- Author: @authrim
-- Date: 2026-11-21
-- Issue: Platform launchers

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

CREATE TABLE platform_launchers (
  id TEXT PRIMARY KEY NOT NULL,
  config_json TEXT NOT NULL CHECK (json_valid(config_json)),
  share_mode TEXT NOT NULL DEFAULT 'none' CHECK (share_mode IN ('none', 'all', 'selected')),
  tenant_change_allowed INTEGER NOT NULL DEFAULT 1 CHECK (tenant_change_allowed IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 1000000),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  write_token TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE platform_launcher_tenants (
  launcher_id TEXT NOT NULL REFERENCES platform_launchers(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  PRIMARY KEY (launcher_id, tenant_id)
);
CREATE INDEX idx_platform_launcher_tenants_tenant
  ON platform_launcher_tenants(tenant_id, launcher_id);

-- =============================================================================
-- Consolidated from 027_admin_totp_second_factor.sql
-- =============================================================================
-- Migration: 027_admin_totp_second_factor.sql
-- Description: TOTP as an admin second factor (kind 'totp' in admin_second_factors).
--              - secret_encrypted: the shared secret, encrypted at rest (never returned by any
--                API); secret_key_version is the key it was encrypted with.
--              - last_used_time_step: the newest 30-second step a code was accepted for. A code
--                for a step at or before it is refused, so one code verifies once.
--              The code profile is fixed (SHA-1, 6 digits, 30 seconds), as authenticator apps
--              expect, so a row carries no profile columns. credential_id and holder_jkt stay
--              NULL for these rows.
-- Author: @authrim
-- Date: 2026-11-21
-- Issue: Admin step-up second-factor policy and TOTP

ALTER TABLE admin_second_factors ADD COLUMN secret_encrypted TEXT;
ALTER TABLE admin_second_factors ADD COLUMN secret_key_version INTEGER;
ALTER TABLE admin_second_factors ADD COLUMN last_used_time_step INTEGER;

-- =============================================================================
-- Consolidated from 028_system_logs_permission.sql
-- =============================================================================
-- Migration: 028_system_logs_permission.sql
-- Description: The system log (Monitoring → System logs, GET /api/admin/system-logs) has its own
--              read permission, admin:system_logs:read. The standard roles that may read the
--              operational logs may read it too: the tenant administrator (as the wildcard
--              admin:system_logs:*), support and the viewer. Each permission list is the whole
--              list of ar-lib-core's ADMIN_ROLE_DEFINITIONS for that role, as the baseline seeds
--              it, with the system log permission added after admin:operational_logs. Only the
--              canonical built-in rows change; custom roles that inherit from them see the new
--              permission through inheritance, copies made from a template do not.
-- Author: @authrim
-- Date: 2026-11-26
-- Issue: System log for events of the platform itself (cron, outbox, delivery)

UPDATE admin_roles
   SET permissions_json = '["admin:users:*", "admin:sessions:*", "admin:account_support_context:*", "admin:account_legal_holds:*", "admin:account_assurance:*", "admin:clients:*", "admin:scopes:*", "admin:roles:*", "admin:settings:read", "admin:settings:write", "admin:policy:simulate", "admin:policy:rebac:write", "admin:flows:validate", "admin:flows:compile", "admin:flows:publish", "admin:security:*", "admin:ip_allowlist:*", "admin:external_providers:*", "admin:external_token_refresh:*", "admin:directory_auth:*", "admin:saml_attribute_presets:*", "admin:saml_providers:list", "admin:saml_providers:read", "admin:saml_providers:create", "admin:saml_providers:update", "admin:saml_providers:delete", "admin:saml_providers:metadata:import", "admin:saml_providers:metadata:refresh", "admin:saml_providers:signing:publish_next", "admin:saml_providers:signing:promote", "admin:saml_providers:signing:retire_backup", "admin:saml_providers:signing:dr_bundle:export", "admin:saml_providers:signing:dr_bundle:import", "admin:webhooks:*", "admin:vc:*", "admin:auth_config_plans:*", "admin:bulk_plans:*", "admin:machine_access:*", "admin:agent_grants:*", "admin:agent_settings:*", "admin:agent_elevation:reconcile", "admin:agent_task_sets:*", "admin:agent_scope_policies:*", "admin:agent_templates:publish", "admin:agent_baselines:*", "admin:jobs:read", "admin:jobs:write", "admin:jobs:artifact:read", "admin:audit:*", "admin:admin_audit:*", "admin:operational_logs:*", "admin:system_logs:*", "admin:logging:overview:read", "admin:logging:delivery_events:read", "admin:logging:exports:create", "admin:logging:tenant_overrides:read", "admin:logging:tenant_overrides:update", "admin:admin_logging:overview:read", "admin:admin_logging:coverage:read", "admin:admin_logging:repair:read", "admin:email_deliveries:read", "admin:email_deliveries:recipient:masked:read", "admin:email_deliveries:recipient:full:read", "admin:support_ops:registry:read", "admin:support_ops:aggregate:read", "admin:support_ops:cohorts:preview", "admin:support_ops:cohorts:create", "admin:support_ops:actions:request", "admin:support_ops:actions:read", "admin:support_ops:actions:approve", "admin:support_ops:actions:execute", "admin:approvals:read", "admin:approvals:detail:read", "admin:approvals:write", "admin:approvals:approve", "admin:approvals:grant:issue", "admin:admin_users:read", "admin:admin_users:write", "admin:admin_users:delete", "admin:admin_roles:read", "admin:admin_roles:write", "admin:admin_roles:delete"]',
       updated_at = __AUTHRIM_NOW_EPOCH_MILLISECONDS__
 WHERE id = 'role_ar_tenant_admin'
   AND tenant_id = 'default'
   AND is_system = 1
   AND permissions_json NOT LIKE '%admin:system_logs:%';

UPDATE admin_roles
   SET permissions_json = '["admin:users:read", "admin:users:status:read", "admin:sessions:read", "admin:account_support_context:read", "admin:account_legal_holds:read", "admin:account_assurance:read", "admin:users:unlock", "admin:sessions:revoke", "admin:account_support_context:write", "admin:clients:read", "admin:audit:read", "admin:operational_logs:read", "admin:system_logs:read", "admin:support_ops:registry:read", "admin:support_ops:aggregate:read", "admin:support_ops:cohorts:preview", "admin:support_ops:cohorts:create", "admin:support_ops:actions:request", "admin:support_ops:actions:read", "admin:approvals:read"]',
       updated_at = __AUTHRIM_NOW_EPOCH_MILLISECONDS__
 WHERE id = 'role_ar_support'
   AND tenant_id = 'default'
   AND is_system = 1
   AND permissions_json NOT LIKE '%admin:system_logs:%';

UPDATE admin_roles
   SET permissions_json = '["admin:users:read", "admin:users:status:read", "admin:sessions:read", "admin:account_support_context:read", "admin:account_legal_holds:read", "admin:account_assurance:read", "admin:clients:read", "admin:scopes:read", "admin:roles:read", "admin:settings:read", "admin:security:read", "admin:ip_allowlist:read", "admin:external_providers:read", "admin:external_token_refresh:read", "admin:directory_auth:read", "admin:saml_attribute_presets:read", "admin:saml_providers:list", "admin:saml_providers:read", "admin:webhooks:read", "admin:vc:credential_profiles:read", "admin:auth_config_plans:read", "admin:bulk_plans:read", "admin:agent_grants:read", "admin:agent_settings:read", "admin:agent_task_sets:read", "admin:agent_scope_policies:read", "admin:agent_baselines:read", "admin:jobs:read", "admin:audit:read", "admin:admin_audit:read", "admin:operational_logs:read", "admin:system_logs:read", "admin:logging:overview:read", "admin:logging:delivery_events:read", "admin:admin_logging:overview:read", "admin:email_deliveries:read", "admin:email_deliveries:recipient:masked:read", "admin:support_ops:registry:read", "admin:support_ops:aggregate:read", "admin:support_ops:actions:read", "admin:approvals:read"]',
       updated_at = __AUTHRIM_NOW_EPOCH_MILLISECONDS__
 WHERE id = 'role_ar_viewer'
   AND tenant_id = 'default'
   AND is_system = 1
   AND permissions_json NOT LIKE '%admin:system_logs:%';

-- =============================================================================
-- Consolidated from 029_drop_logging_key_registry.sql
-- =============================================================================
-- Migration: 029_drop_logging_key_registry.sql
-- Description: Removes the log-encryption key registry and its rewrap jobs. Nothing ever created
--              a row in logging_key_registry or logging_key_versions (the only writers were the
--              baseline migrations and tests), so no rewrap job could be queued and the three
--              tables are empty. The admin-logging key registry and rewrap job routes, the rewrap
--              queue payload and the rewrap scheduler are removed in the same release. Tables are
--              dropped child first: logging_rewrap_jobs and logging_key_versions reference
--              logging_key_registry. logging_key_material_bodies (the credential and key-material
--              backends) is a different table and stays.
-- Author: @authrim
-- Date: 2026-11-26
-- Issue: Admin logging rebuild, PR1 (removal)

DROP TABLE IF EXISTS logging_rewrap_jobs;
DROP TABLE IF EXISTS logging_key_versions;
DROP TABLE IF EXISTS logging_key_registry;

-- =============================================================================
-- Consolidated from 030_groups_permissions.sql
-- =============================================================================
-- Migration: 030_groups_permissions.sql
-- Description: End-user groups (Users -> Groups, /api/admin/groups) have their own permissions,
--              admin:groups:read and admin:groups:write. Until now whoever held the role
--              permissions was let through by a compatibility rule; the standard roles now list
--              the group permissions themselves and the rule is gone. The standard roles that hold
--              admin:roles:* or admin:roles:read get the matching group permission: the tenant
--              administrator admin:groups:* and the viewer admin:groups:read (the super admin
--              holds everything, support holds no role permission). Each permission list is the
--              whole list of ar-lib-core's ADMIN_ROLE_DEFINITIONS for that role, as the baseline
--              seeds it, with the group permission added after the role one. Only the canonical
--              built-in rows change; custom roles that inherit from them see the new permission
--              through inheritance, copies made from a template do not (a custom role holding
--              admin:roles:* needs admin:groups:* added by hand).
-- Author: @authrim
-- Date: 2026-11-28
-- Issue: End-user authorization groups, Admin console screens

UPDATE admin_roles
   SET permissions_json = '["admin:users:*", "admin:sessions:*", "admin:account_support_context:*", "admin:account_legal_holds:*", "admin:account_assurance:*", "admin:clients:*", "admin:scopes:*", "admin:roles:*", "admin:groups:*", "admin:settings:read", "admin:settings:write", "admin:policy:simulate", "admin:policy:rebac:write", "admin:flows:validate", "admin:flows:compile", "admin:flows:publish", "admin:security:*", "admin:ip_allowlist:*", "admin:external_providers:*", "admin:external_token_refresh:*", "admin:directory_auth:*", "admin:saml_attribute_presets:*", "admin:saml_providers:list", "admin:saml_providers:read", "admin:saml_providers:create", "admin:saml_providers:update", "admin:saml_providers:delete", "admin:saml_providers:metadata:import", "admin:saml_providers:metadata:refresh", "admin:saml_providers:signing:publish_next", "admin:saml_providers:signing:promote", "admin:saml_providers:signing:retire_backup", "admin:saml_providers:signing:dr_bundle:export", "admin:saml_providers:signing:dr_bundle:import", "admin:webhooks:*", "admin:vc:*", "admin:auth_config_plans:*", "admin:bulk_plans:*", "admin:machine_access:*", "admin:agent_grants:*", "admin:agent_settings:*", "admin:agent_elevation:reconcile", "admin:agent_task_sets:*", "admin:agent_scope_policies:*", "admin:agent_templates:publish", "admin:agent_baselines:*", "admin:jobs:read", "admin:jobs:write", "admin:jobs:artifact:read", "admin:audit:*", "admin:admin_audit:*", "admin:operational_logs:*", "admin:system_logs:*", "admin:logging:overview:read", "admin:logging:delivery_events:read", "admin:logging:exports:create", "admin:logging:tenant_overrides:read", "admin:logging:tenant_overrides:update", "admin:admin_logging:overview:read", "admin:admin_logging:coverage:read", "admin:admin_logging:repair:read", "admin:email_deliveries:read", "admin:email_deliveries:recipient:masked:read", "admin:email_deliveries:recipient:full:read", "admin:support_ops:registry:read", "admin:support_ops:aggregate:read", "admin:support_ops:cohorts:preview", "admin:support_ops:cohorts:create", "admin:support_ops:actions:request", "admin:support_ops:actions:read", "admin:support_ops:actions:approve", "admin:support_ops:actions:execute", "admin:approvals:read", "admin:approvals:detail:read", "admin:approvals:write", "admin:approvals:approve", "admin:approvals:grant:issue", "admin:admin_users:read", "admin:admin_users:write", "admin:admin_users:delete", "admin:admin_roles:read", "admin:admin_roles:write", "admin:admin_roles:delete"]',
       updated_at = __AUTHRIM_NOW_EPOCH_MILLISECONDS__
 WHERE id = 'role_ar_tenant_admin'
   AND tenant_id = 'default'
   AND is_system = 1
   AND permissions_json NOT LIKE '%admin:groups:%';

UPDATE admin_roles
   SET permissions_json = '["admin:users:read", "admin:users:status:read", "admin:sessions:read", "admin:account_support_context:read", "admin:account_legal_holds:read", "admin:account_assurance:read", "admin:clients:read", "admin:scopes:read", "admin:roles:read", "admin:groups:read", "admin:settings:read", "admin:security:read", "admin:ip_allowlist:read", "admin:external_providers:read", "admin:external_token_refresh:read", "admin:directory_auth:read", "admin:saml_attribute_presets:read", "admin:saml_providers:list", "admin:saml_providers:read", "admin:webhooks:read", "admin:vc:credential_profiles:read", "admin:auth_config_plans:read", "admin:bulk_plans:read", "admin:agent_grants:read", "admin:agent_settings:read", "admin:agent_task_sets:read", "admin:agent_scope_policies:read", "admin:agent_baselines:read", "admin:jobs:read", "admin:audit:read", "admin:admin_audit:read", "admin:operational_logs:read", "admin:system_logs:read", "admin:logging:overview:read", "admin:logging:delivery_events:read", "admin:admin_logging:overview:read", "admin:email_deliveries:read", "admin:email_deliveries:recipient:masked:read", "admin:support_ops:registry:read", "admin:support_ops:aggregate:read", "admin:support_ops:actions:read", "admin:approvals:read"]',
       updated_at = __AUTHRIM_NOW_EPOCH_MILLISECONDS__
 WHERE id = 'role_ar_viewer'
   AND tenant_id = 'default'
   AND is_system = 1
   AND permissions_json NOT LIKE '%admin:groups:%';

-- =============================================================================
-- Consolidated from 031_tenant_service_flow_presets.sql
-- =============================================================================
-- Pinned service-flow configuration for durable tenant creation; independent of clone payloads.
ALTER TABLE tenant_provisioning_operations ADD COLUMN service_flows_json TEXT
  CHECK (service_flows_json IS NULL OR json_valid(service_flows_json));

-- =============================================================================
-- Consolidated from 032_log_archive_cold_transfer.sql
-- =============================================================================
-- Hot -> cold log archive transfer. One marker per (hot table, cold table, UTC day): a day is read
-- from the cold table only once it is 'complete'; until then the hot table stays the source.
CREATE TABLE log_archive_cold_day_markers (
  hot_table_uuid TEXT NOT NULL,
  cold_table_uuid TEXT NOT NULL,
  day_start_ms INTEGER NOT NULL CHECK (day_start_ms >= 0 AND day_start_ms % 86400000 = 0),
  state TEXT NOT NULL CHECK (state IN ('copying', 'complete')),
  -- Eligible hot rows of the day seen so far (copied now or already in the cold table).
  rows_expected INTEGER NOT NULL DEFAULT 0 CHECK (rows_expected >= 0),
  -- Resume point: the last scope (tenant x dataset) of the day that was fully handled.
  cursor TEXT NOT NULL DEFAULT '' CHECK (length(cursor) <= 512),
  completed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (hot_table_uuid, cold_table_uuid, day_start_ms)
) STRICT;

CREATE INDEX idx_log_archive_cold_day_markers_state
  ON log_archive_cold_day_markers(hot_table_uuid, cold_table_uuid, state, day_start_ms);

-- Journal of the cold writer's batches (idempotency, recovery pins and the fence).
CREATE TABLE log_archive_cold_batches (
  id TEXT NOT NULL PRIMARY KEY,
  cold_table_uuid TEXT NOT NULL,
  day_start_ms INTEGER NOT NULL CHECK (day_start_ms >= 0 AND day_start_ms % 86400000 = 0),
  bucket INTEGER NOT NULL CHECK (bucket >= 0 AND bucket < 32),
  record_count INTEGER NOT NULL CHECK (record_count > 0),
  state TEXT NOT NULL CHECK (state IN ('planned', 'committed')),
  checkpoint_json TEXT NOT NULL CHECK (json_valid(checkpoint_json)),
  receipt_json TEXT CHECK (receipt_json IS NULL OR json_valid(receipt_json)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_log_archive_cold_batches_day
  ON log_archive_cold_batches(cold_table_uuid, day_start_ms, bucket);

-- =============================================================================
-- Consolidated from 033_log_archive_cold_sweeps.sql
-- =============================================================================
-- Cold log archive sweeps: removal of expired rows and of erased subjects from the cold table.
-- 'expiry' has one row per cold table and repeats; 'erasure' has one row per subject erasure and
-- the erasure job completes only when its sweep is 'completed'.
CREATE TABLE log_archive_cold_sweeps (
  id TEXT NOT NULL PRIMARY KEY,
  cold_table_uuid TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('expiry', 'erasure')),
  -- erasure only: the subject erasure job this sweep belongs to and what it removes.
  erasure_id TEXT,
  tenant_key TEXT,
  source_dataset TEXT,
  subject_id TEXT,
  -- erasure only: when the permanent deny was committed (the erasure job's created_at).
  denied_at INTEGER,
  state TEXT NOT NULL CHECK (state IN ('pending', 'sweeping', 'completed')),
  -- Database clock at the start of the run that began the current pass. An erasure pass counts
  -- only when its run started after the deny (so no earlier transfer run is still in flight).
  pass_started_at INTEGER,
  -- Resume point of the current pass: every file up to and including (day, bucket, path) was
  -- looked at and holds nothing to remove (day = UTC midnight; -1 = nothing yet).
  cursor_day INTEGER NOT NULL DEFAULT -1 CHECK (cursor_day >= -1),
  cursor_bucket INTEGER NOT NULL DEFAULT -1 CHECK (cursor_bucket >= -1 AND cursor_bucket < 32),
  cursor_path TEXT NOT NULL DEFAULT '' CHECK (length(cursor_path) <= 1024),
  -- Cold snapshot the cursor was saved at. Another writer (a compaction) may have replaced the
  -- files since; then the partition at the cursor is looked at again from its first file.
  cursor_snapshot TEXT,
  cursor_partition_hash TEXT,
  -- Cold snapshot current when the sweep completed. If it is no longer an ancestor of the cold
  -- table (the table was restored to an older state) the sweep is reopened.
  completed_snapshot_id TEXT,
  removed_rows INTEGER NOT NULL DEFAULT 0 CHECK (removed_rows >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    (kind = 'erasure' AND erasure_id IS NOT NULL AND tenant_key IS NOT NULL
      AND source_dataset IS NOT NULL AND subject_id IS NOT NULL AND denied_at IS NOT NULL)
    OR (kind = 'expiry' AND erasure_id IS NULL)
  )
) STRICT;

CREATE INDEX idx_log_archive_cold_sweeps_open
  ON log_archive_cold_sweeps(cold_table_uuid, kind, state, created_at);

-- =============================================================================
-- Consolidated from 034_log_archive_cold_sweeps_reclaim.sql
-- =============================================================================
-- Physical clean-up of the cold archive: a finished erasure sweep only counts once the reaper has
-- expired every snapshot older than the one the sweep finished at and deleted the objects no
-- remaining snapshot names. reclaimed_snapshot_id is that snapshot ('none' for a table that had
-- none). reclaimed_sequence is the cold table's last sequence number at that point: it only grows,
-- so a lower number later means the table was restored to an older state and the sweep reopens.
ALTER TABLE log_archive_cold_sweeps ADD COLUMN reclaimed_snapshot_id TEXT;
ALTER TABLE log_archive_cold_sweeps ADD COLUMN reclaimed_sequence INTEGER;

-- =============================================================================
-- Consolidated from 035_log_archive_cold_day_recopy.sql
-- =============================================================================
-- Late rows of a completed day. A day becomes 'complete' once every row the hot table held when
-- its scopes were read is in the cold table; rows delivered to the hot table afterwards are copied
-- by a later pass that reads only the hot data manifests committed since the day was read.
--   hot_scan_at: commit time (ms) of the hot snapshot the day's read started from, i.e. the oldest
--     snapshot whose rows may not all have been copied yet. NULL = unknown (a day completed before
--     this column existed, or a restarted copy): the next pass reads the whole day again.
--   recopied_at: when the last such pass finished (NULL = never).
ALTER TABLE log_archive_cold_day_markers ADD COLUMN hot_scan_at INTEGER;
ALTER TABLE log_archive_cold_day_markers ADD COLUMN recopied_at INTEGER;
