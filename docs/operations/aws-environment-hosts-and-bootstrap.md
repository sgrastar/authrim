# Hosts and tenant bootstrap of a new AWS environment

This page describes how a new AWS environment is addressed and how its tenant becomes
ready to serve. It covers the public hosts you choose during setup, the three preparation
phases of the tenant, the maintenance actions that move it between phases, and how to read
`/health/ready` and the readiness codes.

## The three public hosts

An environment has three public origins, each an HTTPS origin on its own or shared host:

- the **issuer**: the OpenID Connect issuer and the host of the discovery, key and WebFinger
  routes;
- the **login UI**: the host people sign in on;
- the **admin console**: the host of the Admin API and the console.

Requests are matched on the exact host name. There is no wildcard or suffix match, and a request
for any other host is answered with 404 `not_found`.

### Allowed layouts

| Layout                                      | Hosts |
| ------------------------------------------- | ----- |
| All three on one host                       | 1     |
| Issuer and login UI together, console apart | 2     |
| Issuer and console together, login UI apart | 2     |
| Login UI and console together, issuer apart | 2     |
| All three on separate hosts                 | 3     |

Every combination is allowed. When the login UI and the console share a host that the issuer is
not on, that host answers what each of them answers on a host of its own:

- the console's pages (`/admin`, `/setup/...`) and the Admin API (`/api/admin/...`);
- the login UI's pages, and the API paths the login UI calls through its own host (see
  [A separate login host](#a-separate-login-host)). `/` and any path neither of them has go to
  the login UI;
- `/health/ready`, which reports the console only.

The issuer's own routes (discovery, keys, WebFinger, and the token, userinfo, revocation and
introspection endpoints) stay on the issuer host. Setup gives the shared host one pair of
certificates, one custom domain on the API and one CloudFront distribution.

The issuer host also serves the login UI's pages (`/login` and the others this release has) in
every layout, once the login UI is deployed. A sign-in that starts at an application still goes to
the login UI's own host. A passkey belongs to the host name it was registered on, so one registered
on a separate login host cannot be used on the issuer host's pages. The page of a
[passkey enrolment link](#passkey-enrolment-links) is the exception: it only works on the login
UI's own host, so an issuer host apart from it answers `/enroll` with 404.

The login UI and the console then share a browser origin, as they do when all three are on one
host: cookies set for the host reach both, and passkeys of end users and of administrators are
registered for the same host name. Give the console a host of its own when you want them kept
apart.

### The choice is permanent

The hosts are recorded the first time the tenant is bootstrapped. Running the bootstrap again
with a different issuer origin, login UI origin or token family id is refused with
`aws_tenant_layout_immutable`. Tokens and keys name the issuer, so changing it later would
invalidate everything already issued.

A disaster-recovery twin of the environment must use the same three hosts. Plan the host names
before you run setup.

### Invitation links

An invitation link (`/discover?invite_token=…`, and the older `/invite?token=…`) opens on the
tenant's sign-in host and leads to its sign-up page (`/signup`). A host serves one tenant, so a
link of another tenant is answered there like one that does not exist. `/discover` without a token
is not served: there is no tenant directory to choose from.

### A separate login host

When the login UI has a host of its own, setup prepares its DNS and two certificates (one for
CloudFront, one in the environment's Region for the API's custom domain on that host), and
gives it a CloudFront distribution of its own. If the console is on the login host too, there is
one set of these for both, and the host also serves the console.
That host serves the login UI and forwards the login UI's public reads to the API: the
authentication methods (`/api/auth/authentication-methods`), the tenant status
(`/api/auth/tenant-status`), the tenant discovery entry (`GET /api/auth/discovery`) and a
published consent statement (`GET /api/v1/consent-statements/<slug>`). It also forwards the
three calls of a passkey enrolment link (see [Passkey enrolment links](#passkey-enrolment-links)).
No other API path is forwarded there yet; sign-in itself comes in a later release. The tenant discovery, key and
WebFinger routes are served on the issuer host only.

The login UI's server may send these reads with its signed statement of the browser it acts
for. The API uses that statement only when it verifies; otherwise the read is answered for the
address CloudFront saw.

### The login UI

Guided setup deploys the login UI with the other stacks, after the console and before the
CloudFront distributions:

| Stage              | What it does                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------- |
| `login-ui-bind`    | Creates the login UI's function role and deployment role (`deploy/login-ui-roles.yaml`).       |
| `login-ui-package` | Checks the login UI package `configure` built for this environment against the plan.           |
| `login-ui-upload`  | Uploads the package to the assets bucket.                                                      |
| `login-ui`         | Deploys the login UI's function, HTTP API and static bucket (`deploy/login-ui-workload.yaml`). |
| `login-ui-static`  | Uploads the login UI's static files to its bucket.                                             |

`configure` builds the login UI with the environment's values: the issuer origin, the login
client `login-ui`, and the login UI's own origin as the API base. It also creates a secret,
`<name>-login-ui-secret`, that holds the login UI's two values (the same values the job input
secret gives the API). The login UI function can read only that secret. CloudFront sends the
login UI's origin-verify value to the login UI, together with the host it serves (the login host,
the issuer host or a tenant's host), and the login UI refuses every request that does not carry
both (403 `untrusted_ingress`). It also refuses API
paths, which go to the API through CloudFront, and the login pages this release does not serve
(404 `aws_login_ui_path_unsupported`).

## The templates bucket

Setup's first stage, `templates`, runs as the bootstrap administrator. It creates the stack
`<name>-templates` with one private, versioned bucket, `<name>-<account>-<region>-tmpl`, and uploads
the CloudFormation templates of all the other stacks to it. CloudFormation reads each template from
there, in the exact version setup recorded. The deployment (operator) role may read these objects
and may not write them.

Like the assets bucket, the templates bucket is retained: deleting the stack leaves the bucket, its
objects and its policy in place. When you tear an environment down, delete the other stacks first,
then empty the bucket (every object version and delete marker, not only the current ones) and delete
it. A new environment with the same name in the same account and Region cannot be created while the
bucket exists.

## Passkey enrolment links

An administrator can issue a single-use link for an existing end user, who opens it on the login
UI (`/enroll`) and registers a passkey. On a new environment:

- The console issues a link with `POST /api/admin/users/<id>/passkey-enrolment-links` and
  revokes it with `DELETE /api/admin/users/<id>/passkey-enrolment-links/current`, under the
  profile that writes users. The link is for the login UI's origin, which the console reads from
  the deployment's `oidc` block; an environment without one answers 503 `login_ui_unavailable`.
- The login UI's enrolment page calls `POST /api/v1/auth/passkey-enrolment/options`, `/verify`
  and `/status` on its own host (the login host, or the issuer host when the login UI shares
  it). A call whose `Origin` is not the login UI's origin, or that has none, is refused with
  403 before anything else is read.
- `verify` stores the passkey and consumes the link in one change, through the Core end-user
  role. Two more roles then publish the passkey's sign-in route: one on the Core database and one
  on the Lookup database. If that does not finish in time, the passkey is stored and its route
  is published later by the console's background task.

The two publication roles exist only where the environment has its Lookup database (setup
creates it with the console's audit store). Their rights are checked at every readiness check;
a mismatch reports `aws_end_user_grants_core_publication_invalid` or
`aws_end_user_grants_lookup_publication_invalid`.

## The tenant runtime's database roles

The tenant runtime connects to its databases as seven roles, each over its own connection.
None of them owns a table or may change the schema, and none may read the migration records.

| Role (connection string key)                                                   | Database     | What it may do                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------ | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<core>_end_user` (`coreEndUserDatabaseUrl`)                                   | Core         | Read the Core runtime tables, and write only what sign-in writes: login flow interactions, release consents and consent records, the passkey's counter, the last sign-in, request idempotency, audit and outbox rows, and the guard rows of consent statements. |
| `<admin>_settings_reader` (`settingsReaderDatabaseUrl`)                        | Admin        | Read the settings documents and coordination rows.                                                                                                                                                                                                              |
| `<pii>_end_user` (`piiEndUserDatabaseUrl`)                                     | PII          | Read an account's PII record, linked identities, erasure tombstones, screen answers and subject identifiers; create the PII record of an active account (no profile values) and write the answers of a sign-in screen.                                          |
| `<core>_end_user_route`, `<lookup>_end_user_route`                             | Core, Lookup | Publish a passkey's sign-in route (see above).                                                                                                                                                                                                                  |
| `<admin>_admin_mapping_reader` (`adminIdentityMappingReaderDatabaseUrl`)       | Admin        | Read the identity mappings an app's sign-in uses: mapping sets and versions, their profiles and the mapped identifiers, by column.                                                                                                                              |
| `<admin>_admin_mapping_review` (`adminIdentityMappingReviewWriterDatabaseUrl`) | Admin        | Record a mapping review item (insert and update by column, never delete).                                                                                                                                                                                       |

The two mapping roles are created by the database step of setup with their own passwords, and
their connection strings are stored in the runtime secret beside the others. The runtime secret
holds all seven tenant connection strings or none of them. Each role's rights are checked
exactly at every readiness check, column by column where a right is given by column: a missing
right or an extra one fails readiness with the role's own code.

## Tenant phases

The tenant `default` of a new environment moves through three phases. The phase is stored in the
Admin database and changes only through the maintenance actions below.

```mermaid
stateDiagram-v2
    [*] --> bootstrapping: no record yet
    bootstrapping --> prepared: tenant-bootstrap passes its readiness check
    prepared --> enabled: tenant-enable passes a fresh readiness check
```

| Phase           | Meaning                                                                                 |
| --------------- | --------------------------------------------------------------------------------------- |
| `bootstrapping` | Nothing is prepared, or preparation has not finished. Tenant routes refuse requests.    |
| `prepared`      | Keys, settings, the login client and the login flow exist and pass the readiness check. |
| `enabled`       | The tenant serves its routes. Only this phase serves them.                              |

Until the phase is `enabled` the discovery, key and WebFinger routes and the login UI's public
reads answer 503 `temporarily_unavailable` with `error_description`
`tenant_bootstrap_incomplete`. A phase that
cannot be read counts as not enabled, so the environment fails closed.

## Maintenance actions

The three actions run in the database maintenance job with the database owner's rights. A
restored tenant never runs them.

- **`tenant-bootstrap`** records the issuer origin, login UI origin and token family id (the
  first run fixes them), creates the signing keys, writes the tenant settings, the login client
  with its approved origin, the sign-in flow (passkey only) and the region shard document, then
  creates the tenant's sign-in secrets that are missing, then re-applies the rights of the
  tenant runtime's seven database roles. It then runs the same
  readiness check the serving runtime runs, through those roles and the job's own key-management
  client.
  Only when that passes does the phase move to `prepared`. If it fails the phase stays as it
  was and the action reports the failure code.
- **`tenant-enable`** works from `prepared` only. It runs a fresh readiness check and moves the
  phase to `enabled`. From `bootstrapping` it is refused with `aws_tenant_bootstrap_incomplete`;
  from `enabled` it changes nothing.
- **`tenant-status`** reads the phase and the readiness code (`ready` when ready). It changes
  nothing and is safe to run at any time.

Every action is idempotent. What is already stored is kept, and an audit record is written only
when something changed (a phase change is audited as `tenant_runtime.phase.<phase>`). Responses
carry phases, booleans, category names and codes only: never a secret, URL, role name or key
material.

## What `/health/ready` reports

`GET /health/ready` on a host that has the issuer role reports the console first, then the
tenant. The body never says why something is not ready. On a console host without the issuer,
shared with the login UI or not, it reports the console only.

| Tenant phase                       | Status | Body                                                         |
| ---------------------------------- | ------ | ------------------------------------------------------------ |
| No record, or `bootstrapping`      | 200    | `status: ready`, `admin: ready`, `tenant: bootstrapping`     |
| Phase cannot be read               | 503    | `status: unavailable`, `admin: ready`, `tenant: unavailable` |
| `prepared` and ready               | 200    | `status: ready`, `admin: ready`, `tenant: bootstrapping`     |
| `enabled` and ready                | 200    | `status: ready`, `admin: ready`, `tenant: ready`             |
| `prepared` or `enabled`, not ready | 503    | `status: unavailable`, `admin: ready`, `tenant: unavailable` |

If the console itself is not ready the answer is 503 before the tenant is looked at. A 200 with
`tenant: bootstrapping` means the environment is healthy and waiting for you to finish the
bootstrap, not that it is broken. Responses carry `Cache-Control: no-store`.

## The check of the public addresses

After the tenant is ready, the guided setup asks every public host for the addresses it should
have, as an ordinary visitor without signing in. An address this release serves must not answer 404
or 403, and one it does not serve yet (such as `/device`) must answer 404. The tenant discovery
page is asked for twice: `/discover` alone must answer 404, and with an invitation token
(`/discover?invite_token=…`) it must answer. On an issuer host
apart from the login UI's, the page of a passkey enrolment link (`/enroll/passkey`) must answer 404
too. No answer, a 429 or a 5xx means the host is not ready, and setup asks again; if it runs out of
time (`aws_setup_guided_run_timeout`), it names the address it was still waiting for.
Addresses that answer something else stop the setup with `aws_setup_guided_address_mismatch` and are
listed with the status they gave; running the same command checks them again. Endpoints that only take a POST (`/token`, `/revoke`,
`/revoke/batch`, `/introspect`) are not part of the check. The tenant information in the console
lists only the endpoints the issuer host serves.

## External identity providers

A user can sign in with an external provider (Google, Microsoft, GitHub, Apple, Facebook, X,
LinkedIn or any OpenID Connect provider), get an account on the first sign-in, and link a provider to
an existing account. This needs an environment that writes users and has a relay for outbound
requests: the functions run in private subnets with no route to the internet, so every request to a
provider goes through the relay.

- **Redirect URI.** Register `<issuer origin>/auth/external/<slug>/callback` at the provider
  (`<provider id>` in place of `<slug>` for a provider without one). It is on the issuer host, also when the
  login UI has a host of its own. The browser then returns to the login UI's `/callback` page.
- **Where requests may go.** Only HTTPS, and only to the hosts of the provider in use: its issuer,
  the endpoints it is configured with, the ones its discovery document names, and the fixed ones of a
  built-in kind. Redirects are not followed.
- **The key that protects provider secrets and upstream tokens** is one of the tenant's sealed secrets.
  `tenant-bootstrap` creates it, and saving a provider in the console creates it where it is missing.
  Without it external sign-in answers 503 (`temporarily_unavailable`); other sign-in is not affected.
- **Without a relay** no provider is listed, saving one answers 503 (`service_unavailable`), and
  settings that turn a provider on are refused with `aws_external_providers_unsupported`.
- **Not served yet:** signing out here when the user signs out at the provider, Facebook's
  data-deletion and deauthorize callbacks, the refresh of upstream tokens, removing a link,
  the console's lookup of an issuer's discovery document, and sign-in started by the provider.

`tenant-bootstrap`, `tenant-enable` and `tenant-status` send nothing to a provider themselves. Setup
tells the maintenance job that the environment has a relay (`AUTHRIM_AWS_EGRESS_RELAY=enabled`). With
that and the Admin database profile they judge providers, Email OTP and registration as the serving
runtime does: the last two need an environment that creates users (`users` or `tenants`), a provider
needs the relay as well.

### The relay

Setup creates the relay in every new environment, in its `relay` stage, after the programs are
uploaded. The stage runs as the bootstrap administrator and creates one stack, `<name>-relay`
(`deploy/egress-relay.yaml`), with:

- **A small function outside the VPC**, `<name>-relay`. Outside the VPC a function can reach the internet
  and nothing private. Its role can write to its own log group and do nothing else: it has no access to a
  database, a secret, a key or a bucket, and it holds no secret of its own. Request bodies pass through
  it, including a provider's client secret when a code is exchanged; it neither stores nor logs them.
- **A private endpoint for the Lambda service** in the two private subnets, through which the serving
  function calls the relay. The endpoint's policy lets only the serving function's role call only this
  function, and its security group lets only the serving function connect.

What the relay can reach: HTTPS on port 443 of hosts whose addresses are all public. It looks the name up
itself, refuses the request when any address is private, local or reserved, and connects to an address it
has just checked. It sends a request once, returns a redirect without following it, and stops at the
time and size limits of the request (at most 25 seconds). Which provider hosts are allowed is decided
before that, in the serving function.

All calls of one browser request share one deadline, 27 seconds after API Gateway received it, so that
the serving function can still answer within the 30 seconds it and API Gateway allow. Each call also has
its own limit: 10 seconds for most, 5 for reading keys. Two seconds of it are kept for calling the relay,
so the provider has 8 or 3 seconds to answer, or less near the deadline. The relay stops first, then the
wait for it, then the sign-in, so no answer arrives after its reader has left. A relay that starts late
gets less time and, when too little is left for an answer, sends nothing. A call that no longer
has enough time is not sent, and the person sees the usual "please try again" sign-in error.

What is logged: one line per request in `/authrim/aws-egress-relay/<name>-relay`, kept for 14 days, with
the destination host, the status or error code, and the duration. Paths, queries, headers and bodies are
never logged. When the relay itself cannot be called, the serving function logs
`authrim.egress_relay_unavailable`.

Who can call it: only the serving function, `<name>-workload-serving`, with its own role. The role's
permissions boundary names that function, so another function given the same role is refused. An administrator of the AWS account
who may invoke any Lambda function can still invoke this one from outside the VPC.

Cost: the endpoint is billed per hour in each of its two Availability Zones, whether or not anyone signs
in with a provider. In Tokyo (`ap-northeast-1`) that is an estimated 0.014 USD an hour per zone, or about
0.67 USD a day, plus about 0.01 USD per GB. The endpoint exists only so that sign-in can reach external
providers; a NAT gateway for the same purpose would cost several times as much. The function is billed
per request, a negligible amount for sign-in. Check the current prices before relying on these figures.

Teardown: delete the stack `<name>-relay` after `<name>-workload` and before the foundation stack `<name>`.
Deleting it removes the function, its role, its log group, the endpoint (and its hourly cost) and the
endpoint's security group; nothing of it is retained. Deleted earlier, the endpoint's security group
cannot be removed, because the workload's rules still refer to it. The foundation's VPC cannot be
deleted while the endpoint is in it.

## Readiness codes

`tenant-bootstrap` and `tenant-enable` report the first failing code, and `tenant-status`
reports the current one. The checks run in this order. Results are kept for up to five seconds.

`tenant-bootstrap` only adds what is missing. It never changes a value that is already stored:
a setting an administrator saved, a login flow assignment someone changed or turned off, a login
client or approved origin row that exists, or a region shard document. It does not write feature
flags, login UI settings, event policies or webhooks at all. When the readiness check fails on
one of those, running the bootstrap again gives the same code. Fix the value where it is
managed first (the admin console, or the Admin API: tenant settings are
`PATCH /api/admin/tenants/default/settings/<category>`), then run the action again.

| Code                                                                                                                                                                                                                                                                                                                          | What to do                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aws_end_user_grants_invalid`, `aws_end_user_grants_pii_invalid`, `aws_end_user_grants_core_publication_invalid`, `aws_end_user_grants_lookup_publication_invalid`, `aws_end_user_grants_identity_mapping_reader_invalid`, `aws_end_user_grants_identity_mapping_review_writer_invalid`, `aws_settings_reader_grants_invalid` | A tenant runtime database role lacks a right it needs or holds one it must not. Run `tenant-bootstrap` again to re-apply them.                                                                                                                                                                                                                                                                                                                                                           |
| `aws_tenant_runtime_ports_unavailable`                                                                                                                                                                                                                                                                                        | The runtime was built without a store or port sign-in needs (authorization codes, token revocation, session clients, identity mappings, named profiles). The state backend must be PostgreSQL; redeploy the runtime from one release.                                                                                                                                                                                                                                                    |
| `aws_runtime_schema_legacy_function`                                                                                                                                                                                                                                                                                          | The state database was created by an older setup and still holds a database function this release no longer uses. It is not upgraded in place: create a new environment (see "Environments from an older setup").                                                                                                                                                                                                                                                                        |
| `aws_runtime_schema_incomplete`                                                                                                                                                                                                                                                                                               | The state database schema is incomplete. Finish the database setup step, then retry.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `oidc_protocol_surface_invalid`                                                                                                                                                                                                                                                                                               | The deployed protocol surface does not match this build. Redeploy the runtime from one release.                                                                                                                                                                                                                                                                                                                                                                                          |
| `token_family_id_invalid`                                                                                                                                                                                                                                                                                                     | The token family id is missing or malformed. Correct the deployment configuration.                                                                                                                                                                                                                                                                                                                                                                                                       |
| `aws_tenant_deployment_mismatch`                                                                                                                                                                                                                                                                                              | The runtime is deployed with an issuer origin, login UI origin or token family id other than the ones recorded at the first bootstrap, or nothing is recorded yet. If nothing is recorded, run `tenant-bootstrap`. Otherwise deploy the runtime with the recorded values; the recorded ones cannot be changed (see "The choice is permanent").                                                                                                                                           |
| `tenant_phase_unavailable`                                                                                                                                                                                                                                                                                                    | The phase record cannot be read or is malformed. Check that the Admin database is reachable and run `tenant-bootstrap` again to re-apply the read rights. If the record itself is malformed, the bootstrap refuses with `aws_tenant_bootstrap_state_invalid` and does not rewrite it; investigate the Admin database before going on.                                                                                                                                                    |
| `aws_login_ui_single_tenant_required`                                                                                                                                                                                                                                                                                         | A multi-tenant base domain is configured. A new environment serves one tenant; remove it.                                                                                                                                                                                                                                                                                                                                                                                                |
| `aws_tenant_sign_in_secret_unavailable`                                                                                                                                                                                                                                                                                       | A sign-in secret of the tenant (consent, identifier and mapping salts, subject references) is missing from its key state or cannot be opened. Run `tenant-bootstrap` again: it creates the missing ones.                                                                                                                                                                                                                                                                                 |
| `signing_keys_unavailable`                                                                                                                                                                                                                                                                                                    | See the next section.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `aws_region_shard_unavailable`                                                                                                                                                                                                                                                                                                | The region shard document is missing or invalid. If none is stored, run `tenant-bootstrap` (it writes the default, or the document you pass). A stored document is never replaced by the bootstrap: correct it with the region shard settings of the Admin API (`/api/admin/settings/region-shards`), then retry. The same code is reported when the document cannot be read at all; if the stored document is correct, check the runtime's access to the configuration store and retry. |
| `aws_tenant_settings_unavailable`                                                                                                                                                                                                                                                                                             | Settings could not be read. Retry; if it persists check database connectivity.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `aws_passkey_settings_missing`, `aws_passkey_settings_invalid`, `aws_passkey_method_disabled`, `aws_login_methods_unsupported`, `aws_human_verification_unsupported`                                                                                                                                                          | The sign-in settings are not passkey only (Email OTP is accepted where the environment creates users). A setting that is not stored is added by `tenant-bootstrap`; one that is stored with another value is kept. Set passkey sign-in and re-authentication on and every other method, external provider and human verification off in the tenant's `authentication-methods` settings, then retry.                                                                                      |
| `aws_external_providers_unsupported`                                                                                                                                                                                                                                                                                          | An external provider is turned on in the tenant's `authentication-methods` settings and this environment has no relay for outbound requests, or accounts are not created here. Turn the provider off. An environment without a relay cannot be given one; create a new environment (see "External identity providers").                                                                                                                                                                  |
| `aws_login_flow_feature_disabled`                                                                                                                                                                                                                                                                                             | A login flow feature flag is turned off in the tenant's `feature-flags` settings. The bootstrap does not write feature flags: turn the login flow flags back on there, then retry.                                                                                                                                                                                                                                                                                                       |
| `aws_login_ui_lite_mode_unsupported`                                                                                                                                                                                                                                                                                          | Login UI lite mode is on. Set `login-ui.lite_mode` to `off` in the tenant's `login-ui` settings; this environment does not support it yet.                                                                                                                                                                                                                                                                                                                                               |
| `aws_registration_unsupported`                                                                                                                                                                                                                                                                                                | Account creation at sign-in is on, in an environment that does not create users. Turn `oauth.prompt_create_enabled` off in the tenant's `oauth` settings.                                                                                                                                                                                                                                                                                                                                |
| `aws_par_required_policy_unsupported`                                                                                                                                                                                                                                                                                         | A FAPI or required pushed-authorization policy is on. Turn `security.fapi_enabled` and `security.par_required` off in the tenant's `security` settings.                                                                                                                                                                                                                                                                                                                                  |
| `aws_login_ui_profile_unsupported`                                                                                                                                                                                                                                                                                            | The login UI settings (`tenant.ui_*`, for the tenant or the platform) do not point at the login UI origin with the `/login` and `/reauth` paths. The bootstrap does not write them: remove or correct those values, then retry.                                                                                                                                                                                                                                                          |
| `aws_login_flow_profile_unsupported`, `aws_login_flow_assignment_missing`, `aws_login_flow_version_missing`                                                                                                                                                                                                                   | The tenant login flow is not the published passkey-only flow. The bootstrap assigns it only while the original flow is still assigned, enabled and at its first version; it never changes an assignment someone changed or turned off. Assign the published passkey-only flow to the tenant (or turn its assignment back on) in the console's flow settings or with `/api/admin/flow-assignments`, then retry.                                                                           |
| `aws_login_client_unavailable`, `aws_login_client_channel_unavailable`, `aws_login_client_channels_invalid`, `aws_login_origin_unavailable`                                                                                                                                                                                   | The login client (`login-ui`) or its approved origin is missing or changed. A missing one is created by `tenant-bootstrap`; an existing one is never changed. Restore the client (enabled, channels `direct` and `browser`) and its approved origin (the login UI origin, active, handoff allowed) in the console's application settings, then retry.                                                                                                                                    |
| `aws_event_webhooks_unsupported`, `aws_event_internal_handlers_unsupported`                                                                                                                                                                                                                                                   | An event policy this environment cannot deliver is configured. Remove webhooks (`/api/admin/webhooks`) or internal handlers.                                                                                                                                                                                                                                                                                                                                                             |
| `aws_event_policy_unavailable`                                                                                                                                                                                                                                                                                                | The event policy could not be read: the query for the tenant's webhooks failed (connectivity, permissions or SQL). Nothing needs removing. Check that the Core database is reachable and that the runtime's Core end-user role may read `webhook_configs` (`tenant-bootstrap` re-applies the read-only roles' rights) and that the table exists, then retry.                                                                                                                             |
| `aws_tenant_identity_mapping_dependency_unavailable`                                                                                                                                                                                                                                                                          | An identity mapping that the tenant's sign-in or one of its apps selects cannot be resolved: its mapping set or version, its OIDC destination profile, or an imported identifier salt it names is missing. Correct the mapping or the app's selection in the console, or import the salt, then retry.                                                                                                                                                                                    |
| `aws_tenant_readiness_failed`                                                                                                                                                                                                                                                                                                 | An unexpected failure. Check the maintenance job log.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `tenant_bootstrap_incomplete`                                                                                                                                                                                                                                                                                                 | The serving runtime's answer while the phase is not `enabled`. Run `tenant-bootstrap`, then `tenant-enable`.                                                                                                                                                                                                                                                                                                                                                                             |

Other codes you may see from the actions themselves:

| Code                                                                                                          | Meaning                                                                               |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `aws_tenant_layout_immutable`                                                                                 | The origins or token family id differ from what was first recorded.                   |
| `aws_tenant_bootstrap_incomplete`                                                                             | `tenant-enable` ran before `tenant-bootstrap` finished.                               |
| `aws_tenant_bootstrap_conflict`                                                                               | Another run changed the same record; run the action again.                            |
| `aws_tenant_bootstrap_state_invalid`                                                                          | The phase record is malformed or was not written by this job.                         |
| `aws_tenant_bootstrap_settings_refused`, `aws_tenant_login_flow_invalid`, `aws_tenant_region_shard_immutable` | A stored value conflicts with what bootstrap writes. Inspect it with `tenant-status`. |
| `aws_maintenance_configuration_invalid`                                                                       | The action input is malformed (unknown keys, non-HTTPS origin and so on).             |

## Expired sign-in state

The console's background task (on an environment whose Admin API writes users) also removes the
sign-in state that has expired from the state database, in small pages and only in the time the
tick has left after its other work: authorization codes (the revocations a replayed code still
owes are settled first, and a code is removed only once it owes nothing), revocation records
whose tokens have expired, and the session records of ended sessions. Every removal checks the
expiry again, so it is safe while requests run. The tick's summary reports it as `state-sweep`.
The state of external sign-ins is removed from the Core database by the task's platform maintenance.

## The key-management readiness probe

The signing keys are sealed with a data key held in the cloud key service. A running runtime
keeps the opened keys in memory, so it would not notice if the key service became unreachable.
The readiness check therefore runs a probe on every uncached check: it reads the tenant's stored
key state and asks the key service to unwrap the data key, within a two second limit, and wipes
the result at once. Any failure, including an empty published key set, is reported as
`signing_keys_unavailable`.

The result is remembered for 30 seconds on success and five seconds on failure, so a broken
dependency is retried soon without a probe per request. For an operator,
`signing_keys_unavailable` means: check that the runtime role may use the key, that the key is
enabled and in the expected Region, and that the network path to the key service is open.

## The discovery document grows with releases

The discovery document lists only what the deployment serves. This release publishes the
metadata, key and WebFinger routes; it lists no authorization, token or logout endpoint, no
grant types and no optional features. As later releases add endpoints they appear in the
document without a change of host. Do not hard-code endpoint locations; read them from the
document. The key set carries signing keys only (no `use: enc` keys).

## Environments from an older setup

An environment created by an older setup is not upgraded in place. It has no tenant phase
record and a different host arrangement. Create a new environment with the current setup and
move over; do not run the bootstrap actions against the old one.

An environment whose setup had no `templates` stage cannot be resumed or updated either: setup
refuses it with `aws_setup_environment_predates_template_store`. The same holds for one whose setup had
no `relay` stage, which is refused with `aws_setup_environment_predates_egress_relay`. One that had
already finished is still reported as finished by `status`; it keeps running, without external identity
providers.
