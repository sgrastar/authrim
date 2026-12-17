---
project: Authrim
lang: en
date: 2026-03-12
description: 'This document describes the environment variable naming conventions and all available configuration options for Authrim.'
type: document
tags:
  - authrim
  - environment-variables
  - environment
  - variables
---

# Environment Variables

This document describes the environment variable naming conventions and all available configuration options for Authrim.

## Naming Conventions

Authrim follows consistent naming conventions for environment variables to improve readability and maintainability.

### General Rules

1. **SCREAMING_SNAKE_CASE**: All environment variables use uppercase with underscores
2. **Descriptive Names**: Names should clearly indicate their purpose
3. **Consistent Prefixes**: Related variables share common prefixes

### Time-Related Variables

| Category          | Pattern            | Unit         | Example                                   |
| ----------------- | ------------------ | ------------ | ----------------------------------------- |
| Token/Auth Expiry | `*_EXPIRY`         | Seconds      | `ACCESS_TOKEN_EXPIRY`, `AUTH_CODE_EXPIRY` |
| Cache TTL         | `*_CACHE_TTL`      | Seconds      | `SETTINGS_CACHE_TTL`                      |
| Timeouts          | `*_TIMEOUT_MS`     | Milliseconds | `HTTPS_REQUEST_URI_TIMEOUT_MS`            |
| Windows           | `*_WINDOW_SECONDS` | Seconds      | `LOCKOUT_WINDOW_SECONDS`                  |

**Rationale:**

- `*_EXPIRY` aligns with OAuth/OIDC RFC terminology (`expires_in`)
- `*_CACHE_TTL` follows Redis/caching industry standards
- `*_TIMEOUT_MS` explicitly indicates milliseconds for operation timeouts

### Feature Flags

All boolean feature flags use the `ENABLE_*` prefix:

```
ENABLE_CONFORMANCE_MODE
ENABLE_RATE_LIMIT
ENABLE_REFRESH_TOKEN_ROTATION
ENABLE_TOKEN_EXCHANGE
ENABLE_CLIENT_CREDENTIALS
```

**Rationale:**

- Consistent prefix makes flags easy to identify
- `ENABLE_` clearly indicates an on/off toggle
- Avoids confusion with `*_ENABLED` suffix (deprecated)

### Prefix Categories

| Prefix     | Purpose                   | Example                         |
| ---------- | ------------------------- | ------------------------------- |
| (none)     | Core settings             | `ISSUER_URL`, `BASE_DOMAIN`     |
| `AUTHRIM_` | Authrim-specific settings | `AUTHRIM_CODE_SHARDS`           |
| `SCIM_`    | SCIM provisioning         | `SCIM_AUTH_FAILURE_DELAY_MS`    |
| `RBAC_`    | Role-based access control | `RBAC_ID_TOKEN_CLAIMS`          |
| `API_`     | API configuration         | `API_VERSIONING_SUNSET_SECONDS` |
| `PII_`     | PII encryption settings   | `PII_ENCRYPTION_KEY`            |
| `ENABLE_`  | Feature flags             | `ENABLE_CONFORMANCE_MODE`       |

---

## Environment Variables Reference

### Core Configuration

| Variable                       | Type                    | Default          | Description                                                                                                                                                              |
| ------------------------------ | ----------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ISSUER_URL`                   | string                  | -                | OAuth/OIDC issuer URL (e.g., `https://auth.example.com`)                                                                                                                 |
| `UI_URL`                       | string                  | -                | Login/consent UI URL                                                                                                                                                     |
| `LOGIN_UI_EXECUTION_HOST_MODE` | `issuer` \| `dedicated` | legacy inference | Browser Login UI execution origin. `issuer` serves flows at the canonical issuer `/login`; `dedicated` uses the separate Login UI origin (the workers.dev-only default). |
| `BASE_DOMAIN`                  | string                  | -                | Base domain for multi-tenant deployment                                                                                                                                  |
| `TRUSTED_DOMAINS`              | string                  | -                | Comma-separated list of trusted redirect domains                                                                                                                         |
| `ALLOWED_ORIGINS`              | string                  | -                | CORS allowed origins                                                                                                                                                     |

### Token Configuration

| Variable               | Type   | Default   | Description                                 |
| ---------------------- | ------ | --------- | ------------------------------------------- |
| `ACCESS_TOKEN_EXPIRY`  | number | `3600`    | Access token lifetime in seconds            |
| `AUTH_CODE_EXPIRY`     | number | `120`     | Authorization code lifetime in seconds      |
| `STATE_EXPIRY`         | number | `600`     | State parameter lifetime in seconds         |
| `NONCE_EXPIRY`         | number | `600`     | Nonce parameter lifetime in seconds         |
| `REFRESH_TOKEN_EXPIRY` | number | `2592000` | Refresh token lifetime in seconds (30 days) |

### Feature Flags

| Variable                              | Type    | Default | Description                                                                                        |
| ------------------------------------- | ------- | ------- | -------------------------------------------------------------------------------------------------- |
| `ENABLE_CONFORMANCE_MODE`             | boolean | `false` | Enable conformance-test-only behaviour (not for production)                                        |
| `ENABLE_HTTP_REDIRECT`                | boolean | `false` | Allow HTTP redirect URIs (insecure, for development only)                                          |
| `ENABLE_OPEN_REGISTRATION`            | boolean | `false` | Allow public client registration without IAT                                                       |
| `ENABLE_REFRESH_TOKEN_ROTATION`       | boolean | `false` | Enable refresh token rotation on use                                                               |
| `ENABLE_TOKEN_EXCHANGE`               | boolean | `false` | Enable RFC 8693 Token Exchange                                                                     |
| `ENABLE_TOKEN_EXCHANGE_DELEGATION`    | boolean | `false` | Tenant ceiling: apps with `delegation_mode` delegation may exchange tokens                         |
| `ENABLE_TOKEN_EXCHANGE_IMPERSONATION` | boolean | `false` | Tenant ceiling: apps with `delegation_mode` impersonation may exchange tokens (security sensitive) |
| `ENABLE_CLIENT_CREDENTIALS`           | boolean | `false` | Enable RFC 6749 Client Credentials grant                                                           |
| `ENABLE_RATE_LIMIT`                   | boolean | `true`  | Enable rate limiting                                                                               |
| `ENABLE_HTTPS_REQUEST_URI`            | boolean | `false` | Enable HTTPS request_uri support (JAR)                                                             |
| `OAUTH_PROMPT_CREATE_ENABLED`         | boolean | `false` | Open the sign-up page for `prompt=create` and list it in discovery (only the exact value `true`)   |
| `ENABLE_RAR`                          | boolean | `false` | Enable RFC 9396 Rich Authorization Requests                                                        |
| `ENABLE_AI_SCOPES`                    | boolean | `false` | Enable AI Ephemeral Auth scopes                                                                    |
| `ENABLE_NATIVE_SSO`                   | boolean | `false` | Enable OIDC Native SSO 1.0                                                                         |
| `ENABLE_ID_JAG`                       | boolean | `false` | Enable ID-JAG identity assertion grant                                                             |

### Security Configuration

| Variable                     | Type   | Default | Description                                           |
| ---------------------------- | ------ | ------- | ----------------------------------------------------- |
| `POLICY_API_SECRET`          | string | -       | Secret for Policy service communication               |
| `KEY_ID`                     | string | -       | Current signing key ID                                |
| `PRIVATE_KEY_PEM`            | string | -       | RSA private key (PEM format)                          |
| `PUBLIC_JWK_JSON`            | string | -       | Public JWK for verification                           |
| `OTP_HMAC_SECRET`            | string | -       | Dedicated HMAC key for one-time-password verification |
| `FLOW_RUNTIME_HMAC_SECRET`   | string | -       | Dedicated HMAC key for flow-runtime state             |
| `LOGGING_CURSOR_HMAC_SECRET` | string | -       | Dedicated HMAC key for opaque logging cursors         |

Admin API automation uses short-lived Admin Machine Access tokens. KeyManager and VersionManager
calls use Cloudflare bindings; generated deployments do not provision static bearer secrets for
these paths.

### Read-only Admin API

| Variable         | Type   | Default      | Description                                                  |
| ---------------- | ------ | ------------ | ------------------------------------------------------------ |
| `ADMIN_API_MODE` | string | `read_write` | `read_only`: the Admin API answers reads and refuses changes |

Set `ADMIN_API_MODE=read_only` on a deployment where administrators must not change anything, such
as a copy kept for disaster recovery. Reads (GET, HEAD, OPTIONS) are answered as usual. Every other
request under `/api/admin` and `/api/admin-init-setup`, and the administrator writes of the Policy
service (`/api/rebac/write`, `/api/rebac/tuples`, `/api/rebac/invalidate`), is refused with HTTP 403
`ADMIN_API_READ_ONLY` before any credential is read, whatever the caller's role. Signing in and out
stays possible: `POST /api/admin/auth/passkey/options`, `POST /api/admin/auth/passkey/verify`,
`POST /api/admin/logout`. Wallet sign-in is refused (starting it can create a signing key). POST requests that only read (previews, simulations, checks) are refused
too.

A few reads are refused as well, because today they change stored configuration (they create a
default on first read, or finish an action): `/api/admin/screens`, `/api/admin/screens/:id`, `/api/admin/identity-mapping/oidc-scopes`,
`/api/admin/tenant-policy`, `/api/admin/signing-keys/status`, `/api/admin/test/signing-key`, `/api/admin/plugins`, `/api/admin/platform/plugins`,
`/api/admin/tenants/:tenantId/email-settings`, the directory-auth `overview`,
`migration/campaigns`, `policy`, `compliance/retention` and
`compliance/evidence-exports/:exportId/download` reads, and `/api/admin/me/keyring/enroll/:id` and
`/api/admin/me/keyring/step-up/:id`. The list is `ADMIN_API_READ_ONLY_REFUSED_READS` in
`ar-lib-core`; an entry leaves it when its handler reads without writing.

- Unset, empty or `read_write` allows changes. Any other value is taken as `read_only`, so a
  mistyped value never opens the deployment to changes.
- The value is read from the deployment's environment only. There is no setting for it in the
  settings store and no Admin API to change it: a copy holds the primary's settings, and a stored
  value would carry the primary's choice over.
- This is not the pause during a release update (`ADMIN_MUTATION_PAUSED_FOR_RELEASE`), which ends by
  itself. A read-only deployment sends no `Retry-After`: the same request never succeeds there.
- It covers what an administrator changes. Operational records made while serving reads (audit
  records, sessions, rate-limit counters) are still written. Routes outside the paths above
  (dynamic client registration at `/register`, `/oauth/admin-agent/register`, SCIM, the account
  pages) are not covered; a read-only deployment must not serve them.

### Identity Stitching

| Variable                                           | Type    | Default | Description                                   |
| -------------------------------------------------- | ------- | ------- | --------------------------------------------- |
| `ENABLE_IDENTITY_STITCHING`                        | boolean | `false` | Enable automatic identity linking             |
| `ENABLE_IDENTITY_STITCHING_REQUIRE_VERIFIED_EMAIL` | boolean | `true`  | Require verified email for identity stitching |

### Identity Mapping

The Mapping Set that applies to OIDC apps that name none of their own is the setting
`identity_mapping.oidc_default_set_id` (Settings API, `identity-mapping` category, platform and
tenant scope). It has no environment variable: a Mapping Set ID means nothing outside the database
it lives in. Left unset, no mapping applies.

The limits of the search for the places that name a Mapping Set (the usage API, and the refusal to
delete or switch off a set that is in use) are platform settings of the same category, each with a
deployment default here. A value saved through the Settings API overrides the variable; a value
outside the range, or that is not a whole number, is ignored and the built-in default applies.

| Variable                                       | Type   | Default | Range     | Description                                                                        |
| ---------------------------------------------- | ------ | ------- | --------- | ---------------------------------------------------------------------------------- |
| `IDENTITY_MAPPING_REFERENCE_SCAN_TENANT_LIMIT` | number | `200`   | 1 - 1000  | Tenants whose apps are read for a platform set; more are reported as not looked at |
| `IDENTITY_MAPPING_REFERENCE_SCAN_ROW_LIMIT`    | number | `500`   | 10 - 5000 | Rows read from one place before it is cut off (the count is then a lower bound)    |
| `IDENTITY_MAPPING_REFERENCE_SCAN_CONCURRENCY`  | number | `8`     | 1 - 16    | Tenants read at the same time                                                      |
| `IDENTITY_MAPPING_REFERENCE_DISPLAY_LIMIT`     | number | `20`    | 1 - 100   | References listed in an answer (the count is always the whole)                     |

The platform setting `identity_mapping.shadow_compare_enabled` and its variable
`IDENTITY_MAPPING_SHADOW_COMPARE` are retired: the comparison it switched on had nothing left to
compare against once the selection replaced the implicit lookup. A value still stored or set is
ignored.

### Bulk Apply

| Variable                             | Type   | Default | Description                                                                    |
| ------------------------------------ | ------ | ------- | ------------------------------------------------------------------------------ |
| `BULK_APPLY_MAX_TENANTS_PER_REQUEST` | number | `25`    | Most tenants one `POST /api/admin/settings/bulk-apply` request may name        |
| `BULK_APPLY_MAX_KEYS_PER_REQUEST`    | number | `20`    | Most settings (keys set or cleared, over all categories) one request may carry |

These are the deployment defaults of the platform settings `bulk_apply.max_tenants_per_request`
and `bulk_apply.max_keys_per_request` (Settings API, `bulk-apply` category, platform scope; a value
saved there overrides the variable). A value outside 1 to 100 is held to that range (a value that
is not a number is ignored). Each tenant a request names costs several subrequests and some run
time, so the limits keep one request inside what a Worker invocation can do; a larger job is sent
in several requests. See the OpenAPI description of the endpoint for what the bulk apply gives and
refuses.

### Tenant backup

| Variable                               | Type | Default | Description                                                                                          |
| -------------------------------------- | ---- | ------- | ---------------------------------------------------------------------------------------------------- |
| `TENANT_BACKUP_BOUNDARY_DEADLINE`      | enum | `5s`    | Longest a backup export may refuse a tenant's writes for its snapshot (`5s`, `15s`, `60s`)           |
| `TENANT_BACKUP_EXPORT_NOTICE_TTL`      | enum | `2m`    | How long an export's notice pauses background writes if not renewed (`off`, `1m`, `2m`, `5m`, `10m`) |
| `TENANT_BACKUP_EXPORT_NOTICE_MAX_WAIT` | enum | `2m`    | Longest an export waits for running background writes after its notice (`30s`, `1m`, `2m`, `5m`)     |

The deployment default of the platform setting `tenant_backup.boundary_deadline` (Settings API,
`tenant-backup` category, platform scope; a value saved there overrides the variable). Writes are
refused only until the snapshot is taken, usually a few seconds; the window bounds how long they
stay refused when an export stops partway. Any other value reads as `5s`. Set by the management
worker, which asks Control for a boundary of that window.

`TENANT_BACKUP_EXPORT_NOTICE_TTL` and `TENANT_BACKUP_EXPORT_NOTICE_MAX_WAIT` are the deployment
defaults of `tenant_backup.export_notice_ttl` and `tenant_backup.export_notice_max_wait` (same
category and scope). Before it admits its snapshot, an export writes a notice to Control: while it
lasts, scheduled background work (log maintenance and the other management cron jobs) skips its
writes for that tenant, and its environment-wide writes, until a later run. User requests are never
paused. The export renews the notice on each attempt and removes it when its snapshot is released
or it is cancelled; the lifetime bounds the pause if it stops. The export waits for background
writes that started before the notice, at most the max wait, then admits as it would without a
notice. `off` sends no notice; any other unknown value reads as the default.

### Admin invitations

| Variable                                 | Type    | Default | Description                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------- | ------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ADMIN_INVITATIONS_CODE_HANDOFF_ENABLED` | boolean | `false` | Deployment default of `admin_invitations.code_handoff_enabled`: hand an admin invitation's code over in the API response to a global machine principal holding `admin:admin_invitations:code_handoff` (see `docs/access-control.md`). A saved platform setting overrides it; turning the setting on needs a human step-up. |

### Machine access

| Variable                                    | Type   | Default | Description                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------- | ------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MACHINE_ACCESS_ALL_SCOPE_EXCLUDED_TENANTS` | string | empty   | Deployment default of `machine_access.all_scope_excluded_tenants`: comma-separated tenant IDs (for example `default`) that a machine principal's all-tenants scope does not include; it is accepted there only when its principal and credential name the tenant (see `docs/access-control.md`). A saved platform setting overrides it; removing a tenant from the saved list needs a human step-up. |

### Environment Banner

| Variable                                | Type    | Default | Description                                                                                       |
| --------------------------------------- | ------- | ------- | ------------------------------------------------------------------------------------------------- |
| `ENVIRONMENT_BANNER_ENABLED`            | boolean | `false` | Show a notice band at the top of the Login UI and the Admin Console                               |
| `ENVIRONMENT_BANNER_TEXT`               | string  | empty   | The notice, plain text of at most 200 characters (for example `This is the staging environment.`) |
| `ENVIRONMENT_BANNER_TEXT_LOCALIZATIONS` | string  | `{}`    | JSON text mapping a language tag to the notice in that language (at most 16 languages)            |
| `ENVIRONMENT_BANNER_NOINDEX`            | boolean | `false` | Ask search engines not to index the Login UI (robots meta tag and `X-Robots-Tag` header)          |

These are the deployment defaults of the platform settings `environment_banner.enabled`,
`environment_banner.text`, `environment_banner.text_localizations` and `environment_banner.noindex`
(Settings API, `environment-banner` category, platform scope only; a value saved there overrides the
variable). The band is a notice, not a security control: tenant custom CSS can hide it, and pages
produced directly by the protocol workers (authorization errors, SAML forms) do not carry it.
Nothing is shown while the text is empty; an unreadable setting reads as off.

On the plain sign-in entry (`/login` without a session or protocol context, which skips the tenant lookup for speed) the server only uses an answer that is already cached, so the noindex header is not guaranteed on the first request after a cold start (the page then adds the robots meta tag and the band after it loads). For a hard guarantee, add a Cloudflare or edge rule for `X-Robots-Tag` or a `robots.txt`.

### Login Entry (tenant discovery)

| Variable                                               | Type    | Default              | Description                                                                                                                   |
| ------------------------------------------------------ | ------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `LOGIN_ENTRY_MODE`                                     | enum    | `discovery_optional` | `tenant_only`, `discovery_optional` or `discovery_required`. `tenant_only` switches tenant discovery off on every tenant host |
| `LOGIN_ENTRY_REQUIRE_COMMON_DISCOVERY_BEFORE_LOGIN`    | boolean | `true`               | A tenant host's `/login` first goes through the common tenant finder (not applied when the mode is `tenant_only`)             |
| `LOGIN_ENTRY_REDIRECT_TENANT_DISCOVER_TO_COMMON_ENTRY` | boolean | `true`               | A tenant host's `/discover` moves to the common entry's `/discover` (not applied when the mode is `tenant_only`)              |
| `LOGIN_ENTRY_REDIRECT_DEFAULT_LOGIN_TO_DISCOVERY`      | boolean | `true`               | Reserved: read into the discovery answer, not used by the Login UI yet                                                        |

These are the deployment defaults of the platform settings `login-entry.mode`,
`login-entry.require_common_discovery_before_login`,
`login-entry.redirect_tenant_discover_to_common_entry` and
`login-entry.redirect_default_login_to_discovery` (Settings API, `login-entry` category). They are read by
ar-management (the discovery answer the Login UI asks for). A value saved in the admin console
(Settings → General, platform administrators) or through the Settings API overrides the variable. A
tenant without a tenant-level override (`login-entry.override_enabled`) uses the platform value, tenants
created later included. In `tenant_only` the common entry host (for example `login.example.com`) still
shows its tenant finder; only tenant hosts skip discovery. With `@authrim/setup`, set `tenant.loginEntryMode`
in `.authrim/{env}/config.json` to write `LOGIN_ENTRY_MODE` into ar-management's `wrangler.toml` on the next
`setup update`.

### Login UI client of tenants made through the Admin API

| Variable             | Type   | Default                                               | Description                                                                                                 |
| -------------------- | ------ | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `LOGIN_UI_CLIENT_ID` | string | the initial tenant's Login UI client, else `login-ui` | The client id the deployed Login UI sends (`PUBLIC_LOGIN_UI_CLIENT_ID` at its build). Read by ar-management |

`@authrim/setup` registers the Login UI client for the initial tenant, and the server generates its
id. A tenant created through the Admin API gets its own Login UI client under the same id, with
redirect URIs and web origins that are exactly that tenant's host (`https://<tenant>.<BASE_DOMAIN>`),
so its own sign-in page works. Resolution order: the variable; else the one `Login UI` client of the
initial tenant; else `login-ui`, only when that lookup worked and found none. It fails (provisioning and
clone stop and are retried) rather than guess: an invalid variable (`login_ui_client_id_invalid`), an
initial tenant store that cannot be read (`login_ui_client_id_lookup_failed`), and two or more `Login UI`
clients in the initial tenant (`login_ui_client_id_ambiguous`; set the variable). Set the variable when
the Login UI was built with a `PUBLIC_LOGIN_UI_CLIENT_ID`, which is the safest choice. There is no
platform setting for it. A deployment without `BASE_DOMAIN` has no tenant hosts, and no client is
created. A tenant whose host is the common Login UI (`UI_URL`), the Admin UI (`ADMIN_UI_URL`) or the
issuer host is refused (`tenant_login_ui_host_reserved`). If the tenant already has a client with that
id that differs from the definition, provisioning stops with `tenant_login_ui_client_conflict` and
nothing is overwritten. A cloned tenant never receives the source's Login UI client; it gets its own.

### Tenant Capabilities

| Variable                                          | Type    | Default | Description                                                            |
| ------------------------------------------------- | ------- | ------- | ---------------------------------------------------------------------- |
| `TENANT_CAPABILITIES_WEBHOOKS`                    | boolean | `true`  | Tenants may use webhooks                                               |
| `TENANT_CAPABILITIES_DYNAMIC_CLIENT_REGISTRATION` | boolean | `true`  | Tenants may use dynamic client registration                            |
| `TENANT_CAPABILITIES_EXTERNAL_PLUGINS`            | boolean | `true`  | Tenants may use external plugins                                       |
| `TENANT_CAPABILITIES_BULK_JOBS`                   | boolean | `true`  | Tenants may create bulk jobs and run queued ones                       |
| `TENANT_CAPABILITIES_ADMIN_SENT_EMAIL`            | boolean | `true`  | Tenant administrators may have the deployment send e-mail on request   |
| `TENANT_CAPABILITIES_MACHINE_CREDENTIALS`         | boolean | `true`  | Tenant administrators may issue new machine credentials                |
| `TENANT_CAPABILITIES_EMAIL_PROVIDER_CONFIG`       | boolean | `true`  | Tenant administrators may change the tenant e-mail provider and sender |
| `TENANT_CAPABILITIES_DIRECTORY_CONNECTORS`        | boolean | `true`  | Tenant administrators may configure directory connectors               |
| `TENANT_CAPABILITIES_EXTERNAL_IDENTITY_PROVIDERS` | boolean | `true`  | Tenant administrators may configure external identity providers        |
| `TENANT_CAPABILITIES_SAML_METADATA_URL`           | boolean | `true`  | Tenant administrators may fetch SAML metadata from a URL               |

These are the deployment defaults of the platform settings `tenant_capabilities.webhooks`,
`tenant_capabilities.dynamic_client_registration`, `tenant_capabilities.external_plugins` and
`tenant_capabilities.bulk_jobs`, `tenant_capabilities.admin_sent_email`,
`tenant_capabilities.machine_credentials`, `tenant_capabilities.email_provider_config`,
`tenant_capabilities.directory_connectors`, `tenant_capabilities.external_identity_providers` and
`tenant_capabilities.saml_metadata_url` (Settings API, `tenant-capabilities` category, platform scope only:
a tenant can neither see nor change them, and they never travel in a tenant backup). A value saved
through the Settings API overrides the variable; setting a variable to `false` turns the capability
off for every tenant of the deployment from the start. Every capability is on by default, so a
deployment that never turns one off behaves as before.

What a capability that is off stops, for tenants:

| Capability                    | Admin API (403 `capability_disabled` for callers without global platform authority)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Runtime (closed for every caller)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `webhooks`                    | Everything under `/api/admin/webhooks` (register, update, delete, test, deliveries, replay)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | No webhook is delivered (event dispatcher; inline deliveries are skipped and nothing is queued for later). Account webhook outbox rows that become due are discarded as they are processed (deleted without delivery, up to 90 per shard per run) and are not replayed: events during an "off" period are discarded, not delivered later. Rows still pending at the moment the capability is turned back on (beyond that batch, or kept because their audit record could not be written) are delivered then. Every drop is recorded in the audit log first (action `webhook.outbox.dropped`, one entry per tenant per run: counts per event type and the oldest and newest event time, no personal data); if the record cannot be written the rows are kept and retried. Inline deliveries skipped while it is off are logged (at most once a minute per Worker instance, with the count). Back-channel logout is a different feature, not affected |
| `dynamic_client_registration` | Writes of the tenant `dcr` settings (the PATCH route and the bulk apply alike)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `POST /register`, the RFC 7592 client configuration endpoints and the initial access token check answer 403 `access_denied`; discovery leaves out `registration_endpoint`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `external_plugins`            | Writes of the tenant `plugin` settings; credentials of an external plugin; enabling one is refused for everyone, platform administrators included (403 `capability_disabled`). Disabling, uninstalling and reading stay open. Built-in plugins are not affected                                                                                                                                                                                                                                                                                                                                                           | The external plugin execution gate reports "not allowed" and the plugin runner's per-tenant gate is closed. An enable that was requested before the capability was turned off is held as it is (not enabled, not cancelled, not counted as failed) and completes after the capability is back on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `bulk_jobs`                   | Every create under `/api/admin/jobs` (user import with its upload, bulk update, report generation, bulk organization members); reading jobs and results stays open                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Creating one is refused for everyone, platform administrators included, because the job would not run. A queued or running job of those four types ends as `partial_failure` with `error_message` `tenant_capability_disabled:bulk_jobs` and is not retried; system job types are never held                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `admin_sent_email`            | `POST /api/admin/users/:id/send-email`; `POST /api/admin/tenants/:tenantId/invitations` when `invited_email` is given (an invitation without an address stays possible); `POST /api/admin/admin-invitations` with `code_delivery` `email` (the default) and every resend of an e-mailed admin invitation; `POST /api/admin/plugins/:id/test-email` (and the platform plugin route). The check runs before anything is written or queued. Admin invitations with `code_delivery` `response` (the code handoff) send no e-mail and are NOT affected. E-mail of end-user flows (sign-in codes, verification) is NOT affected | None (these are requests of an administrator; nothing already queued is withdrawn)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `machine_credentials`         | Issuance only: creating a machine access principal or credential, rotating a credential, re-enabling a disabled principal or credential, a PATCH of a principal or credential that changes permissions, tenant scopes or a credential's validity window or reactivates it (a PATCH that only changes the name or description, or revokes, stays open), `POST /api/admin/scim-tokens`, `POST /api/admin/check-api-keys` and its `rotate`. Every GET, DELETE, revoke, disable and emergency revoke stays open                                                                                                               | None, deliberately: credentials already issued keep being accepted until they are revoked or expire (the authentication middleware and SCIM bearer authentication do not look at the switch)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `email_provider_config`       | `PATCH /api/admin/tenants/:tenantId/email-settings`; configuration, reset and enabling of the built-in `notifier-*` plugins (`PUT`/`DELETE` config, `PUT` enable, tenant and platform routes alike). Reading, and disabling a notifier plugin, stay open; other built-in plugins are not affected                                                                                                                                                                                                                                                                                                                         | None (mail already configured keeps being sent through the provider it uses)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `directory_connectors`        | Issuing and rotating a connector secret (`POST .../directory-connectors/:connectorId/secret`, `.../secret/rotate`), the connector health check (`POST .../:connectorId/health`, which calls the tenant's endpoint), and saving the connector settings (`PUT /api/admin/tenants/:tenantId/directory-connectors`) unless the save only removes connectors, switches sign-in or automatic provisioning off, or picks another default among connectors kept exactly as stored (decided by the handler; every save answers 503 while the switch cannot be read). Reading, pending users and the fleet stay open                | None, deliberately: connectors already configured keep being called at runtime (sign-in, heartbeat, relay). A tenant backup restore refuses the `directory-connectors` settings document to a requester without global platform authority while the capability is off or unreadable (marker `directory-connectors`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `external_identity_providers` | `POST /api/admin/external-providers` (create), `PUT .../:id` (update), `POST .../:id/register` (dynamic client registration at the provider) and `POST .../discover-oidc` (fetches the tenant-chosen issuer). `GET` and `DELETE` stay open. The bridge's admin routes are reachable only through ar-management (a private entrypoint only it binds), so this gate is the only way in                                                                                                                                                                                                                                      | None, deliberately: providers already configured keep working for sign-in, token refresh and logout. A tenant backup restore refuses the external provider rows (dataset `core.upstream_providers`, marker `dataset-core-upstream-providers`) to a requester without global platform authority while the capability is off or unreadable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `saml_metadata_url`           | What fetches a URL, or stores one for later fetching: in the SAML routes (`/api/admin/saml-*`) metadata preview, provider create and metadata import with a `metadataUrl`, `refresh-metadata` of a provider or a federation source, certificate preview with a `certificateUrl`, batch create from a URL preview, and a provider create or update that ends with a new or changed `metadataUrl`; in ar-management the federation trust source create and update (`/api/admin/federation/trust-sources`) that adds a metadata URL. Pasted XML, keeping or clearing a stored URL, reads and deletes stay open               | None, deliberately: URLs already stored keep being refreshed by the scheduled poller. A tenant backup restore refuses SAML provider rows (`core.identity_providers`) and federation source rows (`admin.federation_trust_sources`) that carry a metadata URL, to a requester without global platform authority while the capability is off or unreadable; rows without a URL restore as usual                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

Platform administrators and tenant administrators, while a capability is off:

| Capability                    | Tenant administrator                                                          | Platform administrator (global `ar_super_admin`, or a global token with `admin:*`)                                          |
| ----------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `webhooks`                    | cannot manage; nothing executes                                               | can manage (register, update, delete); nothing is delivered, and a test or replay sends nothing (403 `capability_disabled`) |
| `dynamic_client_registration` | cannot change the `dcr` settings                                              | can change the settings; `/register` and the client configuration endpoints refuse and discovery omits the endpoint         |
| `external_plugins`            | cannot enable or configure external ones                                      | can configure credentials; cannot enable (nothing can execute for tenants); disable and uninstall stay open                 |
| `bulk_jobs`                   | cannot create; queued ones end as blocked                                     | cannot create either (the job would not run); can read jobs and results                                                     |
| `admin_sent_email`            | cannot send e-mail on request (code-handoff admin invitations are unaffected) | can send                                                                                                                    |
| `machine_credentials`         | cannot issue; can list, revoke, disable, delete                               | can issue                                                                                                                   |
| `email_provider_config`       | cannot change provider order or notifier plugin configuration                 | can change                                                                                                                  |
| `directory_connectors`        | cannot add or change connectors, issue secrets or check health                | can configure and save connectors                                                                                           |
| `external_identity_providers` | cannot create or update providers, discover or register                       | can create, update, discover and register; reading and deleting stay open for everyone                                      |
| `saml_metadata_url`           | cannot fetch or newly store a metadata URL; pasted XML works                  | can fetch and store metadata URLs                                                                                           |

The rule, precisely: management operations of a disabled capability are refused for tenant-scoped
callers (403 `capability_disabled`) and allowed for callers with global platform authority;
tenant-scoped machine tokens and agents are not exempt. Operations that would make something run
for a tenant are refused for everyone while the capability is off: webhook test and replay,
enabling an external plugin, creating a bulk job, and restoring external plugin installations from
a tenant backup. An external plugin enable requested before the capability was turned off is left
as it is while it is off (nothing is enabled, cancelled or counted as a failed attempt; the runner
gate stays closed) and completes after the capability is turned back on. The capability is judged
before the permission, so a caller learns the real reason. The signed-in administrator's list is
in `disabled_capabilities` of `GET /api/admin/me/session` (empty for callers with global platform
authority), and the console leaves out what needs a disabled capability.

The route gate decides on the path the router dispatches on (percent-escapes of ordinary
characters decoded; an escaped `%2F` stays inside its segment for both, and `%25` stays `%25`, so an
identifier that itself contains escaped text is allowed). A path with a malformed escape (a `%` not
followed by two hex digits) is refused with 400 `invalid_request`.

A tenant backup restore follows the same line. While `dynamic_client_registration`,
`external_plugins`, `machine_credentials` or `email_provider_config` is off (or its switch cannot be
read), a restore requested by someone without global platform authority is refused for the rows the
capability covers: the `dcr` and `plugin` settings rows, the `email-settings` settings row
(`email_provider_config`), the Check API key rows (dataset `core.check_api_keys`,
`machine_credentials`) and the configuration records of the built-in `notifier-*` e-mail notifier
plugins (dataset `integrations.plugin_runner_configuration`, `email_provider_config`; their
configuration and enabled state), at bundle validation and again before the restore writes. A
requester with global platform authority may restore them. A restore request recorded before the
notifier rule existed carries no authority for it, so it is refused while the switch is off or
unreadable and must be requested again. These checks apply to importing and restoring only:
exporting a backup and verifying an export are never refused by a capability. External plugin
installations (credentials and enabled state) are never restored while `external_plugins` is off,
whoever asks. Other built-in plugins are restored as usual.
`directory_connectors`, `external_identity_providers` and `saml_metadata_url` hold a restore the same
way (see their rows above): the `directory-connectors` settings document, the
`core.upstream_providers` rows, and the `core.identity_providers` and
`admin.federation_trust_sources` rows that carry a metadata URL are refused to a requester without
global platform authority while the switch is off or unreadable. The client rows of the
`dynamic_client_registration` capability are held the same way: while it is off, a restore refuses
the `core.oauth_clients` rows with a non-empty `jwks_uri`, `backchannel_logout_uri`,
`backchannel_client_notification_endpoint` or `logout_webhook_uri` (fields only dynamic client
registration can set), and restores the other client rows as usual. Each of these rows has its own
marker in the recorded authority of the requester with global platform authority, so a request
recorded before they existed is refused for them while the switch is off.
Machine access principals and credentials are not part of a tenant backup (environment-owned
datasets), and SCIM tokens are not either (their store is not exported), so those need no restore
guard. Tenant clone is a platform-administrator operation and is not affected.

When the switch cannot be read (the settings store is unavailable), the Admin API answers 503
`temporarily_unavailable` for the routes of a capability to callers who would otherwise be allowed;
it never treats "unknown" as enabled. The runtime entry points keep their earlier behaviour (the
capability counts as on) and log a warning, so that sign-in, webhook delivery and the other running
parts of a deployment that never turned anything off do not depend on the settings read. The
external plugin gate is the exception that fails closed, as before.

A change reaches a running Worker within about a minute (the per-isolate settings cache), and
discovery within its own cache time. Closing the plugin runner's per-tenant gates after
`external_plugins` is turned off is done by the periodic gate sweep (every two minutes, 50 tenants
per run, starting with the open gates), so with many tenants it takes up to
ceil(open gates / 50) x 2 minutes; the early check in the management Worker already refuses
enabling and reports "not allowed" within the minute.

### Introspection Settings

| Variable                                 | Type    | Default | Description                         |
| ---------------------------------------- | ------- | ------- | ----------------------------------- |
| `ENABLE_INTROSPECTION_STRICT_VALIDATION` | boolean | `false` | Enable strict token validation      |
| `INTROSPECTION_EXPECTED_AUDIENCE`        | string  | -       | Expected audience for introspection |

### NIST Assurance Levels

| Variable                       | Type    | Default | Description                            |
| ------------------------------ | ------- | ------- | -------------------------------------- |
| `ENABLE_NIST_ASSURANCE_LEVELS` | boolean | `false` | Enable NIST AAL/FAL/IAL claims         |
| `DEFAULT_AAL`                  | string  | `aal1`  | Default Authentication Assurance Level |
| `DEFAULT_FAL`                  | string  | `fal1`  | Default Federation Assurance Level     |
| `DEFAULT_IAL`                  | string  | `ial1`  | Default Identity Assurance Level       |

### Deleted Accounts

Defaults for the tenant settings `account-lifecycle.deletion.*` (a value saved in the Settings API
takes precedence).

| Variable                                 | Type    | Default | Description                                                                                        |
| ---------------------------------------- | ------- | ------- | -------------------------------------------------------------------------------------------------- |
| `ACCOUNT_TOMBSTONE_RETENTION_DAYS`       | number  | `90`    | Days a deleted account's record (tombstone) is kept, 1–3650                                        |
| `ACCOUNT_TOMBSTONE_BLOCK_REREGISTRATION` | boolean | `false` | Refuse sign-up and admin creation with the email of an account deleted within the retention period |

### Sharding Configuration

| Variable                   | Type   | Default | Description                                  |
| -------------------------- | ------ | ------- | -------------------------------------------- |
| `AUTHRIM_CODE_SHARDS`      | number | `1`     | Authorization code DO shards (for high load) |
| `AUTHRIM_SESSION_SHARDS`   | number | `1`     | Session DO shards (for high load)            |
| `AUTHRIM_CHALLENGE_SHARDS` | number | `1`     | Challenge DO shards (for high load)          |

### Token Family

`AUTHRIM_TOKEN_FAMILY_ID` (string, no default) is the comma-separated list of this deployment's
token family ids (22 base64url characters each). Setup generates it once and writes it into every
Worker; it is public (every own token carries it in the `authrim_own` header). Unset, every
Authrim-marked assertion is refused (`token_family_id_unset`). See
[Grant bounds](operations/grant-bounds.md).

### Rate Limiting

| Variable             | Type    | Default    | Description                                           |
| -------------------- | ------- | ---------- | ----------------------------------------------------- |
| `ENABLE_RATE_LIMIT`  | boolean | `true`     | Enable rate limiting                                  |
| `RATE_LIMIT_PROFILE` | string  | `standard` | Rate limit profile (`standard`, `strict`, `loadTest`) |

Authenticator-app (TOTP) sign-in starts are limited per identifier and IP address, outside the
profiles: `TOTP_RATE_LIMIT_MAX_REQUESTS` (1-100, default `10`) per `TOTP_RATE_LIMIT_WINDOW`
seconds (60-3600, default `900`). The Settings API values (`rate_limit.totp_max_requests`,
`rate_limit.totp_window`, platform or tenant) take precedence; a value that is not a whole number
in range keeps the default.

#### E-mail send quota

| Variable                      | Type   | Default | Description                                           |
| ----------------------------- | ------ | ------- | ----------------------------------------------------- |
| `EMAIL_TENANT_HOURLY_MAX`     | number | `2000`  | E-mails one tenant can have sent per hour (0 = off)   |
| `EMAIL_DEPLOYMENT_HOURLY_MAX` | number | `20000` | E-mails the whole deployment sends per hour (0 = off) |

These are the deployment defaults of the platform settings `rate_limit.email_tenant_hourly_max` and
`rate_limit.email_deployment_hourly_max` (Settings API, `rate-limit` category, platform scope only:
a tenant can neither set nor see them). A value saved through the Settings API overrides the
variable; a value that is not a whole number in range (0 to 10,000,000 per tenant, 0 to
100,000,000 per deployment) keeps the default.

Every e-mail accepted for sending counts once, security notices and invitations included, over a
fixed one-hour window: against the tenant's counter (when a tenant owns the e-mail) and against the
deployment's counter (platform e-mail included). A retry of a stored delivery by the plugin runner
is not counted again. Over a limit the e-mail is refused before anything is stored: callers see the
same failure as an unavailable provider, and the two explicit admin sends (send e-mail to a user,
plugin test e-mail) answer 429 `email_quota_exceeded` with the `scope` and `Retry-After`. If the
counter cannot be reached the e-mail is sent anyway and an error is logged (the quota is a volume
cap, not an authorization check). `0` turns that counter off.

#### Profiles (platform Settings API, category `rate-limit`)

Each profile has `rate_limit.<name>` (requests per window) and `rate_limit.<name>_window_seconds`
(seconds), set for the whole platform. Counters are kept per client IP address and tenant.

| Profile         | Setting name     | Default per 60 s | Used for                                                       |
| --------------- | ---------------- | ---------------- | -------------------------------------------------------------- |
| `strict`        | `strict`         | 10               | Token, registration, e-mail code sends                         |
| `moderate`      | `moderate`       | 60               | Standard API routes, anonymous routes that store state         |
| `lenient`       | `lenient`        | 300              | Public metadata and protocol reads                             |
| `publicRead`    | `public_read`    | 600              | Public bootstrap reads                                         |
| `loginStart`    | `login_start`    | 300              | Starting a login interaction                                   |
| `sendChallenge` | `send_challenge` | 30               | Challenge sending                                              |
| `loadTest`      | `loadtest`       | 10000            | Load-test override (always expires)                            |
| `adminWrite`    | `admin_write`    | 600              | Writes (POST, PUT, PATCH, DELETE) on the Admin API (see below) |

A limiter on a route family keeps its own counter only where it names an endpoint class; limiters
without a class share one counter per tenant and IP. The limiters listed below each have a class of
their own.

#### Admin API write limit

Every write (POST, PUT, PATCH, DELETE) under `/api/admin` that passed administrator authentication
and the route access check is counted per tenant and per authenticated principal, on the
`adminWrite` counter, in addition to the per-route limits that already exist (those stay keyed by
client IP address). Reads, unauthenticated requests and requests refused by the access check are not
counted, and a request with no administrator context is never counted by IP.

The principal is the administrator (`admin:<user id>`), also when the request comes through the
Admin Console's server (the console's own transport credential is never the key); a machine
principal (`machine:<principal id>`, the same across credential rotation); or an agent
(`agent:<agent identity>`). Nobody can spend another administrator's budget, however many
administrators share an IP address or proxy, and the same administrator has one budget across IP
addresses. The principal id is hashed in full into the counter key, so long or similar ids never
share a counter.

Scope: a tenant-scoped Admin API path (`/api/admin/...`, the tenant checked and known to exist) is
counted per tenant, so a global administrator working in several tenants has a budget in each. Every
other path is counted in one tenant-less scope per principal: platform (`/api/admin/platform/...`),
tenant inventory (`/api/admin/tenants...`), `/api/internal/*`, and the ReBAC write routes of the
policy worker (`/api/rebac/write`, `DELETE /api/rebac/tuples`, `/api/rebac/invalidate`, which sit
behind administrator authentication). The request host is not validated on those paths, so it can
never create counters.

Not covered, on purpose: calls authenticated only by a shared secret or a replication grant (no
administrator principal; for example the policy worker's service endpoints and the replication
machine routes), which are not counted, and routes that already have their own limits (administrator
sign-in, setup-token and invitation enrolment).

Over the limit the answer is `429 rate_limit_exceeded` with `Retry-After`. The default is 600 per
60 seconds (`rate_limit.admin_write`, `rate_limit.admin_write_window_seconds`); a platform that
wants a tight bound lowers it. ar-management and the SAML administration routes use the same
counter once the SAML worker has the optional `RATE_LIMITER` binding (setup adds it for new and
updated environments); until then the SAML worker counts in its KV fallback and the budget is not
shared with ar-management. Administrator sign-in, setup-token and invitation enrolment routes are
not counted (unauthenticated ceremonies with their own limits). Automation that writes faster than
the default (a load test creating users, for example) should raise the limit for the duration, or
use the `loadTest` profile override, which also applies to this limit.

#### Anonymous routes limited by IP address and tenant

Each route has a counter of its own (endpoint class):

| Route                                      | Profile  | Class                             |
| ------------------------------------------ | -------- | --------------------------------- |
| `POST /api/auth/passkeys/register/options` | moderate | `legacy_passkey_register_options` |
| `POST /api/auth/email-codes/send`          | strict   | `legacy_email_code_send`          |
| `POST /api/auth/totp/signup/options`       | moderate | `totp_signup_options`             |
| `POST /api/auth/dids/challenge`            | moderate | `did_auth_challenge`              |
| `POST /api/flow/init`                      | moderate | `flow_init`                       |
| `POST /bc-authorize`                       | moderate | `ciba_authorization` (atomic)     |
| `POST /api/v1/diagnostic-logs/ingest`      | moderate | `diagnostic_log_ingest`           |

### SCIM Configuration

Tenant enablement, the inbound Mapping Set, enabled resource endpoints, and Bulk limits are
configured in Admin UI. The deployment environment controls authentication-abuse protection:

| Variable                        | Type    | Default | Description                                      |
| ------------------------------- | ------- | ------- | ------------------------------------------------ |
| `ENABLE_SCIM_AUTH_RATE_LIMIT`   | boolean | `true`  | Enable failed-authentication rate limiting       |
| `SCIM_AUTH_MAX_FAILED_ATTEMPTS` | number  | `5`     | Failed attempts before lockout                   |
| `SCIM_AUTH_WINDOW_SECONDS`      | number  | `300`   | Failure counting window in seconds               |
| `SCIM_AUTH_LOCKOUT_SECONDS`     | number  | `900`   | Lockout duration after the threshold, in seconds |
| `SCIM_AUTH_FAILURE_DELAY_MS`    | number  | `200`   | Base delay after an authentication failure       |

See [SCIM Inbound Provisioning](./scim-inbound-provisioning.md) for tenant and Mapping Set setup.

### SAML Configuration

Each tenant can override these in the Admin Console (Authentication → Enterprise SSO) or the Settings API; the variables are the deployment-time defaults.

| Variable             | Type    | Default         | Description                                                                                                                       |
| -------------------- | ------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `ENABLE_SAML`        | boolean | `true`          | Answer SAML 2.0 requests (IdP and SP endpoints, metadata). When `false` they return 403; `/saml/health` and the admin API stay up |
| `SAML_ASSERTION_TTL` | number  | `300`           | Assertion lifetime in seconds (60-600). A service provider with its own `assertionValiditySeconds` keeps it                       |
| `SAML_REQUEST_TTL`   | number  | `300`           | SAML request lifetime in seconds (60-600): accepted request age, stored request lifetime and request cookie `Max-Age`             |
| `SAML_SSO_BINDING`   | string  | `HTTP-Redirect` | Sign-in binding a new identity provider gets when its metadata offers both or none (`HTTP-Redirect`, `HTTP-POST`)                 |
| `SAML_SLO_BINDING`   | string  | `HTTP-Redirect` | Logout binding a new provider gets when its metadata offers both or none; a profile with its own binding (`legacy`) keeps it      |
| `SAML_NAMEID_FORMAT` | string  | `emailAddress`  | NameID format a new provider gets when its metadata names none (`emailAddress`, `persistent`, `transient`, `unspecified`)         |

The Artifact binding settings (`SAML_ARTIFACT_TTL`, `SAML_ARTIFACT_RESOLUTION_TIMEOUT`) are stored but not used: the Artifact binding is not implemented.

### Logging Configuration

| Variable                  | Type    | Default | Description                                  |
| ------------------------- | ------- | ------- | -------------------------------------------- |
| `LOG_LEVEL`               | string  | `info`  | Log level (`debug`, `info`, `warn`, `error`) |
| `LOG_FORMAT`              | string  | `json`  | Log format (`json`, `pretty`)                |
| `ENABLE_LOG_HASH_USER_ID` | boolean | `false` | Hash user IDs in logs for privacy            |

### Check API (Policy Service)

| Variable                     | Type    | Default | Description                                  |
| ---------------------------- | ------- | ------- | -------------------------------------------- |
| `ENABLE_CHECK_API`           | boolean | `false` | Enable Check API endpoints                   |
| `ENABLE_CHECK_API_WEBSOCKET` | boolean | `false` | Enable WebSocket push for permission changes |
| `ENABLE_CHECK_API_DEBUG`     | boolean | `false` | Enable debug mode for Check API              |

### RBAC Claims

| Variable                          | Type    | Default | Description                                                    |
| --------------------------------- | ------- | ------- | -------------------------------------------------------------- |
| `RBAC_ID_TOKEN_CLAIMS`            | string  | `roles` | Claims to include in ID token (`none`, `roles`, `permissions`) |
| `RBAC_ACCESS_TOKEN_CLAIMS`        | string  | `roles` | Claims to include in access token                              |
| `ENABLE_RBAC_CONSENT_SCOPES`      | boolean | `false` | Show RBAC scopes in consent screen                             |
| `ENABLE_RBAC_CONSENT_PERMISSIONS` | boolean | `false` | Show RBAC permissions in consent screen                        |

---

## Configuration Priority

Authrim uses a 3-layer fallback system for configuration:

```
Cache → KV (SETTINGS) → Environment Variables → Default Values
```

1. **Cache**: In-memory cache for frequently accessed settings
2. **KV**: Dynamic configuration stored in Cloudflare KV (modifiable via Admin API)
3. **Environment Variables**: Deployment-time configuration
4. **Default Values**: Secure defaults defined in code

This allows:

- Dynamic configuration changes without redeployment
- Safe fallback to environment variables if KV fails
- Secure defaults when neither KV nor env vars are set

---

## Migration from Legacy Names

The following environment variable names have been deprecated:

| Legacy Name                       | New Name                                       |
| --------------------------------- | ---------------------------------------------- |
| `TOKEN_EXPIRY`                    | `ACCESS_TOKEN_EXPIRY`                          |
| `CODE_EXPIRY`                     | `AUTH_CODE_EXPIRY`                             |
| `AUTH_CODE_TTL`                   | `AUTH_CODE_EXPIRY`                             |
| `CONFORMANCE_MODE`                | `ENABLE_CONFORMANCE_MODE`                      |
| `ALLOW_HTTP_REDIRECT`             | `ENABLE_HTTP_REDIRECT`                         |
| `OPEN_REGISTRATION`               | `ENABLE_OPEN_REGISTRATION`                     |
| `REFRESH_TOKEN_ROTATION_ENABLED`  | `ENABLE_REFRESH_TOKEN_ROTATION`                |
| `RATE_LIMIT_DISABLED`             | `ENABLE_RATE_LIMIT` (logic inverted)           |
| `SCIM_AUTH_RATE_LIMIT_DISABLED`   | `ENABLE_SCIM_AUTH_RATE_LIMIT` (logic inverted) |
| `IDENTITY_STITCHING_ENABLED`      | `ENABLE_IDENTITY_STITCHING`                    |
| `NIST_ASSURANCE_LEVELS_ENABLED`   | `ENABLE_NIST_ASSURANCE_LEVELS`                 |
| `INTROSPECTION_STRICT_VALIDATION` | `ENABLE_INTROSPECTION_STRICT_VALIDATION`       |
| `LOG_HASH_USER_ID`                | `ENABLE_LOG_HASH_USER_ID`                      |
| `CHECK_API_WEBSOCKET_ENABLED`     | `ENABLE_CHECK_API_WEBSOCKET`                   |
| `CHECK_API_DEBUG_MODE`            | `ENABLE_CHECK_API_DEBUG`                       |
| `ID_JAG_ENABLED`                  | `ENABLE_ID_JAG`                                |
| `VERSION_CHECK_ENABLED`           | (deprecated - use Cloudflare Versions Deploy)  |

---

## Examples

### Minimal Production Configuration

```toml
[vars]
ISSUER_URL = "https://auth.example.com"
UI_URL = "https://login.example.com"
ENABLE_HTTP_REDIRECT = "false"
ENABLE_OPEN_REGISTRATION = "false"
ENABLE_RATE_LIMIT = "true"
ACCESS_TOKEN_EXPIRY = "3600"
AUTH_CODE_EXPIRY = "120"
REFRESH_TOKEN_EXPIRY = "2592000"
```

### High-Load Configuration

```toml
[vars]
# Enable sharding for high throughput
AUTHRIM_CODE_SHARDS = "32"
AUTHRIM_SESSION_SHARDS = "32"
AUTHRIM_CHALLENGE_SHARDS = "16"

# Extended expiry for load testing
AUTH_CODE_EXPIRY = "28800"

# Disable rate limiting for benchmarks
ENABLE_RATE_LIMIT = "false"
```

### Conformance Testing Configuration

```toml
[vars]
ENABLE_CONFORMANCE_MODE = "true"
ENABLE_HTTPS_REQUEST_URI = "true"
HTTPS_REQUEST_URI_ALLOWED_DOMAINS = "www.certification.openid.net"
TRUSTED_DOMAINS = "www.certification.openid.net"
```

---

## Admin UI Configuration (Safari ITP Proxy)

### Background

Safari's Intelligent Tracking Prevention (ITP) blocks cross-site cookies. When Admin UI and API are on different domains (e.g., `admin.example.com` and `api.example.com`, or separate `workers.dev` hosts), Safari may not send cookies, breaking authentication.

### Solution: SvelteKit Server Proxy

The Admin UI uses a server-side proxy in `hooks.server.ts` to forward `/api/*` requests to the backend. This makes requests appear same-origin to the browser, bypassing ITP restrictions.

```text
Browser -> UI Worker /api/* -> SvelteKit server proxy -> Router Worker /api/*
```

### UI Worker Environment Variables

These are configured in `.authrim/{env}/ui.env` and applied to the Login UI / Admin UI Workers:

| Variable                                 | Type            | Description                                                                          |
| ---------------------------------------- | --------------- | ------------------------------------------------------------------------------------ |
| `PUBLIC_API_BASE_URL`                    | string          | Frontend API base URL (empty for proxy mode)                                         |
| `PUBLIC_API_PROXY_BACKEND_URL`           | string          | Public fallback backend URL for the UI Worker proxy                                  |
| `API_BACKEND_URL`                        | string          | Backend URL for server-side proxy                                                    |
| `AR_ROUTER`                              | service binding | Optional Workers service binding from UI Worker to router                            |
| `EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKEN`  | string          | Public Chrome Email Verification Protocol Origin Trial token for one Login UI origin |
| `EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKENS` | JSON object     | Exact Login UI HTTPS origin to public Origin Trial token mapping                     |

### Email Verification Protocol Origin Trial

Configure Chrome's Email Verification Protocol Origin Trial in `authrim-config.json`. Origin
Trial tokens are public, origin-bound deployment metadata, so setup writes them to Login UI Worker
`vars` rather than to secret storage. A token map is recommended for custom domains, router-proxied
tenant domains, and any deployment with more than one browser origin:

```json
{
  "features": {
    "email": {
      "provider": "cloudflare",
      "configured": true,
      "verificationProtocolOriginTrial": {
        "tokens": {
          "https://login.example.com": "<origin-trial-token>",
          "https://tenant.example.com": "<origin-trial-token>"
        }
      }
    }
  }
}
```

Each `tokens` key must be the complete HTTPS browser origin, without a path, query, or fragment.
Setup serializes this map into `EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKENS` on the Login UI Worker. For
a deployment that has exactly one Login UI origin, the single-token form is also available:

```json
{
  "features": {
    "email": {
      "verificationProtocolOriginTrial": {
        "token": "<origin-trial-token>"
      }
    }
  }
}
```

Setup writes the single-token form as `EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKEN`. Configure either
`token` or `tokens`, not both. The map form is fail-closed: when a map is configured but the request
origin is absent, Authrim does not use a single-token fallback.

The protocol is attempted only when all of the following are true:

- Mail OTP is enabled for the current login or signup usage.
- The active Flow contains an explicit `email_verification` node reached from the Mail OTP step.
- The request origin has a configured, valid Origin Trial token and the browser supports the trial.

Missing browser support, a missing or invalid presentation, a token/origin mismatch, or protocol
verification failure does not bypass email verification. Authrim falls back to the existing Mail OTP
send-and-confirm flow. The protocol proves control of the asserted mailbox account; it does not prove
that a new message is currently deliverable. Keep Mail OTP as the required fallback when actual
message delivery is part of the assurance requirement.

### Configuration Modes

#### Proxy Mode (Default - Cross-Domain)

Used when Admin UI and API are on different registrable domains or when same-origin proxying is preferred:

```env
# .authrim/{env}/ui.env
PUBLIC_API_BASE_URL=
PUBLIC_API_PROXY_BACKEND_URL=https://xxx-ar-router.workers.dev
API_BACKEND_URL=https://xxx-ar-router.workers.dev
```

- Frontend sends requests to same-origin `/api/*`
- Server proxy forwards to `API_BACKEND_URL`
- Safari ITP compatible

#### Direct Mode (Custom Domain - Same Domain)

Used when Admin UI and API share the same registrable domain (e.g., `admin.example.com` and `api.example.com`):

```env
# .authrim/{env}/ui.env
PUBLIC_API_BASE_URL=https://api.example.com
API_BACKEND_URL=
```

- Frontend sends requests directly to backend
- Proxy disabled (lower latency)
- Works because same registrable domain

### Setup Tool Behavior

The `authrim-setup deploy` command automatically detects the configuration:

- **Custom domain set for both Admin UI and API**: Direct mode (proxy disabled)
- **Default workers.dev URLs or cross-domain UI/API**: Proxy mode (enabled)

### Manual Configuration

To switch modes after deployment:

```bash
# Enable proxy mode through generated Workers vars/secrets
authrim-setup deploy --env {env}

# Disable proxy mode by setting PUBLIC_API_BASE_URL to the API origin and clearing API_BACKEND_URL
authrim-setup deploy --env {env}
```

Or edit `.authrim/{env}/ui.env` and redeploy:

```bash
authrim-setup deploy --env {env}
```

Not limited by these budgets, on purpose: sign-in starts and callbacks (SAML, upstream IdP
`/auth/external/*` and `/handoff/*`, legacy passkey login options). Many users share one address
(a campus NAT), so a per-IP cap would lock out whole classes; they are left to platform-level
protection.
