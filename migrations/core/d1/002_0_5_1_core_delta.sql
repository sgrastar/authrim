-- Authrim 0.5.1 release migration bundle.
-- Generated from unpublished migrations; do not edit after release.

-- =============================================================================
-- Consolidated from 003_credential_status_list_formats.sql
-- =============================================================================
-- Migration: 003_credential_status_list_formats.sql
-- Description: Token Status List (bits=2) support: list format/bits/version/last_operation_id on status_lists and a unique (list, index) constraint on issued_credentials
-- Author: @authrim
-- Date: 2026-11-03
-- Issue: OpenID4VCI admin credential, stage 3

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

-- Existing lists keep their encoding: 'w3c_bitstring_v1' (gzip, MSB-first, 1 bit per entry).
-- New lists are 'ietf_tsl_v1' (zlib, LSB-first, 2 bits per entry).
-- version: optimistic-concurrency counter for status changes; last_operation_id: ties the paired
-- issued_credentials update of one batch to the status_lists update that won.
ALTER TABLE status_lists ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE status_lists ADD COLUMN format TEXT NOT NULL DEFAULT 'w3c_bitstring_v1';
ALTER TABLE status_lists ADD COLUMN bits INTEGER NOT NULL DEFAULT 1;
ALTER TABLE status_lists ADD COLUMN last_operation_id TEXT;

-- One credential per list slot. Existing allocation was sequential per list, so no duplicates exist.
CREATE UNIQUE INDEX IF NOT EXISTS idx_issued_credentials_status_slot
  ON issued_credentials(status_list_internal_id, status_list_index)
  WHERE status_list_internal_id IS NOT NULL AND status_list_index IS NOT NULL;

-- =============================================================================
-- Down Migration (Rollback) - COMMENTED OUT
-- =============================================================================
-- This section documents how to rollback this migration if needed.
-- Uncomment and execute manually if rollback is required.

-- DROP INDEX IF EXISTS idx_issued_credentials_status_slot;
-- ALTER TABLE status_lists DROP COLUMN last_operation_id;
-- ALTER TABLE status_lists DROP COLUMN bits;
-- ALTER TABLE status_lists DROP COLUMN format;
-- ALTER TABLE status_lists DROP COLUMN version;
-- DELETE FROM schema_migrations WHERE version = 3;

-- =============================================================================
-- Migration Complete
-- =============================================================================
-- Version: 003
-- =============================================================================

-- =============================================================================
-- Consolidated from 004_screens_version.sql
-- =============================================================================
-- Migration: 004_screens_version.sql
-- Description: Optimistic-concurrency version on screens: a change names the version it was made
--              from (If-Match) and raises it by one, so two admins cannot overwrite each other.
-- Author: @authrim
-- Date: 2026-11-06
-- Issue: Admin console screens (list and screen builder)

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

-- Existing screens start at version 1, as new ones do.
ALTER TABLE screens ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);

-- =============================================================================
-- Down Migration (Rollback) - COMMENTED OUT
-- =============================================================================
-- This section documents how to rollback this migration if needed.
-- Uncomment and execute manually if rollback is required.

-- ALTER TABLE screens DROP COLUMN version;
-- DELETE FROM schema_migrations WHERE version = 4;

-- =============================================================================
-- Migration Complete
-- =============================================================================
-- Version: 004
-- =============================================================================

-- =============================================================================
-- Consolidated from 005_flow_interaction_submit_claim.sql
-- =============================================================================
-- Migration: 005_flow_interaction_submit_claim.sql
-- Description: A submit of a Flow runtime step holds its interaction while it runs: the claim is
--              taken with a conditional UPDATE before anything is recorded, and the step's state
--              is written only under it, so two submits of one step (two tabs, a retried request)
--              cannot both advance it. A claim that is not released lapses at its expiry.
-- Author: @authrim
-- Date: 2026-11-08
-- Issue: Flow runtime step submit without mutual exclusion

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

-- The submit holding the interaction (an id of its own), and until when (epoch seconds). No
-- claim: NULL expiry. A completed submit leaves its id with the expiry cleared.
ALTER TABLE flow_interactions ADD COLUMN submit_claim_id TEXT;
ALTER TABLE flow_interactions ADD COLUMN submit_claim_expires_at INTEGER;

-- =============================================================================
-- Down Migration (Rollback) - COMMENTED OUT
-- =============================================================================
-- This section documents how to rollback this migration if needed.
-- Uncomment and execute manually if rollback is required.

-- ALTER TABLE flow_interactions DROP COLUMN submit_claim_expires_at;
-- ALTER TABLE flow_interactions DROP COLUMN submit_claim_id;

-- =============================================================================
-- Migration Complete
-- =============================================================================
-- Version: 005
-- =============================================================================

-- =============================================================================
-- Consolidated from 006_external_idp_data_deletion_requests.sql
-- =============================================================================
-- Migration: 006_external_idp_data_deletion_requests.sql
-- Description: The status of a data deletion request an identity provider sent for one of its
--              users (Facebook's Data Deletion Request Callback). The provider shows the person a
--              status URL and a confirmation code; this record answers that URL. It holds no
--              personal data: no provider user id, no email. While the unlink's cleanup is still
--              running it names the account and the unlink operation (to look the outcome up);
--              both are cleared once the request is completed.
-- Author: @authrim
-- Date: 2026-11-08
-- Issue: Facebook data deletion and deauthorize callbacks

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

CREATE TABLE IF NOT EXISTS external_idp_data_deletion_requests (
  tenant_id TEXT NOT NULL,
  -- Random, unguessable: the person's handle to the status (shown by the provider).
  confirmation_code TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  -- pending: the link is removed, its cleanup (the lookup directory) still runs.
  -- completed: Authrim holds no data received from the provider for the person.
  -- retained: a legal hold on the account keeps the data; nothing was erased.
  state TEXT NOT NULL CHECK (state IN ('pending', 'completed', 'retained')),
  account_id TEXT,
  unlink_operation_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  PRIMARY KEY (tenant_id, confirmation_code),
  CHECK (
    (state = 'pending' AND account_id IS NOT NULL AND unlink_operation_id IS NOT NULL
      AND completed_at IS NULL)
    OR (state = 'completed' AND account_id IS NULL AND unlink_operation_id IS NULL
      AND completed_at IS NOT NULL)
    OR (state = 'retained' AND account_id IS NULL AND unlink_operation_id IS NULL
      AND completed_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_external_idp_data_deletion_requests_created
  ON external_idp_data_deletion_requests (tenant_id, created_at);

-- =============================================================================
-- Down Migration (Rollback) - COMMENTED OUT
-- =============================================================================
-- This section documents how to rollback this migration if needed.
-- Uncomment and execute manually if rollback is required.

-- DROP INDEX IF EXISTS idx_external_idp_data_deletion_requests_created;
-- DROP TABLE IF EXISTS external_idp_data_deletion_requests;

-- =============================================================================
-- Migration Complete
-- =============================================================================

-- =============================================================================
-- Consolidated from 007_account_registration_pending.sql
-- =============================================================================
-- Migration: 007_account_registration_pending.sql
-- Description: An account a sign-up created before the person proved anything (a code sent, a
--              passkey's ceremony begun), until that sign-up completes. The account is made at the
--              start so the code or the ceremony has an account to belong to; one never completed
--              is left behind. This record marks it, with when it may be cleaned up; completing
--              the sign-up removes it. It holds no personal data.
-- Author: @authrim
-- Date: 2026-11-08
-- Issue: Abandoned sign-up clean-up (lite Login UI PR6b)

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

CREATE TABLE IF NOT EXISTS account_registration_pending (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  -- The sign-up that made the account: email_code or passkey.
  flow TEXT NOT NULL CHECK (flow IN ('email_code', 'passkey')),
  -- Epoch seconds.
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, user_id),
  CHECK (expires_at >= created_at)
);

-- The clean-up reads a tenant's expired ones in order.
CREATE INDEX IF NOT EXISTS idx_account_registration_pending_expires
  ON account_registration_pending (tenant_id, expires_at, user_id);

-- =============================================================================
-- Down Migration (Rollback) - COMMENTED OUT
-- =============================================================================
-- This section documents how to rollback this migration if needed.
-- Uncomment and execute manually if rollback is required.

-- DROP INDEX IF EXISTS idx_account_registration_pending_expires;
-- DROP TABLE IF EXISTS account_registration_pending;

-- =============================================================================
-- Migration Complete
-- =============================================================================

-- =============================================================================
-- Consolidated from 008_sign_in_flow_challenge_binding.sql
-- =============================================================================
-- Migration: 008_sign_in_flow_challenge_binding.sql
-- Description: What a sign-in that finishes in a later request needs to stay held to its Flow and
--              to the authorization request it answers.
--              - external_idp_auth_states.flow_challenge_id: the authorization request (challenge
--                id) an external sign-in answers, kept from the start to the callback. The Flow
--                interaction it names must have been started for it; with none, the app's own
--                sign-in Flow sets the methods and the session.
--              - directory_auth_migration_transactions.attempt_interaction_id: the Flow
--                interaction a directory sign-in ran in, for the session its migration or
--                recovery makes (that Flow's session profile, and the interaction it is recorded
--                as made in).
--              Neither holds personal data.
-- Author: @authrim
-- Date: 2026-11-11
-- Issue: Bind Flow interactions to their authorization request

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

ALTER TABLE external_idp_auth_states ADD COLUMN flow_challenge_id TEXT;
ALTER TABLE directory_auth_migration_transactions ADD COLUMN attempt_interaction_id TEXT;

-- =============================================================================
-- Consolidated from 009_consent_policies_removed.sql
-- =============================================================================
-- Migration: 009_consent_policies_removed.sql
-- Description: Consent documents are asked by the Flow's consent node itself.
--              - consent_statements.required_consent_version: the version from which agreement is
--                required. Publishing a version that asks people again moves it to that version;
--                publishing one that does not leaves it where it was.
--              - Dropped: consent policies (consent_policies, consent_policy_items), the tenant and
--                client requirement layer (tenant_consent_requirements, client_consent_overrides)
--                and the legacy privacy/terms/cookie version table (consent_policy_versions). Which
--                statements are asked, and whether each is required, is the Flow consent node's
--                `statements` setting. No data is carried over (no backward compatibility).
--              - consent_statements.reconsent_on_version_change is no longer read or written; the
--                column stays (dropping it would rebuild the table).
--              Holds no personal data.
-- Author: @authrim
-- Date: 2026-11-12
-- Issue: Consent redesign PR1 (document consent)

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

ALTER TABLE consent_statements ADD COLUMN required_consent_version TEXT;

-- A statement published before the boundary was kept requires agreement from its current version
-- (what the Flow asked until now); publishing a version without asking again then keeps it there.
UPDATE consent_statements
   SET required_consent_version = (
     SELECT v.version FROM consent_statement_versions v
      WHERE v.tenant_id = consent_statements.tenant_id
        AND v.statement_id = consent_statements.id
        AND v.is_current = 1
   )
 WHERE required_consent_version IS NULL;

DROP TABLE IF EXISTS consent_policy_items;
DROP TABLE IF EXISTS consent_policies;
DROP TABLE IF EXISTS client_consent_overrides;
DROP TABLE IF EXISTS tenant_consent_requirements;
DROP TABLE IF EXISTS consent_policy_versions;

-- =============================================================================
-- Consolidated from 010_information_release_consent.sql
-- =============================================================================
-- Migration: 010_information_release_consent.sql
-- Description: Information release consent for OIDC services (consent redesign PR2a).
--              - oauth_clients.information_release_consent: the service connection's setting
--                ({enabled, ask, show_values, purpose_statement_id}). Replaces
--                attribute_release_consent, which is dropped (no data carried over).
--              - oauth_client_consents.release_*: what the person was shown and decided for the
--                information released to the service (claim names only, never values), with the
--                mode it was asked in and where the approval came from (the person or the
--                service's trust). Written with the scope consent in one statement and deleted
--                with it on withdrawal.
--              Holds no personal data beyond claim names.
-- Author: @authrim
-- Date: 2026-11-12
-- Issue: Consent redesign PR2a (information release consent, OIDC)

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

ALTER TABLE oauth_clients ADD COLUMN information_release_consent TEXT;
ALTER TABLE oauth_clients DROP COLUMN attribute_release_consent;

ALTER TABLE oauth_client_consents ADD COLUMN release_presented_json TEXT;
ALTER TABLE oauth_client_consents ADD COLUMN release_approved_json TEXT;
ALTER TABLE oauth_client_consents ADD COLUMN release_declined_json TEXT;
ALTER TABLE oauth_client_consents ADD COLUMN release_mode TEXT;
ALTER TABLE oauth_client_consents ADD COLUMN release_basis TEXT;
ALTER TABLE oauth_client_consents ADD COLUMN release_decided_at INTEGER;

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
  refused INTEGER NOT NULL DEFAULT 0,
  decision_revision INTEGER NOT NULL,
  consent_generation INTEGER NOT NULL DEFAULT 0,
  operation_id TEXT,
  decided_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, user_id, sp_entity_id)
);

CREATE TABLE saml_sp_release_consent_revocations (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  sp_entity_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, user_id, sp_entity_id)
);

DROP INDEX IF EXISTS idx_attribute_release_consents_destination;
DROP TABLE IF EXISTS attribute_release_consents;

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
-- Description: A tenant's own state of each platform launcher shared with it (the platform's
--              launchers are admin migration 026). One row per tenant and platform launcher, made
--              when the tenant first hides, moves or changes it; the columns are written apart,
--              so a move does not undo a change made meanwhile.
--              - hidden: the tenant does not show it (used only while the platform allows tenants
--                to change it).
--              - sort_order: the tenant's place for it among its launchers (NULL: the platform's).
--              - copy_json: the tenant's copy of the launcher, a launcher's configuration as
--                application_launchers stores one (NULL: the platform's is shown). It is kept but
--                not used while the platform does not allow changes.
--              - copy_from_version: the platform launcher's version the copy was made from.
--              A row whose platform launcher is gone or no longer shared is not read.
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
  copy_json TEXT CHECK (copy_json IS NULL OR json_valid(copy_json)),
  copy_from_version INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, launcher_id),
  CHECK ((copy_json IS NULL) = (copy_from_version IS NULL))
);

-- =============================================================================
-- Consolidated from 015_end_user_groups.sql
-- =============================================================================
-- End-user groups and RBAC delegation. Memberships are stored on the subject shard.
ALTER TABLE "groups" ADD COLUMN kind TEXT NOT NULL DEFAULT 'static'
  CHECK (kind IN ('static', 'dynamic', 'scim', 'provisioned'));
ALTER TABLE "groups" ADD COLUMN external_id TEXT;
ALTER TABLE "groups" ADD COLUMN rule_revision INTEGER CHECK (kind = 'dynamic' OR rule_revision IS NULL);
ALTER TABLE roles ADD COLUMN grant_tier INTEGER NOT NULL DEFAULT 1 CHECK (grant_tier >= 1);

DROP TABLE group_memberships;

CREATE TABLE group_memberships (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  assignment_source TEXT NOT NULL CHECK (assignment_source IN ('manual', 'scim', 'rule', 'dynamic', 'invitation')),
  source_ref TEXT NOT NULL DEFAULT '',
  lifecycle_state TEXT NOT NULL DEFAULT 'active',
  starts_at INTEGER,
  expires_at INTEGER,
  stale_after INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, group_id, subject_id, assignment_source, source_ref)
);
CREATE INDEX idx_group_memberships_subject ON group_memberships(tenant_id, subject_id, lifecycle_state);
CREATE INDEX idx_group_memberships_group ON group_memberships(tenant_id, group_id, lifecycle_state);

CREATE TABLE group_role_assignments (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  scope_type TEXT NOT NULL DEFAULT 'global',
  scope_target TEXT NOT NULL DEFAULT '',
  expires_at INTEGER,
  assigned_by TEXT,
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, group_id, role_id, scope_type, scope_target)
);
CREATE INDEX idx_group_roles_group ON group_role_assignments(tenant_id, group_id);
CREATE INDEX idx_group_roles_role ON group_role_assignments(tenant_id, role_id);

-- =============================================================================
-- Consolidated from 016_invitation_group.sql
-- =============================================================================
-- Migration: 016_invitation_group.sql
-- Description: The group an invitation joins (optional). Redeeming an invitation that names a
--              group writes a membership of the new account (assignment_source 'invitation',
--              source_ref the invitation id) on the account's database. The group is in the
--              tenant metadata database, so the column carries no foreign key; the admin API
--              checks the group when the invitation is created. org_id stays until the
--              organisations are removed.
-- Author: @authrim
-- Date: 2026-11-27

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

ALTER TABLE tenant_invitations ADD COLUMN group_id TEXT;

-- =============================================================================
-- Consolidated from 017_service_group_scim_membership_inputs.sql
-- =============================================================================
-- Migration: 017_service_group_scim_membership_inputs.sql
-- Description: The service groups' SCIM link input now reads SCIM memberships of SCIM-kind
--              canonical groups (group_memberships rows with assignment_source 'scim', on the
--              subject's account database; groups of kind 'scim', in the tenant metadata
--              database) instead of user_roles, which SCIM no longer writes. These triggers keep
--              that input versioned, as the user_roles / roles triggers did: a change to what
--              makes a SCIM membership effective bumps the subject's input revision (both
--              subjects when a row moves to another subject), and a SCIM group created, removed,
--              or switched active / inactive bumps the tenant epoch. Only 'scim' rows count: the
--              evaluation publishes its own output as 'dynamic' rows, which must not bump its own
--              input (nor do manual, rule or invitation rows, which are not an input of the
--              service groups).
--              Results computed with the former user_roles input must not stay fresh: the epoch
--              of every tenant with a service-group catalog is advanced once, so the scheduler
--              evaluates its subjects again.
--              dynamic_membership_publications (on each account database, next to the
--              subject's group_memberships): the newest dynamic generation published for the
--              subject (its source_ref, zero-padded so text order is generation order), written in
--              the same batch as the membership rows, so a publication of an older generation is
--              refused also after an empty one or after a group's rows were deleted; and whether
--              the subject's cached claims still have to be invalidated for it.
-- Author: @authrim
-- Date: 2026-11-27

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

CREATE TABLE dynamic_membership_publications (
  tenant_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  invalidation_pending INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, subject_id)
);
CREATE INDEX idx_dynamic_membership_publications_pending
  ON dynamic_membership_publications(tenant_id, invalidation_pending);

CREATE TRIGGER sg_group_memberships_scim_insert AFTER INSERT ON group_memberships
WHEN NEW.assignment_source = 'scim' BEGIN
 INSERT INTO service_group_inputs(tenant_id, user_id, revision) VALUES (NEW.tenant_id, NEW.subject_id, 1) ON CONFLICT(tenant_id, user_id) DO UPDATE SET revision = service_group_inputs.revision + 1;
END;
CREATE TRIGGER sg_group_memberships_scim_update AFTER UPDATE ON group_memberships
WHEN (NEW.assignment_source = 'scim' OR OLD.assignment_source = 'scim') AND (
  NEW.assignment_source IS NOT OLD.assignment_source OR NEW.lifecycle_state IS NOT OLD.lifecycle_state
  OR NEW.starts_at IS NOT OLD.starts_at OR NEW.expires_at IS NOT OLD.expires_at
  OR NEW.stale_after IS NOT OLD.stale_after OR NEW.group_id IS NOT OLD.group_id
  OR NEW.subject_id IS NOT OLD.subject_id OR NEW.tenant_id IS NOT OLD.tenant_id) BEGIN
 INSERT INTO service_group_inputs(tenant_id, user_id, revision) VALUES (NEW.tenant_id, NEW.subject_id, 1) ON CONFLICT(tenant_id, user_id) DO UPDATE SET revision = service_group_inputs.revision + 1;
 INSERT INTO service_group_inputs(tenant_id, user_id, revision) SELECT OLD.tenant_id, OLD.subject_id, 1 WHERE OLD.subject_id IS NOT NEW.subject_id OR OLD.tenant_id IS NOT NEW.tenant_id ON CONFLICT(tenant_id, user_id) DO UPDATE SET revision = service_group_inputs.revision + 1;
END;
CREATE TRIGGER sg_group_memberships_scim_delete AFTER DELETE ON group_memberships
WHEN OLD.assignment_source = 'scim' BEGIN
 INSERT INTO service_group_inputs(tenant_id, user_id, revision) VALUES (OLD.tenant_id, OLD.subject_id, 1) ON CONFLICT(tenant_id, user_id) DO UPDATE SET revision = service_group_inputs.revision + 1;
END;
CREATE TRIGGER sg_epoch_scim_groups_insert AFTER INSERT ON "groups"
WHEN NEW.kind = 'scim' BEGIN
 INSERT INTO service_group_epoch(tenant_id, revision) VALUES (NEW.tenant_id, 1) ON CONFLICT(tenant_id) DO UPDATE SET revision = service_group_epoch.revision + 1;
END;
CREATE TRIGGER sg_epoch_scim_groups_update AFTER UPDATE ON "groups"
WHEN (NEW.kind = 'scim') <> (OLD.kind = 'scim')
  OR (NEW.kind = 'scim' AND (NEW.id <> OLD.id OR NEW.lifecycle_state IS NOT OLD.lifecycle_state)) BEGIN
 INSERT INTO service_group_epoch(tenant_id, revision) VALUES (NEW.tenant_id, 1) ON CONFLICT(tenant_id) DO UPDATE SET revision = service_group_epoch.revision + 1;
END;
CREATE TRIGGER sg_epoch_scim_groups_delete AFTER DELETE ON "groups"
WHEN OLD.kind = 'scim' BEGIN
 INSERT INTO service_group_epoch(tenant_id, revision) VALUES (OLD.tenant_id, 1) ON CONFLICT(tenant_id) DO UPDATE SET revision = service_group_epoch.revision + 1;
END;

INSERT INTO service_group_epoch(tenant_id, revision)
SELECT tenant_id, 1 FROM service_group_catalog WHERE 1 = 1
ON CONFLICT(tenant_id) DO UPDATE SET revision = service_group_epoch.revision + 1;

-- =============================================================================
-- Consolidated from 018_remove_organizations.sql
-- =============================================================================
-- Migration: 018_remove_organizations.sql
-- Description: Organisations are removed; groups replace them (no backward compatibility, no data
--              conversion). Dropped:
--              - organizations, subject_org_membership, org_domain_mappings: tenant organisations,
--                their memberships and the e-mail-domain auto-join mappings. Joining by domain is
--                a dynamic group with a domain condition plus a role assignment to that group.
--              - user_roles and its sg_user_roles_* triggers: SCIM Groups write group_memberships
--                (assignment_source 'scim'); nothing reads user_roles any more.
--              - service_group_manual and its sg_service_group_manual_* triggers: manual
--                memberships are group_memberships rows with assignment_source 'manual'.
--              - roles.parent_role_id (no role inheritance), roles.hierarchy_level (grant_tier is
--                the only delegation guard) and roles.external_id (SCIM Groups no longer use
--                roles), with their indexes.
--              - tenant_invitations.org_id: an invitation joins a group (group_id, migration 016).
--              The input triggers of migration 017 also count 'manual' memberships (a service
--              group input again, read from group_memberships). Holds no personal data.
-- Author: @authrim
-- Date: 2026-11-27

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

DROP TRIGGER IF EXISTS sg_user_roles_insert;
DROP TRIGGER IF EXISTS sg_user_roles_update;
DROP TRIGGER IF EXISTS sg_user_roles_delete;
DROP TRIGGER IF EXISTS sg_service_group_manual_insert;
DROP TRIGGER IF EXISTS sg_service_group_manual_update;
DROP TRIGGER IF EXISTS sg_service_group_manual_delete;

DROP TABLE IF EXISTS user_roles;
DROP TABLE IF EXISTS service_group_manual;
DROP TABLE IF EXISTS org_domain_mappings;
DROP TABLE IF EXISTS subject_org_membership;
DROP TABLE IF EXISTS organizations;

DROP INDEX IF EXISTS idx_roles_hierarchy_level;
DROP INDEX IF EXISTS idx_roles_parent_role_id;
ALTER TABLE roles DROP COLUMN hierarchy_level;
ALTER TABLE roles DROP COLUMN parent_role_id;
ALTER TABLE roles DROP COLUMN external_id;

ALTER TABLE tenant_invitations DROP COLUMN org_id;

-- Manual memberships (group_memberships rows with assignment_source 'manual') are now a service
-- group input (member(<group>) reads them, as it read service_group_manual): the input triggers
-- of migration 017 bump the subject's revision for 'manual' rows as for 'scim' ones (same names,
-- same conditions). The epoch of every tenant with a service-group catalog is advanced once, so
-- results computed without the manual input are evaluated again.
DROP TRIGGER IF EXISTS sg_group_memberships_scim_insert;
DROP TRIGGER IF EXISTS sg_group_memberships_scim_update;
DROP TRIGGER IF EXISTS sg_group_memberships_scim_delete;
CREATE TRIGGER sg_group_memberships_scim_insert AFTER INSERT ON group_memberships
WHEN NEW.assignment_source IN ('scim', 'manual') BEGIN
 INSERT INTO service_group_inputs(tenant_id, user_id, revision) VALUES (NEW.tenant_id, NEW.subject_id, 1) ON CONFLICT(tenant_id, user_id) DO UPDATE SET revision = service_group_inputs.revision + 1;
END;
CREATE TRIGGER sg_group_memberships_scim_update AFTER UPDATE ON group_memberships
WHEN (NEW.assignment_source IN ('scim', 'manual') OR OLD.assignment_source IN ('scim', 'manual')) AND (
  NEW.assignment_source IS NOT OLD.assignment_source OR NEW.lifecycle_state IS NOT OLD.lifecycle_state
  OR NEW.starts_at IS NOT OLD.starts_at OR NEW.expires_at IS NOT OLD.expires_at
  OR NEW.stale_after IS NOT OLD.stale_after OR NEW.group_id IS NOT OLD.group_id
  OR NEW.subject_id IS NOT OLD.subject_id OR NEW.tenant_id IS NOT OLD.tenant_id) BEGIN
 INSERT INTO service_group_inputs(tenant_id, user_id, revision) VALUES (NEW.tenant_id, NEW.subject_id, 1) ON CONFLICT(tenant_id, user_id) DO UPDATE SET revision = service_group_inputs.revision + 1;
 INSERT INTO service_group_inputs(tenant_id, user_id, revision) SELECT OLD.tenant_id, OLD.subject_id, 1 WHERE OLD.subject_id IS NOT NEW.subject_id OR OLD.tenant_id IS NOT NEW.tenant_id ON CONFLICT(tenant_id, user_id) DO UPDATE SET revision = service_group_inputs.revision + 1;
END;
CREATE TRIGGER sg_group_memberships_scim_delete AFTER DELETE ON group_memberships
WHEN OLD.assignment_source IN ('scim', 'manual') BEGIN
 INSERT INTO service_group_inputs(tenant_id, user_id, revision) VALUES (OLD.tenant_id, OLD.subject_id, 1) ON CONFLICT(tenant_id, user_id) DO UPDATE SET revision = service_group_inputs.revision + 1;
END;

INSERT INTO service_group_epoch(tenant_id, revision)
SELECT tenant_id, 1 FROM service_group_catalog WHERE 1 = 1
ON CONFLICT(tenant_id) DO UPDATE SET revision = service_group_epoch.revision + 1;

-- =============================================================================
-- Down Migration (Rollback) - not provided
-- =============================================================================
-- The dropped tables and columns held organisation data that is not carried over; recreating
-- them would not restore their contents.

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
--              validity of the two (idx_relationships_unique would refuse
--              the update). Holds no personal data beyond what the rows already hold.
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
     ELSE MAX(expires_at, (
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

-- =============================================================================
-- Down Migration (Rollback) - COMMENTED OUT
-- =============================================================================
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
-- Description: The resource registry of self-contract Check API requests (an end-user access
--              token asks only "may I do <action> on <type>:<id>"; what the resource is, is looked
--              up here, never taken from the request).
--              - check_resource_types: a tenant's settings for one resource type, kept by its
--                administrators (Admin API /api/admin/check-resource-types). relations_json maps
--                an action to the ReBAC relation that grants it on a resource of the type
--                ({"read":"viewer","write":"editor"}); an action it does not name has no relation.
--              - check_resources: what the tenant's application server has registered about one
--                resource (Check API /api/check/resources, with a chk_ key allowed the
--                `resources` operation): its owner, its group and its attributes (a JSON object,
--                at most 8 KiB). owner_id and group_id are the server's claim: their existence
--                is not checked. A row is replaced whole on every write.
--              check_resource_types.row_token is a random id given when the row is inserted (a
--              row deleted and inserted again gets another); revision counts the writes of the
--              row. An Admin API write is conditional on both as it read them, after the change
--              has been recorded in the admin audit log. created_at and updated_at are
--              UNIX milliseconds.
--              The primary keys cover every lookup (one resource, or one tenant's resources of
--              one type in id order). Holds no personal data beyond the ids and attributes the
--              application chooses to register.
-- Author: @authrim
-- Date: 2026-11-28

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

CREATE TABLE check_resource_types (
  tenant_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  relations_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(relations_json)),
  row_token TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, resource_type)
);

CREATE TABLE check_resources (
  tenant_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  owner_id TEXT,
  group_id TEXT,
  attributes_json TEXT CHECK (attributes_json IS NULL OR json_valid(attributes_json)),
  updated_at INTEGER NOT NULL,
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

CREATE TABLE consent_history_canonical (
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
  created_at INTEGER NOT NULL,
  metadata_json TEXT
);
INSERT INTO consent_history_canonical (id, tenant_id, user_id, client_id, action, scopes_before, scopes_after, privacy_policy_version, tos_version, ip_address_hash, user_agent, created_at, metadata_json) SELECT id, tenant_id, user_id, client_id, action, scopes_before, scopes_after, privacy_policy_version, tos_version, ip_address_hash, user_agent, created_at, metadata_json FROM consent_history;
DROP TABLE consent_history;
ALTER TABLE consent_history_canonical RENAME TO consent_history;
CREATE INDEX idx_consent_history_action ON consent_history(action, created_at);
CREATE INDEX idx_consent_history_client ON consent_history(client_id, created_at);
CREATE INDEX idx_consent_history_tenant ON consent_history(tenant_id, created_at);
CREATE INDEX idx_consent_history_user ON consent_history(user_id, created_at);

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
