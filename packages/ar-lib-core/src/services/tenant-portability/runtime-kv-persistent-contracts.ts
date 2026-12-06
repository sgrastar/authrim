import { parseWalletAllowlist } from '../../vc/wallet-allowlist-read';
import {
  buildAuditStorageConfigFromProfile,
  buildPrimaryBackendMap,
} from '../audit/runtime-targets';
import { calculateRetentionUntil, sanitizeEventDetails } from '../audit/utils';
import type { TenantPIIConfig } from '../audit/types';
import { parseStoredAuditRoutingRules } from '../../utils/audit-log';
import type { AuditProfile } from '../../types/runtime-profile';
import { AUDIT_PII_CONFIG_KEY } from '../../types/settings/audit-pii';
import { AUDIT_ROUTING_RULES_KEY } from '../../types/settings/audit-routing';
import type { RuntimeKvBinding } from './runtime-kv-key-classes';

/**
 * Capture / validate / restore contracts for P keys that the SAML and discovery runtimes read and
 * that neither `legacy-kv-contract.ts` nor `settings-key-ownership.ts` covers. They describe what a
 * capture would hold and how a value is checked; they do not authorize a capture or a copy.
 */
/** Descriptors only: the row layouts are decided where the AWS runtime reads them. */
export type RuntimeKvRestoreTarget =
  | Readonly<{
      kind: 'aws_pg_settings_row';
      table: 'tenant_settings_documents' | 'platform_settings_documents';
      scope: 'tenant' | 'platform';
      category: string;
      /** For a scalar kept as one field of a platform document. */
      field?: string;
    }>
  | Readonly<{
      /** A runtime audit/residency profile; D1 `profile_registry` is its source of truth. */
      kind: 'aws_pg_profile_registry_row';
      table: 'profile_registry';
    }>
  | Readonly<{
      /** One persistent SAML NameID record per (tenant, SP, subject). */
      kind: 'aws_pg_saml_persistent_nameid_row';
      table: 'saml_persistent_nameid_registry';
    }>;

export type RuntimeKvValueCheck = { ok: true } | { ok: false; reason: string };

export interface RuntimeKvPersistentContract {
  rowId: string;
  readBy: readonly ('ar-saml' | 'ar-discovery')[];
  /** The exact keys a capture holds for a tenant (platform scope ignores the tenant). */
  captureKeys(tenantId: string): readonly string[];
  /** Instead of exact keys: every key under this prefix is a record (one per SP and subject). */
  capturePrefix?(tenantId: string): string;
  /** The binding that held the value is recorded with the capture. */
  captureBindings: readonly RuntimeKvBinding[];
  /** Key, value, and the tenant being captured: type and tenant binding. */
  validate(key: string, value: string, context: { tenantId: string }): Promise<RuntimeKvValueCheck>;
  /** Where one captured key is restored (descriptor only). */
  restoreTarget(key: string): RuntimeKvRestoreTarget;
}

const MAX_VALUE_BYTES = 256 * 1024;
const TENANT_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const bad = (reason: string): RuntimeKvValueCheck => ({ ok: false, reason });
const ok: RuntimeKvValueCheck = { ok: true };

function parseObject(value: string): Record<string, unknown> | null {
  if (new TextEncoder().encode(value).byteLength > MAX_VALUE_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function tenantKeyCheck(key: string, expected: string): RuntimeKvValueCheck | null {
  // The value carries no tenant id, so the key is the binding: it must be the captured tenant's.
  return key === expected ? null : bad('key_not_for_tenant');
}

/** Platform-wide scalar kept as one field of a platform document (names are placeholders). */
const platformScalar = (field: string): RuntimeKvRestoreTarget => ({
  kind: 'aws_pg_settings_row',
  table: 'platform_settings_documents',
  scope: 'platform',
  category: 'legacy-runtime-kv',
  field,
});

/** Names of `flag:{name}` keys read by the SAML and discovery code (see the test for how found). */
export const RUNTIME_FLAG_NAMES_READ_BY_TARGETS = ['ENABLE_FLOW_ENGINE'] as const;

const DIRECT_CONTRACTS: readonly RuntimeKvPersistentContract[] = [
  {
    rowId: 'settings-tenant-saml',
    readBy: ['ar-saml'],
    captureKeys: (tenantId) => [`settings:tenant:${tenantId}:saml`],
    captureBindings: ['SETTINGS'],
    async validate(key, value, { tenantId }) {
      if (!TENANT_ID.test(tenantId)) return bad('tenant_id_invalid');
      const wrongTenant = tenantKeyCheck(key, `settings:tenant:${tenantId}:saml`);
      if (wrongTenant) return wrongTenant;
      const doc = parseObject(value);
      if (!doc) return bad('not_a_json_object');
      for (const style of [doc.entityIdStyle, doc.entity_id_style]) {
        if (style !== undefined && style !== 'role_url' && style !== 'metadata_url') {
          return bad('entity_id_style_invalid');
        }
      }
      for (const policy of [doc.interactiveLoginUrlPolicy, doc.interactive_login_url_policy]) {
        if (policy !== undefined && policy !== 'tenant_host' && policy !== 'ui_base_url') {
          return bad('interactive_login_url_policy_invalid');
        }
      }
      for (const field of [
        'certificateSubject',
        'certificateSubjectAlternativeNames',
        'signingKeyPolicies',
      ]) {
        const v = doc[field];
        if (v !== undefined && (typeof v !== 'object' || v === null || Array.isArray(v))) {
          return bad(`${field}_invalid`);
        }
      }
      if (doc.updatedAt !== undefined && typeof doc.updatedAt !== 'number') {
        return bad('updated_at_invalid');
      }
      return ok;
    },
    restoreTarget: () => ({
      kind: 'aws_pg_settings_row',
      table: 'tenant_settings_documents',
      scope: 'tenant',
      category: 'saml',
    }),
  },
  {
    rowId: 'settings-tenant-wallet-attestation-allowlist',
    readBy: ['ar-discovery'],
    captureKeys: (tenantId) => [`settings:tenant:${tenantId}:wallet-attestation-allowlist`],
    // The value may sit in either binding; the capture records which one held it.
    captureBindings: ['SETTINGS', 'AUTHRIM_CONFIG'],
    async validate(key, value, { tenantId }) {
      if (!TENANT_ID.test(tenantId)) return bad('tenant_id_invalid');
      const wrongTenant = tenantKeyCheck(
        key,
        `settings:tenant:${tenantId}:wallet-attestation-allowlist`
      );
      if (wrongTenant) return wrongTenant;
      // The very parser the runtime applies: shape, limits, unique clients, redirect URIs, anchors
      // and pins. Whatever it rejects, a restore would make the runtime refuse wallet sign-in.
      try {
        if (new TextEncoder().encode(value).byteLength > MAX_VALUE_BYTES) return bad('too_large');
        await parseWalletAllowlist(JSON.parse(value));
        return ok;
      } catch (error) {
        return bad(error instanceof Error ? error.message : 'wallet_allowlist_invalid');
      }
    },
    restoreTarget: () => ({
      kind: 'aws_pg_settings_row',
      table: 'tenant_settings_documents',
      scope: 'tenant',
      category: 'wallet-attestation-allowlist',
    }),
  },
  {
    rowId: 'settings-tenant-agent-access',
    readBy: ['ar-discovery'],
    captureKeys: (tenantId) => [`settings:tenant:${tenantId}:agent-access`],
    captureBindings: ['SETTINGS', 'AUTHRIM_CONFIG'],
    async validate(key, value, { tenantId }) {
      if (!TENANT_ID.test(tenantId)) return bad('tenant_id_invalid');
      const wrongTenant = tenantKeyCheck(key, `settings:tenant:${tenantId}:agent-access`);
      if (wrongTenant) return wrongTenant;
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        return bad('not_json');
      }
      // The reader takes either a bare flag or an object with `agent.mcp.enabled`.
      if (typeof parsed === 'boolean') return ok;
      const doc = parseObject(value);
      if (!doc) return bad('agent_access_shape_invalid');
      const flag = doc['agent.mcp.enabled'];
      return flag === undefined || typeof flag === 'boolean'
        ? ok
        : bad('agent_mcp_enabled_invalid');
    },
    restoreTarget: () => ({
      kind: 'aws_pg_settings_row',
      table: 'tenant_settings_documents',
      scope: 'tenant',
      category: 'agent-access',
    }),
  },
  {
    rowId: 'saml-strict-inresponseto',
    readBy: ['ar-saml'],
    captureKeys: () => ['SAML_STRICT_INRESPONSETO'],
    captureBindings: ['AUTHRIM_CONFIG'],
    validate: async (key, value) =>
      key !== 'SAML_STRICT_INRESPONSETO'
        ? bad('key_unexpected')
        : /^(true|false)$/i.test(value)
          ? ok
          : bad('boolean_string_expected'),
    restoreTarget: (key) => platformScalar(key),
  },
  {
    rowId: 'native-sso-config',
    readBy: ['ar-discovery'],
    captureKeys: () => ['config:native-sso'],
    captureBindings: ['AUTHRIM_CONFIG'],
    async validate(key, value) {
      if (key !== 'config:native-sso') return bad('key_unexpected');
      const doc = parseObject(value);
      if (!doc) return bad('not_a_json_object');
      if (doc.enabled !== undefined && typeof doc.enabled !== 'boolean')
        return bad('enabled_invalid');
      for (const field of [
        'deviceSecretTTLDays',
        'maxDeviceSecretsPerUser',
        'maxUseCountPerSecret',
        'deviceSecretRotationOverlapSeconds',
      ]) {
        const v = doc[field];
        if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < 0))
          return bad(`${field}_invalid`);
      }
      return ok;
    },
    restoreTarget: (key) => platformScalar(key),
  },
  {
    rowId: 'flag',
    readBy: ['ar-discovery'],
    captureKeys: () => RUNTIME_FLAG_NAMES_READ_BY_TARGETS.map((name) => `flag:${name}`),
    captureBindings: ['AUTHRIM_CONFIG'],
    async validate(key, value) {
      const name = /^flag:([A-Z][A-Z0-9_]{0,63})$/.exec(key)?.[1];
      if (!name || !(RUNTIME_FLAG_NAMES_READ_BY_TARGETS as readonly string[]).includes(name)) {
        return bad('flag_not_read_by_target');
      }
      return value === 'true' || value === 'false' ? ok : bad('boolean_string_expected');
    },
    restoreTarget: (key) => platformScalar(key),
  },
  {
    rowId: 'saml-persistent-nameid',
    readBy: ['ar-saml'],
    // A record per (SP, subject): captured by prefix, not by exact key.
    captureKeys: () => [],
    capturePrefix: (tenantId) => `saml:persistent-nameid:tenant:${tenantId}:sp:`,
    // `env.KV ?? env.STATE_STORE`. With ENABLE_SAML_DR_EXPORT the registry is not KV at all but the
    // session-revocation-backed registry of services/saml-dr-nameid-registry (same key and value
    // shape, 16 KiB cap), and that DR path remains the authority for capture and restore; this
    // contract is the KV-mode counterpart and must agree with it.
    captureBindings: ['KV', 'STATE_STORE'],
    async validate(key, value, { tenantId }) {
      if (!TENANT_ID.test(tenantId)) return bad('tenant_id_invalid');
      const match =
        /^saml:persistent-nameid:tenant:([a-zA-Z0-9_-]{1,128}):sp:([^:]+):subject:([^:]+)$/.exec(
          key
        );
      if (!match) return bad('key_shape_invalid');
      if (match[1] !== tenantId) return bad('key_not_for_tenant');
      if (new TextEncoder().encode(value).byteLength > 16 * 1024) return bad('too_large');
      const doc = parseObject(value);
      if (!doc || doc.version !== 1) return bad('not_a_version_1_record');
      let spEntityId: string;
      let subjectId: string;
      try {
        spEntityId = decodeURIComponent(match[2]);
        subjectId = decodeURIComponent(match[3]);
      } catch {
        return bad('key_encoding_invalid');
      }
      // The record must say what its key says: tenant, SP and subject are bound twice.
      if (doc.tenantId !== tenantId) return bad('record_tenant_mismatch');
      if (doc.spEntityId !== spEntityId) return bad('record_sp_mismatch');
      if (doc.subjectId !== subjectId) return bad('record_subject_mismatch');
      if (typeof doc.nameId !== 'string' || doc.nameId.length === 0) return bad('name_id_invalid');
      if (typeof doc.createdAt !== 'number' || !Number.isFinite(doc.createdAt)) {
        return bad('created_at_invalid');
      }
      return ok;
    },
    restoreTarget: () => ({
      kind: 'aws_pg_saml_persistent_nameid_row',
      table: 'saml_persistent_nameid_registry',
    }),
  },
];

const AUDIT_PROFILE_KEY = /^profile-registry:(audit|residency):([^\s]{1,256})$/;

function jsonValue(value: string): { ok: true; value: unknown } | { ok: false } {
  if (new TextEncoder().encode(value).byteLength > MAX_VALUE_BYTES) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(value) };
  } catch {
    return { ok: false };
  }
}

/** Platform settings document restored as such; the legacy key restores into its field. */
const platformDocument = (category: string, field?: string): RuntimeKvRestoreTarget => ({
  kind: 'aws_pg_settings_row',
  table: 'platform_settings_documents',
  scope: 'platform',
  category,
  ...(field ? { field } : {}),
});

/**
 * Routing rules as the runtime reads them: the consumer's own parse (`parseStoredAuditRoutingRules`,
 * which normalizes targets and throws on a malformed one, a failure the plan resolver swallows by
 * dropping every saved rule), then the fields the retention and routing code touches.
 */
function checkRoutingRulesArray(rules: unknown): RuntimeKvValueCheck {
  if (!Array.isArray(rules)) return bad('audit_routing_rules_invalid');
  let parsed: ReturnType<typeof parseStoredAuditRoutingRules>;
  try {
    if (!rules.every(isObject)) return bad('audit_routing_rule_invalid');
    parsed = parseStoredAuditRoutingRules(JSON.stringify(rules));
  } catch {
    return bad('audit_routing_rule_unparseable');
  }
  if (parsed.length !== rules.length) return bad('audit_routing_rule_dropped');
  for (const rule of parsed) {
    if (typeof rule.name !== 'string' || typeof rule.enabled !== 'boolean') {
      return bad('audit_routing_rule_invalid');
    }
    if (typeof rule.priority !== 'number' || !Number.isFinite(rule.priority)) {
      return bad('audit_routing_rule_priority_invalid');
    }
    if (!isObject(rule.conditions)) return bad('audit_routing_rule_conditions_invalid');
    if (rule.retention !== undefined) {
      if (!isObject(rule.retention)) return bad('audit_routing_rule_retention_invalid');
      for (const days of [
        rule.retention.eventLogRetentionDays,
        rule.retention.piiLogRetentionDays,
      ]) {
        if (
          days !== undefined &&
          (typeof days !== 'number' || !Number.isFinite(days) || days < 0)
        ) {
          return bad('audit_routing_rule_retention_invalid');
        }
      }
    }
  }
  return ok;
}

const DETAIL_LEVELS = ['minimal', 'standard', 'detailed'];

/**
 * A stored PII config is used whole (readStoredTenantPIIConfig casts it and the audit service takes
 * it as its defaults), so it must be a complete config. The real consumer runs on it:
 * `sanitizeEventDetails` reads `piiFields`; the retention fields are read by resolveAuditRetention.
 */
function checkPiiConfig(config: unknown): RuntimeKvValueCheck {
  if (!isObject(config)) return bad('pii_config_invalid');
  const c = config as Record<string, unknown>;
  if (!isObject(c.piiFields)) return bad('pii_fields_invalid');
  if (!Object.values(c.piiFields as Record<string, unknown>).every((v) => typeof v === 'boolean')) {
    return bad('pii_fields_invalid');
  }
  if (typeof c.eventLogDetailLevel !== 'string' || !DETAIL_LEVELS.includes(c.eventLogDetailLevel)) {
    return bad('event_log_detail_level_invalid');
  }
  for (const field of ['eventLogRetentionDays', 'piiLogRetentionDays']) {
    const v = c[field];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return bad(`${field}_invalid`);
  }
  const ops = c.operationalLogRetentionDays;
  if (ops !== undefined && (typeof ops !== 'number' || !Number.isFinite(ops) || ops < 0)) {
    return bad('operationalLogRetentionDays_invalid');
  }
  try {
    sanitizeEventDetails({}, config as TenantPIIConfig);
  } catch {
    return bad('pii_config_unusable');
  }
  return ok;
}

const TARGET_TYPES = ['d1', 'postgres', 'mysql', 'r2', 'logpush', 'firehose', 'http'];

/** One audit target, with the fields runtime-targets reads for its type. */
function checkAuditTarget(target: unknown): boolean {
  if (!isObject(target)) return false;
  const t = target as Record<string, unknown>;
  if (typeof t.type !== 'string' || !TARGET_TYPES.includes(t.type)) return false;
  const str = (v: unknown) => typeof v === 'string' && v.length > 0;
  switch (t.type) {
    case 'r2':
      return str(t.bucketRef);
    case 'logpush':
      return str(t.destinationRef);
    case 'firehose':
      return str(t.streamRef);
    case 'http':
      return str(t.url) || str(t.urlRef);
    default:
      return true;
  }
}

const RETENTION_DAY_FIELDS = [
  'eventLogRetentionDays',
  'piiLogRetentionDays',
  'minimumRetentionDays',
  'primaryDays',
  'archiveDays',
];

/**
 * Same types and ranges as `AuditRetentionSchema` in ar-management/src/runtime-profiles.ts, which
 * is private to that package (strict object; days are positive integers or null; the flag is a
 * boolean). A non-number yields NaN and a non-positive value a past expiry in
 * `calculateRetentionUntil`. The schema has no upper bound, but a very large day count also
 * yields NaN there, so each day count must also give a finite expiry in the future.
 */
function checkAuditRetention(retention: unknown): boolean {
  if (!isObject(retention)) return false;
  const r = retention as Record<string, unknown>;
  const known = new Set([...RETENTION_DAY_FIELDS, 'archiveBeforeDelete']);
  if (Object.keys(r).some((key) => !known.has(key))) return false;
  if (r.archiveBeforeDelete !== undefined && typeof r.archiveBeforeDelete !== 'boolean')
    return false;
  return RETENTION_DAY_FIELDS.every((field) => {
    const v = r[field];
    if (v === undefined || v === null) return true;
    if (!Number.isSafeInteger(v) || (v as number) <= 0) return false;
    const until = calculateRetentionUntil(v as number);
    return Number.isFinite(until) && until > Date.now();
  });
}

/** An audit profile: the real storage-config builders run on it, after the per-target checks. */
function checkAuditProfile(doc: Record<string, unknown>): RuntimeKvValueCheck {
  if (!Array.isArray(doc.sinks) || !doc.sinks.every(checkAuditTarget)) {
    return bad('audit_profile_sinks_invalid');
  }
  if (doc.primary !== null && !checkAuditTarget(doc.primary)) {
    return bad('audit_profile_primary_invalid');
  }
  if (doc.archive !== undefined && doc.archive !== null && !checkAuditTarget(doc.archive)) {
    return bad('audit_profile_archive_invalid');
  }
  if (doc.retention !== undefined && !checkAuditRetention(doc.retention)) {
    return bad('audit_profile_retention_invalid');
  }
  try {
    const profile = doc as unknown as AuditProfile;
    buildAuditStorageConfigFromProfile(profile);
    buildPrimaryBackendMap(profile);
  } catch {
    return bad('audit_profile_unusable');
  }
  return ok;
}

const LOCATION_HINTS = ['auto', 'wnam', 'enam', 'weur', 'eeur', 'apac', 'oc'];
const JURISDICTIONS = ['none', 'eu', 'jp', 'us'];

/** A settings document with one field that must be absent or satisfy `check`. */
function checkDocumentField(
  value: string,
  field: string,
  check: (v: unknown) => RuntimeKvValueCheck
): RuntimeKvValueCheck {
  const doc = parseObject(value);
  if (!doc) return bad('not_a_json_object');
  return doc[field] === undefined ? ok : check(doc[field]);
}

const isObject = (v: unknown): boolean => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Reached from the SAML and discovery runtimes through `createAuditLog` and its helpers
 * (resolveTenantAuditProfileFromEnv, readStoredTenantPIIConfig, the routing-rule readers).
 * The audit routing rules and PII config exist as a canonical settings document and as an older
 * key; the contracts name both and the older one restores into the document's field.
 */
const AUDIT_CONTRACTS: readonly RuntimeKvPersistentContract[] = [
  {
    rowId: 'settings-platform-audit-routing',
    readBy: ['ar-saml'],
    captureKeys: () => ['settings:platform:audit-routing'],
    captureBindings: ['SETTINGS'],
    async validate(key, value) {
      if (key !== 'settings:platform:audit-routing') return bad('key_unexpected');
      return checkDocumentField(value, AUDIT_ROUTING_RULES_KEY, checkRoutingRulesArray);
    },
    restoreTarget: () => platformDocument('audit-routing'),
  },
  {
    rowId: 'audit-routing-rules-legacy',
    readBy: ['ar-saml'],
    captureKeys: () => ['audit_routing_rules'],
    captureBindings: ['AUTHRIM_CONFIG'],
    async validate(key, value) {
      if (key !== 'audit_routing_rules') return bad('key_unexpected');
      const parsed = jsonValue(value);
      return parsed.ok ? checkRoutingRulesArray(parsed.value) : bad('not_json');
    },
    // Only while the canonical document does not exist (see the row's crossKey rule).
    restoreTarget: () => platformDocument('audit-routing', AUDIT_ROUTING_RULES_KEY),
  },
  {
    rowId: 'settings-tenant-audit-pii',
    readBy: ['ar-saml'],
    captureKeys: (tenantId) => [`settings:tenant:${tenantId}:audit-pii`],
    captureBindings: ['SETTINGS'],
    async validate(key, value, { tenantId }) {
      if (!TENANT_ID.test(tenantId)) return bad('tenant_id_invalid');
      const wrongTenant = tenantKeyCheck(key, `settings:tenant:${tenantId}:audit-pii`);
      if (wrongTenant) return wrongTenant;
      return checkDocumentField(value, AUDIT_PII_CONFIG_KEY, (v) =>
        v === null ? ok : checkPiiConfig(v)
      );
    },
    restoreTarget: () => ({
      kind: 'aws_pg_settings_row',
      table: 'tenant_settings_documents',
      scope: 'tenant',
      category: 'audit-pii',
    }),
  },
  {
    rowId: 'pii-config',
    readBy: ['ar-saml'],
    captureKeys: (tenantId) => [`pii_config:${tenantId}`],
    captureBindings: ['AUTHRIM_CONFIG'],
    async validate(key, value, { tenantId }) {
      if (!TENANT_ID.test(tenantId)) return bad('tenant_id_invalid');
      const wrongTenant = tenantKeyCheck(key, `pii_config:${tenantId}`);
      if (wrongTenant) return wrongTenant;
      const parsed = jsonValue(value);
      return parsed.ok ? checkPiiConfig(parsed.value) : bad('pii_config_invalid');
    },
    restoreTarget: () => ({
      kind: 'aws_pg_settings_row',
      table: 'tenant_settings_documents',
      scope: 'tenant',
      category: 'audit-pii',
      field: AUDIT_PII_CONFIG_KEY,
    }),
  },
  {
    rowId: 'profile-registry',
    readBy: ['ar-saml'],
    captureKeys: () => [],
    capturePrefix: () => 'profile-registry:',
    // Read as `AUTHRIM_CONFIG ?? SETTINGS`; the capture records the one that held it.
    captureBindings: ['AUTHRIM_CONFIG', 'SETTINGS'],
    async validate(key, value) {
      const match = AUDIT_PROFILE_KEY.exec(key);
      if (!match) return bad('key_shape_invalid');
      // No runtime parser exists (the reader JSON-parses and casts), so the contract fixes the
      // minimum the readers rely on: the record names its own kind and id.
      const doc = parseObject(value);
      if (!doc) return bad('not_a_json_object');
      if (doc.kind !== match[1]) return bad('profile_kind_mismatch');
      if (doc.id !== match[2]) return bad('profile_id_mismatch');
      if (typeof doc.label !== 'string') return bad('profile_label_invalid');
      if (match[1] === 'audit') return checkAuditProfile(doc);
      // Residency profiles have no consumer that parses them; check the types they declare.
      if (!LOCATION_HINTS.includes(String(doc.locationHint)))
        return bad('residency_profile_invalid');
      if (!JURISDICTIONS.includes(String(doc.jurisdiction)))
        return bad('residency_profile_invalid');
      if (doc.allowedRegions !== undefined && !Array.isArray(doc.allowedRegions)) {
        return bad('residency_profile_invalid');
      }
      return ok;
    },
    restoreTarget: () => ({ kind: 'aws_pg_profile_registry_row', table: 'profile_registry' }),
  },
];

export const RUNTIME_KV_PERSISTENT_CONTRACTS: readonly RuntimeKvPersistentContract[] = [
  ...DIRECT_CONTRACTS,
  ...AUDIT_CONTRACTS,
];
