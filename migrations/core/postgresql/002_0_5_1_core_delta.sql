-- Authrim 0.5.1 release migration bundle.
-- Generated from unpublished migrations; do not edit after release.

-- =============================================================================
-- Consolidated from 004_screens_version.sql
-- =============================================================================
-- Migration: 004_screens_version.sql
-- Description: Optimistic-concurrency version on screens (PostgreSQL), as the D1 migration of the
--              same name: a change names the version it was made from (If-Match) and raises it.
-- Author: @authrim
-- Date: 2026-11-06
-- Issue: Admin console screens (list and screen builder)

-- Existing screens start at version 1, as new ones do.
ALTER TABLE public.screens
  ADD COLUMN IF NOT EXISTS version integer DEFAULT 1 NOT NULL;

ALTER TABLE public.screens
  DROP CONSTRAINT IF EXISTS screens_version_check;

ALTER TABLE public.screens
  ADD CONSTRAINT screens_version_check CHECK ((version >= 1));

-- Rollback (manual):
-- ALTER TABLE public.screens DROP CONSTRAINT IF EXISTS screens_version_check;
-- ALTER TABLE public.screens DROP COLUMN IF EXISTS version;

-- =============================================================================
-- Consolidated from 005_flow_interaction_submit_claim.sql
-- =============================================================================
-- Migration: 005_flow_interaction_submit_claim.sql
-- Description: The claim a Flow runtime step submit holds on its interaction (PostgreSQL), as the
--              D1 migration of the same name: taken with a conditional UPDATE before anything is
--              recorded, so two submits of one step cannot both advance it.
-- Author: @authrim
-- Date: 2026-11-08
-- Issue: Flow runtime step submit without mutual exclusion

-- The submit holding the interaction (an id of its own), and until when (epoch seconds). No
-- claim: NULL expiry. A completed submit leaves its id with the expiry cleared.
ALTER TABLE public.flow_interactions
  ADD COLUMN IF NOT EXISTS submit_claim_id text;

ALTER TABLE public.flow_interactions
  ADD COLUMN IF NOT EXISTS submit_claim_expires_at bigint;

-- Rollback (manual):
-- ALTER TABLE public.flow_interactions DROP COLUMN IF EXISTS submit_claim_expires_at;
-- ALTER TABLE public.flow_interactions DROP COLUMN IF EXISTS submit_claim_id;

-- =============================================================================
-- Consolidated from 007_account_registration_pending.sql
-- =============================================================================
-- Migration: 007_account_registration_pending.sql
-- Description: An account a sign-up created before the person proved anything (PostgreSQL), as
--              the D1 migration of the same name: marked until the sign-up completes, with when
--              it may be cleaned up. It holds no personal data.
-- Author: @authrim
-- Date: 2026-11-08
-- Issue: Abandoned sign-up clean-up (lite Login UI PR6b)

CREATE TABLE IF NOT EXISTS public.account_registration_pending (
    tenant_id text NOT NULL,
    user_id text NOT NULL,
    flow text NOT NULL,
    created_at bigint NOT NULL,
    expires_at bigint NOT NULL,
    CONSTRAINT account_registration_pending_pkey PRIMARY KEY (tenant_id, user_id),
    CONSTRAINT account_registration_pending_flow_check CHECK ((flow = ANY (ARRAY['email_code'::text, 'passkey'::text]))),
    CONSTRAINT account_registration_pending_created_check CHECK ((created_at >= 0)),
    CONSTRAINT account_registration_pending_expires_check CHECK ((expires_at >= created_at))
);

CREATE INDEX IF NOT EXISTS idx_account_registration_pending_expires
  ON public.account_registration_pending (tenant_id, expires_at, user_id);

-- Rollback (manual):
-- DROP INDEX IF EXISTS public.idx_account_registration_pending_expires;
-- DROP TABLE IF EXISTS public.account_registration_pending;

-- =============================================================================
-- Consolidated from 009_consent_policies_removed.sql
-- =============================================================================
-- Migration: 009_consent_policies_removed.sql
-- Description: Consent documents are asked by the Flow's consent node itself (PostgreSQL).
--              See migrations/core/d1/009_consent_policies_removed.sql. No data is carried over.
--              Holds no personal data.
-- Author: @authrim
-- Date: 2026-11-12
-- Issue: Consent redesign PR1 (document consent)

ALTER TABLE public.consent_statements ADD COLUMN IF NOT EXISTS required_consent_version TEXT;

-- A statement published before the boundary was kept requires agreement from its current version
-- (what the Flow asked until now); publishing a version without asking again then keeps it there.
UPDATE public.consent_statements
   SET required_consent_version = (
     SELECT v.version FROM public.consent_statement_versions v
      WHERE v.tenant_id = consent_statements.tenant_id
        AND v.statement_id = consent_statements.id
        AND v.is_current = 1
   )
 WHERE required_consent_version IS NULL;

DROP TABLE IF EXISTS public.consent_policy_items;
DROP TABLE IF EXISTS public.consent_policies;
DROP TABLE IF EXISTS public.client_consent_overrides;
DROP TABLE IF EXISTS public.tenant_consent_requirements;

-- =============================================================================
-- Consolidated from 010_information_release_consent.sql
-- =============================================================================
-- Migration: 010_information_release_consent.sql
-- Description: Information release consent for OIDC services (consent redesign PR2a). See the D1
--              migration of the same name.
-- Author: @authrim
-- Date: 2026-11-12
-- Issue: Consent redesign PR2a (information release consent, OIDC)

ALTER TABLE oauth_clients ADD COLUMN information_release_consent TEXT;
ALTER TABLE oauth_clients DROP COLUMN attribute_release_consent;

ALTER TABLE oauth_client_consents ADD COLUMN release_presented_json TEXT;
ALTER TABLE oauth_client_consents ADD COLUMN release_approved_json TEXT;
ALTER TABLE oauth_client_consents ADD COLUMN release_declined_json TEXT;
ALTER TABLE oauth_client_consents ADD COLUMN release_mode TEXT;
ALTER TABLE oauth_client_consents ADD COLUMN release_basis TEXT;
ALTER TABLE oauth_client_consents ADD COLUMN release_decided_at BIGINT;

-- =============================================================================
-- Consolidated from 011_saml_sp_release_consent.sql
-- =============================================================================
-- Migration: 011_saml_sp_release_consent.sql
-- Description: Information release consent for SAML service providers (consent redesign PR2b).
--              - saml_sp_release_consents: a person's current decision on the information an SP
--                is given (item keys only, never values): what was shown, approved and declined,
--                the mode it was asked in, where it came from, whether the SP was refused, and a
--                revision every new decision moves on (a resumed request uses a decision only
--                while it is still the current one). Kept in the account database.
--              - saml_sp_release_consent_revocations: the withdrawal generation per person and SP
--                (as oauth_client_consent_revocations is for OIDC): a decision is written, and an
--                assertion issued, only under the current one.
--              - attribute_release_consents (the SAML release page's record) is dropped. No data
--                is carried over (people are asked again).
--              Holds no personal data beyond attribute names.
-- Author: @authrim
-- Date: 2026-11-13
-- Issue: Consent redesign PR2b (information release consent, SAML)

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

CREATE TABLE saml_sp_release_consents (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  sp_entity_id TEXT NOT NULL,
  presented_json TEXT NOT NULL,
  approved_json TEXT NOT NULL,
  declined_json TEXT NOT NULL,
  mode TEXT NOT NULL,
  basis TEXT NOT NULL,
  refused BIGINT NOT NULL DEFAULT 0,
  decision_revision BIGINT NOT NULL,
  consent_generation BIGINT NOT NULL DEFAULT 0,
  operation_id TEXT,
  decided_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, user_id, sp_entity_id)
);

CREATE TABLE saml_sp_release_consent_revocations (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  sp_entity_id TEXT NOT NULL,
  generation BIGINT NOT NULL DEFAULT 0,
  revoked_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, user_id, sp_entity_id)
);

-- =============================================================================
-- Consolidated from 012_oauth_client_enabled.sql
-- =============================================================================
-- Migration: 012_oauth_client_enabled.sql
-- Description: Allow OAuth clients to remain drafts until trust is activated.
-- Author: @authrim
-- Date: 2026-11-18

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

ALTER TABLE oauth_clients ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;

-- =============================================================================
-- Consolidated from 013_default_consent_statements.sql
-- =============================================================================
-- Migration: 013_default_consent_statements.sql
-- Description: Every tenant starts with a published terms of service and privacy policy
--              (packages/ar-lib-core/src/services/default-consent-statements.ts seeds new tenants
--              the same way). Each is a link version with no link yet, in ar/de/en/ja, with the
--              earlier admin UI's agreement sentence as its description. A tenant that already has
--              a statement of the same kind or key gets none of that kind. The rows are written as
--              activateVersion leaves them: version active and current with its content hash,
--              agreement required from it, and its consent projection job queued.
-- Author: @authrim
-- Date: 2026-11-18

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

-- terms-of-service
INSERT INTO consent_statements
  (id, tenant_id, slug, category, legal_basis, display_order, is_active, withdrawal_allowed,
   definition_generation, required_consent_version, created_at, updated_at)
SELECT 'cst_default_terms:' || t.id, t.id, 'terms-of-service', 'terms_of_service', 'consent', 0, 1, 1, 1, '20261118', __AUTHRIM_NOW_EPOCH_MILLISECONDS__, __AUTHRIM_NOW_EPOCH_MILLISECONDS__
  FROM tenants t
 WHERE NOT EXISTS (
   SELECT 1 FROM consent_statements s
    WHERE s.tenant_id = t.id AND (s.slug = 'terms-of-service' OR s.category = 'terms_of_service')
 );

INSERT INTO consent_statement_versions
  (id, tenant_id, statement_id, version, content_type, effective_at, content_hash, is_current,
   current_statement_guard, status, created_at, updated_at)
SELECT 'csv_default_terms:' || t.id, t.id, 'cst_default_terms:' || t.id, '20261118', 'url', __AUTHRIM_NOW_EPOCH_MILLISECONDS__, '93b2806611c768398c2970d31ad962c2abfe4659dcfe24be428e0a2edd705741', 1, 'cst_default_terms:' || t.id, 'active', __AUTHRIM_NOW_EPOCH_MILLISECONDS__, __AUTHRIM_NOW_EPOCH_MILLISECONDS__
  FROM tenants t
 WHERE EXISTS (SELECT 1 FROM consent_statements s WHERE s.tenant_id = t.id AND s.id = 'cst_default_terms:' || t.id)
   AND NOT EXISTS (
     SELECT 1 FROM consent_statement_versions v WHERE v.tenant_id = t.id AND v.statement_id = 'cst_default_terms:' || t.id
   );

INSERT INTO consent_statement_localizations
  (id, tenant_id, version_id, language, title, description, created_at, updated_at)
SELECT 'csl_default_terms_ar:' || t.id, t.id, 'csv_default_terms:' || t.id, 'ar', 'شروط الخدمة', 'لقد قرأت شروط الخدمة وأوافق عليها.', __AUTHRIM_NOW_EPOCH_MILLISECONDS__, __AUTHRIM_NOW_EPOCH_MILLISECONDS__
  FROM tenants t
 WHERE EXISTS (
   SELECT 1 FROM consent_statement_versions v
    WHERE v.tenant_id = t.id AND v.id = 'csv_default_terms:' || t.id
 )
   AND NOT EXISTS (
     SELECT 1 FROM consent_statement_localizations l WHERE l.version_id = 'csv_default_terms:' || t.id AND l.language = 'ar'
   );

INSERT INTO consent_statement_localizations
  (id, tenant_id, version_id, language, title, description, created_at, updated_at)
SELECT 'csl_default_terms_de:' || t.id, t.id, 'csv_default_terms:' || t.id, 'de', 'Nutzungsbedingungen', 'Ich habe die Nutzungsbedingungen gelesen und stimme ihnen zu.', __AUTHRIM_NOW_EPOCH_MILLISECONDS__, __AUTHRIM_NOW_EPOCH_MILLISECONDS__
  FROM tenants t
 WHERE EXISTS (
   SELECT 1 FROM consent_statement_versions v
    WHERE v.tenant_id = t.id AND v.id = 'csv_default_terms:' || t.id
 )
   AND NOT EXISTS (
     SELECT 1 FROM consent_statement_localizations l WHERE l.version_id = 'csv_default_terms:' || t.id AND l.language = 'de'
   );

INSERT INTO consent_statement_localizations
  (id, tenant_id, version_id, language, title, description, created_at, updated_at)
SELECT 'csl_default_terms_en:' || t.id, t.id, 'csv_default_terms:' || t.id, 'en', 'Terms of Service', 'I have read and agree to the Terms of Service.', __AUTHRIM_NOW_EPOCH_MILLISECONDS__, __AUTHRIM_NOW_EPOCH_MILLISECONDS__
  FROM tenants t
 WHERE EXISTS (
   SELECT 1 FROM consent_statement_versions v
    WHERE v.tenant_id = t.id AND v.id = 'csv_default_terms:' || t.id
 )
   AND NOT EXISTS (
     SELECT 1 FROM consent_statement_localizations l WHERE l.version_id = 'csv_default_terms:' || t.id AND l.language = 'en'
   );

INSERT INTO consent_statement_localizations
  (id, tenant_id, version_id, language, title, description, created_at, updated_at)
SELECT 'csl_default_terms_ja:' || t.id, t.id, 'csv_default_terms:' || t.id, 'ja', '利用規約', '利用規約を読み、その内容に同意します。', __AUTHRIM_NOW_EPOCH_MILLISECONDS__, __AUTHRIM_NOW_EPOCH_MILLISECONDS__
  FROM tenants t
 WHERE EXISTS (
   SELECT 1 FROM consent_statement_versions v
    WHERE v.tenant_id = t.id AND v.id = 'csv_default_terms:' || t.id
 )
   AND NOT EXISTS (
     SELECT 1 FROM consent_statement_localizations l WHERE l.version_id = 'csv_default_terms:' || t.id AND l.language = 'ja'
   );

INSERT INTO statement_consent_projection_jobs
  (tenant_id, statement_id, definition_generation, closed_generation, mode, targets_json,
   cursor_binding_ref, updated_at)
SELECT t.id, 'cst_default_terms:' || t.id, 1, 0, 'enforced', NULL, NULL, __AUTHRIM_NOW_EPOCH_MILLISECONDS__
  FROM tenants t
 WHERE EXISTS (
   SELECT 1 FROM consent_statements s
    WHERE s.tenant_id = t.id AND s.id = 'cst_default_terms:' || t.id AND s.definition_generation = 1
 )
   AND NOT EXISTS (
     SELECT 1 FROM statement_consent_projection_jobs j WHERE j.tenant_id = t.id AND j.statement_id = 'cst_default_terms:' || t.id
   );

-- privacy-policy
INSERT INTO consent_statements
  (id, tenant_id, slug, category, legal_basis, display_order, is_active, withdrawal_allowed,
   definition_generation, required_consent_version, created_at, updated_at)
SELECT 'cst_default_privacy:' || t.id, t.id, 'privacy-policy', 'privacy_policy', 'consent', 0, 1, 1, 1, '20261118', __AUTHRIM_NOW_EPOCH_MILLISECONDS__, __AUTHRIM_NOW_EPOCH_MILLISECONDS__
  FROM tenants t
 WHERE NOT EXISTS (
   SELECT 1 FROM consent_statements s
    WHERE s.tenant_id = t.id AND (s.slug = 'privacy-policy' OR s.category = 'privacy_policy')
 );

INSERT INTO consent_statement_versions
  (id, tenant_id, statement_id, version, content_type, effective_at, content_hash, is_current,
   current_statement_guard, status, created_at, updated_at)
SELECT 'csv_default_privacy:' || t.id, t.id, 'cst_default_privacy:' || t.id, '20261118', 'url', __AUTHRIM_NOW_EPOCH_MILLISECONDS__, '93b2806611c768398c2970d31ad962c2abfe4659dcfe24be428e0a2edd705741', 1, 'cst_default_privacy:' || t.id, 'active', __AUTHRIM_NOW_EPOCH_MILLISECONDS__, __AUTHRIM_NOW_EPOCH_MILLISECONDS__
  FROM tenants t
 WHERE EXISTS (SELECT 1 FROM consent_statements s WHERE s.tenant_id = t.id AND s.id = 'cst_default_privacy:' || t.id)
   AND NOT EXISTS (
     SELECT 1 FROM consent_statement_versions v WHERE v.tenant_id = t.id AND v.statement_id = 'cst_default_privacy:' || t.id
   );

INSERT INTO consent_statement_localizations
  (id, tenant_id, version_id, language, title, description, created_at, updated_at)
SELECT 'csl_default_privacy_ar:' || t.id, t.id, 'csv_default_privacy:' || t.id, 'ar', 'سياسة الخصوصية', 'لقد قرأت سياسة الخصوصية وأوافق عليها.', __AUTHRIM_NOW_EPOCH_MILLISECONDS__, __AUTHRIM_NOW_EPOCH_MILLISECONDS__
  FROM tenants t
 WHERE EXISTS (
   SELECT 1 FROM consent_statement_versions v
    WHERE v.tenant_id = t.id AND v.id = 'csv_default_privacy:' || t.id
 )
   AND NOT EXISTS (
     SELECT 1 FROM consent_statement_localizations l WHERE l.version_id = 'csv_default_privacy:' || t.id AND l.language = 'ar'
   );

INSERT INTO consent_statement_localizations
  (id, tenant_id, version_id, language, title, description, created_at, updated_at)
SELECT 'csl_default_privacy_de:' || t.id, t.id, 'csv_default_privacy:' || t.id, 'de', 'Datenschutzerklärung', 'Ich habe die Datenschutzerklärung gelesen und stimme ihr zu.', __AUTHRIM_NOW_EPOCH_MILLISECONDS__, __AUTHRIM_NOW_EPOCH_MILLISECONDS__
  FROM tenants t
 WHERE EXISTS (
   SELECT 1 FROM consent_statement_versions v
    WHERE v.tenant_id = t.id AND v.id = 'csv_default_privacy:' || t.id
 )
   AND NOT EXISTS (
     SELECT 1 FROM consent_statement_localizations l WHERE l.version_id = 'csv_default_privacy:' || t.id AND l.language = 'de'
   );

INSERT INTO consent_statement_localizations
  (id, tenant_id, version_id, language, title, description, created_at, updated_at)
SELECT 'csl_default_privacy_en:' || t.id, t.id, 'csv_default_privacy:' || t.id, 'en', 'Privacy Policy', 'I have read and agree to the Privacy Policy.', __AUTHRIM_NOW_EPOCH_MILLISECONDS__, __AUTHRIM_NOW_EPOCH_MILLISECONDS__
  FROM tenants t
 WHERE EXISTS (
   SELECT 1 FROM consent_statement_versions v
    WHERE v.tenant_id = t.id AND v.id = 'csv_default_privacy:' || t.id
 )
   AND NOT EXISTS (
     SELECT 1 FROM consent_statement_localizations l WHERE l.version_id = 'csv_default_privacy:' || t.id AND l.language = 'en'
   );

INSERT INTO consent_statement_localizations
  (id, tenant_id, version_id, language, title, description, created_at, updated_at)
SELECT 'csl_default_privacy_ja:' || t.id, t.id, 'csv_default_privacy:' || t.id, 'ja', 'プライバシーポリシー', 'プライバシーポリシーを読み、その内容に同意します。', __AUTHRIM_NOW_EPOCH_MILLISECONDS__, __AUTHRIM_NOW_EPOCH_MILLISECONDS__
  FROM tenants t
 WHERE EXISTS (
   SELECT 1 FROM consent_statement_versions v
    WHERE v.tenant_id = t.id AND v.id = 'csv_default_privacy:' || t.id
 )
   AND NOT EXISTS (
     SELECT 1 FROM consent_statement_localizations l WHERE l.version_id = 'csv_default_privacy:' || t.id AND l.language = 'ja'
   );

INSERT INTO statement_consent_projection_jobs
  (tenant_id, statement_id, definition_generation, closed_generation, mode, targets_json,
   cursor_binding_ref, updated_at)
SELECT t.id, 'cst_default_privacy:' || t.id, 1, 0, 'enforced', NULL, NULL, __AUTHRIM_NOW_EPOCH_MILLISECONDS__
  FROM tenants t
 WHERE EXISTS (
   SELECT 1 FROM consent_statements s
    WHERE s.tenant_id = t.id AND s.id = 'cst_default_privacy:' || t.id AND s.definition_generation = 1
 )
   AND NOT EXISTS (
     SELECT 1 FROM statement_consent_projection_jobs j WHERE j.tenant_id = t.id AND j.statement_id = 'cst_default_privacy:' || t.id
   );

-- =============================================================================
-- Consolidated from 014_shared_launcher_states.sql
-- =============================================================================
-- Migration: 014_shared_launcher_states.sql
-- Description: A tenant's own state of each platform launcher shared with it (see the D1
--              migration of the same name for the columns).
-- Author: @authrim
-- Date: 2026-11-21

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

CREATE TABLE shared_launcher_states (
  tenant_id TEXT NOT NULL,
  launcher_id TEXT NOT NULL,
  hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
  sort_order INTEGER CHECK (sort_order IS NULL OR sort_order BETWEEN 0 AND 1000000),
  copy_json TEXT,
  copy_from_version BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, launcher_id),
  CHECK ((copy_json IS NULL) = (copy_from_version IS NULL))
);

-- =============================================================================
-- Consolidated from 015_end_user_groups.sql
-- =============================================================================
-- End-user groups and RBAC delegation. Memberships are stored on the subject shard.
CREATE TABLE "groups" (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  group_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT,
  parent_group_id TEXT,
  lifecycle_state TEXT NOT NULL DEFAULT 'active',
  metadata_json TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (tenant_id, group_key)
);
CREATE INDEX idx_groups_tenant_state
  ON "groups"(tenant_id, lifecycle_state, display_name);
ALTER TABLE "groups" ADD COLUMN kind TEXT NOT NULL DEFAULT 'static'
  CHECK (kind IN ('static', 'dynamic', 'scim', 'provisioned'));
ALTER TABLE "groups" ADD COLUMN external_id TEXT;
ALTER TABLE "groups" ADD COLUMN rule_revision INTEGER CHECK (kind = 'dynamic' OR rule_revision IS NULL);
ALTER TABLE roles ADD COLUMN grant_tier INTEGER NOT NULL DEFAULT 1 CHECK (grant_tier >= 1);

CREATE TABLE group_memberships (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  assignment_source TEXT NOT NULL CHECK (assignment_source IN ('manual', 'scim', 'rule', 'dynamic', 'invitation')),
  source_ref TEXT NOT NULL DEFAULT '',
  lifecycle_state TEXT NOT NULL DEFAULT 'active',
  starts_at BIGINT,
  expires_at BIGINT,
  stale_after BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (tenant_id, group_id, subject_id, assignment_source, source_ref)
);
CREATE INDEX idx_group_memberships_subject ON group_memberships(tenant_id, subject_id, lifecycle_state);
CREATE INDEX idx_group_memberships_group ON group_memberships(tenant_id, group_id, lifecycle_state);

CREATE TABLE group_role_assignments (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  scope_type TEXT NOT NULL DEFAULT 'global',
  scope_target TEXT NOT NULL DEFAULT '',
  expires_at BIGINT,
  assigned_by TEXT,
  metadata_json TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (tenant_id, group_id, role_id, scope_type, scope_target)
);
CREATE INDEX idx_group_roles_group ON group_role_assignments(tenant_id, group_id);
CREATE INDEX idx_group_roles_role ON group_role_assignments(tenant_id, role_id);

CREATE TABLE resource_permissions (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  subject_type TEXT NOT NULL DEFAULT 'user',
  subject_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  actions_json TEXT NOT NULL,
  condition_json TEXT,
  expires_at BIGINT,
  is_active INTEGER DEFAULT 1,
  granted_by TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE(tenant_id, subject_type, subject_id, resource_type, resource_id)
);
CREATE INDEX idx_rp_expires ON resource_permissions(expires_at);
CREATE INDEX idx_rp_lookup ON resource_permissions(
  tenant_id,
  subject_type,
  subject_id,
  resource_type,
  is_active
);
CREATE INDEX idx_rp_resource ON resource_permissions(
  tenant_id,
  resource_type,
  resource_id,
  is_active
);

CREATE TABLE check_api_keys (
    id TEXT PRIMARY KEY NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default',
    client_id TEXT NOT NULL,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    allowed_operations TEXT DEFAULT '["check"]',
    rate_limit_tier TEXT DEFAULT 'moderate',
    is_active INTEGER DEFAULT 1,
    expires_at BIGINT,
    created_by TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
);
CREATE INDEX idx_check_api_keys_client
    ON check_api_keys(client_id);
CREATE UNIQUE INDEX idx_check_api_keys_hash
    ON check_api_keys(key_hash);
CREATE INDEX idx_check_api_keys_prefix
    ON check_api_keys(key_prefix);
CREATE INDEX idx_check_api_keys_tenant_active
    ON check_api_keys(tenant_id, is_active);

CREATE TABLE policy_rules (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  priority INTEGER NOT NULL DEFAULT 100,
  effect TEXT NOT NULL CHECK (effect IN ('allow', 'deny')),
  resource_types TEXT,
  actions TEXT,
  conditions TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at BIGINT NOT NULL,
  updated_by TEXT,
  updated_at BIGINT NOT NULL,
  UNIQUE(tenant_id, name)
);
CREATE INDEX idx_policy_rules_priority ON policy_rules(tenant_id, priority DESC);
CREATE INDEX idx_policy_rules_tenant ON policy_rules(tenant_id, enabled);

CREATE TABLE relation_definitions (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  object_type TEXT NOT NULL,
  relation_name TEXT NOT NULL,
  definition_json TEXT NOT NULL,
  description TEXT,
  priority INTEGER DEFAULT 0,
  is_active INTEGER DEFAULT 1,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX idx_relation_defs_active
  ON relation_definitions(tenant_id, is_active);
CREATE INDEX idx_relation_defs_lookup
  ON relation_definitions(tenant_id, object_type, relation_name);
CREATE INDEX idx_relation_defs_tenant_object
  ON relation_definitions(tenant_id, object_type);
CREATE UNIQUE INDEX idx_relation_defs_unique
  ON relation_definitions(tenant_id, object_type, relation_name);

-- =============================================================================
-- Consolidated from 016_invitation_group.sql
-- =============================================================================
-- Migration: 016_invitation_group.sql
-- Description: The group an invitation joins (optional; see the D1 migration of the same name).
--              The PostgreSQL core schema has no tenant_invitations table yet (invitations are
--              D1 only), so the column is added only where the table exists.
-- Author: @authrim
-- Date: 2026-11-27

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

ALTER TABLE IF EXISTS tenant_invitations ADD COLUMN IF NOT EXISTS group_id TEXT;

-- =============================================================================
-- Consolidated from 017_service_group_scim_membership_inputs.sql
-- =============================================================================
-- Migration: 017_service_group_scim_membership_inputs.sql
-- Description: The service groups' SCIM link input reads SCIM memberships of SCIM-kind canonical
--              groups instead of user_roles (see the D1 migration of the same name). Only 'scim'
--              membership rows bump the subject's input revision, and only when what makes the
--              membership effective changes (both subjects when a row moves): the evaluation's
--              own 'dynamic' output must not bump its own input. Creating, removing or switching
--              a SCIM group active / inactive bumps the tenant epoch. The epoch of every tenant
--              with a service-group catalog is advanced once, so results computed with the
--              former user_roles input are evaluated again. dynamic_membership_publications:
--              the newest dynamic generation published per subject and its pending cache
--              invalidation (see the D1 migration of the same name).
-- Author: @authrim
-- Date: 2026-11-27

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

CREATE TABLE dynamic_membership_publications (
  tenant_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  published_at BIGINT NOT NULL,
  invalidation_pending INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, subject_id)
);
CREATE INDEX idx_dynamic_membership_publications_pending
  ON dynamic_membership_publications(tenant_id, invalidation_pending);

CREATE FUNCTION sg_group_memberships_scim_new_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 INSERT INTO service_group_inputs(tenant_id, user_id, revision) VALUES (NEW.tenant_id, NEW.subject_id, 1) ON CONFLICT(tenant_id, user_id) DO UPDATE SET revision = service_group_inputs.revision + 1;
 RETURN NEW; END; $$;
CREATE FUNCTION sg_group_memberships_scim_update_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 INSERT INTO service_group_inputs(tenant_id, user_id, revision) VALUES (NEW.tenant_id, NEW.subject_id, 1) ON CONFLICT(tenant_id, user_id) DO UPDATE SET revision = service_group_inputs.revision + 1;
 IF OLD.subject_id IS DISTINCT FROM NEW.subject_id OR OLD.tenant_id IS DISTINCT FROM NEW.tenant_id THEN
  INSERT INTO service_group_inputs(tenant_id, user_id, revision) VALUES (OLD.tenant_id, OLD.subject_id, 1) ON CONFLICT(tenant_id, user_id) DO UPDATE SET revision = service_group_inputs.revision + 1;
 END IF;
 RETURN NEW; END; $$;
CREATE FUNCTION sg_group_memberships_scim_old_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 INSERT INTO service_group_inputs(tenant_id, user_id, revision) VALUES (OLD.tenant_id, OLD.subject_id, 1) ON CONFLICT(tenant_id, user_id) DO UPDATE SET revision = service_group_inputs.revision + 1;
 RETURN OLD; END; $$;
CREATE TRIGGER sg_group_memberships_scim_insert AFTER INSERT ON group_memberships FOR EACH ROW
 WHEN (NEW.assignment_source = 'scim') EXECUTE FUNCTION sg_group_memberships_scim_new_fn();
CREATE TRIGGER sg_group_memberships_scim_update AFTER UPDATE ON group_memberships FOR EACH ROW
 WHEN ((NEW.assignment_source = 'scim' OR OLD.assignment_source = 'scim') AND (
  NEW.assignment_source IS DISTINCT FROM OLD.assignment_source
  OR NEW.lifecycle_state IS DISTINCT FROM OLD.lifecycle_state
  OR NEW.starts_at IS DISTINCT FROM OLD.starts_at OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
  OR NEW.stale_after IS DISTINCT FROM OLD.stale_after OR NEW.group_id IS DISTINCT FROM OLD.group_id
  OR NEW.subject_id IS DISTINCT FROM OLD.subject_id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id))
 EXECUTE FUNCTION sg_group_memberships_scim_update_fn();
CREATE TRIGGER sg_group_memberships_scim_delete AFTER DELETE ON group_memberships FOR EACH ROW
 WHEN (OLD.assignment_source = 'scim') EXECUTE FUNCTION sg_group_memberships_scim_old_fn();

CREATE FUNCTION sg_epoch_scim_groups_new_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 INSERT INTO service_group_epoch(tenant_id, revision) VALUES (NEW.tenant_id, 1) ON CONFLICT(tenant_id) DO UPDATE SET revision = service_group_epoch.revision + 1;
 RETURN NEW; END; $$;
CREATE FUNCTION sg_epoch_scim_groups_old_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 INSERT INTO service_group_epoch(tenant_id, revision) VALUES (OLD.tenant_id, 1) ON CONFLICT(tenant_id) DO UPDATE SET revision = service_group_epoch.revision + 1;
 RETURN OLD; END; $$;
CREATE TRIGGER sg_epoch_scim_groups_insert AFTER INSERT ON "groups" FOR EACH ROW
 WHEN (NEW.kind = 'scim') EXECUTE FUNCTION sg_epoch_scim_groups_new_fn();
CREATE TRIGGER sg_epoch_scim_groups_update AFTER UPDATE ON "groups" FOR EACH ROW
 WHEN ((NEW.kind = 'scim') IS DISTINCT FROM (OLD.kind = 'scim')
  OR (NEW.kind = 'scim' AND (NEW.id <> OLD.id OR NEW.lifecycle_state IS DISTINCT FROM OLD.lifecycle_state)))
 EXECUTE FUNCTION sg_epoch_scim_groups_new_fn();
CREATE TRIGGER sg_epoch_scim_groups_delete AFTER DELETE ON "groups" FOR EACH ROW
 WHEN (OLD.kind = 'scim') EXECUTE FUNCTION sg_epoch_scim_groups_old_fn();

INSERT INTO service_group_epoch(tenant_id, revision)
SELECT tenant_id, 1 FROM service_group_catalog
ON CONFLICT(tenant_id) DO UPDATE SET revision = service_group_epoch.revision + 1;

-- =============================================================================
-- Consolidated from 018_remove_organizations.sql
-- =============================================================================
-- Migration: 018_remove_organizations.sql
-- Description: Organisations are removed; groups replace them (see the D1 migration of the same
--              name; no backward compatibility, no data conversion). The PostgreSQL core schema
--              never had organizations, subject_org_membership or org_domain_mappings (dropped
--              here only if present). Dropped: user_roles with its sg_user_roles_* triggers and
--              functions, service_group_manual with its sg_service_group_manual_* triggers and
--              functions, roles.parent_role_id (and its self-referencing foreign key
--              roles_parent_fk), roles.hierarchy_level, roles.external_id and
--              tenant_invitations.org_id. The input triggers of migration 017 also count
--              'manual' memberships. Holds no personal data.
-- Author: @authrim
-- Date: 2026-11-27

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

DROP TABLE IF EXISTS user_roles;
DROP FUNCTION IF EXISTS sg_user_roles_insert_fn();
DROP FUNCTION IF EXISTS sg_user_roles_update_fn();
DROP FUNCTION IF EXISTS sg_user_roles_delete_fn();

DROP TABLE IF EXISTS service_group_manual;
DROP FUNCTION IF EXISTS sg_service_group_manual_insert_fn();
DROP FUNCTION IF EXISTS sg_service_group_manual_update_fn();
DROP FUNCTION IF EXISTS sg_service_group_manual_delete_fn();

DROP TABLE IF EXISTS org_domain_mappings;
DROP TABLE IF EXISTS subject_org_membership;
DROP TABLE IF EXISTS organizations;

ALTER TABLE roles DROP CONSTRAINT IF EXISTS roles_parent_fk;
ALTER TABLE roles DROP COLUMN IF EXISTS parent_role_id;
ALTER TABLE roles DROP COLUMN IF EXISTS hierarchy_level;
ALTER TABLE roles DROP COLUMN IF EXISTS external_id;

ALTER TABLE IF EXISTS tenant_invitations DROP COLUMN IF EXISTS org_id;

-- Manual memberships are a service group input again (read from group_memberships): the input
-- triggers of migration 017 also count 'manual' rows (same names and functions). The epoch of
-- every tenant with a service-group catalog is advanced once (see the D1 migration).
DROP TRIGGER IF EXISTS sg_group_memberships_scim_insert ON group_memberships;
DROP TRIGGER IF EXISTS sg_group_memberships_scim_update ON group_memberships;
DROP TRIGGER IF EXISTS sg_group_memberships_scim_delete ON group_memberships;
CREATE TRIGGER sg_group_memberships_scim_insert AFTER INSERT ON group_memberships FOR EACH ROW
 WHEN (NEW.assignment_source IN ('scim', 'manual'))
 EXECUTE FUNCTION sg_group_memberships_scim_new_fn();
CREATE TRIGGER sg_group_memberships_scim_update AFTER UPDATE ON group_memberships FOR EACH ROW
 WHEN ((NEW.assignment_source IN ('scim', 'manual') OR OLD.assignment_source IN ('scim', 'manual')) AND (
  NEW.assignment_source IS DISTINCT FROM OLD.assignment_source
  OR NEW.lifecycle_state IS DISTINCT FROM OLD.lifecycle_state
  OR NEW.starts_at IS DISTINCT FROM OLD.starts_at OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
  OR NEW.stale_after IS DISTINCT FROM OLD.stale_after OR NEW.group_id IS DISTINCT FROM OLD.group_id
  OR NEW.subject_id IS DISTINCT FROM OLD.subject_id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id))
 EXECUTE FUNCTION sg_group_memberships_scim_update_fn();
CREATE TRIGGER sg_group_memberships_scim_delete AFTER DELETE ON group_memberships FOR EACH ROW
 WHEN (OLD.assignment_source IN ('scim', 'manual'))
 EXECUTE FUNCTION sg_group_memberships_scim_old_fn();

INSERT INTO service_group_epoch(tenant_id, revision)
SELECT tenant_id, 1 FROM service_group_catalog
ON CONFLICT(tenant_id) DO UPDATE SET revision = service_group_epoch.revision + 1;

-- =============================================================================
-- Migration Complete
-- =============================================================================
-- Version: 018
-- =============================================================================

-- =============================================================================
-- Consolidated from 019_dynamic_publication_unknown_groups.sql
-- =============================================================================
-- Migration: 019_dynamic_publication_unknown_groups.sql
-- Description: dynamic_membership_publications.unknown_groups_json: the service groups whose
--              membership the publication could not decide for the subject (an evaluation result
--              of 'unknown', such as a missing attribute) or left out on purpose (a group decided
--              by an attribute the person writes themselves while it carries authorization), as a
--              JSON array of group ids. Written in the same batch as the subject's dynamic rows;
--              a reader treats those groups as unknown (neither member nor non-member). NULL for
--              records written before it: a reader treats every service group of the tenant as
--              unknown for such a record until it is republished.
--              policy_rules_version: a counter per tenant, raised in the same batch as every
--              policy rule create, update and delete, which the policy service compares with the
--              version its cached rules were read under before using them. Holds no personal data.
-- Author: @authrim
-- Date: 2026-11-28

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

ALTER TABLE dynamic_membership_publications ADD COLUMN unknown_groups_json TEXT;

CREATE TABLE policy_rules_version (
  tenant_id TEXT PRIMARY KEY NOT NULL,
  version INTEGER NOT NULL
);

-- =============================================================================
-- Down Migration (Rollback) - COMMENTED OUT
-- =============================================================================
-- DROP TABLE policy_rules_version;
-- ALTER TABLE dynamic_membership_publications DROP COLUMN unknown_groups_json;

-- =============================================================================
-- Migration Complete
-- =============================================================================
-- Version: 019
-- =============================================================================

-- =============================================================================
-- Consolidated from 020_relationship_userset_relation.sql
-- =============================================================================
-- Migration: 020_relationship_userset_relation.sql
-- Description: relationships.from_relation: the relation of a userset source. A group tuple
--              (from_type = 'group') is the userset "every effective member of the group" and
--              carries from_relation = 'member'; every other tuple has NULL. Existing group tuples
--              are left with NULL: they stay inert (the relationship check matches a group tuple
--              only with 'member') until they are written again through the guarded APIs
--              (/api/rebac/write, the Admin tuples API), which check the group's standing
--              (role-grant permission, no self-writable service group below it). Deployment note:
--              such rows are listed (Admin API: inactive_legacy) but grant nothing until re-saved.
--              Data fix: direct-subject tuples older writes stored with from_type = 'user' are
--              stored as 'subject' (the type the relationship check matches); a 'user' row that
--              duplicates a 'subject' row is removed first, the 'subject' row taking the longer
--              validity of the two.
--              idx_relationships_unique: the tuple key D1 holds unique (tenant, relation, source,
--              target), plus from_relation compared NULL-safe (COALESCE), which PostgreSQL lacked.
--              Rows that duplicate one another on that key are first reduced to one: the
--              smallest id survives with the longest validity among them (NULL expires_at if
--              any has none, else the latest); its other attributes are kept as they are.
--              Holds no personal data beyond what the rows already hold.
-- Author: @authrim
-- Date: 2026-11-28

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

ALTER TABLE relationships ADD COLUMN from_relation TEXT;

-- A `subject` row with a legacy `user` twin keeps the longer validity of the two (no expiry if
-- either has none, else the later expires_at); its other attributes are kept as they are.
UPDATE relationships
   SET expires_at = CASE
     WHEN expires_at IS NULL THEN NULL
     WHEN EXISTS (
       SELECT 1 FROM relationships u
        WHERE u.from_type = 'user' AND u.tenant_id = relationships.tenant_id
            AND u.relationship_type = relationships.relationship_type
            AND u.from_id = relationships.from_id
            AND u.to_type = relationships.to_type
            AND u.to_id = relationships.to_id AND u.expires_at IS NULL
     ) THEN NULL
     ELSE GREATEST(expires_at, (
       SELECT MAX(u.expires_at) FROM relationships u
        WHERE u.from_type = 'user' AND u.tenant_id = relationships.tenant_id
            AND u.relationship_type = relationships.relationship_type
            AND u.from_id = relationships.from_id
            AND u.to_type = relationships.to_type
            AND u.to_id = relationships.to_id
     ))
   END
 WHERE from_type = 'subject'
   AND EXISTS (
     SELECT 1 FROM relationships u WHERE u.from_type = 'user' AND u.tenant_id = relationships.tenant_id
            AND u.relationship_type = relationships.relationship_type
            AND u.from_id = relationships.from_id
            AND u.to_type = relationships.to_type
            AND u.to_id = relationships.to_id
   );

DELETE FROM relationships
 WHERE from_type = 'user'
   AND EXISTS (
     SELECT 1 FROM relationships s
      WHERE s.tenant_id = relationships.tenant_id
        AND s.relationship_type = relationships.relationship_type
        AND s.from_type = 'subject'
        AND s.from_id = relationships.from_id
        AND s.to_type = relationships.to_type
        AND s.to_id = relationships.to_id
   );

UPDATE relationships SET from_type = 'subject' WHERE from_type = 'user';

-- Rows that duplicate one another on the tuple key are reduced to the one with the smallest id,
-- which takes the longest validity among them (no expiry if any has none, else the latest
-- expires_at); its other attributes (permission_level, metadata, evidence) are kept as they are.
UPDATE relationships k
   SET expires_at = d.merged
  FROM (
    SELECT MIN(id) AS keep_id,
           CASE WHEN COUNT(*) > COUNT(expires_at) THEN NULL ELSE MAX(expires_at) END AS merged
      FROM relationships
     GROUP BY tenant_id, relationship_type, from_type, from_id, to_type, to_id,
              COALESCE(from_relation, '')
    HAVING COUNT(*) > 1
  ) d
 WHERE k.id = d.keep_id;

DELETE FROM relationships a
 USING relationships b
 WHERE a.tenant_id = b.tenant_id
   AND a.relationship_type = b.relationship_type
   AND a.from_type = b.from_type
   AND a.from_id = b.from_id
   AND a.to_type = b.to_type
   AND a.to_id = b.to_id
   AND COALESCE(a.from_relation, '') = COALESCE(b.from_relation, '')
   AND a.id > b.id;

CREATE UNIQUE INDEX idx_relationships_unique
  ON relationships (
    tenant_id,
    relationship_type,
    from_type,
    from_id,
    to_type,
    to_id,
    (COALESCE(from_relation, ''))
  );

-- =============================================================================
-- Down Migration (Rollback) - COMMENTED OUT
-- =============================================================================
-- DROP INDEX idx_relationships_unique;
-- ALTER TABLE relationships DROP COLUMN from_relation;

-- =============================================================================
-- Migration Complete
-- =============================================================================
-- Version: 020
-- =============================================================================

-- =============================================================================
-- Consolidated from 021_check_resource_registry.sql
-- =============================================================================
-- Migration: 021_check_resource_registry.sql
-- Description: The resource registry of self-contract Check API requests (see the D1 migration
--              of the same name for the tables and columns; times are UNIX milliseconds).
-- Author: @authrim
-- Date: 2026-11-28

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

CREATE TABLE check_resource_types (
  tenant_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  relations_json TEXT NOT NULL DEFAULT '{}',
  row_token TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, resource_type)
);

CREATE TABLE check_resources (
  tenant_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  owner_id TEXT,
  group_id TEXT,
  attributes_json TEXT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, resource_type, resource_id)
);

-- =============================================================================
-- Consolidated from 022_canonical_consent_history.sql
-- =============================================================================
-- Migration: 022_canonical_consent_history.sql
-- Preserve consent history for canonical identity accounts as well as legacy user IDs.
-- Like oauth_client_consents, the routed account store owns user_id. It cannot reference
-- users_core: new registrations only create identity_accounts, and legacy_user_id can differ.
-- The existing rows and all four history indexes are retained. No identity rows are fabricated.
-- Author: @authrim
-- Date: 2026-11-30

-- Up Migration (Forward)

CREATE TABLE IF NOT EXISTS consent_history (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  action TEXT NOT NULL,
  scopes_before TEXT,
  scopes_after TEXT,
  privacy_policy_version TEXT,
  tos_version TEXT,
  ip_address_hash TEXT,
  user_agent TEXT,
  created_at BIGINT NOT NULL,
  metadata_json TEXT
);
ALTER TABLE consent_history DROP CONSTRAINT IF EXISTS consent_history_user_id_fkey;
CREATE INDEX IF NOT EXISTS idx_consent_history_action ON consent_history(action, created_at);
CREATE INDEX IF NOT EXISTS idx_consent_history_client ON consent_history(client_id, created_at);
CREATE INDEX IF NOT EXISTS idx_consent_history_tenant ON consent_history(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_consent_history_user ON consent_history(user_id, created_at);

-- =============================================================================
-- Consolidated from 023_client_webauthn_related_origins.sql
-- =============================================================================
-- Explicit RP opt-in to WebAuthn Related Origin Requests. NULL/[] means disabled.
ALTER TABLE oauth_clients ADD COLUMN webauthn_related_origins TEXT;

-- =============================================================================
-- Consolidated from 024_saml_sp_release_consent_labels.sql
-- =============================================================================
-- Labels of a SAML SP's release items as the consent screen showed them (JSON object, item
-- key -> label), so the account page names what was approved; NULL on records made before.
ALTER TABLE saml_sp_release_consents ADD COLUMN labels_json TEXT;
