---
project: Authrim
lang: en
date: 2026-11-17
description: 'OpenID4VCI Final + HAIP issuer-initiated SD-JWT VC issuer verification.'
type: runbook
tags: [oid4vci, haip, conformance]
---

# OID4VCI Final + HAIP: issuer-initiated SD-JWT VC issuer

> **Not available in phase 1A.** `AuthrimIdentityCredential` is not advertised or issued over HAIP
> until end-user HAIP issuance ships (phase 1A PR A5). Until then this profile cannot run; check the
> metadata with `OIDF_OPENID4VC_CREDENTIAL_CONFIGURATION_ID=AuthrimAdminCredential`
> (the default of `pnpm conformance:openid4vc:metadata`).

This profile uses an issuer-initiated, by-value Credential Offer for
`AuthrimIdentityCredential` and the authorization-code grant. The Offer selects the canonical
tenant issuer as its authorization server and does not contain a pre-authorized code or user data.
The Wallet authenticates the End-User and requests `authrim_identity_credential` scope. A test
account must have an active canonical identity.

## Prepare the issuer

Use the isolated tenant, VC signing certificate chain, Status List trust anchor, wallet client
attestation trust anchor, registered suite clients, and DPoP binding described in
[the wallet-initiated runbook](./oidf-oid4vci-haip-wallet-initiated.md). These prerequisites are
shared by the issuer-initiated authorization-code flow. The `conformance` environment is managed
by the repository owner; this runbook does not deploy it.

## Create and deliver the Offer

1. In Admin UI, select the conformance tenant and open **Clients → Credential Offer** at
   `/admin/credential-issuance/offers`. Select **Create Offer**. This calls
   `POST /api/admin/credential-issuance/authorization-code-offers`, which requires
   `admin:vc:credential_offers:create`. The response is not cached and the creation is audited.
2. For a Wallet, open the standard `openid-credential-offer://` link or scan its QR code. A
   Wallet that recognizes the HAIP scheme may use the `haip-vci://` URI. The Offer JSON is also
   available for direct delivery.
3. For the OIDF issuer test, start the **OpenID for Verifiable Credential Issuance 1.0 Final/HAIP:
   Test an Issuer** plan with `sd_jwt_vc` and `issuer_initiated`. Select
   `AuthrimIdentityCredential`, supply the trust anchors and wallet client settings from the
   shared runbook, and start the test. Copy the Suite's **Credential Offer Endpoint URL** into
   the Admin UI field. Open **Send Offer** to deliver the JSON as the `credential_offer` query
   parameter. If an Authorization Server URL Override is configured, set it to the tenant's
   canonical issuer URL, matching `grants.authorization_code.authorization_server` in the Offer.
4. Complete End-User sign-in and consent in the test Wallet. Save the Suite results and logs.

The implementation and local tests are not certification evidence. The official issuer suite
must pass in the deployed environment before claiming this profile.

Sources: [OID4VCI 1.0 Final](https://openid.net/specs/openid-4-verifiable-credential-issuance-1_0.html),
[HAIP 1.0 Final](https://openid.net/specs/openid4vc-high-assurance-interoperability-profile-1_0-final.html),
[OIDF conformance instructions](https://openid.net/certification/conformance-testing-for-openid-for-verifiable-credential-issuance/).
