import { logArchiveColdRuntimeVars } from './log-archive-cold.js';
import {
  assertLogArchiveImplemented,
  assertLogArchiveLockMatches,
  logArchiveRuntimeVars,
  LOG_ARCHIVE_PRODUCER_COMPONENTS,
} from './log-archive-config.js';
import { LOG_ARCHIVE_SCHEMA_DIGEST } from './log-archive.js';
import {
  createLogIcebergKeyResolver,
  parseLogIcebergRootKeyring,
} from '@authrim/ar-lib-core/services/log-iceberg-keys';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  AUTHRIM_DIR,
  findAuthrimBaseDir,
  findKeysDirectory,
  getEnvironmentPaths,
  getExternalKeysDir,
  type EnvironmentPaths,
} from './paths.js';
import { loadLockFileAuto, type AuthrimLock } from './lock.js';
import { parseConfig, type AuthrimConfig } from './config.js';
import {
  buildResourceIdsFromLock,
  parseWranglerToml,
  parseGeneratedLogArchiveVars,
  validateWranglerConfigs,
} from './wrangler.js';
import { buildWorkerDeploymentResourceIds } from './deployment-resource-ids.js';
import { checkWranglerStatus } from './wrangler-sync.js';
import {
  D1_DATABASES,
  getBuiltinD1BindingsForComponent,
  getEnabledComponents,
  getRequiredDataRolesForComponent,
  type WorkerComponent,
} from './naming.js';
import {
  hasExactR2BucketOwnership,
  listD1Databases,
  listKVNamespaces,
  listR2Buckets,
  queryD1Rows,
} from './cloudflare.js';
import { SECRET_KEY_FILES } from './secrets.js';
import { getTenantDatabaseBootstrapBinding } from '@authrim/ar-lib-core/services/tenant-database-naming';

type ValidationStatus = 'pass' | 'warn' | 'fail';

export interface ValidationCheck {
  id: string;
  title: string;
  status: ValidationStatus;
  details: string[];
}

export interface GeneratedEnvValidationResult {
  ok: boolean;
  env: string;
  baseDir: string;
  configPath: string;
  lockPath: string;
  lockType: 'new' | 'legacy';
  enabledComponents: WorkerComponent[];
  checks: ValidationCheck[];
}

export interface GeneratedEnvValidationOptions {
  baseDir: string;
  env: string;
  configPath?: string;
  packagesDir?: string;
  keysBaseDir?: string;
  liveCloudflare?: boolean;
}

interface ParsedTarget {
  baseDir: string;
  env: string;
  configPath: string;
}

const PROFILE_AWARE_COMPONENTS: WorkerComponent[] = [
  'ar-auth',
  'ar-management',
  'ar-token',
  'ar-userinfo',
  'ar-discovery',
  'ar-saml',
  'ar-bridge',
];

function requiresTenantRuntimeRegistry(component: WorkerComponent): boolean {
  return (
    component === 'ar-control' ||
    getRequiredDataRolesForComponent(component).some(
      (role) => role === 'lookup' || role.startsWith('tenant_')
    )
  );
}

const BUILTIN_D1_BINDINGS: ReadonlySet<string> = new Set(
  D1_DATABASES.map((database) => database.binding)
);

function requiredBuiltinD1Bindings(component: WorkerComponent): ReadonlySet<string> {
  return new Set(getBuiltinD1BindingsForComponent(component));
}

const MANAGEMENT_R2_BINDINGS = [
  'IMPORT_ARTIFACTS',
  'EXPORT_ARTIFACTS',
  'SENSITIVE_DETAILS',
] as const;

const LOGGING_QUEUE_BINDINGS = [
  'AUDIT_QUEUE',
  'LOGGING_DELIVERY_CRITICAL_QUEUE',
  'LOGGING_DELIVERY_QUEUE',
  'LOGGING_DELIVERY_BULK_QUEUE',
] as const;

const AUDIT_QUEUE_PRODUCER_COMPONENTS: WorkerComponent[] = ['ar-auth', 'ar-token'];

const LOGGING_DELIVERY_PRODUCER_COMPONENTS: WorkerComponent[] = [
  'ar-auth',
  'ar-management',
  'ar-token',
  'ar-userinfo',
  'ar-async',
  'ar-saml',
  'ar-bridge',
  'ar-vc',
];

const LIVE_RUNTIME_D1_SCHEMA_REQUIREMENTS: Array<{
  binding: string;
  label: string;
  tables: string[];
}> = [
  {
    binding: 'DB',
    label: 'fixed platform metadata and audit schema',
    tables: ['tenants', 'profile_registry', 'audit_log', 'event_log'],
  },
  {
    binding: 'DB_PII',
    label: 'fixed platform PII audit schema',
    tables: ['audit_log_pii', 'user_anonymization_map', 'pii_log'],
  },
  {
    binding: 'DB_ADMIN',
    label: 'admin runtime schema',
    tables: ['admin_users', 'admin_machine_principals', 'field_mapping_sets'],
  },
  {
    binding: 'CONTROL_DB',
    label: 'control-plane schema',
    tables: [
      'control_environments',
      'control_operations',
      'control_operation_steps',
      'control_desired_resources',
      'control_observed_resources',
      'control_migration_release_catalog',
      'control_operation_release_pins',
      'control_tenant_database_migration_state',
      'control_worker_deployment_leases',
      'control_worker_binding_reconciliations',
      'control_bootstrap_handoffs',
      'control_bootstrap_worker_evidence',
      'control_directory_rewrite_leases',
      'control_environment_resource_policies',
      'control_d1_create_budget_reservations',
      'control_residency_partitions',
      'control_tenant_shards',
      'control_shard_capacity',
      'control_tenant_shard_allocations',
      'control_read_replication_policies',
      'control_read_replication_rollouts',
      'control_lookup_physical_shards',
      'control_lookup_bucket_assignments',
      'control_lookup_registry_publications',
      'control_lookup_bucket_migrations',
      'control_hmac_rotation_operations',
      'control_lookup_hmac_key_states',
      'control_lookup_hmac_key_state_publications',
      'control_lookup_hmac_rotation_sources',
      'control_lookup_hmac_rotation_verification_shards',
      'control_lookup_hmac_candidate_verifications',
      'control_route_projection_migrations',
      'control_signing_key_metadata',
      'control_signing_key_verifications',
      'control_runtime_registry_publications',
      'control_runtime_registry_routes',
      'control_desired_worker_inventory',
      'control_worker_inventory_change_events',
      'control_worker_required_data_roles',
      'control_worker_desired_bindings',
      'control_worker_observed_bindings',
      'control_worker_inventory_drift_findings',
      'control_external_capability_sources',
      'control_external_capability_bindings',
      'control_plugin_desired_resources',
      'control_plugin_dynamic_worker_bindings',
      'control_plugin_runner_registry_publications',
      'control_read_replication_rollout_targets',
      'control_tenant_default_allocations',
      'control_audit_events',
    ],
  },
  {
    binding: 'LOOKUP_DB',
    label: 'lookup-directory schema',
    tables: [
      'lookup_schema_metadata',
      'lookup_identifiers',
      'lookup_tenant_aliases',
      'lookup_identifier_reservations',
      'lookup_bucket_counters',
      'lookup_discovery_otp_challenges',
      'lookup_identifier_replacements',
      'lookup_directory_job_cursors',
      'lookup_migration_state',
    ],
  },
  {
    binding: 'PLUGIN_RUNNER_DB',
    label: 'plugin-runner schema',
    tables: [
      'plugin_runner_shard_cursors',
      'plugin_runner_full_sweep_state',
      'plugin_runner_hook_policies',
      'plugin_runner_egress_allowed_hosts',
      'plugin_runner_circuit_breakers',
      'plugin_runner_migration_state',
    ],
  },
  {
    binding: '__BOOTSTRAP_DEFAULT__',
    label: 'tenant default assignment schema',
    tables: ['tenants', 'tenant_domain_mappings', 'oauth_clients', 'flows', 'profile_registry'],
  },
  {
    binding: '__BOOTSTRAP_USERS__',
    label: 'tenant account assignment schema',
    tables: [
      'identity_subjects',
      'identity_accounts',
      'profiles',
      'contact_points',
      'custom_claim_schemas',
      'user_custom_fields',
    ],
  },
  {
    binding: '__BOOTSTRAP_PII__',
    label: 'tenant PII assignment schema',
    tables: ['identity_sensitive_values', 'users_pii', 'users_pii_tombstone'],
  },
];

function normalizeHyperdriveRefCandidates(ref: string): string[] {
  const normalized = ref
    .trim()
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toUpperCase();
  return [...new Set([ref.trim(), normalized, `HYPERDRIVE_${normalized}`])];
}

function resolveConfiguredHyperdriveReference(
  config: AuthrimConfig,
  ref: string | undefined,
  driver: 'postgres' | 'mysql'
) {
  if (!ref) {
    return null;
  }

  const configured = config.profiles.references?.hyperdrive ?? {};
  for (const candidate of normalizeHyperdriveRefCandidates(ref)) {
    const direct = configured[candidate];
    if (direct && direct.driver === driver) {
      return direct;
    }
  }

  return (
    Object.values(configured).find(
      (entry) =>
        entry.driver === driver && normalizeHyperdriveRefCandidates(ref).includes(entry.binding)
    ) ?? null
  );
}

function inferTargetFromConfigPath(configPath: string): ParsedTarget {
  const resolvedPath = resolve(configPath);
  const pathParts = resolvedPath.split(sep);
  const authrimIndex = pathParts.lastIndexOf(AUTHRIM_DIR);

  if (authrimIndex !== -1 && authrimIndex + 1 < pathParts.length) {
    const baseDirParts = pathParts.slice(0, authrimIndex);
    const baseDir = baseDirParts.length > 0 ? baseDirParts.join(sep) || sep : sep;
    const env = pathParts[authrimIndex + 1];
    return {
      baseDir,
      env,
      configPath: resolvedPath,
    };
  }

  const parsed = parseConfig(JSON.parse(readFileSync(resolvedPath, 'utf-8')));
  return {
    baseDir: findAuthrimBaseDir(dirname(resolvedPath)),
    env: parsed.environment.prefix,
    configPath: resolvedPath,
  };
}

export function resolveGeneratedEnvValidationTarget(options: {
  baseDir?: string;
  env?: string;
  configPath?: string;
}): ParsedTarget {
  if (options.configPath) {
    return inferTargetFromConfigPath(options.configPath);
  }

  const baseDir = options.baseDir ? resolve(options.baseDir) : findAuthrimBaseDir(process.cwd());
  if (!options.env) {
    throw new Error('env_or_config_path_is_required');
  }

  const envPaths = getEnvironmentPaths({ baseDir, env: options.env });
  return {
    baseDir,
    env: options.env,
    configPath: envPaths.config,
  };
}

function makeCheck(id: string, title: string): ValidationCheck {
  return { id, title, status: 'pass', details: [] };
}

function pushDetail(check: ValidationCheck, status: ValidationStatus, detail: string): void {
  check.details.push(detail);
  if (status === 'fail') {
    check.status = 'fail';
    return;
  }
  if (status === 'warn' && check.status === 'pass') {
    check.status = 'warn';
  }
}

function finishCheck(check: ValidationCheck, fallbackDetail: string): ValidationCheck {
  if (check.details.length === 0) {
    check.details.push(fallbackDetail);
  }
  return check;
}

function bootstrapBindingForRole(env: string, role: 'default' | 'users' | 'pii'): string {
  return getTenantDatabaseBootstrapBinding(env, role);
}

function resolveBootstrapBinding(binding: string, env: string): string {
  if (binding === '__BOOTSTRAP_DEFAULT__') return bootstrapBindingForRole(env, 'default');
  if (binding === '__BOOTSTRAP_USERS__') return bootstrapBindingForRole(env, 'users');
  if (binding === '__BOOTSTRAP_PII__') return bootstrapBindingForRole(env, 'pii');
  return binding;
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function resolveKeysDirectory(
  baseDir: string,
  env: string,
  envPaths: EnvironmentPaths,
  config: AuthrimConfig,
  keysBaseDir?: string
): string {
  const configuredPath = config.keys?.secretsPath?.trim();
  if (config.keys?.storageType === 'external') {
    const externalBaseDir = keysBaseDir ?? baseDir;
    const found = findKeysDirectory({
      env,
      sourceDir: baseDir,
      keysBaseDir: externalBaseDir,
    });
    if (found?.location === 'external') {
      return found.path;
    }
    if (configuredPath && isAbsolute(configuredPath) && existsSync(configuredPath)) {
      return configuredPath;
    }
    return getExternalKeysDir(env, externalBaseDir);
  }

  if (configuredPath) {
    return isAbsolute(configuredPath) ? configuredPath : resolve(envPaths.root, configuredPath);
  }

  const found = findKeysDirectory({ env, sourceDir: baseDir, keysBaseDir });
  return found?.path ?? envPaths.keys;
}

async function inspectSecretFile(
  check: ValidationCheck,
  path: string,
  label: string,
  validate: (value: string) => boolean
): Promise<void> {
  if (!existsSync(path)) {
    pushDetail(check, 'fail', `${label}: ${path} is missing`);
    return;
  }

  const value = (await readFile(path, 'utf-8')).trim();
  if (!validate(value)) {
    pushDetail(check, 'fail', `${label}: ${path} has an invalid format`);
    return;
  }

  pushDetail(check, 'pass', `${label}: present`);
}

function isHexRootKey(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

function isBase64UrlSecret(value: string): boolean {
  return value.length >= 32 && /^[A-Za-z0-9_-]+$/.test(value);
}

function parseWranglerVars(content: string, env: string): Record<string, string> {
  const lines = content.split('\n');
  const header = `[env.${env}.vars]`;
  const startIndex = lines.findIndex((line) => line.trim() === header);
  if (startIndex === -1) {
    return {};
  }

  const vars: Record<string, string> = {};
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    if (line.startsWith('[')) {
      break;
    }
    const match = line.match(/^([A-Z0-9_]+)\s*=\s*"([^"]*)"$/);
    if (match) {
      vars[match[1]] = match[2];
    }
  }
  return vars;
}

function isSeededProfile(config: AuthrimConfig, kind: 'audit' | 'residency', id: string): boolean {
  return (config.profiles.seed[kind] ?? []).some((profile) => profile.id === id);
}

function resolveSeededAuditProfile(config: AuthrimConfig, id: string) {
  return (config.profiles.seed.audit ?? []).find((profile) => profile.id === id) ?? null;
}

function inspectAuditDatabaseTarget(
  config: AuthrimConfig,
  check: ValidationCheck,
  scope: string,
  target: { type: string; bindingRef?: string; connectionRef?: string } | null | undefined
): void {
  if (!target) {
    return;
  }
  if (target.type === 'postgres' || target.type === 'mysql') {
    const reference = resolveConfiguredHyperdriveReference(
      config,
      target.connectionRef ?? target.bindingRef,
      target.type
    );
    if (reference) {
      pushDetail(
        check,
        'pass',
        `${scope}: ${target.type} -> ${reference.binding} (${reference.id})`
      );
      return;
    }
    pushDetail(
      check,
      'fail',
      `${scope}: ${target.type} target requires a configured Hyperdrive reference for ${target.connectionRef ?? target.bindingRef ?? '(missing)'}`
    );
    return;
  }
  if (target.type !== 'd1') {
    pushDetail(
      check,
      'fail',
      `${scope}: type=${target.type} cannot be used as an active default with only setup-generated D1 bindings`
    );
    return;
  }
  if (!target.bindingRef || !BUILTIN_D1_BINDINGS.has(target.bindingRef)) {
    pushDetail(
      check,
      'fail',
      `${scope}: bindingRef=${target.bindingRef ?? '(missing)'} is not a built-in D1 binding`
    );
  }
}

function inspectNonDefaultProfiles(config: AuthrimConfig): ValidationCheck {
  const check = makeCheck(
    'seeded-profile-portability',
    'Non-default seed profiles are storable, but setup-only references are reported as warnings'
  );
  const activeAuditId = config.profiles.defaults.audit;

  for (const profile of config.profiles.seed.audit ?? []) {
    if (profile.id === activeAuditId) {
      continue;
    }
    const targets = [
      ['primary', profile.primary],
      ['archive', profile.archive],
    ] as const;

    for (const [label, target] of targets) {
      if (!target || target.type === 'r2') {
        continue;
      }
      if ('connectionRef' in target && target.connectionRef) {
        const reference = resolveConfiguredHyperdriveReference(
          config,
          target.connectionRef,
          target.type === 'mysql' ? 'mysql' : 'postgres'
        );
        pushDetail(
          check,
          reference ? 'pass' : 'warn',
          reference
            ? `audit profile ${profile.id} / ${label}: ${target.connectionRef} -> ${reference.binding}`
            : `audit profile ${profile.id} / ${label}: connectionRef=${target.connectionRef}`
        );
        continue;
      }
      if (target.type !== 'd1') {
        const reference = resolveConfiguredHyperdriveReference(
          config,
          target.bindingRef,
          target.type === 'mysql' ? 'mysql' : 'postgres'
        );
        pushDetail(
          check,
          reference ? 'pass' : 'warn',
          reference
            ? `audit profile ${profile.id} / ${label}: ${target.bindingRef} -> ${reference.id}`
            : `audit profile ${profile.id} / ${label}: type=${target.type}`
        );
        continue;
      }
      if (!target.bindingRef || !BUILTIN_D1_BINDINGS.has(target.bindingRef)) {
        pushDetail(
          check,
          'warn',
          `audit profile ${profile.id} / ${label}: bindingRef=${target.bindingRef ?? '(missing)'}`
        );
      }
    }
  }

  return finishCheck(check, 'Non-default seed profiles have no unresolved setup backends');
}

function expectedProfileVars(config: AuthrimConfig): Record<string, string> {
  return {
    PROFILE_REGISTRY_BACKEND: config.profiles.registry.backend,
    DEFAULT_AUDIT_PROFILE_ID: config.profiles.defaults.audit,
    DEFAULT_RESIDENCY_PROFILE_ID: config.profiles.defaults.residency,
  };
}

async function readConfig(configPath: string): Promise<AuthrimConfig> {
  const raw = JSON.parse(await readFile(configPath, 'utf-8'));
  return parseConfig(raw);
}

function validateDefaultProfileReferences(config: AuthrimConfig): ValidationCheck {
  const check = makeCheck('default-profiles', 'default profile references are defined');
  const defaults = [
    ['audit', config.profiles.defaults.audit],
    ['residency', config.profiles.defaults.residency],
  ] as const;

  for (const [kind, id] of defaults) {
    if (id.startsWith('builtin:') || isSeededProfile(config, kind, id)) {
      pushDetail(check, 'pass', `${kind}: ${id}`);
      continue;
    }
    pushDetail(check, 'fail', `${kind}: ${id} is neither built-in nor a seeded profile`);
  }

  return finishCheck(check, 'All default profile references can be resolved');
}

function validateActiveProfileCompatibility(config: AuthrimConfig): ValidationCheck {
  const check = makeCheck(
    'active-profile-compatibility',
    'Active default profiles can be activated using only setup output'
  );

  const seededAudit = resolveSeededAuditProfile(config, config.profiles.defaults.audit);
  if (seededAudit) {
    inspectAuditDatabaseTarget(
      config,
      check,
      `audit profile ${seededAudit.id} / primary`,
      seededAudit.primary
    );
    inspectAuditDatabaseTarget(
      config,
      check,
      `audit profile ${seededAudit.id} / archive`,
      seededAudit.archive
    );
  }

  return finishCheck(check, 'Active default profiles can be activated using only setup output');
}

function validateRequiredD1Bindings(lock: AuthrimLock): ValidationCheck {
  const check = makeCheck('lock-d1-bindings', 'lock.json has all required D1 bindings');
  for (const binding of BUILTIN_D1_BINDINGS) {
    if (lock.d1[binding]?.id) {
      pushDetail(check, 'pass', `${binding}: ${lock.d1[binding].id}`);
    } else {
      pushDetail(check, 'fail', `${binding} is missing from lock.json`);
    }
  }
  return finishCheck(check, 'All required D1 bindings are present in lock.json');
}

function validatePiiPhysicalIsolation(lock: AuthrimLock, env: string): ValidationCheck {
  const check = makeCheck(
    'pii-physical-isolation',
    'Core and PII bindings resolve to physically distinct D1 databases'
  );
  const coreBindings = [
    'DB',
    bootstrapBindingForRole(env, 'default'),
    bootstrapBindingForRole(env, 'users'),
  ] as const;
  const piiBindings = ['DB_PII', bootstrapBindingForRole(env, 'pii')] as const;

  for (const coreBinding of coreBindings) {
    const coreDatabase = lock.d1[coreBinding];
    if (!coreDatabase?.id) continue;
    for (const piiBinding of piiBindings) {
      const piiDatabase = lock.d1[piiBinding];
      if (!piiDatabase?.id) continue;
      if (coreDatabase.id === piiDatabase.id) {
        pushDetail(
          check,
          'fail',
          `${coreBinding} and ${piiBinding} resolve to the same D1 database id`
        );
      }
    }
  }

  return finishCheck(check, 'Core and PII D1 database ids are physically distinct');
}

function validateLoggingR2Bindings(config: AuthrimConfig, lock: AuthrimLock): ValidationCheck {
  const check = makeCheck(
    'logging-r2-bindings',
    'lock.json has R2 buckets required by generated logging defaults'
  );

  if (config.logging?.archive) {
    const archive = config.logging.archive;
    try {
      assertLogArchiveImplemented(archive);
    } catch {
      pushDetail(check, 'fail', 'Selected log archive mode is not implemented in this release');
    }
    const resource = lock.logArchive;
    try {
      assertLogArchiveLockMatches(archive, resource, config.cloudflare.accountId);
    } catch {
      pushDetail(check, 'fail', 'Log archive account, Catalog or maintenance identity is invalid');
    }
    if (
      !resource ||
      resource.mode !== archive.mode ||
      resource.storageGeneration !== archive.storageGeneration ||
      resource.activatedAt !== archive.activatedAt ||
      resource.schemaDigest !== LOG_ARCHIVE_SCHEMA_DIGEST ||
      resource.bucketName !== archive.bucketName ||
      resource.namespace !== archive.namespace ||
      resource.tableName !== archive.tableName
    )
      pushDetail(check, 'fail', 'Log archive configuration does not match lock.json');
    else pushDetail(check, 'pass', 'Log archive mode, generation and schema match lock.json');
    if (
      !lock.r2?.LOG_ARCHIVE ||
      lock.r2.LOG_ARCHIVE.name !== archive.bucketName ||
      !hasExactR2BucketOwnership(lock.r2.LOG_ARCHIVE)
    )
      pushDetail(check, 'fail', 'LOG_ARCHIVE bucket ownership is missing');
    return finishCheck(check, 'Log archive configuration and required resources are present');
  }

  pushDetail(check, 'fail', 'logging.archive must select pipeline or scheduled');
  return finishCheck(check, 'An explicit log archive mode is required');
}

function validateMigrationReleaseR2Binding(lock: AuthrimLock): ValidationCheck {
  const check = makeCheck(
    'migration-release-r2-binding',
    'lock.json has the baseline migration release R2 bucket'
  );
  const bucket = lock.r2?.MIGRATION_RELEASES;
  if (bucket?.name) {
    pushDetail(check, 'pass', `MIGRATION_RELEASES: ${bucket.name}`);
  } else {
    pushDetail(check, 'fail', 'MIGRATION_RELEASES is missing from lock.json');
  }
  return finishCheck(check, 'The migration release R2 bucket is present in lock.json');
}

function validateLoggingQueueBindings(config: AuthrimConfig, lock: AuthrimLock): ValidationCheck {
  const check = makeCheck(
    'logging-queue-bindings',
    'lock.json has queues required by generated logging delivery'
  );

  if (config.features.queue?.enabled !== true) {
    pushDetail(
      check,
      'warn',
      'features.queue.enabled is not true; generated logging delivery retry/DLQ queues are disabled'
    );
    return finishCheck(check, 'Cloudflare Queues are disabled');
  }

  for (const binding of LOGGING_QUEUE_BINDINGS) {
    const queue = lock.queues?.[binding];
    if (queue?.name) {
      pushDetail(check, 'pass', `${binding}: ${queue.name}`);
      continue;
    }
    pushDetail(check, 'fail', `${binding} is missing from lock.json`);
  }

  return finishCheck(check, 'All logging queue bindings are present in lock.json');
}

function expectedLockQueueName(
  lock: AuthrimLock,
  binding: (typeof LOGGING_QUEUE_BINDINGS)[number]
) {
  return lock.queues?.[binding]?.name ?? null;
}

async function validateLoggingSecretMaterial(
  baseDir: string,
  env: string,
  envPaths: EnvironmentPaths,
  config: AuthrimConfig,
  keysBaseDir?: string
): Promise<ValidationCheck> {
  const check = makeCheck(
    'logging-secret-material',
    'generated keys include logging, OTP, VC, and encryption secrets'
  );
  const keysDir = resolveKeysDirectory(baseDir, env, envPaths, config, keysBaseDir);

  if (!existsSync(keysDir)) {
    pushDetail(check, 'fail', `keys directory is missing: ${keysDir}`);
    return finishCheck(check, 'generated keys include logging, OTP, VC, and encryption secrets');
  }

  await inspectSecretFile(
    check,
    join(keysDir, 'logging_cursor_hmac_secret.txt'),
    'LOGGING_CURSOR_HMAC_SECRET',
    isBase64UrlSecret
  );
  await inspectSecretFile(
    check,
    join(keysDir, 'object_encryption_root_key.txt'),
    'OBJECT_ENCRYPTION_ROOT_KEY',
    isHexRootKey
  );
  if (config.logging?.archive) {
    await inspectSecretFile(
      check,
      join(keysDir, 'log_archive_root_keyring.json'),
      'LOG_ARCHIVE_ROOT_KEYRING',
      (value) => {
        try {
          createLogIcebergKeyResolver({
            LOG_ARCHIVE_ROOT_KEYRING: value,
            OBJECT_ENCRYPTION_ROOT_KEY: readFileSync(
              join(keysDir, 'object_encryption_root_key.txt'),
              'utf8'
            ).trim(),
            OBJECT_ENCRYPTION_KEY_VERSION: String(
              config.logging!.archive!.objectEncryptionKeyVersion
            ),
            LOG_ARCHIVE_CONTENT_HMAC_KEY: readFileSync(
              join(keysDir, 'log_archive_content_hmac_key.txt'),
              'utf8'
            ).trim(),
          });
          return true;
        } catch {
          return false;
        }
      }
    );
  }
  await inspectSecretFile(
    check,
    join(keysDir, 'pii_encryption_key.txt'),
    'PII_ENCRYPTION_KEY',
    isHexRootKey
  );
  await inspectSecretFile(
    check,
    join(keysDir, 'tenant_backup_wrapping_key.txt'),
    'TENANT_BACKUP_WRAPPING_KEY',
    isHexRootKey
  );
  await inspectSecretFile(
    check,
    join(keysDir, 'otp_hmac_secret.txt'),
    'OTP_HMAC_SECRET',
    isBase64UrlSecret
  );
  await inspectSecretFile(
    check,
    join(keysDir, 'vc_transaction_code_hmac_secret.txt'),
    'VC_TRANSACTION_CODE_HMAC_SECRET',
    isBase64UrlSecret
  );
  await inspectSecretFile(
    check,
    join(keysDir, 'vc_evidence_hmac_secret.txt'),
    'VC_EVIDENCE_HMAC_SECRET',
    isBase64UrlSecret
  );
  await inspectSecretFile(
    check,
    join(keysDir, 'vc_profile_contract_hmac_secret.txt'),
    'VC_PROFILE_CONTRACT_HMAC_SECRET',
    isBase64UrlSecret
  );
  return finishCheck(check, 'generated keys include logging, OTP, VC, and encryption secrets');
}

const NON_SECRET_KEY_FILES = new Set([
  'public.jwk.json',
  // HAIP x5c CA: public certificates and fingerprints (the private keys are not listed here).
  'vc_issuing_ca_certificate.b64.txt',
  'vc_x5c_issuing_ca_sha256.txt',
  'tenant_runtime_registry_signing_key_id.txt',
  'tenant_runtime_registry_verify.jwks.json',
  'downstream_grant_introspection_client_id.txt',
]);

const ADDITIONAL_PRIVATE_KEY_FILES = [
  'vc_root_ca_private.pem',
  'setup_token.txt',
  'setup_machine_private.pem',
  'admin_ui_bff_private.pem',
] as const;

const PLAINTEXT_SECRET_ASSIGNMENT =
  /(?:CLOUDFLARE(?:_[A-Z0-9]+)*_(?:API_)?TOKEN|RESEND_API_KEY|DOWNSTREAM_GRANT_INTROSPECTION_CLIENT_SECRET)\s*[=:]\s*["']?[^\s"']{16,}/u;

async function loadSecretLeakCandidates(
  keysDir: string
): Promise<Array<{ label: string; value: string }>> {
  const fileNames = [
    ...new Set([
      ...Object.values(SECRET_KEY_FILES).filter(
        (fileName): fileName is string => !!fileName && !NON_SECRET_KEY_FILES.has(fileName)
      ),
      ...ADDITIONAL_PRIVATE_KEY_FILES,
    ]),
  ];
  const candidates: Array<{ label: string; value: string }> = [];
  for (const fileName of fileNames) {
    const path = join(keysDir, fileName);
    if (!existsSync(path)) continue;
    const value = (await readFile(path, 'utf8')).trim();
    if (value.length >= 16) candidates.push({ label: fileName, value });
    if (fileName === 'log_archive_root_keyring.json') {
      try {
        const ring = parseLogIcebergRootKeyring(value);
        for (const [version, master] of Object.entries(ring.roots))
          candidates.push({ label: `${fileName}:version_${version}`, value: master });
      } catch {
        // The dedicated key-material validation rejects malformed registries.
      }
    }
    if (fileName.endsWith('private.jwk.json')) {
      try {
        const jwk = JSON.parse(value) as { d?: unknown };
        if (typeof jwk.d === 'string' && jwk.d.length >= 16) {
          candidates.push({ label: `${fileName}:private_parameter`, value: jwk.d });
        }
      } catch {
        // Secret format validation reports malformed key files separately.
      }
    }
  }
  return candidates;
}

async function validateGeneratedArtifactsAreSecretFree(input: {
  baseDir: string;
  env: string;
  envPaths: EnvironmentPaths;
  config: AuthrimConfig;
  configPath: string;
  lockPath: string;
  packagesDir: string;
  enabledComponents: readonly WorkerComponent[];
  keysBaseDir?: string;
}): Promise<ValidationCheck> {
  const check = makeCheck(
    'generated-artifacts-secret-free',
    'generated config, lock, and Wrangler artifacts contain no plaintext secrets'
  );
  if (input.config.keys.includeSecrets) {
    pushDetail(check, 'fail', 'config.keys.includeSecrets must remain false');
  }
  const keysDir = resolveKeysDirectory(
    input.baseDir,
    input.env,
    input.envPaths,
    input.config,
    input.keysBaseDir
  );
  const candidates = existsSync(keysDir) ? await loadSecretLeakCandidates(keysDir) : [];
  const artifactPaths = [
    input.configPath,
    input.lockPath,
    ...input.enabledComponents.flatMap((component) => [
      join(input.envPaths.wrangler, `${component}.toml`),
      join(input.packagesDir, component, 'wrangler.toml'),
    ]),
  ];

  for (const artifactPath of [...new Set(artifactPaths)]) {
    if (!existsSync(artifactPath)) continue;
    const content = await readFile(artifactPath, 'utf8');
    const artifactLabel = relative(input.baseDir, artifactPath) || artifactPath;
    for (const candidate of candidates) {
      if (content.includes(candidate.value)) {
        pushDetail(
          check,
          'fail',
          `${artifactLabel}: contains plaintext secret material from ${candidate.label}`
        );
      }
    }
    if (content.includes('-----BEGIN PRIVATE KEY-----')) {
      pushDetail(check, 'fail', `${artifactLabel}: contains a private PEM key`);
    }
    if (/"d"\s*:\s*"[A-Za-z0-9_-]{16,}"/u.test(content)) {
      pushDetail(check, 'fail', `${artifactLabel}: contains a private JWK parameter`);
    }
    if (PLAINTEXT_SECRET_ASSIGNMENT.test(content)) {
      pushDetail(check, 'fail', `${artifactLabel}: contains a plaintext provider credential`);
    }
  }

  return finishCheck(check, 'No plaintext secret material found in generated artifacts');
}

async function validateDeployWranglers(
  baseDir: string,
  env: string,
  config: AuthrimConfig,
  lock: AuthrimLock,
  packagesDir: string,
  liveCloudflare: boolean
): Promise<ValidationCheck> {
  const check = makeCheck(
    'deploy-wranglers',
    'deploy wrangler.toml matches lock resources and active profile vars'
  );
  const enabledComponents = Array.from(
    getEnabledComponents({
      saml: config.components.saml,
      async: config.components.async,
      vc: config.components.vc,
      bridge: config.components.bridge,
      policy: config.components.policy,
    })
  );

  for (const component of enabledComponents) {
    const deployPath = join(packagesDir, component, 'wrangler.toml');
    if (!existsSync(deployPath)) {
      pushDetail(check, 'fail', `${component}: packages/${component}/wrangler.toml is missing`);
    }
  }

  const resourceIds = liveCloudflare
    ? await buildWorkerDeploymentResourceIds({
        lock,
        config,
        environmentId: env,
        components: enabledComponents,
      })
    : buildResourceIdsFromLock(lock, config);
  const validation = await validateWranglerConfigs(baseDir, env, resourceIds, enabledComponents);

  for (const mismatch of validation.mismatches) {
    pushDetail(
      check,
      'fail',
      `${mismatch.component}: ${mismatch.type} ${mismatch.binding} expected=${mismatch.expected} actual=${mismatch.actual}`
    );
  }

  for (const component of enabledComponents) {
    const deployPath = join(packagesDir, component, 'wrangler.toml');
    if (!existsSync(deployPath)) {
      continue;
    }

    const content = await readFile(deployPath, 'utf-8');
    const parsed = parseWranglerToml(content, env);
    if (component !== 'ar-router') {
      for (const binding of requiredBuiltinD1Bindings(component)) {
        if (!parsed.d1[binding]) {
          pushDetail(
            check,
            'fail',
            `${component}: ${binding} binding is missing from wrangler.toml`
          );
        }
      }
    }

    if (
      config.logging?.archive &&
      lock.logArchive &&
      LOG_ARCHIVE_PRODUCER_COMPONENTS.includes(component)
    ) {
      const actual = parseGeneratedLogArchiveVars(content, env);
      for (const [name, value] of Object.entries(
        logArchiveRuntimeVars(config.logging.archive, lock.logArchive)
      )) {
        if (actual[name] !== value)
          pushDetail(check, 'fail', `${component}: ${name} does not match the owned archive`);
      }
      if (component === 'ar-management' && lock.logArchiveCold) {
        try {
          for (const [name, value] of Object.entries(
            logArchiveColdRuntimeVars(
              config.logging.archive,
              lock.logArchiveCold,
              lock.logArchive.accountId
            )
          ))
            if (actual[name] !== value)
              pushDetail(
                check,
                'fail',
                `${component}: ${name} does not match the owned cold archive`
              );
        } catch {
          pushDetail(
            check,
            'fail',
            `${component}: the recorded cold archive does not match the config`
          );
        }
      }
      if (
        (component === 'ar-lib-core' || component === 'ar-management') &&
        parsed.r2.LOG_ARCHIVE !== lock.logArchive.bucketName
      ) {
        pushDetail(check, 'fail', `${component}: LOG_ARCHIVE binding is missing or redirected`);
      }
      if (component === 'ar-lib-core' && parsed.d1.DB_ADMIN !== lock.d1.DB_ADMIN?.id)
        pushDetail(check, 'fail', `${component}: archive staging DB_ADMIN binding is invalid`);
      if (component === 'ar-management' && config.logging.archive.mode === 'pipeline') {
        const expected = `[[env.${env}.pipelines]]\nbinding = "LOG_ARCHIVE_STREAM"\nstream = "${lock.logArchive.stream?.id}"`;
        if (!content.replaceAll('\r\n', '\n').includes(expected))
          pushDetail(
            check,
            'fail',
            'ar-management: LOG_ARCHIVE_STREAM binding is missing or redirected'
          );
      }
    }

    if (component === 'ar-management') {
      for (const binding of MANAGEMENT_R2_BINDINGS) {
        const expectedBucket = lock.r2?.[binding]?.name;
        if (expectedBucket && parsed.r2[binding] !== expectedBucket) {
          pushDetail(
            check,
            'fail',
            `${component}: ${binding} expected=${expectedBucket} actual=${parsed.r2[binding] ?? '(missing)'}`
          );
        }
      }
    }

    if (component === 'ar-control') {
      const expectedBucket = lock.r2?.MIGRATION_RELEASES?.name;
      if (!expectedBucket || parsed.r2.MIGRATION_RELEASES !== expectedBucket) {
        pushDetail(
          check,
          'fail',
          `${component}: MIGRATION_RELEASES expected=${expectedBucket ?? '(missing from lock)'} actual=${parsed.r2.MIGRATION_RELEASES ?? '(missing)'}`
        );
      }
    }

    if (config.features.queue?.enabled === true) {
      if (AUDIT_QUEUE_PRODUCER_COMPONENTS.includes(component)) {
        const expectedQueue = expectedLockQueueName(lock, 'AUDIT_QUEUE');
        if (expectedQueue && parsed.queueProducers.AUDIT_QUEUE !== expectedQueue) {
          pushDetail(
            check,
            'fail',
            `${component}: AUDIT_QUEUE producer expected=${expectedQueue} actual=${parsed.queueProducers.AUDIT_QUEUE ?? '(missing)'}`
          );
        }
      }

      if (LOGGING_DELIVERY_PRODUCER_COMPONENTS.includes(component)) {
        for (const binding of LOGGING_QUEUE_BINDINGS.filter(
          (candidate) => candidate !== 'AUDIT_QUEUE'
        )) {
          const expectedQueue = expectedLockQueueName(lock, binding);
          if (expectedQueue && parsed.queueProducers[binding] !== expectedQueue) {
            pushDetail(
              check,
              'fail',
              `${component}: ${binding} producer expected=${expectedQueue} actual=${parsed.queueProducers[binding] ?? '(missing)'}`
            );
          }
        }
      }

      if (component === 'ar-management') {
        for (const binding of LOGGING_QUEUE_BINDINGS) {
          const expectedQueue = expectedLockQueueName(lock, binding);
          if (expectedQueue && !parsed.queueConsumers.includes(expectedQueue)) {
            pushDetail(
              check,
              'fail',
              `${component}: ${binding} consumer expected=${expectedQueue} actual=(missing)`
            );
          }
        }
        const vars = parseWranglerVars(content, env);
        const expectedDeliveryQueueNames = LOGGING_QUEUE_BINDINGS.filter(
          (binding) => binding !== 'AUDIT_QUEUE'
        )
          .map((binding) => expectedLockQueueName(lock, binding))
          .filter((value): value is string => !!value)
          .join(',');
        if (
          expectedDeliveryQueueNames &&
          vars.LOGGING_DELIVERY_QUEUE_NAMES !== expectedDeliveryQueueNames
        ) {
          pushDetail(
            check,
            'fail',
            `${component}: LOGGING_DELIVERY_QUEUE_NAMES expected=${expectedDeliveryQueueNames} actual=${vars.LOGGING_DELIVERY_QUEUE_NAMES ?? '(missing)'}`
          );
        }
      }
    }

    if (PROFILE_AWARE_COMPONENTS.includes(component)) {
      const vars = parseWranglerVars(content, env);
      for (const [key, value] of Object.entries(expectedProfileVars(config))) {
        if (vars[key] !== value) {
          pushDetail(
            check,
            'fail',
            `${component}: ${key} expected=${value} actual=${vars[key] ?? '(missing)'}`
          );
        }
      }
    }

    if (requiresTenantRuntimeRegistry(component) && !parsed.kv.TENANT_RUNTIME_REGISTRY) {
      pushDetail(
        check,
        'fail',
        `${component}: TENANT_RUNTIME_REGISTRY binding is required for Control Plane routing`
      );
    }

    const expectedHyperdrive = Object.values(config.profiles.references?.hyperdrive ?? {});
    if (
      getRequiredDataRolesForComponent(component).some((role) => role.startsWith('tenant_')) &&
      expectedHyperdrive.length > 0
    ) {
      for (const binding of expectedHyperdrive) {
        if (parsed.hyperdrive[binding.binding] !== binding.id) {
          pushDetail(
            check,
            'fail',
            `${component}: hyperdrive ${binding.binding} expected=${binding.id} actual=${parsed.hyperdrive[binding.binding] ?? '(missing)'}`
          );
        }
      }
    }
  }

  if (config.profiles.registry.backend === 'kv' && !lock.kv.AUTHRIM_CONFIG?.id) {
    pushDetail(
      check,
      'fail',
      'PROFILE_REGISTRY_BACKEND=kv but AUTHRIM_CONFIG namespace is missing from lock.json'
    );
  }

  return finishCheck(check, 'deploy wrangler.toml matches lock resources and active profile vars');
}

async function validateMasterWranglers(
  baseDir: string,
  env: string,
  envPaths: EnvironmentPaths,
  packagesDir: string
): Promise<ValidationCheck> {
  const check = makeCheck(
    'master-wranglers',
    '.authrim/{env}/wrangler master config is synchronized with package deploy copies'
  );
  if (!existsSync(envPaths.wrangler)) {
    pushDetail(check, 'fail', `${envPaths.wrangler} is missing`);
    return finishCheck(check, 'master wrangler config is synchronized');
  }

  const statuses = await checkWranglerStatus({ baseDir, env, packagesDir });
  for (const status of statuses) {
    if (!status.masterExists) {
      pushDetail(check, 'fail', `${status.component}: master config is missing`);
      continue;
    }
    if (!status.deployExists) {
      pushDetail(check, 'fail', `${status.component}: deploy copy is missing`);
      continue;
    }
    if (!status.inSync) {
      pushDetail(check, 'fail', `${status.component}: master and deploy copy are out of sync`);
      continue;
    }
    pushDetail(check, 'pass', `${status.component}: in sync`);
  }

  return finishCheck(check, 'master wrangler config is synchronized with package deploy copies');
}

async function validateLiveCloudflareD1(lock: AuthrimLock): Promise<ValidationCheck> {
  const check = makeCheck('live-cloudflare-d1', 'Cloudflare D1 databases in lock.json exist');

  try {
    const cloudflareDatabases = await listD1Databases();
    const byName = new Map(cloudflareDatabases.map((database) => [database.name, database.uuid]));

    for (const [binding, database] of Object.entries(lock.d1)) {
      const cloudflareId = byName.get(database.name);
      if (!cloudflareId) {
        pushDetail(check, 'fail', `${binding}: ${database.name} is missing in Cloudflare D1`);
        continue;
      }
      if (cloudflareId !== database.id) {
        pushDetail(
          check,
          'fail',
          `${binding}: ${database.name} id mismatch lock=${database.id} cloudflare=${cloudflareId}`
        );
        continue;
      }
      pushDetail(check, 'pass', `${binding}: ${database.name} (${database.id})`);
    }
  } catch (error) {
    pushDetail(
      check,
      'fail',
      `Cloudflare D1 list failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  return finishCheck(check, 'All lock.json D1 databases exist in Cloudflare');
}

async function validateLiveCloudflareKV(lock: AuthrimLock): Promise<ValidationCheck> {
  const check = makeCheck('live-cloudflare-kv', 'Cloudflare KV namespaces in lock.json exist');

  try {
    const cloudflareNamespaces = await listKVNamespaces();
    const byTitle = new Map(
      cloudflareNamespaces.map((namespace) => [namespace.title, namespace.id])
    );

    for (const [binding, namespace] of Object.entries(lock.kv)) {
      const cloudflareId = byTitle.get(namespace.name);
      if (!cloudflareId) {
        pushDetail(check, 'fail', `${binding}: ${namespace.name} is missing in Cloudflare KV`);
        continue;
      }
      if (cloudflareId !== namespace.id) {
        pushDetail(
          check,
          'fail',
          `${binding}: ${namespace.name} id mismatch lock=${namespace.id} cloudflare=${cloudflareId}`
        );
        continue;
      }
      pushDetail(check, 'pass', `${binding}: ${namespace.name} (${namespace.id})`);
    }
  } catch (error) {
    pushDetail(
      check,
      'fail',
      `Cloudflare KV list failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  return finishCheck(check, 'All lock.json KV namespaces exist in Cloudflare');
}

async function validateLiveCloudflareR2(lock: AuthrimLock): Promise<ValidationCheck> {
  const check = makeCheck('live-cloudflare-r2', 'Cloudflare R2 buckets in lock.json exist');
  const recordedBuckets = Object.entries(lock.r2 ?? {});

  if (recordedBuckets.length === 0) {
    pushDetail(check, 'pass', 'No R2 buckets are recorded in lock.json');
    return finishCheck(check, 'No R2 buckets are recorded in lock.json');
  }

  try {
    const cloudflareBuckets = await listR2Buckets({ throwOnError: true });
    const names = new Set(cloudflareBuckets.map((bucket) => bucket.name));

    for (const [binding, bucket] of recordedBuckets) {
      if (!names.has(bucket.name)) {
        pushDetail(check, 'fail', `${binding}: ${bucket.name} is missing in Cloudflare R2`);
        continue;
      }
      pushDetail(check, 'pass', `${binding}: ${bucket.name}`);
    }
  } catch (error) {
    pushDetail(
      check,
      'fail',
      `Cloudflare R2 list failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  return finishCheck(check, 'All lock.json R2 buckets exist in Cloudflare');
}

async function validateLiveControlPlaneBootstrap(
  config: AuthrimConfig,
  lock: AuthrimLock
): Promise<ValidationCheck> {
  const check = makeCheck(
    'live-control-plane-bootstrap',
    'Initial Control Plane resources are accepted by the Control Worker'
  );

  for (const role of ['default', 'users', 'pii'] as const) {
    const binding = bootstrapBindingForRole(config.environment.prefix, role);
    const database = lock.d1[binding];
    if (!database?.id || !database.name) {
      pushDetail(check, 'fail', `${binding}: missing from lock.json`);
      continue;
    }
    pushDetail(check, 'pass', `${binding}: ${database.name}`);
  }

  const controlDb = lock.d1.CONTROL_DB;
  if (!controlDb?.id) {
    pushDetail(check, 'fail', 'CONTROL_DB is missing from lock.json');
    return finishCheck(check, 'CONTROL_DB is required for bootstrap handoff validation');
  }

  try {
    const rows = await queryD1Rows<{ state: string }>(
      controlDb.id,
      `SELECT state FROM control_bootstrap_handoffs WHERE environment_id = ${sqlString(config.environment.prefix)};`
    );
    if (rows[0]?.state !== 'accepted') {
      pushDetail(check, 'fail', `bootstrap handoff state: ${rows[0]?.state ?? 'missing'}`);
    } else {
      pushDetail(check, 'pass', 'bootstrap handoff state: accepted');
    }
  } catch (error) {
    pushDetail(
      check,
      'fail',
      `bootstrap handoff query failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  return finishCheck(check, 'Initial resources and Control Plane handoff are consistent');
}

async function validateLiveRuntimeD1Schema(
  lock: AuthrimLock,
  env: string
): Promise<ValidationCheck> {
  const check = makeCheck(
    'live-runtime-d1-schema',
    'Live D1 databases contain runtime schema tables required by current workers'
  );

  for (const requirement of LIVE_RUNTIME_D1_SCHEMA_REQUIREMENTS.map((entry) => ({
    ...entry,
    binding: resolveBootstrapBinding(entry.binding, env),
  }))) {
    const database = lock.d1[requirement.binding];
    if (!database?.id) {
      pushDetail(check, 'fail', `${requirement.binding}: missing from lock.json`);
      continue;
    }

    try {
      const tableList = requirement.tables.map(sqlString).join(', ');
      const rows = await queryD1Rows<{ name: string }>(
        database.id,
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${tableList}) ORDER BY name;`
      );
      const existingTables = new Set(
        rows.map((row) => row.name).filter((name): name is string => typeof name === 'string')
      );
      const missingTables = requirement.tables.filter((table) => !existingTables.has(table));

      if (missingTables.length > 0) {
        pushDetail(
          check,
          'fail',
          `${requirement.binding} (${database.name}) missing ${requirement.label} table(s): ${missingTables.join(', ')}`
        );
      } else {
        pushDetail(
          check,
          'pass',
          `${requirement.binding} (${database.name}) has ${requirement.label} tables`
        );
      }
    } catch (error) {
      pushDetail(
        check,
        'fail',
        `${requirement.binding} (${database.name}) schema query failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  const usersBootstrapBinding = bootstrapBindingForRole(env, 'users');
  const coreDatabase = lock.d1[usersBootstrapBinding];
  if (coreDatabase?.id) {
    try {
      const foreignKeys = await queryD1Rows<{ table?: string; from?: string; to?: string }>(
        coreDatabase.id,
        'PRAGMA foreign_key_list(user_custom_fields);'
      );
      const legacyUsersCoreReferences = foreignKeys.filter(
        (row) => row.table === 'users_core' && row.from === 'user_id'
      );
      if (legacyUsersCoreReferences.length > 0) {
        pushDetail(
          check,
          'fail',
          `${usersBootstrapBinding} (${coreDatabase.name}) user_custom_fields still references legacy users_core(id)`
        );
      } else {
        pushDetail(
          check,
          'pass',
          `${usersBootstrapBinding} (${coreDatabase.name}) user_custom_fields has no legacy users_core FK`
        );
      }
    } catch (error) {
      pushDetail(
        check,
        'fail',
        `${usersBootstrapBinding} (${coreDatabase.name}) user_custom_fields FK query failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  return finishCheck(check, 'Live D1 runtime schema tables are present');
}

export async function validateGeneratedEnvironment(
  options: GeneratedEnvValidationOptions
): Promise<GeneratedEnvValidationResult> {
  const baseDir = resolve(options.baseDir);
  const envPaths = getEnvironmentPaths({ baseDir, env: options.env });
  const configPath = options.configPath ? resolve(options.configPath) : envPaths.config;
  const packagesDir = options.packagesDir
    ? resolve(options.packagesDir)
    : join(baseDir, 'packages');

  const configCheck = makeCheck('config', 'config.json is readable');
  let config: AuthrimConfig;
  try {
    config = await readConfig(configPath);
    pushDetail(configCheck, 'pass', configPath);
  } catch (error) {
    pushDetail(
      configCheck,
      'fail',
      `${configPath}: ${error instanceof Error ? error.message : String(error)}`
    );
    return {
      ok: false,
      env: options.env,
      baseDir,
      configPath,
      lockPath: envPaths.lock,
      lockType: 'new',
      enabledComponents: [],
      checks: [finishCheck(configCheck, 'config.json is not readable')],
    };
  }

  const lockCheck = makeCheck('lock', 'lock.json is readable');
  const loadedLock = await loadLockFileAuto(baseDir, options.env);
  if (!loadedLock.lock) {
    pushDetail(lockCheck, 'fail', `${loadedLock.path} is missing`);
    return {
      ok: false,
      env: options.env,
      baseDir,
      configPath,
      lockPath: loadedLock.path,
      lockType: loadedLock.type,
      enabledComponents: [],
      checks: [
        finishCheck(configCheck, 'config.json is readable'),
        finishCheck(lockCheck, 'lock.json is not readable'),
      ],
    };
  }
  pushDetail(lockCheck, 'pass', `${loadedLock.path} (${loadedLock.type})`);
  const lock = loadedLock.lock;

  const enabledComponents = Array.from(
    getEnabledComponents({
      saml: config.components.saml,
      async: config.components.async,
      vc: config.components.vc,
      bridge: config.components.bridge,
      policy: config.components.policy,
    })
  );

  const checks = [
    finishCheck(configCheck, 'config.json is readable'),
    finishCheck(lockCheck, 'lock.json is readable'),
    validateRequiredD1Bindings(lock),
    validatePiiPhysicalIsolation(lock, options.env),
    validateMigrationReleaseR2Binding(lock),
    validateLoggingR2Bindings(config, lock),
    validateLoggingQueueBindings(config, lock),
    validateDefaultProfileReferences(config),
    validateActiveProfileCompatibility(config),
    inspectNonDefaultProfiles(config),
    await validateLoggingSecretMaterial(
      baseDir,
      options.env,
      envPaths,
      config,
      options.keysBaseDir
    ),
    await validateGeneratedArtifactsAreSecretFree({
      baseDir,
      env: options.env,
      envPaths,
      config,
      configPath,
      lockPath: loadedLock.path,
      packagesDir,
      enabledComponents,
      keysBaseDir: options.keysBaseDir,
    }),
    await validateDeployWranglers(
      baseDir,
      options.env,
      config,
      lock,
      packagesDir,
      options.liveCloudflare === true
    ),
    await validateMasterWranglers(baseDir, options.env, envPaths, packagesDir),
  ];

  if (options.liveCloudflare) {
    checks.push(
      await validateLiveCloudflareD1(lock),
      await validateLiveCloudflareKV(lock),
      await validateLiveCloudflareR2(lock),
      await validateLiveRuntimeD1Schema(lock, options.env),
      await validateLiveControlPlaneBootstrap(config, lock)
    );
  }

  return {
    ok: checks.every((check) => check.status !== 'fail'),
    env: options.env,
    baseDir,
    configPath,
    lockPath: loadedLock.path,
    lockType: loadedLock.type,
    enabledComponents,
    checks,
  };
}
