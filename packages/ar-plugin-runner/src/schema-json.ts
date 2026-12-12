export interface StoredHookPolicy {
  capability: string;
  timeout_ms: number;
  failure_policy: 'fail_open' | 'fail_closed' | 'retry_async';
  max_attempts: number;
  async_retry_budget_seconds: number;
  circuit_breaker_threshold: number;
  circuit_breaker_cooldown_seconds: number;
  updated_at: number;
}

export interface StoredEgressHostRule {
  rule_id: string;
  match_kind: 'exact' | 'suffix_wildcard';
  host_pattern: string;
  created_at: number;
}

export interface StoredCredentialSlot {
  config_key: string;
  required: 0 | 1;
  destination_host: string;
  injection_kind: 'header' | 'bearer';
  injection_name: string;
  updated_at: number;
}

export interface StoredHumanVerificationConfig {
  provider: 'turnstile' | 'hcaptcha' | 'recaptcha';
  site_key: string;
  expected_hostname: string | null;
  widget_mode: 'managed' | 'checkbox' | 'invisible' | 'score';
  score_threshold: number;
  config_fingerprint: string;
  created_at: number;
  updated_at: number;
}

export interface StoredInstallationMutationScope {
  mutation_scope: string;
  state: 'enabled' | 'disabled';
  updated_at: number;
}

export interface StoredApprovedMutationScope {
  mutation_scope: string;
  approved_at: number;
}

export interface StoredConfigMutation {
  request_fingerprint: string;
  fingerprint_key_id: string;
  state: 'applying' | 'applied';
  applied_at: number | null;
}

export interface StoredNotificationRouteEntry {
  priority: number;
  installation_id: string;
  created_at: number;
}

export interface StoredRolloutResult {
  installation_id: string;
  tenant_id: string;
  state: 'succeeded' | 'blocked' | 'failed';
  error_code: string | null;
  updated_at: number;
}

export function parseJsonArray<T>(raw: string | null | undefined, errorCode: string): T[] {
  if (raw === null || raw === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(errorCode);
  }
  if (!Array.isArray(parsed)) throw new Error(errorCode);
  return parsed as T[];
}

export function parseJsonObject<T extends Record<string, unknown>>(
  raw: string | null | undefined,
  errorCode: string
): T {
  if (raw === null || raw === undefined) return {} as T;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(errorCode);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(errorCode);
  }
  return parsed as T;
}

export function findHookPolicy(
  raw: string | null | undefined,
  capability: string,
  errorCode: string
): StoredHookPolicy | null {
  const entries = parseJsonArray<Record<string, unknown>>(raw, errorCode);
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(errorCode);
    }
    if (entry.capability === capability) {
      return entry as unknown as StoredHookPolicy;
    }
  }
  return null;
}

export function upsertHookPolicyJson(
  existingRaw: string | null | undefined,
  policy: StoredHookPolicy,
  errorCode: string
): string {
  const entries = parseJsonArray<StoredHookPolicy>(existingRaw, errorCode).filter(
    (entry) => entry && typeof entry === 'object' && entry.capability !== policy.capability
  );
  entries.push(policy);
  entries.sort((left, right) => String(left.capability).localeCompare(String(right.capability)));
  return JSON.stringify(entries);
}

export function upsertEgressRuleJson(
  existingRaw: string | null | undefined,
  rule: StoredEgressHostRule,
  errorCode: string
): string {
  const entries = parseJsonArray<StoredEgressHostRule>(existingRaw, errorCode).filter(
    (entry) => entry && typeof entry === 'object' && entry.rule_id !== rule.rule_id
  );
  entries.push(rule);
  entries.sort((left, right) => String(left.rule_id).localeCompare(String(right.rule_id)));
  return JSON.stringify(entries);
}

export function parseEgressRules(
  raw: string | null | undefined,
  errorCode: string
): StoredEgressHostRule[] {
  const entries = parseJsonArray<Record<string, unknown>>(raw, errorCode);
  return entries
    .map((entry) => {
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry) ||
        typeof entry.rule_id !== 'string' ||
        (entry.match_kind !== 'exact' && entry.match_kind !== 'suffix_wildcard') ||
        typeof entry.host_pattern !== 'string'
      ) {
        throw new Error(errorCode);
      }
      return {
        rule_id: entry.rule_id,
        match_kind: entry.match_kind,
        host_pattern: entry.host_pattern,
        created_at: typeof entry.created_at === 'number' ? entry.created_at : 0,
      } satisfies StoredEgressHostRule;
    })
    .sort((left, right) => left.rule_id.localeCompare(right.rule_id));
}

export function parseCredentialSlots(
  raw: string | null | undefined,
  errorCode: string
): StoredCredentialSlot[] {
  const entries = parseJsonArray<Record<string, unknown>>(raw, errorCode);
  const seenKeys = new Set<string>();
  const seenTargets = new Set<string>();
  return entries
    .map((entry) => {
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry) ||
        typeof entry.config_key !== 'string' ||
        (entry.required !== 0 && entry.required !== 1 && typeof entry.required !== 'boolean') ||
        typeof entry.destination_host !== 'string' ||
        (entry.injection_kind !== 'header' && entry.injection_kind !== 'bearer') ||
        typeof entry.injection_name !== 'string'
      ) {
        throw new Error(errorCode);
      }
      const targetKey = `${entry.destination_host}\0${entry.injection_name}`;
      if (seenKeys.has(entry.config_key) || seenTargets.has(targetKey)) {
        throw new Error(errorCode);
      }
      seenKeys.add(entry.config_key);
      seenTargets.add(targetKey);
      return {
        config_key: entry.config_key,
        required: entry.required === true || entry.required === 1 ? 1 : 0,
        destination_host: entry.destination_host,
        injection_kind: entry.injection_kind,
        injection_name: entry.injection_name,
        updated_at: typeof entry.updated_at === 'number' ? entry.updated_at : 0,
      } satisfies StoredCredentialSlot;
    })
    .sort((left, right) => left.config_key.localeCompare(right.config_key));
}

export function parseEnabledMutationScopes(
  raw: string | null | undefined,
  errorCode: string
): string[] {
  const entries = parseJsonArray<unknown>(raw, errorCode);
  const scopes: string[] = [];
  for (const entry of entries) {
    if (typeof entry === 'string') {
      scopes.push(entry);
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>;
      if (typeof record.mutation_scope !== 'string') throw new Error(errorCode);
      if (record.state === 'enabled') {
        scopes.push(record.mutation_scope);
      } else if (record.state !== 'disabled') {
        throw new Error(errorCode);
      }
    } else {
      throw new Error(errorCode);
    }
  }
  return [...new Set(scopes)].sort();
}

export function parseApprovedMutationScopes(
  raw: string | null | undefined,
  errorCode: string
): Set<string> {
  const entries = parseJsonArray<unknown>(raw, errorCode);
  const scopes = new Set<string>();
  for (const entry of entries) {
    if (typeof entry === 'string') {
      scopes.add(entry);
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>;
      if (typeof record.mutation_scope !== 'string') throw new Error(errorCode);
      scopes.add(record.mutation_scope);
    } else {
      throw new Error(errorCode);
    }
  }
  return scopes;
}
