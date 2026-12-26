/**
 * Every code the tenant actions (`tenant-bootstrap`, `tenant-enable`, `tenant-status`) can name:
 * as the failure of an action (`aws_database_maintenance_failed:<action>:<code>`) or as the
 * `readiness` of `tenant-status`. The guided setup scripts recognise each of these
 * (scripts/setup-guided-maintenance.mjs) and the setup tool words each of them
 * (packages/setup); tenant-action-codes.test.ts keeps this list, the sources and both in step.
 * Written out as literals so that a reader of this file (packages/setup's own test) needs no
 * TypeScript.
 */
import type { KeyManagerStateEnvelopeErrorCode } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import type { KeyStateOperationErrorCode } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-operations';
import type { KeyStateStoreErrorCode } from '../keys/key-state-store';

/** A list of `T` that names every member of `T` (a member missing is a type error). */
function every<T extends string>() {
  return <const L extends readonly T[]>(
    list: L & ([Exclude<T, L[number]>] extends [never] ? unknown : never)
  ): L => list;
}

/** The readiness codes (src/tenant/tenant-readiness.ts), in the order they are checked. */
export const AWS_TENANT_READINESS_CODES = [
  'aws_end_user_grants_invalid',
  'aws_settings_reader_grants_invalid',
  'aws_end_user_grants_pii_invalid',
  'aws_end_user_grants_core_publication_invalid',
  'aws_end_user_grants_lookup_publication_invalid',
  'aws_end_user_grants_identity_mapping_reader_invalid',
  'aws_end_user_grants_identity_mapping_review_writer_invalid',
  'aws_tenant_runtime_ports_unavailable',
  'aws_runtime_schema_incomplete',
  'aws_runtime_schema_legacy_function',
  'oidc_protocol_surface_invalid',
  'token_family_id_invalid',
  'aws_tenant_deployment_mismatch',
  'tenant_phase_unavailable',
  'aws_login_ui_single_tenant_required',
  'signing_keys_unavailable',
  'aws_tenant_sign_in_secret_unavailable',
  'aws_region_shard_unavailable',
  'aws_tenant_settings_unavailable',
  'aws_passkey_settings_missing',
  'aws_passkey_settings_invalid',
  'aws_passkey_method_disabled',
  'aws_login_methods_unsupported',
  'aws_external_providers_unsupported',
  'aws_human_verification_unsupported',
  'aws_login_flow_feature_disabled',
  'aws_login_ui_lite_mode_unsupported',
  'aws_registration_unsupported',
  'aws_refresh_token_lifetime_unsupported',
  'aws_par_required_policy_unsupported',
  'aws_login_ui_profile_unsupported',
  'aws_login_flow_profile_unsupported',
  'aws_login_flow_assignment_missing',
  'aws_login_flow_version_missing',
  'aws_login_client_unavailable',
  'aws_login_client_channel_unavailable',
  'aws_login_client_channels_invalid',
  'aws_login_origin_unavailable',
  'aws_event_webhooks_unsupported',
  'aws_event_internal_handlers_unsupported',
  'aws_event_policy_unavailable',
  'aws_tenant_identity_mapping_dependency_unavailable',
  // Any other failure of a readiness run.
  'aws_tenant_readiness_failed',
  // The serving runtime's answer for a tenant that is not enabled (src/tenant/tenant-phase.ts).
  'tenant_bootstrap_incomplete',
] as const;

/** The tenant actions' own refusals (TenantBootstrapError). */
export const AWS_TENANT_BOOTSTRAP_CODES = [
  'aws_tenant_bootstrap_fresh_only',
  'aws_tenant_bootstrap_prerequisites_missing',
  'aws_tenant_bootstrap_invalid',
  'aws_tenant_bootstrap_state_invalid',
  'aws_tenant_bootstrap_conflict',
  'aws_tenant_bootstrap_incomplete',
  'aws_tenant_bootstrap_settings_refused',
  'aws_tenant_layout_immutable',
  'aws_tenant_region_shard_immutable',
  'aws_tenant_login_flow_invalid',
] as const;

/**
 * The signing-key refusals (maintenance/signing-keys.ts, and the handler's check of the KMS key):
 * named by the signing-key actions, and passed on by `tenant-bootstrap`, which creates the keys.
 */
export const AWS_TENANT_SIGNING_KEY_CODES = [
  'aws_signing_keys_kms_key_not_configured',
  'aws_signing_keys_invalid_input',
  'aws_signing_keys_not_initialized',
  'aws_signing_keys_tenant_not_found',
  'aws_signing_keys_conflict',
  'aws_signing_keys_state_row_mismatch',
  ...every<`aws_signing_keys_store_${KeyStateStoreErrorCode}`>()([
    'aws_signing_keys_store_invalid_input',
    'aws_signing_keys_store_row_invalid',
  ]),
  ...every<`aws_signing_keys_operation_${KeyStateOperationErrorCode}`>()([
    'aws_signing_keys_operation_invalid_input',
    'aws_signing_keys_operation_no_active_key',
    'aws_signing_keys_operation_key_cap_exceeded',
    'aws_signing_keys_operation_tombstone_cap_exceeded',
    'aws_signing_keys_operation_transition_not_allowed',
  ]),
  ...every<`aws_signing_keys_state_${KeyManagerStateEnvelopeErrorCode}`>()([
    'aws_signing_keys_state_envelope_invalid',
    'aws_signing_keys_state_unsupported_kind',
    'aws_signing_keys_state_unsupported_version',
    'aws_signing_keys_state_tenant_mismatch',
    'aws_signing_keys_state_data_key_invalid',
    'aws_signing_keys_state_decrypt_failed',
    'aws_signing_keys_state_snapshot_invalid',
    'aws_signing_keys_state_digest_mismatch',
    'aws_signing_keys_state_revision_mismatch',
  ]),
] as const;

/** Every code a tenant action, a signing-key action or the tenant readiness can name. */
export const AWS_TENANT_ACTION_CODES: readonly string[] = [
  ...AWS_TENANT_READINESS_CODES,
  ...AWS_TENANT_BOOTSTRAP_CODES,
  ...AWS_TENANT_SIGNING_KEY_CODES,
];
