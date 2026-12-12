---
project: Authrim
lang: en
date: 2026-06-15
description: 'Setup CLI and local Web UI for provisioning, deploying, and managing Authrim on Cloudflare Workers.'
type: reference
tags:
  - authrim
  - setup
  - cloudflare-workers
  - deployment
  - environment-management
---

# @authrim/setup

`@authrim/setup` is the local setup tool for Authrim. It provides a browser-based setup UI and CLI commands for creating Cloudflare resources, deploying Workers, updating existing environments, and deleting environments when they are no longer needed.

The Web UI is the primary path for interactive setup. It runs only on your local machine, talks to a local HTTP server started by the CLI, and uses your local `wrangler` authentication to operate against Cloudflare.

Log archive setup uses the existing features step when a release supports the complete storage
path. `pipeline` sends new logs to a private Basin Pipeline Stream without a searchable DB copy;
`scheduled` stores them in the DB and periodically writes Parquet into an Iceberg table. Scheduled
setup initially offers seven days of DB retention. This does not change dataset retention in R2.
A missing `logging.archive` is allowed only while editing a wizard draft. Provisioning, Worker
configuration generation, and deployment require an explicit mode; there is no legacy storage mode.

Both modes require R2 and Basin Catalog. Pipeline mode also requires Workers Paid and durable
logging delivery queues. Setup does not look up the plan beforehand (a login often cannot read
billing, and a wrong guess would block a paid account): Cloudflare decides, and a refusal names
the step and what Cloudflare said. Setup never subscribes the account or silently changes modes. A mode whose producer, query, retention, or recovery path is
incomplete is hidden in interactive setup and rejected before resource creation or Worker config
generation. Resource-plan previews report whether the selected mode is implemented.

The wizard offers **Issue automatically** (recommended) and manual Catalog token entry. For
automatic issuance, create a one-time account Cloudflare token using Setup's template link with
only `Account API Tokens Write`. Setup checks its authority, resolves the exact Catalog/SQL/R2
permission groups, creates account-scoped read and write tokens, and verifies their policies
before staging them. The read token has Catalog, Basin SQL and R2 Storage Read; the write token
has Catalog and R2 Storage Write. Pipeline mode adds a separate Setup-only Sink token with the
same write permissions. Setup then revokes the one-time token. Interrupted revocation retains
purpose-bound private recovery state; retry automatic issuance to finish cleanup before creating
a fresh one-time token. Unconfirmed cleanup is reported and may require Dashboard revocation.
Setup prefers the exact Cloudflare permission names before using the shared name patterns; ambiguous
fallback matches are rejected. Automatic re-issuance refuses to overwrite existing staged tokens.
Verified staged credentials are bound to the account, mode and secret fingerprint. Setup verifies
them again when configuring the archive. A successful issuance records the confirmed bootstrap
revocation locally, so CLI resume with the same `LOG_ARCHIVE_BOOTSTRAP_TOKEN` reuses those credentials
without calling the token authority again and prints a reuse message. A local recovery-file cleanup
failure after confirmed revocation is reported as a warning and preserves the issued tokens.
After a page reload, the wizard checks staged credentials and offers **Use the already issued tokens**
when their account and mode match. While recovery is pending, manual entry is refused to preserve
the original staged values; finish automatic recovery first. CLI issuance and source-selection
errors include readable messages and any required Dashboard revocation guidance.
The Control bootstrap at deployment requires its own separate one-time token.

Signed in with cf, a noninteractive setup needs none of the variables below: when no log tokens
exist for the environment yet, Setup issues the one-time token itself, as the interactive flow does.

Noninteractive setup accepts `LOG_ARCHIVE_BOOTSTRAP_TOKEN` instead of explicit
`LOG_ARCHIVE_CATALOG_READ_TOKEN` / `LOG_ARCHIVE_CATALOG_WRITE_TOKEN` (plus
`LOG_ARCHIVE_CATALOG_SINK_TOKEN` in pipeline mode). Explicit Catalog tokens select the manual
path and take precedence over automatic defaults; supplying both explicit tokens and a bootstrap
token is an error, including partial explicit credentials. Manual verification requires Setup
authentication that can inspect account token policies. Tokens are stored as private local secret files and never enter config, lock,
plans, or progress responses. Only Management receives `LOG_ARCHIVE_CATALOG_READ_TOKEN` and
`LOG_ARCHIVE_CATALOG_WRITE_TOKEN` as Worker secrets. The Pipeline Sink token stays with Setup.

Reuse a saved config to preserve the storage generation and activation boundary:

```bash
npx @authrim/setup init --config ./config.json --dry-run
npx @authrim/setup init --config ./config.json --yes
```

The Web API provides the same read-only plan through `POST /api/log-archive/plan`. Planning does
not create resources, enable a Catalog, change billing, or write local files. Created resource IDs
and immutable configuration digests are journaled before later setup work. Ambiguous creates with
no provider ID stop for recovery; a same-name resource is never treated as owned merely because
it exists. Mode and generation changes require an explicit transition rather than an edit that
reuses the old Iceberg table.

Authrim owns snapshot retention for its log tables. Setup disables provider snapshot expiration
only after table ownership is proven, verifies `disabled` and `next_eligible_at=null`, and records
the maintenance policy digest. Public provider APIs do not prove that an earlier maintenance run
has finished. Initial activation therefore requires the owned table to be empty and records
that limited basis together with its UUID, physical schema fingerprint, and metadata location.
Deployment rejects missing or mismatched evidence; the existing post-deploy connection checks
remain separate from this preparation evidence. Explicit environment deletion verifies resource identities and
removes Pipeline, Sink, Stream, and Catalog metadata before the normal R2 cleanup.

## Quick Start

```bash
# From this repository
pnpm run setup

# From npm
npx @authrim/setup

# CLI prompts instead of the Web UI
npx @authrim/setup --cli

# Open environment management directly
npx @authrim/setup manage
```

The default command starts the local Web UI, checks the current Wrangler session, and guides you through:

1. Local and Cloudflare readiness checks
2. Start mode selection: new setup, load config, or manage environments
3. Basic environment settings
4. Domain and tenant URL settings
5. Unified Control Plane placement and automatic-provisioning settings
6. Optional email configuration
7. Resource provisioning
8. Worker deployment
9. Completion and next steps

R2 object storage is enabled by default. Setup provisions the complete standard bucket topology and
deploys each binding only to the Workers that require it. Login UI assets and tenant-scoped avatars
share `PUBLIC_ASSETS` under separate object-key prefixes; there is no dedicated avatar bucket. The
pre-1.0 resource layout is intentionally not backward compatible: if an environment lock still
contains the removed `AVATARS` bucket, recreate that environment instead of attempting an in-place
R2 topology conversion.

### Email sending domain (Cloudflare Email Sending)

When the email provider is Cloudflare, setup registers the domain of the From address with
Cloudflare Email Sending if that domain's zone is in the signed-in Cloudflare account. Cloudflare
adds the MX, SPF, DKIM and DMARC records itself, and an existing DMARC record is kept. When the zone
is in another account or at another DNS provider, or the credential lacks the permission, setup shows
the status and the dashboard step stays manual. Setup never removes a sending domain, because
several environments often share one From domain.

### Custom domain check

Before a deployment or an update, setup checks every hostname it is about to attach to a Worker as
a custom domain (the Router's API host, and the Login UI and Admin UI hosts). It reports whether the
zone is in the signed-in account and active, whether the hostname already belongs to another Worker
or has DNS records of its own, and whether an edge certificate covers it. The check only reads: it
never creates a zone and never replaces a DNS record, and it never stops a deployment. `update
--dry-run` shows it too.

## npm launcher and source handoff

The npm package is a standalone launcher. It does not install Authrim Worker or shared-library
packages from npm. When no source repository is available, `npx @authrim/setup` asks before
downloading the matching `v<launcher-version>` GitHub tag into `./authrim` (or `--keep <path>`).
Existing non-source directories are never replaced by the launcher.

The launcher reuses an existing repository in the current directory or its parents, or an
explicit `--source` directory where the command supports it. It runs `pnpm install --frozen-lockfile`,
builds setup's workspace dependencies, then invokes `pnpm run setup` in that repository with the
original arguments. Relative configuration, key, and source paths are resolved before changing
working directory. The selected repository must satisfy its own Node.js requirement (currently 22+).

`--help`, `--version`, and `download --help` work without downloading source or installing workspace
dependencies. Operational commands such as `delete` require an existing source repository.
`download` only downloads source and defaults to the matching launcher version; use `--ref` to
select another Git ref explicitly.

Internal workspace dependencies remain development dependencies of setup. Worker packages retain
`private: true`. `pnpm pack` / `npm pack` runs `build:launcher` and includes only the launcher and its
source-download helpers. The source CLI entry remains `src/index.ts` for repository development.

Before publishing, run `pnpm --filter @authrim/setup run test:package`. This explicit release check
uses the public npm registry to install the tarball into a temporary directory, rejects internal
runtime dependencies, and checks launcher help/version without any Authrim source checkout. It does
not publish packages or deploy resources.

## Requirements

- Node.js `>=22.12.0`. Signing in with the `cf` CLI (the default) needs Node.js `^22.23.0`,
  `^24.22.0` or `^26.12.0`; on other versions Setup stops and says so, unless you chose the Wrangler
  sign-in with `AUTHRIM_CLOUDFLARE_CLI=wrangler`.
- `pnpm@9` for source preparation and repository development
- A Cloudflare sign-in, one of:
  - **cf (default):** run `npx cf@1.0.0 auth create authrim-setup` once and turn on "Account API Token
    Provisioning" under Sensitive scopes on the consent screen. Setup then mints a short-lived,
    least-privilege session token for each run and deletes it when the run ends.
  - **Wrangler:** `wrangler login`, used only when you set `AUTHRIM_CLOUDFLARE_CLI=wrangler`. Setup
    never switches to it on its own.
  - **API token:** `CLOUDFLARE_API_TOKEN` (and `CLOUDFLARE_ACCOUNT_ID`) for non-interactive runs; an
    operator-set token always wins over either sign-in.
- Wrangler is still used for Worker deploys, version uploads, triggers and local development; it
  runs with the same credential, so no separate `wrangler login` is needed in cf mode.

### Signing in with cf

Setup pins the `cf` CLI as an optional dependency and starts it with the running Node.js. The cf
profile defaults to `authrim-setup`; set `AUTHRIM_CF_PROFILE` to use another one. Earlier versions
of Setup signed in with `wrangler login` by default. To keep that, set
`AUTHRIM_CLOUDFLARE_CLI=wrangler`.

Signed in with cf, Setup also skips the one-time bootstrap tokens of the Control and log-archive
flows below. Cloudflare does not let a cf sign-in give API-token permissions to a token it creates.
So Setup creates, checks and revokes the child tokens as the cf profile itself (this is what
"Account API Token Provisioning" allows). The flows still record a one-time token for each run.
It is a ticket with only `Account Settings Read`, and Setup revokes it when the run ends. User-owned
child tokens from earlier runs are outside the profile's reach and keep the manual path.

### Deploying the Workers with cf

A new environment deploys its Workers (the core Workers and the UI Workers) with cf from its first
deployment, whether it is created with the CLI or the Web UI. An environment created earlier keeps
deploying with Wrangler until it is switched:

```bash
pnpm run setup worker-deploy-tool --env test            # show the current tool
pnpm run setup worker-deploy-tool --env test --use cf   # record cf; nothing is deployed
```

The choice is recorded in the environment's lock, and the next `deploy` or `update` uses it. Other
environments are not affected. Before each cf command Setup writes `cloudflare.config.ts`,
`cloudflare.<env>.json` and `wrangler.config.ts` into the Worker's package (they are ignored by
git; the settings stay in `.authrim/<env>/wrangler/`).

- **This cannot be undone for a Worker with Durable Objects.** Once cf has deployed it, Cloudflare
  refuses a `wrangler.toml` deployment of that Worker. `--use wrangler` records Wrangler again, but
  it does not change that.
- A UI Worker is still built by Setup. Setup then bundles that build once and cf deploys the
  bundle (`--prebuilt`); cf never builds the UI itself.
- A new environment keeps Wrangler when `AUTHRIM_CLOUDFLARE_CLI=wrangler` is set, when cf is not
  installed where it is created (possible only on your own `CLOUDFLARE_API_TOKEN`; otherwise Setup
  stops first), or when its name cannot be a cf mode. Setup prints the tool it recorded.
- To create a new environment that deploys with Wrangler, run `worker-deploy-tool --use wrangler`
  after `init` and before the first `deploy`.
- A setting that cf cannot express stops the run before the Worker is deployed.

### Deployment readiness and DNS propagation

CLI and Web deployments perform readiness checks from the setup Node.js process; they do not depend
on `curl`, `dig`, or another operating-system command. When the system resolver returns `ENOTFOUND`
or `EAI_AGAIN` for a new HTTPS custom domain, setup retries through Cloudflare public DNS while
preserving the original hostname for TLS and SNI validation. HTTP failures are never bypassed as DNS
failures.

The core API router readiness gate remains required. Post-deploy readiness for optional downstream
grant introspection uses one shared 60-second budget across router readiness, tenant discovery, Admin
machine token issuance, and Admin API client configuration. It probes candidate origins concurrently
and reuses the router result already verified by the core deployment gate. If that optional setup does
not converge within the budget, setup records it as deferred and continues with core login, Admin UI,
and token issuance available.

- A Cloudflare account that can create Workers, D1 databases, KV namespaces, and R2 buckets

For repository development, the root project currently expects Node `>=22`.

## Web UI

```bash
npx @authrim/setup [options]
```

Common options:

| Option            | Description                                                             |
| ----------------- | ----------------------------------------------------------------------- |
| `--cli`           | Use terminal prompts instead of the Web UI.                             |
| `--config <path>` | Load an existing `authrim-config.json` or `.authrim/{env}/config.json`. |
| `--keep <path>`   | Keep downloaded Authrim source files at the specified path.             |
| `--env <name>`    | Initial environment name. Defaults to `prod`.                           |
| `--lang <code>`   | Initial language, for example `ja`, `en`, or `zh-CN`.                   |

The Web UI serves static font files from the local setup server and does not load Google Fonts at runtime.

### Admin UI package

Only one Admin UI is deployed per environment. When the Admin UI component is enabled, choose
which package fills it:

| Choice                  | `components.adminUiVariant` | Package                     |
| ----------------------- | --------------------------- | --------------------------- |
| Current Admin UI        | `legacy` (default)          | `packages/ar-admin-ui`      |
| Admin console (preview) | `console`                   | `packages/ar-admin-console` |

Both deploy into the same Worker (`{env}-ar-admin-ui`) with the same URL, API origin settings,
router binding and Admin UI BFF machine credentials. Because the Admin UI host does not change,
administrator passkeys (whose RP ID is that host) keep working after a switch. The admin console
is being rebuilt feature by feature; items it has not rebuilt yet show a placeholder that names
the current Admin UI pages they will replace.

To switch an existing environment, set `components.adminUiVariant` in `.authrim/{env}/config.json`
(or run `npx @authrim/setup --cli --config .authrim/prod/config.json` → Edit config → Components)
and redeploy the Admin UI:

```bash
npx @authrim/setup deploy --env prod --component ar-admin-ui
```

## Environment Files

The current environment layout is:

```text
.authrim/
└── {env}/
    ├── config.json
    ├── lock.json
    ├── version.txt
    ├── keys/
    └── wrangler/
```

| Path                         | Purpose                                                         |
| ---------------------------- | --------------------------------------------------------------- |
| `.authrim/{env}/config.json` | Setup choices and environment configuration.                    |
| `.authrim/{env}/lock.json`   | Cloudflare resource IDs and deployment state.                   |
| `.authrim/{env}/version.txt` | Setup tool version used for the environment.                    |
| `.authrim/{env}/keys/`       | Local cryptographic key backup. Keep private and do not commit. |
| `.authrim/{env}/wrangler/`   | Generated Wrangler configuration files.                         |

Legacy root-level `authrim-config.json` files can still be loaded by the setup UI for migration and resume flows.

## Commands

### `init`

Default command. Starts the Web UI unless `--cli` is provided.

```bash
npx @authrim/setup init --env prod --lang ja
```

### `manage`

Open the Web UI in environment management mode.

```bash
npx @authrim/setup manage
npx @authrim/setup manage --port 3456 --no-browser
```

### `deploy`

Deploy an existing configured environment.

```bash
npx @authrim/setup deploy --env prod --yes
```

If an initial Control Plane D1 create stops after Cloudflare receives the request but before Setup
records the database ID, inspect the exact database in Cloudflare D1 inventory. When it exists, use
its UUID to recover that one pending create checkpoint, then resume the initial deployment:

```bash
pnpm run setup recover-initial-d1 --env test \
  --binding TEST_TDB_PII_BOOTSTRAP_PII --database-id <cloudflare-d1-uuid>
```

The command checks the pinned account, expected binding and name, and live Cloudflare inventory
before recording the ID. It does not create or modify a Cloudflare database. If the database is
absent, this command refuses recovery; use the environment deletion and fresh-init procedure.

If an initial Queue create times out without a `queue_id`, Setup preserves its pending checkpoint.
After at least five minutes, use the targeted recovery command for a Queue that is absent from the
pinned Cloudflare account:

```bash
pnpm run setup recover-absent-queue --env test --binding LOGGING_DELIVERY_BULK_QUEUE
pnpm run setup init --cli --env test --lang en
```

Recovery requires two complete Cloudflare API inventory reads and refuses to release the checkpoint
if the Queue exists. It changes only the local provisioning journal; the resumed setup repeats its
strict absence check before issuing a new create. Never use this command to adopt a same-name Queue.

Setup remains Authrim's release and deployment plane after the initial deployment. It owns version
updates, Worker deployment and rollback, whole-environment migrations, Control Worker updates,
environment deletion, and operator-driven D1 provisioning or repair. The Control Worker does not
update or delete itself.

Every new D1 environment uses the unified Control Plane. The interactive CLI and Web setup offer
`Automatic provisioning` as an execution-authority choice, not as a routing-mode choice:

| Credential                                                                                                      | Owner and purpose                                                                                                            | Used by Web Setup itself                                  |
| --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Wrangler OAuth                                                                                                  | Interactive operator credential for resource creation, migrations, Worker deployment, deletion, and post-deploy verification | Yes                                                       |
| `CLOUDFLARE_API_TOKEN`                                                                                          | Generic operator credential for headless/non-interactive Setup                                                               | Only when explicitly configured instead of Wrangler OAuth |
| One-time bootstrap API token                                                                                    | Creates the Control Worker's narrowly scoped child tokens and is then revoked                                                | Only for the bounded token bootstrap transaction          |
| `CLOUDFLARE_D1_API_TOKEN`, `CLOUDFLARE_WORKERS_API_TOKEN`, `CLOUDFLARE_KV_API_TOKEN`, `CLOUDFLARE_R2_API_TOKEN` | Runtime child secrets owned by the Control Worker                                                                            | No                                                        |

Setup must not use a Control child token for its own migrations, deletion, inventory, deployment, or
verification work. In Web setup, those operations remain on the account-pinned Wrangler OAuth
session and refresh that session once when Cloudflare rejects an expired access token.

- **On:** setup opens a Cloudflare Dashboard link prefilled with only API-token creation permission.
  The Control Worker needs this one-time bootstrap token to create its scoped execution credentials;
  setup displays an explicit required-token message if it has not been entered. Enter the token once.
  The temporary token may have additional permissions; Setup requires an active token with
  token-management write access for the selected account and revokes it after cutover.
  Setup creates distinct account-scoped D1 and
  Workers Scripts tokens and, when the enabled capability requires them, separate KV and R2 tokens.
  Before registering a child secret, Setup reads back its exact account policy and checks that
  the token can access its intended API. An unrelated list endpoint's response is not used to
  infer the child's write permissions.
  Setup then registers the values directly as Control Worker secrets and revokes the bootstrap token.
  Dashboard authentication is separate from Wrangler OAuth and may require another login.
- **Off / Skip:** no Cloudflare API token is stored on the Control Worker. Setup continues to use the
  operator's Wrangler OAuth session to execute canonical pending Control DB operations. Existing
  routing remains active; new automatic provisioning fails closed as `operator_action_required`.

An installed Control Plane environment can be switched from Off to On from its environment Overview in
Web setup. The same one-time bootstrap flow is used; authority remains pending until the common
deployment path succeeds and the scoped child tokens are registered. The CLI delays opening the
token template and accepting the token until Worker deployment is ready. If Web preparation or
deployment fails after a token was entered, setup immediately attempts to revoke that bootstrap
token through its loopback-only cleanup route; an unconfirmed revocation is reported as a required
Dashboard cleanup rather than success.

Before issuing child tokens, setup also revokes every other user- or account-owned token with the
same deterministic bootstrap name. This cleans up unused tokens created by an earlier Dashboard
attempt while preserving unrelated operator credentials. Failure to confirm this cleanup blocks the
bootstrap before any child token or Control secret is created.

Bootstrap and generated child token values are never written to `.authrim`, `.authrim-key`, config,
lock files, Control DB, generated artifacts, logs, audit payloads, command arguments, or Web
responses. CI and advanced operators may use the documented split-token environment fallback; D1
and Workers tokens must remain distinct and account-scoped.

Custom Dynamic Worker plugins use Cloudflare's Worker Loader binding on the Workers Paid plan; they
do not require Workers for Platforms or a Dispatch Namespace. The capability is disabled by default
and can be enabled with `features.pluginDynamicWorkers.enabled = true`. Enabling it also requires R2
bundle storage. Built-in notification and human-verification providers continue to run in-process
without a Worker Loader; a configured Dynamic Worker plugin never falls back to in-process
execution when the loader, bundle, or paid capability is unavailable.

Each custom plugin manifest must also declare `credentials` (an empty array is valid). A credential
slot contains `configKey`, `required`, `destinationHost`, `injectionKind`, and `injectionName`.
`destinationHost` must be an exact host in `egressAllowedHosts`; wildcard-only credential injection,
reserved/forwarding headers, and built-in plugin IDs are rejected. The manifest contains no values.
Setup publishes each immutable code-and-policy version and one platform active version pointer into
Plugin Runner D1. Tenant enable pins that version. Later setup publication affects new installations
only until an explicit tenant rollout or bounded platform rollout is requested. A platform rollout
uses a resumable server-owned cursor and processes at most 25 enabled tenant installations per call.
The first call may use a batch size of one as an observed first batch; a dedicated canary tenant or
environment is not required.

The manifest must also declare `hostInterfaces` and `resources` (empty arrays are valid). Host
interfaces use versioned IDs from Authrim's typed catalog; arbitrary RPC methods and raw Authrim D1
bindings are rejected. A dedicated resource uses this shape:

```json
{
  "schemaVersion": 1,
  "logicalResourceId": "plugin_cache",
  "binding": "PLUGIN_CACHE",
  "kind": "kv_namespace",
  "scope": "tenant",
  "access": "read_write",
  "provisioning": { "defaultMode": "managed", "allowExisting": true },
  "migrationStream": null
}
```

Managed provisioning is the normal path and requires no tenant administrator input. When
`allowExisting` is true, the Admin UI exposes a collapsed advanced option to select an existing
Cloudflare resource by both ID and name. Authrim verifies and binds that reference but does not delete
the underlying provider resource. D1 resources require a non-null approved `migrationStream`.

Admin submits tenant credential values to the narrow Plugin Runner RPC. Values are encrypted in
Plugin Runner D1 and injected only by the host outbound gateway. They are not stored in Settings KV,
Control DB, generated files, setup output, logs, audit payloads, or Dynamic Worker bindings.

Both execution modes use the same Control DB desired state, operation steps, deterministic naming,
capacity planner, migration checksums, binding-preservation rules, retry policy, and fenced leases.
Post-handoff setup execution is supported only through that canonical operation path; direct resource
mutation outside the Control operation remains rejected.

Plugin resource bindings are also part of the generated deployment state. Setup projects only
Control DB resources in `ready` or `active` state into the Plugin Runner Wrangler configuration and
uses fixed `PRES_D1_*`, `PRES_KV_*`, and `PRES_R2_*` binding families. A normal deploy therefore
preserves managed plugin resources. Cleanup changes them to `deleting`, removes the live bindings,
and refreshes the focused generated artifact so a later deploy cannot recreate quarantined
bindings. Local validation checks the Runner-only binding shape without network access;
`--live-cloudflare` additionally verifies exact Control desired identity and Cloudflare inventory.

Pending operations are shown first in Web setup. The CLI executes the same server-owned operation;
it accepts an operation ID but no tenant, database, binding, role, residency, or capacity override:

```bash
npx @authrim/setup control-provision --env test --dry-run
npx @authrim/setup control-provision --env test --operation-id <operation-id> --yes
```

The command advances the authoritative operation one provider step at a time: deterministic D1
creation, the pinned migration release, then the capability-derived Worker binding patch. In Off
mode, the Control Worker needs no Cloudflare API token to finish the private Service Binding smoke,
30-second stabilization, final runtime-version check, and activation. A response-lost binding PATCH
is reconciled from the fenced deployment evidence and is not issued a second time.

An active-tenant disaster recovery operation also appears in the same pending list when Automatic
provisioning is Off. Setup receives the tenant and the complete server-owned binding target set; it
does not ask for databases, roles, residencies, or binding names. The common binding executor rejects
an incomplete target set, uses the same deployment lease/fencing, and hands the operation back to
Control for smoke, stabilization, and explicit Admin reactivation. Time Travel itself remains a
manual Cloudflare operator action and is not executed by setup.

Plugin **Disable** is non-destructive: bindings and dedicated resources remain available for a later
re-enable. An explicitly confirmed Admin **Uninstall**, or explicit Cancel before activation,
creates a canonical cleanup operation. Automatic provisioning On lets Control execute it; Off hands
the same operation to the pending-operation-first setup CLI/Web flow. Cleanup removes only the
installation's derived bindings, waits 30 minutes, deletes only Authrim-managed resources, and
detaches existing-resource references without provider deletion. Setup may be closed during the
drain; reopening it shows the same operation and resumes after the recorded deadline. Raw provider
identities are server-owned and cannot be edited from setup.

When setup is asked to add capacity, CLI and Web use the same server-owned plan and offer only:

- **Minimum:** add the smallest valid capacity unit that resolves the current shortage.
- **Recommended (default):** include current use, low-watermark, in-flight allocations, and target
  capacity.
- **Extra headroom:** add one spare capacity unit to the recommended plan.

The preview lists the exact D1 count, data role, residency partition, and Worker bindings for every
unit. Operators select a tenant-exclusive tenant or the environment shared pool; they do not edit raw
database names, binding names, database IDs, data roles, residencies, or D1 counts. Plans that exceed
tenant policy, Authrim resource caps, or the Cloudflare account limit are unavailable.

CLI and Web create the same short-lived setup machine principal only around each preview or request
and remove both the Admin D1 principal and local key files before reporting success. Bootstrap,
action, and cleanup failures are reported separately; an uncertain cleanup is never treated as a
successful capacity operation. The complete bootstrap/action/cleanup interval holds the existing
per-environment setup operation lock, so CLI, Web, deploy, update, and delete cannot race the fixed
ephemeral principal or its local key files. While one Web mutation is running, another submission is
rejected with `409 setup_operation_in_progress`; the operator can retry after the active operation
finishes. Accepted operations then acquire the cross-process environment lock.

Preview or request the same profiles from the CLI without exposing physical resource inputs:

```bash
npx @authrim/setup control-provision --env test --scope shared_pool \
  --capacity-profile recommended --dry-run
npx @authrim/setup control-provision --env test --scope tenant_exclusive \
  --tenant-id <tenant-id> --capacity-profile extra_headroom --yes
```

Without `--yes`, tenant-exclusive mode selects from the active server-owned tenant placement
policies. Non-interactive execution requires `--tenant-id`; it never infers an owner or falls back to
the shared pool.

This command permits an initial deployment or a same-product-version redeploy. If the repository
product version differs from the deployed lock, it stops and directs the operator to `update`; product
upgrades cannot bypass the schema-first release state machine through CLI deploy, component upgrade,
root deployment scripts, configuration-triggered Web redeploys, tenant-pool/R2 deployment helpers, or
Web Worker update routes. The Web `/deploy` flow is initial-setup-only and applies its D1 schemas before
publishing any Worker. Direct tenant-database provisioning, reset, and migration commands are not
available; release schema changes go through `update`, while pending placement and capacity work goes
through the canonical `control-provision` operation.

External PostgreSQL/MySQL user-data backends are not exposed as completed Setup options. The
`DatabaseAdapter` boundary and schema streams remain extension points, but a future external resource
must be registered through the Control Plane with explicit schema evidence before runtime activation.

Useful options:

| Option               | Description                                      |
| -------------------- | ------------------------------------------------ |
| `--config <path>`    | Configuration file path.                         |
| `--source <path>`    | Authrim source directory containing `packages/`. |
| `--component <name>` | Deploy one component.                            |
| `--dry-run`          | Preview changes without deploying.               |
| `--skip-secrets`     | Skip uploading secrets.                          |
| `--skip-build`       | Skip package builds.                             |
| `--skip-ui`          | Skip UI Worker deployment.                       |
| `--skip-migrations`  | Skip D1 migrations.                              |
| `--keys-dir <path>`  | Override keys directory.                         |
| `-y, --yes`          | Skip confirmation prompts.                       |

### `update`

Update an existing environment as one release operation. The command resolves the release migration
manifest, updates every automatic D1 target first, deploys changed API and enabled UI Workers, runs
health checks, and records the completed product version in the environment lock file only after every
enabled Worker succeeds. Re-running the command resumes an interrupted update from the recorded phase,
including partially completed UI deployment.

Fresh-install baselines omit `authrim_migrations` and the engine sentinel
`tenant_database_migration_state` for every schema family, including Admin. Setup and the engine
create their own ledgers. The unused Admin business table with the same name is removed by a forward
migration for 0.5.0; live tenant migration state stays in Control's
`control_tenant_database_migration_state`.

Legacy locks without `productVersion` are reconciled from recorded Worker versions. If those versions
are mixed, setup does not guess the database release: it checks cumulative D1 history and converges all
Workers to the requested release, while refusing any target below the highest recorded Worker version.

```bash
npx @authrim/setup update --env prod --dry-run
npx @authrim/setup update --env prod --all --yes
# Development checkout only, before the release manifest exists:
npx @authrim/setup update --env dev --allow-draft-manifest
```

The D1 target plan includes fixed platform metadata/audit databases, initial tenant Core/PII
assignments, and every Control-managed assignment binding projected into the lock file. Fixed `DB`
and `DB_PII` bindings are not tenant identity routes and are never used as assignment fallbacks.
Assignment bindings with shard
suffixes such as `_CORE_S1` are migrated as
independent physical targets using the same logical core schema stream. When multiple schema streams
map to one physical database, they run sequentially for that database.

Setup records the applied product version per
physical target, so an existing target receives a release delta while a newly added target receives the
cumulative stream. Per-target stream paths and checksums are stored as well, so a
database that applied development draft files is recognized as equivalent when the same-version
published bundle later supersedes those exact files. MySQL and external audit targets remain
hard-blocked until their own release migration streams are provided. Legacy D1 rows with blank
checksums are upgraded only from a checksum-verified published manifest, including the manifest's
superseded-file evidence; development drafts never authorize that backfill.

The normative lifecycle, operation, topology, readiness, and test rules are documented in
[`docs/specification/release-lifecycle.md`](../../docs/specification/release-lifecycle.md).

Useful options:

| Option                    | Description                                                                            |
| ------------------------- | -------------------------------------------------------------------------------------- |
| `--dry-run`               | Show Worker, D1, tenant/shard, and external database changes without applying them.    |
| `--all`                   | Redeploy every Worker even if its package version is unchanged.                        |
| `--allow-draft-manifest`  | Explicitly allow a development manifest. Published updates require a release manifest. |
| `--external-schema-ready` | Confirm required external schema files were applied separately.                        |
| `--skip-build`            | Skip package builds.                                                                   |
| `-y, --yes`               | Accept the displayed release plan without an interactive prompt.                       |

With `--allow-draft-manifest`, an environment that already runs an unpublished product version can
also receive SQL files appended to that version's draft. Only the files each database has not
recorded are applied, and only when the lock proves the recorded files are an identical prefix of the
draft and the version tag is not reachable from remote `main`. See
[`docs/versioning-and-database-updates.md`](../../docs/versioning-and-database-updates.md), section 4.3.

### `delete`

Delete an environment and its Cloudflare resources.

```bash
npx @authrim/setup delete --env staging
npx @authrim/setup delete --env staging --yes --no-r2
```

Resource keep flags include `--no-workers`, `--no-d1`, `--no-kv`, `--no-queues`, `--no-r2`, and
`--no-pages`. Partial deletion preserves the local environment state for the resource types that
remain.

When R2 deletion is selected, unrecorded R2 buckets block deletion of every selected resource type.
To recover a missing local lock,
run `npx @authrim/setup delete --env staging --adopt-r2-ownership`. Setup offers only buckets
with exactly one valid Setup marker matching the environment, bucket, and known binding.
After confirmation it saves the inventory creation date and marker identity to `lock.json`, then
repeats the full ownership preflight before deletion. Add `--yes` to confirm adoption without a
prompt; `--yes` alone never adopts. The Web UI offers the same **Adopt and delete** confirmation.
Setup completes the other ownership and credential preflights before asking to adopt or saving
ownership. Web confirmation is bound to the displayed bucket names, creation dates, and marker
identities; changed candidates require confirmation again.
Missing, ambiguous, unreadable, or mismatched markers require manual cleanup in Cloudflare.

### `info`

Inspect deployed resources.

```bash
npx @authrim/setup info --env prod
npx @authrim/setup info --env prod --json
```

### `config`

Show or validate local configuration.

```bash
npx @authrim/setup config --env prod --show
npx @authrim/setup config --config .authrim/prod/config.json --validate
```

### `local`

Run a complete Authrim environment on your machine, with no Cloudflare account. Workers run under
one `wrangler dev` session (Miniflare D1, KV and Durable Objects), the issuer is
`http://localhost:8787`, and email codes and other notifications are written to the Worker log.
It must be run from a source checkout, on macOS, Linux or WSL (native Windows is refused).

```bash
pnpm setup:local init     # keys, Wrangler configs, local databases and seed data
pnpm setup:local up       # start Workers and the Login/Admin UIs (also: pnpm dev)
pnpm setup:local reset    # delete and rebuild
```

`pnpm setup:local ...` builds the workspace packages the CLI imports first (`pnpm setup:bootstrap`,
cached by Turbo), so it works right after `pnpm install`. The API is on port 8787, the Login UI on
5173 and the Admin UI on 5174 (`init --port/--login-ui-port/--admin-ui-port`). Per-environment
files are `packages/*/wrangler.local.<env>.toml` and `.dev.vars.<env>`, and `init`, `up` and
`reset` hold a per-environment lock (`.authrim-local/<env>.lock/`).

State lives in `.authrim-local/<env>/`, apart from Cloudflare environments in `.authrim/`. See the
[Development Guide](../../docs/getting-started/development.md) for what differs from a deployed
environment (Control runs without Cloudflare credentials, no backups, no queues or R2).

### Other Maintenance Commands

| Command              | Purpose                                                  |
| -------------------- | -------------------------------------------------------- |
| `download`           | Download Authrim source code.                            |
| `status`             | Show deployment status.                                  |
| `secrets`            | Upload secrets to Cloudflare.                            |
| `r2-provision`       | Create R2 buckets and immediately deploy their bindings. |
| `upgrade`            | Upgrade a single Worker or UI component.                 |
| `control-provision`  | Execute a pending canonical Control operation.           |
| `worker-deploy-tool` | Show or choose the CLI that deploys the core Workers.    |

## Supported Languages

The setup tool currently includes translations for:

| Code    | Language              | Native Name      |
| ------- | --------------------- | ---------------- |
| `en`    | English               | English          |
| `ja`    | Japanese              | 日本語           |
| `zh-CN` | Chinese (Simplified)  | 简体中文         |
| `zh-TW` | Chinese (Traditional) | 繁體中文         |
| `es`    | Spanish               | Español          |
| `pt`    | Portuguese            | Português        |
| `fr`    | French                | Français         |
| `de`    | German                | Deutsch          |
| `ko`    | Korean                | 한국어           |
| `ru`    | Russian               | Русский          |
| `id`    | Indonesian            | Bahasa Indonesia |

Language can be selected with `--lang`, the Web UI language selector, `?lang=...`, or `AUTHRIM_LANG`.

## Resource Naming

Typical resource names use the environment name as a prefix:

| Type    | Pattern                   | Example                |
| ------- | ------------------------- | ---------------------- |
| Workers | `{env}-ar-{component}`    | `prod-ar-auth`         |
| D1      | `{env}-authrim-{role}-db` | `prod-authrim-core-db` |
| KV      | `{ENV}-{NAME}`            | `PROD-CLIENTS_CACHE`   |
| R2      | `{env}-authrim-{purpose}` | `prod-authrim-objects` |

Exact names depend on the selected topology, enabled components, and resource profile.

## Environment Variables

| Variable                 | Purpose                                                  |
| ------------------------ | -------------------------------------------------------- |
| `AUTHRIM_LANG`           | Default setup language.                                  |
| `CLOUDFLARE_API_TOKEN`   | Cloudflare API token for non-interactive flows.          |
| `CLOUDFLARE_ACCOUNT_ID`  | Cloudflare account ID for non-interactive flows.         |
| `AUTHRIM_CLOUDFLARE_CLI` | Sign-in mode: `cf` (default) or `wrangler`.              |
| `AUTHRIM_CF_PROFILE`     | cf profile to sign in with. Defaults to `authrim-setup`. |

Interactive Web UI flows use the cf profile session (or the Wrangler session in Wrangler mode).

## Development

```bash
pnpm --filter @authrim/setup build
pnpm --filter @authrim/setup lint
pnpm --filter @authrim/setup typecheck
pnpm --filter @authrim/setup test
```

The package entry point is `src/index.ts`. The Web UI server and template live under `src/web/`.

## Troubleshooting

**Not signed in to Cloudflare**

In cf mode (the default), create the cf profile once and enable "Account API Token Provisioning"
under Sensitive scopes:

```bash
npx cf@1.0.0 auth create authrim-setup
```

If you chose `AUTHRIM_CLOUDFLARE_CLI=wrangler` (for example because cf cannot run on your Node.js
version), sign in with Wrangler instead:

```bash
npm install -g wrangler
wrangler login
```

**The default Web UI port is already in use**

The server automatically tries another port and prints the URL. For environment management, you can also pass `--port`.

**An environment already exists**

Use `manage` to inspect or delete it, or choose a different environment name. Loading a config with an existing environment name will warn before continuing.

**Setup reports insufficient local disk space**

Free local disk space and retry the same operation. Setup requires at least 1 GiB before resource
provisioning, package builds, and release deployment, then keeps a 512 MiB reserve before each Worker
mutation. The preflight stops before the next Cloudflare mutation. If a previous run exhausted the
disk during deployment, Setup preserves its checkpoints and resumes the remaining Worker work after
capacity is restored.

**Generated files should not be committed**

Do not commit `.authrim/`, generated `wrangler` files, keys, secrets, local databases, or `.dev.vars`.

## Bundled Fonts

The Web UI bundles WOFF2 font assets under `src/web/fonts/` and serves them from `/assets/fonts/...` on the local setup server. This avoids runtime requests to Google Fonts or `fonts.gstatic.com` while preserving the mockup typography.

Current bundled font families include:

- Cinzel
- Lora
- Public Sans
- Spline Sans Mono
- Zen Kaku Gothic New

These font families are available from Google Fonts under the SIL Open Font License 1.1. The setup package itself remains Apache-2.0 licensed.

## License

Apache License 2.0
