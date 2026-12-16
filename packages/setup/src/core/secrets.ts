import { LOG_ARCHIVE_PRODUCER_COMPONENTS } from './log-archive-config.js';
import type { WorkerComponent } from './naming.js';

export const SECRET_NAMES = [
  'PRIVATE_KEY_PEM',
  'PUBLIC_JWK_JSON',
  'RP_TOKEN_ENCRYPTION_KEY',
  'PII_ENCRYPTION_KEY',
  'OBJECT_ENCRYPTION_ROOT_KEY',
  'OTP_HMAC_SECRET',
  'LOGGING_CURSOR_HMAC_SECRET',
  'LOG_ARCHIVE_CONTENT_HMAC_KEY',
  'LOG_ARCHIVE_ROOT_KEYRING',
  'LOG_ARCHIVE_CATALOG_READ_TOKEN',
  'LOG_ARCHIVE_CATALOG_WRITE_TOKEN',
  'LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN',
  'LOG_ARCHIVE_R2_SQL_READ_TOKEN',
  'LOG_ARCHIVE_COLD_R2_SQL_READ_TOKEN',
  'FLOW_RUNTIME_HMAC_SECRET',
  'VC_TRANSACTION_CODE_HMAC_SECRET',
  'VC_EVIDENCE_HMAC_SECRET',
  'VC_PROFILE_CONTRACT_HMAC_SECRET',
  'VC_ISSUING_CA_PRIVATE_KEY_PEM',
  'VC_ISSUING_CA_CERTIFICATE',
  'VC_X5C_ISSUING_CA_SHA256',
  'PLUGIN_ENCRYPTION_KEY',
  'PLUGIN_MUTATION_HMAC_KEY',
  'NOTIFICATION_PAYLOAD_ENCRYPTION_PUBLIC_JWKS',
  'NOTIFICATION_PAYLOAD_DECRYPTION_JWK_SLOT_A',
  'NOTIFICATION_PAYLOAD_DECRYPTION_JWK_SLOT_B',
  'NOTIFICATION_INTENT_HMAC_KEY',
  'AGENT_ELEVATION_ENCRYPTION_KEY',
  'TENANT_BACKUP_WRAPPING_KEY',
  'TENANT_RUNTIME_REGISTRY_SIGNING_PRIVATE_JWK',
  'TENANT_RUNTIME_REGISTRY_SIGNING_KEY_ID',
  'TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS',
  'RUNTIME_REGISTRY_SIGNING_JWK_SLOT_A',
  'RUNTIME_REGISTRY_SIGNING_JWK_SLOT_B',
  'SMOKE_RPC_SIGNING_JWK_SLOT_A',
  'SMOKE_RPC_SIGNING_JWK_SLOT_B',
  'CONTROL_SMOKE_VERIFYING_PUBLIC_JWKS',
  'LOOKUP_HMAC_KEY_SLOT_A',
  'LOOKUP_HMAC_KEY_SLOT_B',
  'TOMBSTONE_HMAC_KEYRING',
  'INVESTIGATION_SUBJECT_HMAC_KEYRING',
  'HUMAN_VERIFICATION_POW_HMAC_KEYRING',
  'VC_CLAIMS_DIGEST_HMAC_KEYRING',
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_D1_API_TOKEN',
  'CLOUDFLARE_WORKERS_API_TOKEN',
  'CLOUDFLARE_KV_API_TOKEN',
  'CLOUDFLARE_R2_API_TOKEN',
  'RESEND_API_KEY',
  'DOWNSTREAM_GRANT_INTROSPECTION_CLIENT_ID',
  'DOWNSTREAM_GRANT_INTROSPECTION_CLIENT_SECRET',
  'AUTHRIM_REPLICATION_WRITER_SECRET',
] as const;

export type SecretName = (typeof SECRET_NAMES)[number];

/** Local key-file mapping used by every deploy entry point. */
export const SECRET_KEY_FILES: Partial<Record<SecretName, string>> = {
  PRIVATE_KEY_PEM: 'private.pem',
  PUBLIC_JWK_JSON: 'public.jwk.json',
  RP_TOKEN_ENCRYPTION_KEY: 'rp_token_encryption_key.txt',
  PII_ENCRYPTION_KEY: 'pii_encryption_key.txt',
  OBJECT_ENCRYPTION_ROOT_KEY: 'object_encryption_root_key.txt',
  OTP_HMAC_SECRET: 'otp_hmac_secret.txt',
  LOGGING_CURSOR_HMAC_SECRET: 'logging_cursor_hmac_secret.txt',
  LOG_ARCHIVE_CONTENT_HMAC_KEY: 'log_archive_content_hmac_key.txt',
  LOG_ARCHIVE_ROOT_KEYRING: 'log_archive_root_keyring.json',
  LOG_ARCHIVE_CATALOG_READ_TOKEN: 'log_archive_catalog_read_token.txt',
  LOG_ARCHIVE_CATALOG_WRITE_TOKEN: 'log_archive_catalog_write_token.txt',
  LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN: 'log_archive_cold_catalog_write_token.txt',
  LOG_ARCHIVE_R2_SQL_READ_TOKEN: 'log_archive_r2_sql_read_token.txt',
  LOG_ARCHIVE_COLD_R2_SQL_READ_TOKEN: 'log_archive_cold_r2_sql_read_token.txt',
  FLOW_RUNTIME_HMAC_SECRET: 'flow_runtime_hmac_secret.txt',
  VC_TRANSACTION_CODE_HMAC_SECRET: 'vc_transaction_code_hmac_secret.txt',
  VC_EVIDENCE_HMAC_SECRET: 'vc_evidence_hmac_secret.txt',
  VC_PROFILE_CONTRACT_HMAC_SECRET: 'vc_profile_contract_hmac_secret.txt',
  VC_ISSUING_CA_PRIVATE_KEY_PEM: 'vc_issuing_ca_private.pem',
  VC_ISSUING_CA_CERTIFICATE: 'vc_issuing_ca_certificate.b64.txt',
  VC_X5C_ISSUING_CA_SHA256: 'vc_x5c_issuing_ca_sha256.txt',
  PLUGIN_ENCRYPTION_KEY: 'plugin_encryption_key.txt',
  PLUGIN_MUTATION_HMAC_KEY: 'plugin_mutation_hmac_key.txt',
  NOTIFICATION_PAYLOAD_ENCRYPTION_PUBLIC_JWKS: 'notification_payload_encryption_public.jwks.json',
  NOTIFICATION_PAYLOAD_DECRYPTION_JWK_SLOT_A:
    'notification_payload_decryption_jwk_slot_a.private.jwk.json',
  NOTIFICATION_PAYLOAD_DECRYPTION_JWK_SLOT_B:
    'notification_payload_decryption_jwk_slot_b.private.jwk.json',
  NOTIFICATION_INTENT_HMAC_KEY: 'notification_intent_hmac_key.txt',
  AGENT_ELEVATION_ENCRYPTION_KEY: 'agent_elevation_encryption_key.txt',
  TENANT_BACKUP_WRAPPING_KEY: 'tenant_backup_wrapping_key.txt',
  TENANT_RUNTIME_REGISTRY_SIGNING_PRIVATE_JWK: 'tenant_runtime_registry_signing_private.jwk.json',
  TENANT_RUNTIME_REGISTRY_SIGNING_KEY_ID: 'tenant_runtime_registry_signing_key_id.txt',
  TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: 'tenant_runtime_registry_verify.jwks.json',
  RUNTIME_REGISTRY_SIGNING_JWK_SLOT_A: 'tenant_runtime_registry_signing_private.jwk.json',
  RUNTIME_REGISTRY_SIGNING_JWK_SLOT_B: 'runtime_registry_signing_jwk_slot_b.private.jwk.json',
  SMOKE_RPC_SIGNING_JWK_SLOT_A: 'smoke_rpc_signing_jwk_slot_a.private.jwk.json',
  SMOKE_RPC_SIGNING_JWK_SLOT_B: 'smoke_rpc_signing_jwk_slot_b.private.jwk.json',
  CONTROL_SMOKE_VERIFYING_PUBLIC_JWKS: 'control_smoke_verify.jwks.json',
  LOOKUP_HMAC_KEY_SLOT_A: 'lookup_hmac_key_slot_a.txt',
  LOOKUP_HMAC_KEY_SLOT_B: 'lookup_hmac_key_slot_b.txt',
  TOMBSTONE_HMAC_KEYRING: 'tombstone_hmac_keyring.json',
  INVESTIGATION_SUBJECT_HMAC_KEYRING: 'investigation_subject_hmac_keyring.json',
  HUMAN_VERIFICATION_POW_HMAC_KEYRING: 'human_verification_pow_hmac_keyring.json',
  VC_CLAIMS_DIGEST_HMAC_KEYRING: 'vc_claims_digest_hmac_keyring.json',
  CLOUDFLARE_API_TOKEN: 'cloudflare_api_token.txt',
  RESEND_API_KEY: 'resend_api_key.txt',
  DOWNSTREAM_GRANT_INTROSPECTION_CLIENT_ID: 'downstream_grant_introspection_client_id.txt',
  DOWNSTREAM_GRANT_INTROSPECTION_CLIENT_SECRET: 'downstream_grant_introspection_client_secret.txt',
  AUTHRIM_REPLICATION_WRITER_SECRET: 'replication_writer_secret.txt',
};

export const SECRET_UPLOAD_PLAN: Record<WorkerComponent, readonly SecretName[]> = {
  'ar-lib-core': [
    'OBJECT_ENCRYPTION_ROOT_KEY',
    'TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS',
    'LOOKUP_HMAC_KEY_SLOT_A',
    'LOOKUP_HMAC_KEY_SLOT_B',
    'CONTROL_SMOKE_VERIFYING_PUBLIC_JWKS',
    'VC_X5C_ISSUING_CA_SHA256',
  ],
  'ar-control': [
    'RUNTIME_REGISTRY_SIGNING_JWK_SLOT_A',
    'RUNTIME_REGISTRY_SIGNING_JWK_SLOT_B',
    'TENANT_RUNTIME_REGISTRY_SIGNING_KEY_ID',
    'SMOKE_RPC_SIGNING_JWK_SLOT_A',
    'SMOKE_RPC_SIGNING_JWK_SLOT_B',
    'CLOUDFLARE_D1_API_TOKEN',
    'CLOUDFLARE_WORKERS_API_TOKEN',
    'CLOUDFLARE_KV_API_TOKEN',
    'CLOUDFLARE_R2_API_TOKEN',
  ],
  'ar-plugin-runner': [
    'PLUGIN_ENCRYPTION_KEY',
    'PLUGIN_MUTATION_HMAC_KEY',
    'NOTIFICATION_PAYLOAD_DECRYPTION_JWK_SLOT_A',
    'NOTIFICATION_PAYLOAD_DECRYPTION_JWK_SLOT_B',
    'TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS',
    'CONTROL_SMOKE_VERIFYING_PUBLIC_JWKS',
  ],
  'ar-discovery': [
    'PUBLIC_JWK_JSON',
    'TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS',
    'CONTROL_SMOKE_VERIFYING_PUBLIC_JWKS',
  ],
  'ar-auth': [
    'PRIVATE_KEY_PEM',
    'PUBLIC_JWK_JSON',
    'OBJECT_ENCRYPTION_ROOT_KEY',
    'RP_TOKEN_ENCRYPTION_KEY',
    'PII_ENCRYPTION_KEY',
    'OTP_HMAC_SECRET',
    'FLOW_RUNTIME_HMAC_SECRET',
    'NOTIFICATION_PAYLOAD_ENCRYPTION_PUBLIC_JWKS',
    'NOTIFICATION_INTENT_HMAC_KEY',
    'TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS',
    'LOOKUP_HMAC_KEY_SLOT_A',
    'LOOKUP_HMAC_KEY_SLOT_B',
    'CONTROL_SMOKE_VERIFYING_PUBLIC_JWKS',
    'TOMBSTONE_HMAC_KEYRING',
    'INVESTIGATION_SUBJECT_HMAC_KEYRING',
    // The lite Login UI's proof of work: issued and verified by ar-auth only.
    'HUMAN_VERIFICATION_POW_HMAC_KEYRING',
  ],
  'ar-token': [
    'PUBLIC_JWK_JSON',
    'OBJECT_ENCRYPTION_ROOT_KEY',
    'TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS',
    'LOOKUP_HMAC_KEY_SLOT_A',
    'LOOKUP_HMAC_KEY_SLOT_B',
    'CONTROL_SMOKE_VERIFYING_PUBLIC_JWKS',
  ],
  'ar-userinfo': [
    'PUBLIC_JWK_JSON',
    'TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS',
    'LOOKUP_HMAC_KEY_SLOT_A',
    'LOOKUP_HMAC_KEY_SLOT_B',
    'DOWNSTREAM_GRANT_INTROSPECTION_CLIENT_ID',
    'DOWNSTREAM_GRANT_INTROSPECTION_CLIENT_SECRET',
    'CONTROL_SMOKE_VERIFYING_PUBLIC_JWKS',
  ],
  'ar-management': [
    'TENANT_BACKUP_WRAPPING_KEY',
    'PUBLIC_JWK_JSON',
    'RP_TOKEN_ENCRYPTION_KEY',
    'PII_ENCRYPTION_KEY',
    'OBJECT_ENCRYPTION_ROOT_KEY',
    'OTP_HMAC_SECRET',
    'LOGGING_CURSOR_HMAC_SECRET',
    'PLUGIN_ENCRYPTION_KEY',
    'NOTIFICATION_PAYLOAD_ENCRYPTION_PUBLIC_JWKS',
    'NOTIFICATION_INTENT_HMAC_KEY',
    'TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS',
    'VC_PROFILE_CONTRACT_HMAC_SECRET',
    // Optional (see OPTIONAL_DEPLOY_SECRET_NAMES): read only when the admin setting selects the
    // R2 SQL archive engine, so it is distributed when present and never required.
    'LOG_ARCHIVE_R2_SQL_READ_TOKEN',
    // Optional, for the cold bucket; the hot bucket's token is the fallback when it is absent.
    'LOG_ARCHIVE_COLD_R2_SQL_READ_TOKEN',
    'AGENT_ELEVATION_ENCRYPTION_KEY',
    'LOOKUP_HMAC_KEY_SLOT_A',
    'LOOKUP_HMAC_KEY_SLOT_B',
    'CONTROL_SMOKE_VERIFYING_PUBLIC_JWKS',
    'TOMBSTONE_HMAC_KEYRING',
    'INVESTIGATION_SUBJECT_HMAC_KEYRING',
    // The end-user identity credential's claims digest (eligibility and issuance checks).
    'VC_CLAIMS_DIGEST_HMAC_KEYRING',
  ],
  'ar-agent-access': [
    'AGENT_ELEVATION_ENCRYPTION_KEY',
    'TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS',
    'CONTROL_SMOKE_VERIFYING_PUBLIC_JWKS',
  ],
  'ar-router': [],
  'ar-async': [
    'OBJECT_ENCRYPTION_ROOT_KEY',
    'TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS',
    'LOOKUP_HMAC_KEY_SLOT_A',
    'LOOKUP_HMAC_KEY_SLOT_B',
    'CONTROL_SMOKE_VERIFYING_PUBLIC_JWKS',
  ],
  // PUBLIC_JWK_JSON: the access-token verification key fallback; OBJECT_ENCRYPTION_ROOT_KEY:
  // opening a pairwise token's sealed account reference (the Check API's self contract).
  // LOOKUP_HMAC_KEY_SLOT_A/B: the lookup directory's blind index (the token's account).
  'ar-policy': [
    'PUBLIC_JWK_JSON',
    'OBJECT_ENCRYPTION_ROOT_KEY',
    'TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS',
    'LOOKUP_HMAC_KEY_SLOT_A',
    'LOOKUP_HMAC_KEY_SLOT_B',
    'CONTROL_SMOKE_VERIFYING_PUBLIC_JWKS',
  ],
  'ar-saml': [
    'LOOKUP_HMAC_KEY_SLOT_A',
    'LOOKUP_HMAC_KEY_SLOT_B',
    'OBJECT_ENCRYPTION_ROOT_KEY',
    'TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS',
    'CONTROL_SMOKE_VERIFYING_PUBLIC_JWKS',
    'TOMBSTONE_HMAC_KEYRING',
    'INVESTIGATION_SUBJECT_HMAC_KEYRING',
  ],
  'ar-bridge': [
    'RP_TOKEN_ENCRYPTION_KEY',
    'OBJECT_ENCRYPTION_ROOT_KEY',
    'TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS',
    'LOOKUP_HMAC_KEY_SLOT_A',
    'LOOKUP_HMAC_KEY_SLOT_B',
    'CONTROL_SMOKE_VERIFYING_PUBLIC_JWKS',
    'TOMBSTONE_HMAC_KEYRING',
    'INVESTIGATION_SUBJECT_HMAC_KEYRING',
  ],
  'ar-vc': [
    'LOOKUP_HMAC_KEY_SLOT_A',
    'LOOKUP_HMAC_KEY_SLOT_B',
    'PUBLIC_JWK_JSON',
    'OBJECT_ENCRYPTION_ROOT_KEY',
    'VC_TRANSACTION_CODE_HMAC_SECRET',
    'VC_EVIDENCE_HMAC_SECRET',
    'VC_PROFILE_CONTRACT_HMAC_SECRET',
    'VC_ISSUING_CA_PRIVATE_KEY_PEM',
    'VC_ISSUING_CA_CERTIFICATE',
    'VC_X5C_ISSUING_CA_SHA256',
    'VC_CLAIMS_DIGEST_HMAC_KEYRING',
    'TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS',
    'CONTROL_SMOKE_VERIFYING_PUBLIC_JWKS',
  ],
};

/** Provider/integration credentials that are intentionally optional at deploy time. */
export const OPTIONAL_DEPLOY_SECRET_NAMES: readonly SecretName[] = [
  'LOG_ARCHIVE_CONTENT_HMAC_KEY',
  'LOG_ARCHIVE_ROOT_KEYRING',
  'LOG_ARCHIVE_CATALOG_READ_TOKEN',
  'LOG_ARCHIVE_CATALOG_WRITE_TOKEN',
  'LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN',
  'LOG_ARCHIVE_R2_SQL_READ_TOKEN',
  'LOG_ARCHIVE_COLD_R2_SQL_READ_TOKEN',
  'CLOUDFLARE_KV_API_TOKEN',
  'CLOUDFLARE_R2_API_TOKEN',
  'RESEND_API_KEY',
  // The HAIP x5c CA is created on request (`authrim-setup vc-ca-init`); without it credentials
  // are signed without a certificate chain, as before.
  'VC_ISSUING_CA_PRIVATE_KEY_PEM',
  'VC_ISSUING_CA_CERTIFICATE',
  'VC_X5C_ISSUING_CA_SHA256',
  'LOOKUP_HMAC_KEY_SLOT_B',
  'SMOKE_RPC_SIGNING_JWK_SLOT_B',
  'RUNTIME_REGISTRY_SIGNING_JWK_SLOT_B',
  'NOTIFICATION_PAYLOAD_DECRYPTION_JWK_SLOT_B',
  'DOWNSTREAM_GRANT_INTROSPECTION_CLIENT_ID',
  'DOWNSTREAM_GRANT_INTROSPECTION_CLIENT_SECRET',
];

/** Control-plane credentials are accepted only from the setup process environment. */
export const EPHEMERAL_ENV_SECRET_NAMES: readonly SecretName[] = [
  'CLOUDFLARE_D1_API_TOKEN',
  'CLOUDFLARE_WORKERS_API_TOKEN',
  'CLOUDFLARE_KV_API_TOKEN',
  'CLOUDFLARE_R2_API_TOKEN',
];

/**
 * Return required secret values missing for Workers that do not yet exist.
 * Existing Workers keep their current secret bindings when a local key archive
 * is unavailable; first deployments must never create a partially configured Worker.
 */
export function getMissingRequiredDeploySecrets(
  secrets: Readonly<Record<string, string>>,
  workers: readonly WorkerComponent[],
  options: { automaticProvisioning?: boolean } = {}
): SecretName[] {
  const optional = new Set<SecretName>(OPTIONAL_DEPLOY_SECRET_NAMES);
  if (options.automaticProvisioning === false) {
    optional.add('CLOUDFLARE_D1_API_TOKEN');
    optional.add('CLOUDFLARE_WORKERS_API_TOKEN');
  }
  return [
    ...new Set(
      workers
        .flatMap((worker) => SECRET_UPLOAD_PLAN[worker] ?? [])
        .filter((name) => !optional.has(name))
        .filter((name) => !secrets[name]?.trim())
    ),
  ];
}

export const DEFAULT_SECRET_TARGET_WORKERS: WorkerComponent[] = Object.entries(SECRET_UPLOAD_PLAN)
  .filter(([, secrets]) => secrets.length > 0)
  .map(([component]) => component as WorkerComponent);

export function getSecretTargetWorkers(
  workers?: WorkerComponent[],
  options: { replicationWriter?: boolean } = {}
): WorkerComponent[] {
  if (options.replicationWriter)
    return workers?.length ? workers : (Object.keys(SECRET_UPLOAD_PLAN) as WorkerComponent[]);
  const requestedWorkers = workers && workers.length > 0 ? workers : DEFAULT_SECRET_TARGET_WORKERS;
  return requestedWorkers.filter((component) => SECRET_UPLOAD_PLAN[component]?.length > 0);
}

export function getLogArchiveSecretNamesForWorker(
  component: WorkerComponent,
  options: { cold?: boolean } = {}
): readonly SecretName[] {
  if (!LOG_ARCHIVE_PRODUCER_COMPONENTS.includes(component)) return [];
  return [
    'LOG_ARCHIVE_CONTENT_HMAC_KEY',
    'LOG_ARCHIVE_ROOT_KEYRING',
    'OBJECT_ENCRYPTION_ROOT_KEY',
    ...(component === 'ar-management'
      ? (['LOG_ARCHIVE_CATALOG_READ_TOKEN', 'LOG_ARCHIVE_CATALOG_WRITE_TOKEN'] as const)
      : []),
    // Only the worker that runs the cold writer/compactor holds the cold bucket's write token.
    ...(options.cold && component === 'ar-management'
      ? (['LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN'] as const)
      : []),
  ];
}

export function getSecretNamesForWorker(
  component: WorkerComponent,
  options: { logArchive?: boolean; logArchiveCold?: boolean; replicationWriter?: boolean } = {}
): readonly SecretName[] {
  return [
    ...new Set<SecretName>([
      ...(SECRET_UPLOAD_PLAN[component] ?? []),
      ...(options.logArchive
        ? getLogArchiveSecretNamesForWorker(component, { cold: options.logArchiveCold })
        : []),
      ...(options.replicationWriter ? (['AUTHRIM_REPLICATION_WRITER_SECRET'] as const) : []),
    ]),
  ];
}
