import type {
  RuntimeKvBinding,
  RuntimeKvClass,
  RuntimeKvConflictRule,
  RuntimeKvCrossKeyRule,
  RuntimeKvKeyRow,
  RuntimeKvReadRule,
} from './runtime-kv-key-classes';

/** Reader paths are relative to `packages/`, shortened to the file or package that reads the key. */
type Extra = {
  note?: string;
  existing?: RuntimeKvKeyRow['existing'];
  crossKey?: RuntimeKvCrossKeyRule;
};

/** A key that lives in one binding and is read from it. */
function one(
  id: string,
  pattern: string,
  binding: RuntimeKvBinding,
  runtimeClass: RuntimeKvClass,
  reader: string,
  extra: Extra = {}
): RuntimeKvKeyRow {
  return {
    id,
    pattern,
    bindings: [binding],
    runtimeClass,
    read: { primary: binding, reader },
    aliasable: true,
    existing: extra.existing ?? 'none',
    ...(extra.crossKey ? { crossKey: extra.crossKey } : {}),
    ...(extra.note ? { note: extra.note } : {}),
  };
}

/** A key that can hold a value in two bindings. `aliasable` follows `conflict.readersAgree`. */
function two(
  id: string,
  pattern: string,
  runtimeClass: RuntimeKvClass,
  read: RuntimeKvReadRule,
  conflict: RuntimeKvConflictRule,
  extra: Extra = {}
): RuntimeKvKeyRow {
  return {
    id,
    pattern,
    bindings: [read.primary, ...(read.fallback ? [read.fallback] : [])],
    runtimeClass,
    read,
    conflict,
    aliasable: conflict.readersAgree,
    existing: extra.existing ?? 'none',
    ...(extra.note ? { note: extra.note } : {}),
  };
}

/** `a ?? b` on the binding, `a` canonical, a missing key is absent, an unreadable `a` fails closed. */
function bindingFallback(
  a: RuntimeKvBinding,
  b: RuntimeKvBinding,
  reader: string,
  readersAgree = true,
  onCanonicalUnreadable: RuntimeKvConflictRule['onCanonicalUnreadable'] = 'fail_closed'
): [RuntimeKvReadRule, RuntimeKvConflictRule] {
  return [
    { primary: a, fallback: b, fallbackWhen: 'binding_absent', reader },
    {
      canonical: a,
      copyReadWhen: 'binding_absent',
      onCanonicalMissing: 'treat_as_absent',
      onCanonicalUnreadable,
      readersAgree,
    },
  ];
}

const S = 'SETTINGS';
const A = 'AUTHRIM_CONFIG';
const SHARD = 'ar-lib-core/utils/refresh-token-sharding.ts';
const LOGOUT = 'ar-lib-core/services/backchannel-logout-sender.ts';
const NOTE_NOT_CATEGORY = 'Not a Settings API catalog category, so no reviewed category covers it.';

/**
 * The table. When patterns overlap the most specific one wins (see `classifyRuntimeKvKey`). Derived from the
 * key analysis (memo sections 9 and 10) and re-checked against the code.
 */
export const RUNTIME_KV_KEY_ROWS: readonly RuntimeKvKeyRow[] = [
  // ---- SETTINGS: Settings v2 documents (canonical store is Admin D1; KV is the projection) ----
  one(
    'settings-platform-category',
    'settings:platform:{category}',
    S,
    'P',
    'ar-lib-core/utils/settings-manager.ts',
    { existing: 'O' }
  ),
  one(
    'settings-platform-audit-routing',
    'settings:platform:audit-routing',
    S,
    'P',
    'ar-lib-core/utils/audit-log.ts',
    {
      note: `Canonical form of audit_routing_rules (field audit-routing.rules). ${NOTE_NOT_CATEGORY}`,
    }
  ),
  one(
    'settings-tenant-audit-pii',
    'settings:tenant:{t}:audit-pii',
    S,
    'P',
    'ar-lib-core/utils/pii-config.ts',
    {
      note: `Canonical form of pii_config:{t} (field audit-pii.config). ${NOTE_NOT_CATEGORY}`,
    }
  ),
  one('settings-tenant-saml', 'settings:tenant:{t}:saml', S, 'P', 'ar-saml/common/entity-id.ts', {
    note: `Written by admin operations and restore, not by request handling. ${NOTE_NOT_CATEGORY}`,
  }),
  one(
    'settings-tenant-directory-connector-secret',
    'settings:tenant:{t}:directory-connector-secret:{id}',
    S,
    'P',
    'ar-auth/directory-connector-relay.ts',
    {
      existing: 'O',
      note: 'Secret. Has its own ownership function, not a category document.',
    }
  ),
  two(
    'settings-tenant-email-settings',
    'settings:tenant:{t}:email-settings',
    'P',
    ...bindingFallback(A, S, 'ar-lib-core/middleware/plugin-context.ts', false),
    {
      existing: 'L',
      note: 'The plugin context prefers AUTHRIM_CONFIG, the Settings API reads SETTINGS: two readers, so do not alias.',
    }
  ),
  two(
    'settings-tenant-wallet-attestation-allowlist',
    'settings:tenant:{t}:wallet-attestation-allowlist',
    'P',
    ...bindingFallback(S, A, 'ar-lib-core/vc/wallet-allowlist-read.ts'),
    { note: NOTE_NOT_CATEGORY }
  ),
  two(
    'settings-tenant-agent-access',
    'settings:tenant:{t}:agent-access',
    'P',
    ...bindingFallback(S, A, 'ar-discovery/agent-access-metadata.ts'),
    { note: NOTE_NOT_CATEGORY }
  ),
  two(
    'settings-tenant-category',
    'settings:tenant:{t}:{category}',
    'P',
    {
      primary: S,
      fallback: A,
      fallbackWhen: 'tenant_document_absent',
      reader: 'ar-lib-core/utils/tenant-settings.ts',
    },
    {
      // Tenant creation copies some categories to AUTHRIM_CONFIG; Settings API edits reach only
      // SETTINGS, so the copy is older and must never override a value there.
      canonical: S,
      copyReadWhen: 'canonical_document_absent',
      onCanonicalMissing: 'read_copy',
      onCanonicalUnreadable: 'fail_closed',
      // passkey-endpoints reads `self-service` as `SETTINGS ?? AUTHRIM_CONFIG` (binding level).
      readersAgree: false,
    },
    {
      existing: 'O',
      note: 'Includes the older settings:tenant:{t}:tenant copy. SettingsManager reads SETTINGS only.',
    }
  ),
  one(
    'settings-client-category',
    'settings:client:{t}:{c}:{category}',
    S,
    'P',
    'ar-lib-core/utils/settings-manager.ts',
    { existing: 'O' }
  ),
  one('settings-legacy-logout', 'settings:logout', S, 'P', 'ar-lib-core/utils/logout-settings.ts', {
    note: 'Older document, read only by the legacy import. Does not fit the 3-part ownership shape.',
  }),
  one(
    'settings-legacy-logout-webhook',
    'settings:logout_webhook',
    S,
    'P',
    'ar-lib-core/utils/logout-settings.ts',
    {
      note: 'As settings:logout.',
    }
  ),
  // ---- SETTINGS: plugins and older documents ----
  one(
    'plugins-enabled-tenant',
    'plugins:enabled:{id}:tenant:{t}',
    S,
    'P',
    'ar-lib-core/middleware/plugin-context.ts'
  ),
  one(
    'plugins-enabled',
    'plugins:enabled:{id}',
    S,
    'P',
    'ar-lib-core/middleware/plugin-context.ts'
  ),
  one(
    'plugins-config-tenant',
    'plugins:config:{id}:tenant:{t}',
    S,
    'P',
    'ar-lib-core/middleware/plugin-context.ts'
  ),
  one('plugins-config', 'plugins:config:{id}', S, 'P', 'ar-lib-core/middleware/plugin-context.ts'),
  one('plugins-registry', 'plugins:registry', S, 'P', 'ar-lib-plugin', {
    note: 'Shared across tenants.',
  }),
  one('plugins-schema', 'plugins:schema:{rest}', S, 'P', 'ar-lib-plugin/core/builtin-registry.ts', {
    note: 'Shared; written when built-in plugins register.',
  }),
  one(
    'plugins-provider-projection-desired',
    'plugins:provider-projection:desired:{id}',
    S,
    'J',
    'provider-reprojection-jobs.ts'
  ),
  one(
    'plugins-external-gate-sweep-cursor',
    'plugins:external-gate-sweep:cursor',
    S,
    'J',
    'ar-management'
  ),
  one(
    'login-ui-lite-ever',
    'login_ui_lite_ever:{t}',
    S,
    'P',
    'ar-lib-core/services/lite-policy.ts',
    {
      note: 'Written by an admin route (memo section 10 correction), not by request handling.',
    }
  ),
  one(
    'email-domain-hash-config',
    'email_domain_hash_config',
    S,
    'P',
    'ar-lib-core/utils/email-domain-hash.ts',
    {
      note: 'Shared secret.',
    }
  ),
  one('legacy-system-settings', 'system_settings', S, 'P', 'ar-lib-core/legacy-settings'),
  one(
    'legacy-jit-provisioning-config',
    'jit_provisioning_config',
    S,
    'P',
    'ar-lib-core/legacy-settings'
  ),
  one('legacy-identity-stitching', 'identity_stitching', S, 'P', 'ar-lib-core/legacy-settings'),
  one(
    'legacy-external-idp-rate-limit',
    'external_idp_rate_limit',
    S,
    'P',
    'ar-lib-core/legacy-settings'
  ),
  one(
    'external-idp-token-refresh',
    'external_idp_token_refresh',
    S,
    'P',
    'ar-bridge/token-refresh.ts'
  ),
  one(
    'external-idp-token-refresh-tenant-cursor',
    'external_idp_token_refresh:tenant_cursor',
    S,
    'J',
    'ar-bridge/token-refresh.ts'
  ),
  one(
    'saml-metadata-polling-tenant-cursor',
    'saml_metadata_polling:tenant_cursor',
    S,
    'J',
    'ar-saml/admin/metadata-polling.ts'
  ),
  one(
    'saml-metadata-polling-federation-cursor',
    'saml_metadata_polling:federation_cursor',
    S,
    'J',
    'ar-saml/admin/metadata-polling.ts'
  ),
  one(
    'saml-metadata-polling-provider-cursor',
    'saml_metadata_polling:provider_cursor:{id}',
    S,
    'J',
    'ar-saml/admin/metadata-polling.ts',
    {
      note: 'The tenant id is URI-encoded in the key. Beyond the memo table.',
    }
  ),
  one('role-assignment-rules-cache', 'role_assignment_rules_cache:{t}', S, 'C', 'ar-management'),
  one('token-claim-rules-cache', 'token_claim_rules_cache:{t}:{id}', S, 'C', 'ar-management'),
  one(
    'external-idp-start-rate-limit',
    'tenant:{t}:rate_limit:external_idp:start:{rest}',
    S,
    'T',
    'ar-bridge/handlers/start.ts',
    {
      note: 'The tail is a client IP and may contain colons.',
    }
  ),
  // ---- SETTINGS (else STATE_STORE): logout propagation, transient ----
  ...(
    [
      ['logout-pending', 'logout:pending:{id}:{id}'],
      ['logout-bcl-jti', 'bcl_jti:{id}'],
      ['logout-failures', 'logout:failures:{id}'],
      ['logout-webhook-pending', 'logout_webhook:pending:{rest}'],
    ] as const
  ).map(([id, pattern]) =>
    two(id, pattern, 'T', ...bindingFallback(S, 'STATE_STORE', LOGOUT, true, 'treat_as_absent'), {
      note: 'SETTINGS also holds transient state: classify by key, not by binding.',
    })
  ),
  // ---- SETTINGS (else AUTHRIM_CONFIG): the refused-wallet diagnostic, transient ----
  ...(
    [
      ['wallet-refusal-window', 'diag:tenant:{t}:wallet-refusals'],
      ['wallet-refusal-items', 'diag:tenant:{t}:wallet-refusals:{id}'],
    ] as const
  ).map(([id, pattern]) =>
    two(
      id,
      pattern,
      'T',
      ...bindingFallback(S, A, 'ar-lib-core/vc/wallet-refusal-log.ts', true, 'treat_as_absent'),
      {
        note: 'What unauthenticated requests said, kept for a day at most. Never part of a backup.',
      }
    )
  ),
  // ---- AUTHRIM_CONFIG: policy contracts and older shared settings ----
  one(
    'contract-tenant',
    '{env}:contract:tenant:{t}',
    A,
    'P',
    'ar-lib-core/utils/contract-loader.ts',
    {
      existing: 'L',
      note: 'Embeds ENVIRONMENT; it must match across runtimes or the key changes on every round trip.',
    }
  ),
  one(
    'contract-client',
    '{env}:contract:client:{t}:{c}',
    A,
    'P',
    'ar-lib-core/utils/contract-loader.ts',
    { existing: 'L' }
  ),
  one('oauth-config', 'oauth:config:{id}', A, 'P', 'ar-lib-core', {
    existing: 'L',
    note: 'Shared, platform-wide.',
  }),
  one('vc-config', 'vc:config:{id}', A, 'P', 'ar-vc/utils/vc-config.ts', {
    existing: 'L',
    note: 'Shared, platform-wide.',
  }),
  one(
    'vc-mdoc-trust-anchors-tenant',
    'vc:mdoc:trust_anchors:{t}',
    A,
    'P',
    'ar-vc/verifier/services/vp-verifier.ts',
    {
      note: 'Tenant-scoped X.509 trust anchor PEM bundle for mdoc/x5c verification.',
    }
  ),
  one(
    'vc-mdoc-trust-anchors',
    'vc:mdoc:trust_anchors',
    A,
    'P',
    'ar-vc/verifier/services/vp-verifier.ts',
    {
      note: 'Shared, platform-wide X.509 trust anchor PEM bundle for mdoc/x5c verification.',
    }
  ),
  one('consent-config', 'consent:{id}', A, 'P', 'ar-lib-core/utils/consent-config.ts', {
    existing: 'L',
    note: 'Shared, platform-wide.',
  }),
  one(
    'cache-mode-platform',
    'v1:cache-mode:platform',
    A,
    'P',
    'ar-lib-core/utils/cache-config.ts',
    { existing: 'L' }
  ),
  one(
    'cache-mode-client',
    'v1:cache-mode:client:{t}:{c}',
    A,
    'P',
    'ar-lib-core/utils/cache-config.ts',
    { existing: 'L' }
  ),
  one('code-shards', 'code_shards', A, 'P', 'ar-lib-core', { existing: 'L' }),
  one('session-shards', 'session_shards', A, 'P', 'ar-lib-core', { existing: 'L' }),
  one('challenge-shards', 'challenge_shards', A, 'P', 'ar-lib-core', { existing: 'L' }),
  one(
    'revocation-shards',
    'revocation_shards',
    A,
    'P',
    'ar-lib-core/utils/token-revocation-sharding.ts'
  ),
  one(
    'revocation-shard-config',
    'revocation_shard_config',
    A,
    'P',
    'ar-lib-core/utils/token-revocation-sharding.ts',
    {
      note: 'A save function exists; no automatic writer was found.',
    }
  ),
  one(
    'region-shard-config',
    'region_shard_config:{t}',
    A,
    'P',
    'ar-lib-core/utils/region-sharding.ts',
    {
      note: 'Absent here and in env, the reader throws region_shard_config_missing. Beyond the memo table.',
    }
  ),
  // The tenant form first: `{id}` stops at a colon, so the two shapes cannot overlap.
  two(
    'refresh-token-shards-tenant',
    'refresh-token-shards:tenant:{t}:{id}',
    'P',
    ...bindingFallback(A, 'KV', SHARD),
    {
      note: 'Tenant form; the last part is a client id or __global__. New issuance needs it even when refresh tokens are dropped at a switch.',
    }
  ),
  two(
    'refresh-token-shards-default-tenant',
    'refresh-token-shards:{id}',
    'P',
    ...bindingFallback(A, 'KV', SHARD),
    {
      note: 'Default-tenant form (client id or __global__). The refresh_token_shard_configs D1 table is bookkeeping only.',
    }
  ),
  one('flag-tenant', 'flag:tenant:{t}:{id}', A, 'P', 'ar-lib-core/utils/web-origin-registry.ts'),
  one('flag', 'flag:{id}', A, 'P', 'ar-lib-core/utils/feature-flags.ts', {
    note: 'The string "true" is on; anything else is off.',
  }),
  one('native-sso-config', 'config:native-sso', A, 'P', 'ar-lib-core/utils/native-sso-config.ts'),
  one('rbac-cache-ttl', 'rbac_cache_ttl', A, 'P', 'ar-lib-core/utils/rbac-cache.ts'),
  one('rbac-cache-version', 'rbac_cache_version', A, 'P', 'ar-lib-core/utils/rbac-cache.ts'),
  one(
    'security-cloud-provider',
    'security_cloud_provider',
    A,
    'P',
    'ar-lib-core/middleware/rate-limit.ts'
  ),
  one(
    'rate-limit-profile-override',
    'rate_limit_profile_override',
    A,
    'P',
    'ar-lib-core/middleware/rate-limit.ts'
  ),
  one('sdk-compatibility', 'sdk_compatibility:{rest}', A, 'P', 'ar-lib-core'),
  one('api-versions-config', 'api_versions:config', A, 'P', 'ar-lib-core'),
  one('log-level', 'log_level', A, 'P', 'logging-config'),
  one('log-format', 'log_format', A, 'P', 'logging-config'),
  one('log-hash-user-id', 'log_hash_user_id', A, 'P', 'logging-config'),
  one('log-tenant-override', 'log_tenant_override:{t}', A, 'P', 'logging-config'),
  one('pii-config', 'pii_config:{t}', A, 'P', 'ar-lib-core/utils/pii-config.ts', {
    crossKey: {
      canonicalKey: 'settings:tenant:{t}:audit-pii',
      canonicalBinding: S,
      documentField: 'audit-pii.config',
      legacyReadWhen: 'canonical_document_absent',
      documentWithoutField: 'no_value',
      onCanonicalUnreadable: 'fail_closed',
    },
    note: 'Older form, read only while the tenant has no audit-pii settings document.',
  }),
  one('saml-strict-inresponseto', 'SAML_STRICT_INRESPONSETO', A, 'P', 'ar-saml/sp/acs.ts', {
    note: 'Platform-wide; "true" (any case) is on.',
  }),
  two(
    'profile-registry',
    'profile-registry:{kind}:{rest}',
    'P',
    ...bindingFallback(A, S, 'ar-lib-core/services/runtime-profile-resolver.ts'),
    {
      note: 'Shared. Read and written as AUTHRIM_CONFIG ?? SETTINGS (runtime-profile-resolver, profile-registry-writer); SETTINGS only when AUTHRIM_CONFIG is not bound. The prefix is variable in the code.',
    }
  ),
  one('flow-legacy', 'flow:{t}:{id}', A, 'P', 'ar-auth/flow-engine/flow-registry.ts', {
    note: 'Read-only legacy path with no writer in code; a real environment may still hold values.',
  }),
  one(
    'audit-routing-rules-legacy',
    'audit_routing_rules',
    A,
    'P',
    'ar-lib-core/utils/audit-log.ts',
    {
      crossKey: {
        canonicalKey: 'settings:platform:audit-routing',
        canonicalBinding: S,
        documentField: 'audit-routing.rules',
        legacyReadWhen: 'canonical_document_absent',
        documentWithoutField: 'no_value',
        onCanonicalUnreadable: 'fail_closed',
      },
      note: 'A bare rules array. Read only while the SETTINGS document settings:platform:audit-routing does not exist.',
    }
  ),
  // ---- AUTHRIM_CONFIG: caches ----
  one('key-version', 'v1:key-version:{t}', A, 'C', 'ar-lib-core/utils/jwks-cache.ts', {
    note: 'Key generation number; handle with the key service port.',
  }),
  one('client-cache', 'v1:client:{rest}', A, 'C', 'ar-lib-core/utils/request-cache.ts'),
  one(
    'tenant-profile-cache',
    'v1:tenant-profile:{t}',
    A,
    'C',
    'ar-lib-core/utils/request-cache.ts'
  ),
  one('discovery-cache', 'v1:discovery:{rest}', A, 'C', 'ar-discovery/discovery.ts', {
    note: 'Written as v1:discovery:{t}:{digest}; invalidation deletes v1:discovery:{t}.',
  }),
  one(
    'tenant-vanity-domain-cache',
    'v1:tenant-vanity-domain:{id}',
    A,
    'C',
    'ar-lib-core/services/tenant-vanity-domain-resolver.ts'
  ),
  one(
    'tenant-primary-vanity-domain-cache',
    'v1:tenant-primary-vanity-domain:{t}',
    A,
    'C',
    'ar-lib-core/services/tenant-vanity-domain-resolver.ts'
  ),
  one('tenant-exists-cache', 'v1:tenant-exists:{t}', A, 'C', 'ar-lib-core/utils/issuer.ts', {
    note: 'The code key has the v1: prefix, which the memo table omitted.',
  }),
  one('jwks-cache', 'cache:jwks:{t}', A, 'C', 'ar-lib-core/utils/jwks-cache.ts'),
  one(
    'log-policy-snapshot',
    '__authrim_log_archive_private__/policy-snapshots/{rest}',
    A,
    'C',
    'ar-lib-logging/policies/index.ts',
    {
      note: 'A projection of the published log policy; republishing rebuilds it.',
    }
  ),
  // ---- AUTHRIM_CONFIG: transient state ----
  one('step-up-pending', 'step_up:pending:{t}:{id}', A, 'T', 'ar-lib-core/services/step-up.ts'),
  one('vc-cnonce', 'cnonce:{id}', A, 'T', 'ar-vc/issuer/services/token-validation.ts'),
  one('admin-auth-challenge', 'admin_auth:challenge:{rest}', A, 'T', 'ar-auth'),
  one('admin-setup-challenge', 'admin_setup:challenge:{rest}', A, 'T', 'ar-auth'),
  one('admin-passkey-challenge', 'admin_passkey:challenge:{rest}', A, 'T', 'ar-auth'),
  one('approval-passkey-challenge', 'approval_passkey:challenge:{rest}', A, 'T', 'ar-management'),
  one(
    'approval-ciba-artifact',
    'approval_ciba:artifact:{rest}',
    A,
    'T',
    'ar-management/approval-ciba.ts'
  ),
  one(
    'approval-ciba-delivery',
    'approval_ciba:delivery:{rest}',
    A,
    'T',
    'ar-management/approval-ciba-notification.ts'
  ),
  // ---- AUTHRIM_CONFIG: setup-only and admin jobs ----
  one('setup', 'setup:{rest}', A, 'S', 'ar-auth/setup.ts'),
  one('setup-csrf', 'csrf:{rest}', A, 'S', 'ar-auth/setup.ts'),
  one('setup-ratelimit', 'ratelimit:setup:{rest}', A, 'S', 'ar-auth/setup.ts'),
  one('jobs', 'jobs:{rest}', A, 'J', 'ar-management'),
  // ---- STATE_STORE: SAML transient state (ar-saml/idp/subject.ts, slo-state.ts, scheduled.ts) ----
  one(
    'saml-transient-nameid',
    'saml:transient-nameid:tenant:{t}:sp:{id}:id:{id}',
    'STATE_STORE',
    'T',
    'ar-saml/idp/subject.ts'
  ),
  one(
    'saml-session-index',
    'saml:session-index:tenant:{t}:sp:{id}:id:{id}',
    'STATE_STORE',
    'T',
    'ar-saml/idp/subject.ts'
  ),
  one(
    'saml-outbound-logout-request',
    'saml:logout-request:tenant:{t}:id:{id}',
    'STATE_STORE',
    'T',
    'ar-saml/idp/slo-state.ts'
  ),
  one(
    'saml-logout-fanout-transaction',
    'saml:logout-fanout:tenant:{t}:id:{id}',
    'STATE_STORE',
    'T',
    'ar-saml/idp/slo-state.ts'
  ),
  one(
    'saml-logout-fanout-observation-cursor',
    'saml:logout-fanout:observation-cursor',
    'STATE_STORE',
    'J',
    'ar-saml/scheduled.ts'
  ),
  // ---- Other bindings the target runtimes use ----
  one(
    'consent-ip-salt',
    'consent:ip_salt:{t}',
    'KV',
    'P',
    'ar-lib-core/utils/consent-statements.ts',
    { existing: 'L', note: 'Secret.' }
  ),
  two(
    'saml-persistent-nameid',
    'saml:persistent-nameid:tenant:{t}:sp:{id}:subject:{id}',
    'P',
    ...bindingFallback('KV', 'STATE_STORE', 'ar-saml/idp/subject.ts'),
    {
      note: 'Under ENABLE_SAML_DR_EXPORT the registry is not KV but saml-dr-nameid-registry (same key shape), which stays the DR authority. A persistent identifier, never TTL-bound.',
    }
  ),
];
