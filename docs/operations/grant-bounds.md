# Grant bounds and own-token markers

Grant bounds let a revoking account transition (suspension, lock, deletion, revoke-all) stop
every grant handed out before it: authorization codes, refresh token families, sessions and the
access tokens derived from them. This page describes what operators and integrators see.

## Claim and headers

- Access tokens issued for an account carry the claim `authrim_grant_bound_ms` (milliseconds)
  and the protected header parameter `authrim_gb: 1`. Only the header marks a token as bounded.
- Every token-shaped JWS this deployment signs carries the protected header parameter
  `authrim_own` with the deployment's token family id.
- Neither parameter is listed in `crit`, so verifiers that do not know them ignore them, and
  tokens stay valid for older consumers (a rollback keeps working).

## Enforcement applies to marked tokens only

- `/userinfo`, `introspectTokenFromContext` (protected resources, VC attribute verification,
  policy checks) and `/introspect` admit a marked token against the account's revocation epoch:
  a token whose bound is not after the epoch, or whose bound is malformed, is refused
  (`/userinfo`: 401 `invalid_token`; `/introspect`: `{"active": false}`). When the account or
  authentication state cannot be read the consumer fails closed (`/userinfo`: 503
  `temporarily_unavailable`; `/introspect`: 503).
- An unmarked token (issued before grant bounds, or by an older Worker) keeps exactly the
  earlier checks: signature, expiry, JTI revocation, client enabled, account route, lifecycle and
  consent withdrawal. Its `authrim_grant_bound_ms` claim, if any, is ignored.
- Client, machine and non-user subjects are never compared with an account epoch. An externally
  asserted subject is compared only when it has an account route in the tenant; without one,
  nothing is read and the consumer's earlier result stands.
- The customer-profile resource admits marked account tokens as well, also for masked and
  summary grants that may otherwise be verified offline.
- A consumer Worker needs the `SESSION_REVOCATION_STORE` binding (the ar-lib-core Durable
  Object) for this; without it a marked account token is refused as unavailable and the Worker
  logs `grant_admission_binding_missing` at error level. Setup gives it to every Worker that
  admits grants.

## Where bounds come from

- **Fresh-proof rule.** A bound moves forward only on a fresh proof of the user (a sign-in). A
  redemption or session derivation (Flow, Direct Auth, child session, rebind) carries its source
  bound exactly; the session store never raises it.
- **Unmarked sources.** A token derived from an unmarked source (for example a token exchange
  of a pre-A0 token) is bound to the epoch when it was admitted plus one, so the next revoking
  transition stops it.
- **Revoking-epoch rule.** Every revoking transition moves the account's epoch past every bound
  handed out before it, without trusting the wall clock; a retry of the same transition leaves
  the epoch unchanged.
- **Tier 2 (D15).** Native SSO, device code, CIBA, external JWT bearer and external ID-JAG keep
  their earlier provenance: their tokens are bound to the account's epoch plus one (1 when there
  is no epoch) and gain no new refusal at issuance. When the authentication state cannot be
  read they are issued unmarked rather than refused, so they never answer 503 for that read.

## Own tokens are not assertions (D16, D17)

- The JWT bearer grant and the ID-JAG subject of a token exchange refuse a token this deployment
  issued (`invalid_grant`), recognised by its `authrim_own` header or by an `iss` that exactly
  equals one of this deployment's issuers. Use token exchange instead.
- `tokens.id_jag_allowed_issuers` may not list a known own issuer: the settings PATCH answers 400
  `own_issuer_not_allowed` (`{error, message, issuer}`), or 503 `own_issuer_check_unavailable`
  when the known issuers cannot be read. The check is best effort; such tokens are still refused
  at the token endpoint.

## Token family id

- `AUTHRIM_TOKEN_FAMILY_ID` is a comma-separated list of 22-character base64url ids. Setup
  generates the first entry once, keeps it in the environment lock, refuses a mismatch on
  re-deploy, and writes it into the `vars` of every Worker. The list is only appended to, so
  earlier tokens stay recognised; new tokens are signed with the first entry.
- It is public, not a secret: it appears in the header of every own token.
- If it is unset (or invalid), every Authrim-marked assertion is refused, including one from
  another deployment, and the token endpoint logs `token_family_id_unset` (or
  `token_family_id_invalid`).

## Deployment precondition

The `ar-lib-core` Worker, which hosts the authorization code and token revocation Durable
Objects, must deploy with the immediate Durable Object code update strategy; every other Worker
keeps the deferred strategy. Setup and `rollback-all.sh` set this. A hand-run `wrangler deploy`
outside Setup is not guarded and can leave old and new Durable Object code serving together.

## Accepted limits

1. During the roll-out, an old (pre-A0) refresh token rotator cannot persist the legacy clamp of
   a family; the clamp applies once the new rotator serves the family.
2. If a token exchange's post-signing recheck fails and the revocation write of the minted token
   also fails, the minted token is not cleaned up; it is refused by consumers once the epoch has
   moved past its bound.
3. A refresh token family whose registration never reaches the authorization code store is not
   revoked by a replay of its code.
4. Tests that need the workerd runtime (native Durable Object transactions and alarms) are
   skipped in the `ar-lib-core` unit suite.

## Protocol surface (other runtimes)

`Env.OIDC_PROTOCOL_SURFACE` is absent on Cloudflare: everything is mounted, and its early-check
hooks do nothing. A runtime that mounts less sets it; `/authorize` then refuses a signed request
object whose client registers a `jwks_uri` with `invalid_request_object`
(`client_jwks_uri_unavailable`) before any fetch, and the discovery cache is keyed by the surface
(the metadata itself does not change).
