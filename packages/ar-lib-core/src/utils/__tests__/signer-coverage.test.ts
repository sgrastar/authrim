import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every signing site in the shipped sources is classified, so a new one fails here until it is.
 *
 * T        token-shaped own JWS: the primitive writes `authrim_own` (ownProtectedHeader).
 * T-pending token-shaped own JWS outside the shared primitives, not yet wired (later steps).
 * S        internal signed state: markerless, and refuses a top-level `sub` at the byte boundary.
 * S-pending internal signed state outside ar-lib-core, guard not yet added (later steps).
 * HMAC-own  own JWS under a deployment-held symmetric key: neither assertion entry verifies an HMAC
 *          algorithm (JWT bearer: ALLOWED_ASYMMETRIC_ALGS; ID-JAG: its asymmetric allowlist), so
 *          it can never be presented as an assertion whatever its claims; markerless, unchanged.
 * not-own  signed with a key that is not an Authrim issuer key (client/RP/holder credentials).
 * not-JWS  MACs and signatures that are not JWS (HMAC digests, X.509, XML, WebAuthn, probes).
 * JWE-only encryption only.
 */
type SignerClass =
  | 'T'
  | 'T-pending'
  | 'S'
  | 'S-pending'
  | 'HMAC-own'
  | 'not-own'
  | 'not-JWS'
  | 'JWE-only';
interface SiteCounts {
  /** `new SignJWT | CompactSign | FlattenedSign | GeneralSign` */
  jose?: number;
  /** `subtle.sign(` */
  subtle?: number;
}
interface Entry extends SiteCounts {
  classes: SignerClass[];
  note?: string;
}

const CLASSIFICATION: Record<string, Entry> = {
  // ar-lib-core class-T primitives.
  'ar-lib-core/src/utils/jwt.ts': { jose: 3, classes: ['T'], note: 'ID, access, refresh' },
  'ar-lib-core/src/utils/sd-jwt.ts': { jose: 2, classes: ['T'], note: 'SD-JWT, advanced SD-JWT' },
  'ar-lib-core/src/vc/sd-jwt-vc.ts': {
    jose: 2,
    classes: ['T', 'not-own'],
    note: 'issuer JWT (T); key-binding JWT is signed by the holder key',
  },
  'ar-lib-core/src/services/backchannel-logout-sender.ts': { jose: 1, classes: ['T'] },
  'ar-lib-core/src/durable-objects/KeyManager.ts': {
    jose: 5,
    subtle: 6,
    classes: ['T', 'not-JWS'],
    note: 'five JWS signing RPCs (T); two COSE/CBOR mdoc/status-list signing RPCs; HMAC derivation, key-check probe, identifier HMACs',
  },
  // ar-lib-core class S.
  'ar-lib-core/src/services/tenant-runtime-registry-snapshot.ts': {
    jose: 1,
    classes: ['S'],
    note: 'byte boundary; the non-JSON key probe stays allowed',
  },
  'ar-lib-core/src/services/lookup-directory/shard-registry.ts': { jose: 1, classes: ['S'] },
  'ar-lib-core/src/services/lookup-directory/hmac-key-state.ts': { jose: 1, classes: ['S'] },
  'ar-lib-core/src/services/control-plane/plugin-runner-registry.ts': { jose: 1, classes: ['S'] },
  'ar-lib-core/src/services/control-plane/runtime-smoke-rpc.ts': { jose: 1, classes: ['S'] },
  'ar-lib-core/src/services/control-plane/bootstrap-accelerator-proof.ts': {
    jose: 1,
    classes: ['S'],
  },
  'ar-lib-core/src/services/tenant-portability/key-manager-portability.ts': {
    jose: 1,
    classes: ['not-JWS', 'JWE-only'],
    note: 'key-check CompactSign over fixed non-JWT bytes; the backup envelope is JWE',
  },
  // ar-lib-core not-JWS.
  'ar-lib-core/src/services/deployment-replication/transport.ts': {
    subtle: 1,
    classes: ['not-JWS'],
  },
  'ar-lib-core/src/services/human-verification-pow.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-lib-core/src/services/identifier-algorithms.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-lib-core/src/services/log-iceberg-file-summaries.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-lib-core/src/services/log-iceberg-record.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-lib-core/src/services/lookup-directory/blind-index.ts': { subtle: 2, classes: ['not-JWS'] },
  'ar-lib-core/src/services/mapping-hash.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-lib-core/src/services/notification-delivery-intent.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-lib-core/src/services/sign-in-attempts.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-lib-core/src/services/tenant-database-registry-signature.ts': {
    subtle: 1,
    classes: ['not-JWS'],
  },
  'ar-lib-core/src/services/tenant-portability/portable-pii-log-values.ts': {
    subtle: 1,
    classes: ['not-JWS'],
  },
  'ar-lib-core/src/services/webhook-sender.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-lib-core/src/utils/diagnostic-security.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-lib-core/src/utils/email-domain-hash.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-lib-core/src/utils/login-ui-assertion.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-lib-core/src/utils/totp-backup-codes.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-lib-core/src/utils/totp.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-lib-core/src/vc/claims-digest.ts': { subtle: 1, classes: ['not-JWS'] },
  // Token-shaped own JWS outside the shared primitives (wired in later steps).
  'ar-auth/src/authorize.ts': { jose: 1, classes: ['T-pending'], note: 'JARM response' },
  'ar-userinfo/src/userinfo.ts': { jose: 2, classes: ['T-pending'], note: 'signed UserInfo' },
  'ar-token/src/admin-agent-token.ts': {
    jose: 1,
    classes: ['T'],
    note: 'agent delegation token, through ownProtectedHeader',
  },
  'ar-vc/src/verifier/haip-login/haip-login-protocol.ts': {
    jose: 1,
    classes: ['T-pending'],
    note: 'local signer path; production signs through KeyManager',
  },
  'ar-management/src/discovery.ts': {
    jose: 1,
    classes: ['HMAC-own'],
    note: 'HS256 discovery grant: carries sub, but no assertion entry verifies HMAC',
  },
  // Internal signed state outside ar-lib-core (guard added later).
  'ar-management/src/cross-shard-account-list.ts': {
    jose: 1,
    classes: ['S-pending'],
    note: 'HS256 list cursor',
  },
  'ar-management/src/runtime-account-directory-list.ts': {
    jose: 1,
    classes: ['S-pending'],
    note: 'HS256 list cursor',
  },
  // Signed with credentials that are not Authrim issuer keys.
  'ar-bridge/src/clients/fapi2-client.ts': {
    jose: 3,
    classes: ['not-own'],
    note: 'RP request objects, client assertions and DPoP towards upstream IdPs',
  },
  'ar-bridge/src/clients/oidc-client.ts': { jose: 1, classes: ['not-own'] },
  'ar-bridge/src/utils/apple-jwt.ts': { jose: 1, classes: ['not-own'] },
  'ar-admin-ui/src/hooks.server.ts': {
    subtle: 1,
    classes: ['not-own'],
    note: 'BFF private_key_jwt client assertion',
  },
  'ar-admin-console/src/hooks.server.ts': {
    subtle: 1,
    classes: ['not-own'],
    note: 'BFF private_key_jwt client assertion',
  },
  'ar-demo/src/admin-api.ts': { subtle: 1, classes: ['not-own'], note: 'machine client assertion' },
  'ar-wallet-provider/src/cloudflare/secret-signer.ts': {
    subtle: 1,
    classes: ['not-own'],
    note: 'separate wallet-provider service key',
  },
  // Not JWS.
  'ar-auth/src/directory-connector-heartbeat.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-auth/src/directory-password-login.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-auth/src/directory-password.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-auth/src/directory-relay-protocol.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-auth/src/flow-authentication.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-auth/src/login-runtime-flow.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-auth/src/utils/email-code-utils.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-bridge/src/providers/facebook.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-demo/src/crypto.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-lib-logging/src/delivery/cursor.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-lib-logging/src/delivery/http-sink-signature.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-lib-plugin/src/builtin/authenticator/totp.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-management/src/account-guest-upgrade.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-management/src/account-identifier-replacement.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-management/src/account-passkeys.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-management/src/admin-credential-profiles.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-management/src/admin.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-management/src/approval-otp.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-management/src/discovery-email-otp.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-management/src/routes/admin-management/connectivity-tests.ts': {
    subtle: 1,
    classes: ['not-JWS'],
  },
  'ar-management/src/self-service-devices.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-plugin-runner/src/account-metadata.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-plugin-runner/src/config-reencryption.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-plugin-runner/src/config-store.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-runtime-aws/src/rehearsal/saml-login-probe.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-runtime-aws/src/rehearsal/synthetic-fixture.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-saml/src/common/key-utils.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-saml/src/common/signature.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-vc/src/issuer/services/dpop-nonce.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-vc/src/issuer/services/issuer-ca.ts': { subtle: 3, classes: ['not-JWS'] },
  'ar-vc/src/utils/crypto.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-vc/src/verifier/routes/attribute-verify.ts': { subtle: 1, classes: ['not-JWS'] },
  'ar-wallet-provider/src/domain/challenge.ts': { subtle: 1, classes: ['not-JWS'] },
  'setup/src/core/notification-provider-bootstrap.ts': { subtle: 1, classes: ['not-JWS'] },
  'setup/src/core/vc-issuing-ca.ts': { subtle: 2, classes: ['not-JWS'] },
};

const PACKAGES_ROOT = resolve(__dirname, '../../../..');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.svelte-kit', '.wrangler']);
const SKIP_FILES = /(__tests__|__mocks__|__golden__|\.test\.|\.spec\.|\.stories\.|\.d\.ts$)/;
const SOURCE = /\.(ts|mts|js|mjs|svelte)$/;
const JOSE_SIGNER = /new\s+(?:jose\.)?(?:SignJWT|CompactSign|FlattenedSign|GeneralSign)\b/g;
const SUBTLE_SIGN = /subtle\.sign\(/g;

function scan(): Record<string, Required<SiteCounts>> {
  const found: Record<string, Required<SiteCounts>> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && entry.name !== 'test' && entry.name !== 'tests') {
          walk(path);
        }
      } else if (SOURCE.test(entry.name) && !SKIP_FILES.test(path)) {
        const text = readFileSync(path, 'utf8');
        const jose = text.match(JOSE_SIGNER)?.length ?? 0;
        const subtle = text.match(SUBTLE_SIGN)?.length ?? 0;
        if (jose || subtle) found[relative(PACKAGES_ROOT, path)] = { jose, subtle };
      }
    }
  };
  for (const pkg of readdirSync(PACKAGES_ROOT)) {
    const src = join(PACKAGES_ROOT, pkg, 'src');
    try {
      if (statSync(src).isDirectory()) walk(src);
    } catch {
      // A package without src has no signing sites.
    }
  }
  return found;
}

describe('signer coverage', () => {
  const found = scan();

  it('classifies every signing site with its exact count', () => {
    const expected = Object.fromEntries(
      Object.entries(CLASSIFICATION).map(([path, entry]) => [
        path,
        { jose: entry.jose ?? 0, subtle: entry.subtle ?? 0 },
      ])
    );
    expect(found).toEqual(expected);
  });

  it('builds every class-T header in ar-lib-core through the ownership helper', () => {
    const tFiles = Object.entries(CLASSIFICATION).filter(
      ([path, entry]) => path.startsWith('ar-lib-core/') && entry.classes.includes('T')
    );
    for (const [path, entry] of tFiles) {
      const text = readFileSync(join(PACKAGES_ROOT, path), 'utf8');
      const headers = text.match(/\.setProtectedHeader\(/g)?.length ?? 0;
      const own =
        (text.match(/\.setProtectedHeader\(\s*ownProtectedHeader\(/g)?.length ?? 0) +
        (text.match(/\.setProtectedHeader\(header\.header\)/g)?.length ?? 0);
      const holderSigned = entry.classes.includes('not-own') ? 1 : 0;
      expect({ path, unmarked: headers - own }).toEqual({ path, unmarked: holderSigned });
      expect(text).not.toMatch(/\bcrit\s*:/);
    }
  });

  it('routes every KeyManager JWS signing RPC through the ownership helper', () => {
    const text = readFileSync(
      join(PACKAGES_ROOT, 'ar-lib-core/src/durable-objects/KeyManager.ts'),
      'utf8'
    );
    for (const rpc of [
      'signVCIAccessTokenRpc',
      'signSDJWTIssuerRpc',
      'signAdminVPRequestRpc',
      'signHaipLoginRequestRpc',
      'signStatusListCredentialRpc',
    ]) {
      const start = text.indexOf(`async ${rpc}(`);
      expect(start, rpc).toBeGreaterThan(-1);
      const next = text.indexOf('\n  async ', start + 1);
      const body = text.slice(start, next === -1 ? undefined : next);
      expect(body, rpc).toMatch(/ownProtectedHeader\(this\.env|ownHeaderOrRefusal\(this\.env/);
    }
    expect(
      text.match(/async \w+Rpc\(/g)?.filter((name) => /async sign\w*Rpc\(/.test(name))
    ).toEqual([
      'async signVCIAccessTokenRpc(',
      'async signSDJWTIssuerRpc(',
      'async signMdocIssuerRpc(',
      'async signStatusListCwtRpc(',
      'async signAdminVPRequestRpc(',
      'async signHaipLoginRequestRpc(',
      'async signStatusListCredentialRpc(',
    ]);
  });

  it('builds the class-T headers outside ar-lib-core through the ownership helper', () => {
    for (const path of ['ar-token/src/admin-agent-token.ts']) {
      expect(CLASSIFICATION[path]?.classes).toEqual(['T']);
      const text = readFileSync(join(PACKAGES_ROOT, path), 'utf8');
      const headers = text.match(/\.setProtectedHeader\(/g)?.length ?? 0;
      const own = text.match(/\.setProtectedHeader\(\s*ownProtectedHeader\(/g)?.length ?? 0;
      expect({ path, unmarked: headers - own }).toEqual({ path, unmarked: 0 });
    }
  });

  it('keeps HMAC-signed own JWS out of reach of both assertion entries', () => {
    const hmacFiles = Object.entries(CLASSIFICATION).filter(([, entry]) =>
      entry.classes.includes('HMAC-own')
    );
    expect(hmacFiles.map(([path]) => path)).toEqual(['ar-management/src/discovery.ts']);
    for (const [path] of hmacFiles) {
      const text = readFileSync(join(PACKAGES_ROOT, path), 'utf8');
      const algs = [...text.matchAll(/\.setProtectedHeader\(\{\s*alg:\s*'([A-Z0-9]+)'/g)].map(
        (match) => match[1]
      );
      expect(algs, path).toEqual(['HS256']);
    }
    // JWT bearer verifies with ALLOWED_ASYMMETRIC_ALGS only.
    const bearer = readFileSync(join(PACKAGES_ROOT, 'ar-lib-core/src/utils/jwt-bearer.ts'), 'utf8');
    expect(bearer).toMatch(/algorithms:\s*\[\.\.\.ALLOWED_ASYMMETRIC_ALGS\]/);
    const constants = readFileSync(join(PACKAGES_ROOT, 'ar-lib-core/src/constants.ts'), 'utf8');
    const asymmetric = constants.slice(constants.indexOf('ALLOWED_ASYMMETRIC_ALGS'));
    expect(asymmetric.slice(0, asymmetric.indexOf(']'))).not.toMatch(/'HS\d+'/);
    // ID-JAG verifies with its asymmetric allowlist only.
    const jag = readFileSync(
      join(PACKAGES_ROOT, 'ar-token/src/external-id-jag-verifier.ts'),
      'utf8'
    );
    const allowlist = jag.slice(jag.indexOf('ALLOWED_SIGNING_ALGORITHMS = ['));
    expect(allowlist.slice(0, allowlist.indexOf(']'))).not.toMatch(/'HS\d+'/);
    expect(jag).toMatch(/algorithms:\s*\[\.\.\.ALLOWED_SIGNING_ALGORITHMS\]/);
  });

  it('keeps class-S signers in ar-lib-core behind the no-sub guard', () => {
    for (const [path, entry] of Object.entries(CLASSIFICATION)) {
      if (!path.startsWith('ar-lib-core/') || !entry.classes.includes('S')) continue;
      const text = readFileSync(join(PACKAGES_ROOT, path), 'utf8');
      expect(text, path).toMatch(
        /encodeInternalSignedStateClaims\(|assertInternalSignedStatePayload\(/
      );
      expect(text, path).not.toMatch(/ownProtectedHeader\(/);
    }
  });
});
