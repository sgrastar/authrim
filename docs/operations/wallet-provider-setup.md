# Wallet Provider Setup & Hardware Root CA Runbook

This runbook describes how to deploy and operate your own OpenID4VC HAIP 1.0 Wallet Provider (`@authrim/ar-wallet-provider`) with a **hardware-backed P-384 Root CA** (SmartCard-HSM, Nitrokey HSM, or YubiKey PIV).

Organizations (companies, universities, or self-hosters) deploying their own build of [Authrim Keyring](https://github.com/authrim/authrim-keyring) can follow this guide verbatim to run an independent Wallet Provider with zero source-code changes.

---

## 1. PKI Architecture

| Tier | Curve / Signature | Lifetime | Where the Private Key Lives | Purpose |
|---|---|---|---|---|
| **Root CA** | **ECDSA P-384** (`secp384r1` / SHA-384) | 10 years | Hardware HSM (offline, non-exportable) | Pinned in the iOS app (`WALLET_PROVIDER_ROOT_1`). Only used to sign Intermediate CAs. |
| **Intermediate CAs** (`wallet`, `key`) | **ECDSA P-384** (`secp384r1` / SHA-384) | 5 years | Encrypted offline directory (`chmod 0700`, outside git) or secondary HSM | Signs short-lived leaf certificates. SHA-256 fingerprints are pinned in `wrangler.toml`, and each intermediate is registered in the OP allowlist for its own purpose. |
| **Leaf Signers** (`wallet`, `key`) | **ECDSA P-256** (`prime256v1`, signed by P-384 Intermediate) | up to **30 days** (the CLI refuses longer; a short life bounds what a leaked leaf key can forge) | Cloudflare Worker Secrets (`WALLET_ATTESTATION_SIGNER`, `KEY_ATTESTATION_SIGNER`) | Signs `oauth-client-attestation+jwt` and `key-attestation+jwt` with `ES256` (HAIP 1.0 MTI). |

### Why P-384 CAs + Short-Lived P-256 Leaves?
- **Long-lived CAs avoid P-256**: Major browser/PKI policies (including the March 2027 WebPKI P-256 CA cutoff) and NIST IR 8547 strongly discourage P-256 for long-lived CA keys. Using `P-384` for Root and Intermediate CAs aligns with Apple's own App Attestation Root CA (`P-384`) and works across SmartCard-HSM, Nitrokey HSM, and YubiKey 5 PIV.
- **Short-lived leaves use ES256 (P-256)**: HAIP 1.0 requires `ES256` as the mandatory-to-implement algorithm across Issuers and Wallets, and iOS Secure Enclave holder keys are P-256. Because leaves do not use CRL/OCSP, keeping them short-lived bounds the blast radius of a leaked Worker secret.
- **Future PQC / Root Rotation**: Keyring supports two pinned roots simultaneously (`WALLET_PROVIDER_ROOT_1` and `WALLET_PROVIDER_ROOT_2`), allowing zero-downtime migration to a new Root CA (including future post-quantum roots such as ML-DSA) without breaking existing users.

---

## 2. Prerequisites

- **Hardware HSM** (one of):
  - **SmartCard-HSM** (CardContact) or **Nitrokey HSM** + USB CCID card reader (supports `P-384` and optional DKEK encrypted key backup)
  - **YubiKey 5** with PIV enabled (supports `P-384`)
- **Local tools**:
  - Node.js `>= 22`, `pnpm@9`, `openssl`
  - **OpenSC** (`sc-hsm-tool`, `pkcs11-tool`, `opensc-pkcs11.so`):
    - macOS: `brew install opensc`
    - Debian/Ubuntu: `sudo apt-get install opensc`
- **Cloudflare account** with Workers + D1 + custom domain zone access, authenticated via `wrangler login` or `CLOUDFLARE_API_TOKEN`.
- **Apple Developer account** with your Team ID and App Bundle ID (App Attest capability enabled).

---

## 3. Initialize the Hardware Root CA (SmartCard-HSM)

> **Important:** Choose a CA working directory **outside** any git repository (for example, `$HOME/.authrim-keyring-ca/production`). Never commit private keys or intermediate keys.

### 3.1. Initialize the SmartCard-HSM (first time only)

Insert your SmartCard-HSM into the CCID reader and verify it is detected:

```sh
sc-hsm-tool
```

Initialize the card with a 16-hex-digit SO-PIN (Security Officer PIN) and a 6–16 digit User PIN. Store both PINs safely offline (e.g. a password manager or sealed envelope):

```sh
# The PINs are read from the environment, so they never appear on a command line
# (where other processes and the shell history could see them).
printf "HSM SO-PIN (16 hex digits): " && read -r -s HSM_SO_PIN && echo
printf "HSM User PIN: " && read -r -s HSM_PIN && echo
export HSM_SO_PIN HSM_PIN

# Standard initialization (single card):
sc-hsm-tool --initialize \
  --so-pin env:HSM_SO_PIN \
  --pin env:HSM_PIN \
  --label "Authrim-WP-Root"

unset HSM_SO_PIN HSM_PIN
```

*(Optional — for multi-card disaster recovery, add `--dkek-shares 1` and follow CardContact's DKEK share procedure before generating keys.)*

### 3.2. Generate a Non-Exportable P-384 Root Key On-Card

```sh
pkcs11-tool --module /opt/homebrew/lib/opensc-pkcs11.so \
  --login \
  --keypairgen \
  --key-type EC:secp384r1 \
  --id 01 \
  --label "wallet-provider-root-p384"
```

Verify the public key is present on the card:

```sh
pkcs11-tool --module /opt/homebrew/lib/opensc-pkcs11.so --list-objects --type pubkey
```

### 3.3. Issue the Self-Signed Root CA Certificate (10 years)

Run from `packages/ar-wallet-provider/`:

```sh
cd packages/ar-wallet-provider
mkdir -p "$HOME/.authrim-keyring-ca/production"
chmod 0700 "$HOME/.authrim-keyring-ca/production"

# Read the User PIN without echo so it never enters shell history (works in bash and zsh):
printf "HSM User PIN: " && read -r -s HSM_PIN && echo
export HSM_PIN

pnpm exec tsx scripts/provider-ca-pkcs11.ts init-root-hsm \
  --dir "$HOME/.authrim-keyring-ca/production" \
  --key-id 01 \
  --label production \
  --org "Authrim" \
  --days 3650
```

Record the printed `ROOT_SHA256` and `WALLET_PROVIDER_ROOT_1` (base64 DER).

### 3.4. Issue the Two P-384 Intermediate CAs (5 years)

Still with the SmartCard-HSM inserted:

```sh
pnpm exec tsx scripts/provider-ca-pkcs11.ts issue-intermediates-hsm \
  --dir "$HOME/.authrim-keyring-ca/production" \
  --key-id 01 \
  --label production \
  --org "Authrim" \
  --days 1825

unset HSM_PIN
```

**You can now remove the SmartCard-HSM and store it safely offline.** You will not need the Root CA card again until you renew the Intermediate CAs (up to 5 years later).

Record the printed `WALLET_INTERMEDIATE_SHA256` / `KEY_INTERMEDIATE_SHA256` and `WALLET_INTERMEDIATE_CERT` / `KEY_INTERMEDIATE_CERT` (the `pins` command prints them again).

*(For non-production / staging evaluation without hardware, you can instead use `scripts/provider-ca.ts init --dir <dir> --label staging`. That CA is P-256 throughout: keep using `scripts/provider-ca.ts` for its later steps too, including the upload of the signing secrets.)*

---

## 4. Provision Cloudflare D1 & Configure `wrangler.toml`

1. Create the production D1 database:

   ```sh
   cd packages/ar-wallet-provider
   pnpm exec wrangler d1 create wallet-provider
   ```

2. Edit `packages/ar-wallet-provider/wrangler.toml` under `[env.production]`:
   - `routes`: your custom domain (e.g. `wallet-provider.example.com`)
   - `PROVIDER_ISSUER`: `https://wallet-provider.example.com`
   - `WALLET_CLIENT_ID`: your wallet client ID (e.g. `keyring-ios` or `acme-wallet-ios`)
   - `APP_IDS`: `<APPLE_TEAM_ID>.<BUNDLE_ID>` (comma-separated if multiple)
   - `WALLET_INTERMEDIATE_SHA256` and `KEY_INTERMEDIATE_SHA256`: the two SHA-256 hex pins from Step 3.4
   - `database_id`: the D1 database ID returned by `wrangler d1 create`

3. Apply D1 migrations:

   ```sh
   pnpm exec wrangler d1 migrations apply wallet-provider --env production --remote
   ```

---

## 5. Upload Secrets & Deploy the Worker

Upload the HMAC challenge key and the two short-lived `P-256` leaf signers (signed by your `P-384` Intermediates with ECDSA-SHA384). Leaves live at most 30 days (`--days 30`, the default and the limit), so plan a monthly rotation:

```sh
cd packages/ar-wallet-provider

pnpm exec tsx scripts/provider-ca-pkcs11.ts put-challenge-key --env production

pnpm exec tsx scripts/provider-ca-pkcs11.ts put-secret \
  --dir "$HOME/.authrim-keyring-ca/production" \
  --purpose wallet \
  --env production \
  --days 30

pnpm exec tsx scripts/provider-ca-pkcs11.ts put-secret \
  --dir "$HOME/.authrim-keyring-ca/production" \
  --purpose key \
  --env production \
  --days 30
```

Deploy the Worker and verify `/healthz`:

```sh
pnpm exec wrangler deploy --env production
curl -fsS https://wallet-provider.example.com/healthz
```

Expected output:

```json
{"status":"ok","environment":"production","leafDaysRemaining":{"wallet":29,"key":29}}
```

(`leafDaysRemaining` starts at 29–30 for a 30-day leaf and counts down.)

---

## 6. Host the App Link (AASA) & Register in Your Authrim OP

1. **Apple App Site Association (AASA)**: Host `https://<your-callback-host>/.well-known/apple-app-site-association` (for example `https://keyring.example.com/.well-known/apple-app-site-association`) with `Content-Type: application/json`:

   ```json
   {
     "applinks": {
       "details": [
         {
           "appIDs": ["<APPLE_TEAM_ID>.<BUNDLE_ID>"],
           "components": [{ "/": "/oauth/callback" }]
         }
       ]
     }
   }
   ```

2. **Authrim OP Wallet Allowlist**: Register your wallet in your Authrim tenant's `wallet-attestation-allowlist` (Admin API or KV `settings:tenant:<tenantId>:wallet-attestation-allowlist`) with:
   - `clientId`: same as `WALLET_CLIENT_ID`
   - `redirectUris`: `["https://<your-callback-host>/oauth/callback"]`
   - `attestationRoots`: `[{ "certificate": "<WALLET_INTERMEDIATE_CERT>", "sha256": "<WALLET_INTERMEDIATE_SHA256>" }]`
   - `keyAttestationRoots`: `[{ "certificate": "<KEY_INTERMEDIATE_CERT>", "sha256": "<KEY_INTERMEDIATE_SHA256>" }]`

   Register the intermediate of each purpose, not the shared Root CA: nothing in the certificates tells a wallet chain from a key chain, so under a shared root a wallet leaf would also be trusted for key attestations. When you renew the intermediates, add the new ones here before switching the provider to them.

3. **iOS App Build Settings**: Follow [authrim-keyring `docs/self-hosting-haip.md`](https://github.com/authrim/authrim-keyring/blob/main/docs/self-hosting-haip.md) to set `WALLET_PROVIDER_*` and `AUTHRIM_ROOT_*` in your Xcode Release configuration.

---

## 7. Ongoing Operations: Leaf Rotation & Monitoring

- **Monitor `/healthz`**: Alert when `leafDaysRemaining.wallet < 14` or `leafDaysRemaining.key < 14` (or when HTTP status is `503`).
- **Rotate Leaf Signers (no HSM needed, no app rebuild needed)**:

  ```sh
  cd packages/ar-wallet-provider
  pnpm exec tsx scripts/provider-ca-pkcs11.ts put-secret --dir "$HOME/.authrim-keyring-ca/production" --purpose wallet --env production --days 30
  pnpm exec tsx scripts/provider-ca-pkcs11.ts put-secret --dir "$HOME/.authrim-keyring-ca/production" --purpose key    --env production --days 30
  curl -fsS https://wallet-provider.example.com/healthz
  ```

- **Zero-Downtime Root CA Rotation (future P-384 renewal or PQC migration)**:
  1. Ship an app update pinning the new Root CA in `WALLET_PROVIDER_ROOT_2` alongside `WALLET_PROVIDER_ROOT_1`.
  2. Issue intermediates under the new Root CA and add each to your OP's `attestationRoots` / `keyAttestationRoots` (wallet intermediate to the first, key intermediate to the second) alongside the old ones.
  3. Switch `ar-wallet-provider` to the new intermediates.
  4. Once old app versions have phased out, retire the old root.
