-- Step 2-B.1: Rename identity_accounts.legacy_user_id to user_id and update trigger functions/index.



ALTER TABLE public.identity_accounts RENAME COLUMN legacy_user_id TO user_id;

DROP INDEX IF EXISTS public.idx_identity_accounts_legacy_user;

CREATE INDEX idx_identity_accounts_user ON public.identity_accounts USING btree (tenant_id, user_id);

DROP INDEX IF EXISTS public.idx_identity_accounts_primary_subject;

CREATE INDEX idx_identity_accounts_primary_subject ON public.identity_accounts USING btree (tenant_id, primary_subject_id, account_type);



CREATE OR REPLACE FUNCTION public.account_webhook_guest_retention_fn() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.updated', 'guest', 'account', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.tenant_id = NEW.tenant_id AND a.user_id = NEW.user_id AND a.account_type = 'user' AND a.registration_state = 'guest' AND a.directory_publication_state = 'active' AND a.lifecycle_state NOT IN ('deleting', 'deleted') AND NEW.phase IN ('active', 'upgrading') AND (NEW.deletion_due_at IS DISTINCT FROM OLD.deletion_due_at OR NEW.upgrade_hold_until IS DISTINCT FROM OLD.upgrade_hold_until OR NEW.policy_version IS DISTINCT FROM OLD.policy_version);
RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_account_webhook_contact_points_delete() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.updated', a.registration_state, NULL, 'contact', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.tenant_id = OLD.tenant_id AND a.id = OLD.account_id AND a.directory_publication_state = 'active' AND a.lifecycle_state NOT IN ('deleted', 'deleting'));
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.updated', a.registration_state, NULL, 'contact', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.tenant_id = OLD.tenant_id AND a.primary_subject_id = OLD.subject_id AND a.id IS DISTINCT FROM OLD.account_id AND a.directory_publication_state = 'active' AND a.lifecycle_state NOT IN ('deleted', 'deleting'));
RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_account_webhook_contact_points_insert() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.updated', a.registration_state, NULL, 'contact', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.tenant_id = NEW.tenant_id AND a.id = NEW.account_id AND a.directory_publication_state = 'active' AND a.lifecycle_state NOT IN ('deleted', 'deleting'));
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.updated', a.registration_state, NULL, 'contact', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.tenant_id = NEW.tenant_id AND a.primary_subject_id = NEW.subject_id AND a.id IS DISTINCT FROM NEW.account_id AND a.directory_publication_state = 'active' AND a.lifecycle_state NOT IN ('deleted', 'deleting'));
RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_account_webhook_contact_points_update() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.updated', a.registration_state, NULL, 'contact', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.tenant_id = NEW.tenant_id AND a.id = NEW.account_id AND a.directory_publication_state = 'active' AND a.lifecycle_state NOT IN ('deleted', 'deleting'));
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.updated', a.registration_state, NULL, 'contact', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.tenant_id = NEW.tenant_id AND a.primary_subject_id = NEW.subject_id AND a.id IS DISTINCT FROM NEW.account_id AND a.directory_publication_state = 'active' AND a.lifecycle_state NOT IN ('deleted', 'deleting'));
RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_account_webhook_created_activate() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.created', a.registration_state, NULL, NULL, __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.id = NEW.id AND a.tenant_id = NEW.tenant_id AND (OLD.directory_publication_state <> 'active' AND NEW.directory_publication_state = 'active' AND OLD.directory_publication_state <> 'disabled'));
RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_account_webhook_created_insert() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.created', a.registration_state, NULL, NULL, __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.id = NEW.id AND a.tenant_id = NEW.tenant_id AND (NEW.directory_publication_state = 'active'));
RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_account_webhook_deleted() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.deleted', a.registration_state, NULL, NULL, __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.id = NEW.id AND a.tenant_id = NEW.tenant_id AND (NEW.lifecycle_state = 'deleted' AND OLD.lifecycle_state <> 'deleted'));
RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_account_webhook_guest_committed() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.registration.changed', 'registered', 'guest', 'registration_state', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.tenant_id = NEW.tenant_id AND a.user_id = NEW.user_id AND OLD.phase = 'upgrading' AND NEW.phase = 'registered' AND a.registration_state = 'registered');
RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_account_webhook_profile_attribute_values_delete() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.updated', a.registration_state, NULL, 'profile', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.tenant_id = OLD.tenant_id AND a.primary_subject_id = (SELECT p.subject_id FROM profiles p WHERE p.id = OLD.profile_id AND p.tenant_id = OLD.tenant_id) AND a.directory_publication_state = 'active' AND a.lifecycle_state NOT IN ('deleted', 'deleting'));
RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_account_webhook_profile_attribute_values_insert() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.updated', a.registration_state, NULL, 'profile', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.tenant_id = NEW.tenant_id AND a.primary_subject_id = (SELECT p.subject_id FROM profiles p WHERE p.id = NEW.profile_id AND p.tenant_id = NEW.tenant_id) AND a.directory_publication_state = 'active' AND a.lifecycle_state NOT IN ('deleted', 'deleting'));
RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_account_webhook_profile_attribute_values_update() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.updated', a.registration_state, NULL, 'profile', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.tenant_id = NEW.tenant_id AND a.primary_subject_id = (SELECT p.subject_id FROM profiles p WHERE p.id = NEW.profile_id AND p.tenant_id = NEW.tenant_id) AND a.directory_publication_state = 'active' AND a.lifecycle_state NOT IN ('deleted', 'deleting'));
RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_account_webhook_profiles_delete() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.updated', a.registration_state, NULL, 'profile', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.tenant_id = OLD.tenant_id AND (a.primary_subject_id = OLD.subject_id) AND a.directory_publication_state = 'active' AND a.lifecycle_state NOT IN ('deleted', 'deleting'));
RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_account_webhook_profiles_insert() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.updated', a.registration_state, NULL, 'profile', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.tenant_id = NEW.tenant_id AND (a.primary_subject_id = NEW.subject_id) AND a.directory_publication_state = 'active' AND a.lifecycle_state NOT IN ('deleted', 'deleting'));
RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_account_webhook_profiles_update() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.updated', a.registration_state, NULL, 'profile', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.tenant_id = NEW.tenant_id AND (a.primary_subject_id = NEW.subject_id) AND a.directory_publication_state = 'active' AND a.lifecycle_state NOT IN ('deleted', 'deleting'));
RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_account_webhook_registration() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.registration.changed', a.registration_state, OLD.registration_state, 'registration_state', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.id = NEW.id AND a.tenant_id = NEW.tenant_id AND (OLD.registration_state <> NEW.registration_state AND (NEW.registration_state = 'guest' OR NOT EXISTS (SELECT 1 FROM guest_account_lifecycle g WHERE g.tenant_id = NEW.tenant_id AND g.user_id = NEW.user_id AND g.phase <> 'registered'))));
RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_account_webhook_updated() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.updated', a.registration_state, NULL, 'account', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.id = NEW.id AND a.tenant_id = NEW.tenant_id AND (NEW.lifecycle_state NOT IN ('deleted', 'deleting') AND OLD.directory_publication_state = 'active' AND NEW.registration_state = OLD.registration_state AND (NEW.lifecycle_state IS DISTINCT FROM OLD.lifecycle_state OR NEW.display_label IS DISTINCT FROM OLD.display_label OR NEW.metadata_json IS DISTINCT FROM OLD.metadata_json)));
RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_account_webhook_user_custom_fields_delete() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.updated', a.registration_state, NULL, 'custom_profile', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.tenant_id = OLD.tenant_id AND (a.user_id = OLD.user_id) AND a.directory_publication_state = 'active' AND a.lifecycle_state NOT IN ('deleted', 'deleting'));
RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_account_webhook_user_custom_fields_insert() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.updated', a.registration_state, NULL, 'custom_profile', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.tenant_id = NEW.tenant_id AND (a.user_id = NEW.user_id) AND a.directory_publication_state = 'active' AND a.lifecycle_state NOT IN ('deleted', 'deleting'));
RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_account_webhook_user_custom_fields_update() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
INSERT INTO account_webhook_outbox (id, tenant_id, user_id, event_type, registration_state, previous_registration_state, changed_field, occurred_at) SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.tenant_id, a.user_id, 'account.updated', a.registration_state, NULL, 'custom_profile', __AUTHRIM_NOW_EPOCH_MILLISECONDS__ FROM identity_accounts a WHERE a.account_type = 'user' AND a.user_id IS NOT NULL AND (a.tenant_id = NEW.tenant_id AND (a.user_id = NEW.user_id) AND a.directory_publication_state = 'active' AND a.lifecycle_state NOT IN ('deleted', 'deleting'));
RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_guest_core_boundary_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE route JSONB;
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.phase IN ('deleting','deleted') THEN
      RAISE EXCEPTION 'guest_erasure_lifecycle_immutable';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='UPDATE' AND (
    (OLD.phase='deleted' AND NEW.phase<>'deleted')
    OR (OLD.phase='deleting' AND NEW.phase NOT IN ('deleting','deleted'))
    OR (OLD.phase IN ('deleting','deleted') AND (
      NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.user_id IS DISTINCT FROM OLD.user_id
      OR NEW.deletion_operation_id IS DISTINCT FROM OLD.deletion_operation_id
      OR NEW.deletion_started_at_ms IS DISTINCT FROM OLD.deletion_started_at_ms)))
  THEN RAISE EXCEPTION 'guest_erasure_lifecycle_immutable'; END IF;
  IF TG_OP='UPDATE' AND OLD.phase IN ('deleting','deleted')
    AND NEW.deletion_route_json IS DISTINCT FROM OLD.deletion_route_json AND NOT COALESCE(
      OLD.phase='deleting' AND NEW.phase='deleting'
      AND authrim_guest_erasure_json(OLD.deletion_route_json)#>>'{execution,phase}'='accepted'
      AND authrim_guest_erasure_json(NEW.deletion_route_json)#>>'{execution,phase}'='erasure_started'
      AND (authrim_guest_erasure_json(OLD.deletion_route_json)-'execution')=
        (authrim_guest_erasure_json(NEW.deletion_route_json)-'execution'),FALSE)
  THEN RAISE EXCEPTION 'guest_erasure_lifecycle_immutable'; END IF;
  -- Ordinary enrollment/upgrades do not start a source freeze or upgrade shared locks.
  IF NEW.phase NOT IN ('deleting','deleted') THEN RETURN NEW; END IF;
  UPDATE guest_core_mutation_epoch SET revision=revision+1 WHERE id=1;
  IF NOT FOUND THEN RAISE EXCEPTION 'guest_core_admission_unavailable'; END IF;
  route:=authrim_guest_erasure_json(NEW.deletion_route_json);
  IF NEW.phase IN ('deleting','deleted') AND route#>>'{execution,phase}'='erasure_started'
    AND EXISTS (SELECT 1 FROM legal_holds h JOIN identity_accounts a
      ON a.tenant_id=h.tenant_id AND a.id=h.subject_id
      WHERE a.tenant_id=NEW.tenant_id AND a.user_id=NEW.user_id
        AND h.subject_type='account' AND h.state='active')
  THEN RAISE EXCEPTION 'guest_erasure_legal_hold_active'; END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_guest_core_hold_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- Both admission paths write this row before evaluating the opposite boundary.
  UPDATE guest_core_mutation_epoch SET revision=revision+1 WHERE id=1;
  IF NOT FOUND THEN RAISE EXCEPTION 'guest_core_admission_unavailable'; END IF;
  IF NEW.subject_type='account' AND NEW.state='active' AND EXISTS (
    SELECT 1 FROM identity_accounts a JOIN guest_account_lifecycle g
      ON g.tenant_id=a.tenant_id AND g.user_id=a.user_id
    CROSS JOIN LATERAL (SELECT authrim_guest_erasure_json(g.deletion_route_json) AS route) document
    WHERE a.tenant_id=NEW.tenant_id AND a.id=NEW.subject_id
      AND (g.phase='deleted' OR (g.phase='deleting' AND NOT COALESCE(
        document.route->'schemaVersion'='2'::jsonb AND document.route->>'operationId'=g.deletion_operation_id
        AND document.route->>'accountId'=a.id
        AND document.route#>>'{execution,phase}'='accepted',FALSE)))
  ) THEN RAISE EXCEPTION 'guest_erasure_hold_admission_blocked'; END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.authrim_guest_core_page_permitted(p_tenant text, p_user text, p_table text, p_id text) RETURNS boolean
    LANGUAGE sql
    AS $$
  SELECT EXISTS (
    SELECT 1 FROM guest_account_lifecycle g
    JOIN identity_accounts a ON a.tenant_id=g.tenant_id AND a.user_id=g.user_id
    JOIN guest_deletion_audit_outbox task ON task.tenant_id=g.tenant_id AND task.user_id=g.user_id
      AND task.operation_id=g.deletion_operation_id
    CROSS JOIN LATERAL (SELECT authrim_guest_erasure_json(g.deletion_route_json) AS route,
      authrim_guest_erasure_json(task.execution_progress_json) AS progress) document
    WHERE g.tenant_id=p_tenant AND g.user_id=p_user AND g.phase IN ('deleting','deleted')
      AND task.status IN ('pending','retry')
      AND document.route->'schemaVersion'='2'::jsonb
      AND document.route->>'operationId'=g.deletion_operation_id
      AND document.route->>'tenantId'=g.tenant_id AND document.route->>'userId'=g.user_id
      AND document.route->>'accountId'=a.id
      AND document.route->'accountRouteGeneration'=to_jsonb(a.account_route_generation)
      AND document.route->>'completionAuditId'=task.audit_id
      AND document.route#>>'{execution,phase}'='erasure_started'
      AND EXISTS (SELECT 1 FROM account_legal_hold_states authority
        WHERE authority.tenant_id=a.tenant_id AND authority.account_id=a.id
          AND authority.projection_state='inactive' AND authority.active_hold_id IS NULL)
      AND NOT EXISTS (SELECT 1 FROM legal_holds h WHERE h.tenant_id=a.tenant_id
        AND h.subject_type='account' AND h.subject_id=a.id AND h.state='active')
      AND document.progress->'schemaVersion'='1'::jsonb
      AND jsonb_typeof(document.progress->'revision')='number'
      AND (document.progress->>'revision')::numeric>0
      AND document.progress#>>'{corePermit,table}'=p_table
      AND document.progress->>'stage'=CASE p_table
        WHEN 'passkeys' THEN 'drain_passkeys' WHEN 'guest_devices' THEN 'drain_guest_devices'
        WHEN 'identity_accounts' THEN 'final_core' ELSE NULL END
      AND jsonb_typeof(document.progress#>'{corePermit,ids}')='array'
      AND jsonb_array_length(CASE WHEN jsonb_typeof(document.progress#>'{corePermit,ids}')='array'
        THEN document.progress#>'{corePermit,ids}' ELSE '[]'::jsonb END) BETWEEN 1 AND 16
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(document.progress#>'{corePermit,ids}')='array'
          THEN document.progress#>'{corePermit,ids}' ELSE '[]'::jsonb END) AS key(value)
        WHERE jsonb_typeof(key.value)='string' AND octet_length(key.value#>>'{}') BETWEEN 1 AND 256
          AND key.value#>>'{}'=p_id)
  );
$$;

CREATE OR REPLACE FUNCTION public.authrim_guest_core_source_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  old_row JSONB;
  new_row JSONB;
  user_column TEXT;
  frozen BOOLEAN;
  permitted BOOLEAN;
BEGIN
  user_column:=CASE WHEN TG_TABLE_NAME='identity_accounts' THEN 'user_id' ELSE 'user_id' END;
  IF TG_OP<>'INSERT' THEN old_row:=to_jsonb(OLD); END IF;
  IF TG_OP<>'DELETE' THEN new_row:=to_jsonb(NEW); END IF;
  IF TG_TABLE_NAME='identity_accounts' AND (TG_OP<>'UPDATE' OR
    (new_row-ARRAY['display_label','metadata_json','updated_at']) IS DISTINCT FROM
      (old_row-ARRAY['display_label','metadata_json','updated_at'])) THEN
    -- Owner/status changes invalidate current-source proofs. Ordinary metadata writes
    -- retain shared admission, without serializing all unrelated profile updates.
    UPDATE guest_core_mutation_epoch SET revision=revision+1 WHERE id=1;
  ELSE
    PERFORM revision FROM guest_core_mutation_epoch WHERE id=1 FOR SHARE;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'guest_core_admission_unavailable'; END IF;
  SELECT EXISTS (SELECT 1 FROM guest_account_lifecycle g WHERE g.phase IN ('deleting','deleted')
    AND ((g.tenant_id=old_row->>'tenant_id' AND g.user_id=old_row->>user_column)
      OR (g.tenant_id=new_row->>'tenant_id' AND g.user_id=new_row->>user_column))) INTO frozen;
  IF frozen THEN
    permitted:=TG_OP<>'INSERT' AND authrim_guest_core_page_permitted(
      old_row->>'tenant_id',old_row->>user_column,TG_TABLE_NAME,old_row->>'id');
    IF TG_OP='UPDATE' THEN
      permitted:=permitted AND new_row->>'id'=old_row->>'id'
        AND new_row->>'tenant_id'=old_row->>'tenant_id'
        AND new_row->>user_column IS NOT DISTINCT FROM old_row->>user_column;
      IF TG_TABLE_NAME='identity_accounts' THEN
        permitted:=permitted
          AND (new_row-ARRAY['display_label','metadata_json','lifecycle_state','deleted_at',
            'updated_at','directory_publication_state'])=
            (old_row-ARRAY['display_label','metadata_json','lifecycle_state','deleted_at',
            'updated_at','directory_publication_state'])
          AND new_row->>'lifecycle_state' IN ('deleting','deleted')
          AND (new_row->>'display_label' IS NULL OR new_row->'display_label'=old_row->'display_label')
          AND (new_row->>'metadata_json' IS NULL OR new_row->'metadata_json'=old_row->'metadata_json');
        -- Allow the exact monotone B transition and its directory-disable effect.
        permitted:=permitted OR (
          (new_row-ARRAY['lifecycle_state','updated_at','deleted_at','directory_publication_state'])=
            (old_row-ARRAY['lifecycle_state','updated_at','deleted_at','directory_publication_state'])
          AND new_row->>'lifecycle_state'='deleting' AND old_row->>'lifecycle_state'<>'deleted'
          AND (new_row->>'directory_publication_state'=old_row->>'directory_publication_state'
            OR new_row->>'directory_publication_state'='disabled')
          AND (old_row->>'deleted_at' IS NULL OR new_row->'deleted_at'=old_row->'deleted_at')
          AND (new_row->>'updated_at')::bigint >= (old_row->>'updated_at')::bigint
          AND EXISTS (SELECT 1 FROM guest_account_lifecycle g
            JOIN guest_deletion_audit_outbox task ON task.tenant_id=g.tenant_id AND task.user_id=g.user_id
              AND task.operation_id=g.deletion_operation_id
            CROSS JOIN LATERAL (SELECT authrim_guest_erasure_json(g.deletion_route_json) AS route) document
            WHERE g.tenant_id=old_row->>'tenant_id' AND g.user_id=old_row->>'user_id'
              AND g.phase='deleting' AND task.status IN ('pending','retry')
              AND document.route->'schemaVersion'='2'::jsonb
              AND document.route->>'operationId'=g.deletion_operation_id
              AND document.route#>>'{execution,phase}'='erasure_started'
              AND document.route->>'accountId'=old_row->>'id'
              AND document.route->'accountRouteGeneration'=old_row->'account_route_generation'
              AND document.route->>'completionAuditId'=task.audit_id
              AND EXISTS (SELECT 1 FROM account_legal_hold_states authority
                WHERE authority.tenant_id=g.tenant_id AND authority.account_id=old_row->>'id'
                  AND authority.projection_state='inactive' AND authority.active_hold_id IS NULL))
          AND NOT EXISTS (SELECT 1 FROM legal_holds h WHERE h.tenant_id=old_row->>'tenant_id'
            AND h.subject_type='account' AND h.subject_id=old_row->>'id' AND h.state='active')
        );
      END IF;
    END IF;
    IF NOT COALESCE(permitted,FALSE) THEN RAISE EXCEPTION 'guest_erasure_mutation_blocked'; END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.sg_contact_points_delete_fn() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN
 INSERT INTO service_group_inputs(tenant_id, user_id, revision) SELECT OLD.tenant_id, (SELECT user_id FROM identity_accounts WHERE id = OLD.account_id AND tenant_id = OLD.tenant_id), 1 WHERE (OLD.account_id IS NOT NULL) AND (SELECT user_id FROM identity_accounts WHERE id = OLD.account_id AND tenant_id = OLD.tenant_id) IS NOT NULL ON CONFLICT(tenant_id, user_id) DO UPDATE SET revision = service_group_inputs.revision + 1;
 RETURN OLD; END; $$;

CREATE OR REPLACE FUNCTION public.sg_contact_points_insert_fn() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN
 INSERT INTO service_group_inputs(tenant_id, user_id, revision) SELECT NEW.tenant_id, (SELECT user_id FROM identity_accounts WHERE id = NEW.account_id AND tenant_id = NEW.tenant_id), 1 WHERE (NEW.account_id IS NOT NULL) AND (SELECT user_id FROM identity_accounts WHERE id = NEW.account_id AND tenant_id = NEW.tenant_id) IS NOT NULL ON CONFLICT(tenant_id, user_id) DO UPDATE SET revision = service_group_inputs.revision + 1;
 RETURN NEW; END; $$;

CREATE OR REPLACE FUNCTION public.sg_contact_points_update_fn() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN
 INSERT INTO service_group_inputs(tenant_id, user_id, revision) SELECT NEW.tenant_id, (SELECT user_id FROM identity_accounts WHERE id = NEW.account_id AND tenant_id = NEW.tenant_id), 1 WHERE (NEW.account_id IS NOT NULL) AND (SELECT user_id FROM identity_accounts WHERE id = NEW.account_id AND tenant_id = NEW.tenant_id) IS NOT NULL ON CONFLICT(tenant_id, user_id) DO UPDATE SET revision = service_group_inputs.revision + 1;
 RETURN NEW; END; $$;

CREATE OR REPLACE FUNCTION public.sg_identity_accounts_delete_fn() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN
 INSERT INTO service_group_inputs(tenant_id, user_id, revision) SELECT OLD.tenant_id, OLD.user_id, 1 WHERE (OLD.user_id IS NOT NULL) AND OLD.user_id IS NOT NULL ON CONFLICT(tenant_id, user_id) DO UPDATE SET revision = service_group_inputs.revision + 1;
 RETURN OLD; END; $$;

CREATE OR REPLACE FUNCTION public.sg_identity_accounts_insert_fn() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN
 INSERT INTO service_group_inputs(tenant_id, user_id, revision) SELECT NEW.tenant_id, NEW.user_id, 1 WHERE (NEW.user_id IS NOT NULL) AND NEW.user_id IS NOT NULL ON CONFLICT(tenant_id, user_id) DO UPDATE SET revision = service_group_inputs.revision + 1;
 RETURN NEW; END; $$;

CREATE OR REPLACE FUNCTION public.sg_identity_accounts_update_fn() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN
 INSERT INTO service_group_inputs(tenant_id, user_id, revision) SELECT NEW.tenant_id, NEW.user_id, 1 WHERE (NEW.user_id IS NOT NULL) AND NEW.user_id IS NOT NULL ON CONFLICT(tenant_id, user_id) DO UPDATE SET revision = service_group_inputs.revision + 1;
 RETURN NEW; END; $$;

