-- Step 2-B.2a: Consolidate Canonical Identity in Core (PostgreSQL / Aurora DSQL parity).

ALTER TABLE public.identity_subjects ADD COLUMN locale text;
ALTER TABLE public.identity_subjects ADD COLUMN zoneinfo text;
ALTER TABLE public.identity_subjects ADD COLUMN profile_json text DEFAULT '{}'::text NOT NULL
  CONSTRAINT identity_subjects_profile_json_check CHECK ((jsonb_typeof((profile_json)::jsonb) = 'object'::text));
ALTER TABLE public.identity_subjects ADD COLUMN provenance_json text DEFAULT '{}'::text NOT NULL
  CONSTRAINT identity_subjects_provenance_json_check CHECK ((jsonb_typeof((provenance_json)::jsonb) = 'object'::text));
ALTER TABLE public.identity_subjects ADD COLUMN version bigint DEFAULT 1 NOT NULL
  CONSTRAINT identity_subjects_version_check CHECK ((version >= 1));

ALTER TABLE public.identity_accounts ADD COLUMN password_hash text;
ALTER TABLE public.identity_accounts ADD COLUMN external_id text COLLATE "C";
ALTER TABLE public.identity_accounts ADD COLUMN email_verified bigint DEFAULT 0 NOT NULL
  CONSTRAINT identity_accounts_email_verified_check CHECK ((email_verified = ANY (ARRAY[(0)::bigint, (1)::bigint])));
ALTER TABLE public.identity_accounts ADD COLUMN phone_number_verified bigint DEFAULT 0 NOT NULL
  CONSTRAINT identity_accounts_phone_number_verified_check CHECK ((phone_number_verified = ANY (ARRAY[(0)::bigint, (1)::bigint])));
ALTER TABLE public.identity_accounts ADD COLUMN legal_hold_active bigint DEFAULT 0 NOT NULL
  CONSTRAINT identity_accounts_legal_hold_active_check CHECK ((legal_hold_active = ANY (ARRAY[(0)::bigint, (1)::bigint])));
ALTER TABLE public.identity_accounts ADD COLUMN pii_field_keys_json text DEFAULT '[]'::text NOT NULL
  CONSTRAINT identity_accounts_pii_field_keys_json_check CHECK ((jsonb_typeof((pii_field_keys_json)::jsonb) = 'array'::text));
ALTER TABLE public.identity_accounts ADD COLUMN custom_fields_json text DEFAULT '{}'::text NOT NULL
  CONSTRAINT identity_accounts_custom_fields_json_check CHECK ((jsonb_typeof((custom_fields_json)::jsonb) = 'object'::text));
ALTER TABLE public.identity_accounts ADD COLUMN registration_pending_flow text
  CONSTRAINT identity_accounts_registration_pending_flow_check CHECK (((registration_pending_flow IS NULL) OR (registration_pending_flow = ANY (ARRAY['email_code'::text, 'passkey'::text]))));
ALTER TABLE public.identity_accounts ADD COLUMN registration_pending_created_at bigint;
ALTER TABLE public.identity_accounts ADD COLUMN registration_pending_expires_at bigint;
ALTER TABLE public.identity_accounts ADD COLUMN agent_config_json text;
ALTER TABLE public.identity_accounts ADD COLUMN support_context_json text;
ALTER TABLE public.identity_accounts ADD COLUMN suspended_at bigint;
ALTER TABLE public.identity_accounts ADD COLUMN suspended_until bigint;
ALTER TABLE public.identity_accounts ADD COLUMN locked_at bigint;
ALTER TABLE public.identity_accounts ADD COLUMN locked_until bigint;
ALTER TABLE public.identity_accounts ADD COLUMN version bigint DEFAULT 1 NOT NULL
  CONSTRAINT identity_accounts_version_check CHECK ((version >= 1));

CREATE INDEX idx_identity_accounts_external
  ON public.identity_accounts USING btree (tenant_id, external_id)
  WHERE (external_id IS NOT NULL);

CREATE INDEX idx_identity_accounts_registration_pending
  ON public.identity_accounts USING btree (tenant_id, registration_pending_created_at, registration_pending_expires_at, user_id)
  WHERE (registration_pending_expires_at IS NOT NULL);

DROP TABLE IF EXISTS public.profile_attribute_values;
DROP TABLE IF EXISTS public.profiles;
DROP TABLE IF EXISTS public.structured_attribute_values;
DROP TABLE IF EXISTS public.value_provenance;
DROP TABLE IF EXISTS public.user_custom_fields;
DROP TABLE IF EXISTS public.account_registration_pending;

DROP FUNCTION IF EXISTS public.authrim_account_webhook_profile_attribute_values_delete();
DROP FUNCTION IF EXISTS public.authrim_account_webhook_profile_attribute_values_insert();
DROP FUNCTION IF EXISTS public.authrim_account_webhook_profile_attribute_values_update();
DROP FUNCTION IF EXISTS public.authrim_account_webhook_profiles_delete();
DROP FUNCTION IF EXISTS public.authrim_account_webhook_profiles_insert();
DROP FUNCTION IF EXISTS public.authrim_account_webhook_profiles_update();
DROP FUNCTION IF EXISTS public.authrim_account_webhook_user_custom_fields_delete();
DROP FUNCTION IF EXISTS public.authrim_account_webhook_user_custom_fields_insert();
DROP FUNCTION IF EXISTS public.authrim_account_webhook_user_custom_fields_update();
DROP FUNCTION IF EXISTS public.sg_user_custom_fields_delete_fn();
DROP FUNCTION IF EXISTS public.sg_user_custom_fields_insert_fn();
DROP FUNCTION IF EXISTS public.sg_user_custom_fields_update_fn();
