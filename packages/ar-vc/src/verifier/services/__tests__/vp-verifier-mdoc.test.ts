/**
 * mso_mdoc VP Verifier & HAIP Signed Request Matrix Tests
 *
 * Exercises real crypto (X.509 critical EKU DS cert, IACA trust anchor, COSE_Sign1,
 * OpenID4VP SessionTranscript), real TrustedIssuerRepository pagination shape,
 * HAIP policy evaluation (requireTrustChain), DB failure retryability, and
 * DCQL claim_sets across KeyManager's haipLoginRequestShape and verifyVPToken.
 */

import { describe, it, expect, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const mockResolveAdapter = vi.fn<() => Promise<DatabaseAdapter>>();

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    resolveAuthCorePersistenceAdapterFromEnv: () => mockResolveAdapter(),
  };
});

import {
  buildCertificate,
  buildOpenID4VPSessionTranscript,
  bytesToBase64,
  bytesToBase64Url,
  cborDecode,
  cborEncode,
  CborTag,
  COSE_ALG_ES256,
  COSE_HEADER_ALG,
  createCoseSign1,
  createMdocIssuerSigned,
  derOid,
  haipLoginRequestShape,
  parseCertificate,
  type DatabaseAdapter,
} from '@authrim/ar-lib-core';
import type { Env } from '../../../types';
import { verifyVPToken } from '../vp-verifier';
import { extractRequestedMdocClaims } from '../../routes/response';
import { extractRequestedClaimNames } from '../../durable-objects/VPRequestStore';

async function generateEs256Pair() {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  const publicJwk = await exportJWK(publicKey);
  return { publicKey, privateKey, publicJwk };
}

async function signEs256Raw(privateKey: CryptoKey, data: Uint8Array): Promise<Uint8Array> {
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, data);
  return new Uint8Array(sig);
}

function derToPem(der: Uint8Array): string {
  const b64 = bytesToBase64(der);
  const lines = b64.match(/.{1,64}/gu) ?? [b64];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----`;
}

async function buildMdocFixture(options?: {
  discloseClaims?: Record<string, unknown>;
  includeCriticalMdlEku?: boolean;
  customLeafEkuOid?: string;
  leafIsCA?: boolean;
  useIntermediateWithRootPathLen0?: boolean;
  extraTrailingCerts?: Uint8Array[];
  statusList?: { uri: string; idx: number };
}) {
  const iaca = await generateEs256Pair();
  const ds = await generateEs256Pair();
  const device = await generateEs256Pair();
  const now = new Date();
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + 7 * 24 * 60 * 60_000);

  const iacaCertDer = await buildCertificate(
    {
      subject: { commonName: 'Test IACA Root', organization: 'Authrim' },
      issuer: { commonName: 'Test IACA Root', organization: 'Authrim' },
      subjectPublicKey: iaca.publicJwk,
      issuerPublicKey: iaca.publicJwk,
      isCA: true,
      pathLength: 0,
      notBefore,
      notAfter,
    },
    (tbs) => signEs256Raw(iaca.privateKey, tbs)
  );
  const parsedIaca = parseCertificate(iacaCertDer);

  const extraExtensions: { oid: string; critical: boolean; value: Uint8Array }[] = [];
  const ekuOidStr =
    options?.customLeafEkuOid ??
    ((options?.includeCriticalMdlEku ?? true) ? '1.0.18013.5.1.2' : undefined);
  if (ekuOidStr) {
    const ekuOid = derOid(ekuOidStr);
    const ekuSeq = new Uint8Array(2 + ekuOid.length);
    ekuSeq[0] = 0x30;
    ekuSeq[1] = ekuOid.length;
    ekuSeq.set(ekuOid, 2);
    extraExtensions.push({ oid: '2.5.29.37', critical: true, value: ekuSeq });
  }

  let signingCaKey = iaca;
  let signingCaSubjectName = parsedIaca.subjectName;
  const extraChainCerts: Uint8Array[] = [];
  if (options?.useIntermediateWithRootPathLen0) {
    const inter = await generateEs256Pair();
    const interDer = await buildCertificate(
      {
        subject: { commonName: 'Intermediate CA', organization: 'Authrim' },
        issuerNameDer: parsedIaca.subjectName,
        subjectPublicKey: inter.publicJwk,
        issuerPublicKey: iaca.publicJwk,
        isCA: true,
        pathLength: 0,
        notBefore,
        notAfter,
      },
      (tbs) => signEs256Raw(iaca.privateKey, tbs)
    );
    signingCaKey = inter;
    signingCaSubjectName = parseCertificate(interDer).subjectName;
    extraChainCerts.push(interDer);
  }

  const dsCertDer = await buildCertificate(
    {
      subject: { commonName: 'mdl-issuer.example.com' },
      issuerNameDer: signingCaSubjectName,
      subjectPublicKey: ds.publicJwk,
      issuerPublicKey: signingCaKey.publicJwk,
      isCA: options?.leafIsCA ?? false,
      dnsNames: ['mdl-issuer.example.com'],
      extraExtensions,
      notBefore,
      notAfter,
    },
    (tbs) => signEs256Raw(signingCaKey.privateKey, tbs)
  );

  const docType = 'org.iso.18013.5.1.mDL';
  const claims = options?.discloseClaims ?? {
    family_name: 'Yamada',
    given_name: 'Taro',
    age_over_18: true,
  };

  const issuerSignedResult = await createMdocIssuerSigned({
    docType,
    namespaces: { [docType]: claims },
    devicePublicJwk: device.publicJwk,
    issuerCertChainDer: [dsCertDer, ...extraChainCerts, ...(options?.extraTrailingCerts ?? [])],
    signedAt: notBefore,
    validFrom: notBefore,
    validUntil: notAfter,
    ...(options?.statusList ? { status: { status_list: options.statusList } } : {}),
    signSigStructure: (tbs: Uint8Array) => signEs256Raw(ds.privateKey, tbs),
  });

  const clientId = 'x509_hash:test-verifier';
  const nonce = 'nonce-1234567890abcdef';
  const responseUri = 'https://verifier.example.com/vp/response/req-1';

  const sessionTranscript = await buildOpenID4VPSessionTranscript({
    clientId,
    nonce,
    jwkThumbprintBytes: null,
    responseUri,
  });

  const deviceNameSpacesBytes = cborEncode(new Map());
  const deviceAuthBytes = cborEncode([
    'DeviceAuthentication',
    sessionTranscript,
    docType,
    new CborTag(24, deviceNameSpacesBytes),
  ]);
  const detachedPayload = cborEncode(new CborTag(24, deviceAuthBytes));
  const deviceSignature = await createCoseSign1({
    protectedHeaders: new Map<number, unknown>([[COSE_HEADER_ALG, COSE_ALG_ES256]]),
    payload: null,
    detachedPayload,
    sign: (tbs: Uint8Array) => signEs256Raw(device.privateKey, tbs),
  });

  const deviceResponse = new Map<unknown, unknown>([
    ['version', '1.0'],
    [
      'documents',
      [
        new Map<unknown, unknown>([
          ['docType', docType],
          ['issuerSigned', cborDecode(issuerSignedResult.issuerSignedBytes)],
          [
            'deviceSigned',
            new Map<unknown, unknown>([
              ['nameSpaces', new CborTag(24, deviceNameSpacesBytes)],
              ['deviceAuth', new Map<unknown, unknown>([['deviceSignature', deviceSignature]])],
            ]),
          ],
        ]),
      ],
    ],
    ['status', 0],
  ]);

  return {
    vpToken: bytesToBase64Url(cborEncode(deviceResponse)),
    docType,
    clientId,
    nonce,
    responseUri,
    iacaCertDer,
    iacaPem: derToPem(iacaCertDer),
    iacaKey: iaca,
    dsCertDer,
  };
}

interface TrustedIssuerRow {
  id: string;
  tenant_id: string;
  issuer_did: string;
  display_name: string | null;
  credential_types: string | null;
  trust_level: 'standard' | 'high';
  jwks_uri: string | null;
  status: 'active' | 'suspended' | 'revoked';
  created_at: number;
  updated_at: number;
}

function createFakeAdapter(rows: TrustedIssuerRow[], recordedSql: string[]): DatabaseAdapter {
  return {
    query: vi.fn(async (sql: string) => {
      recordedSql.push(sql);
      return rows;
    }),
    queryOne: vi.fn(async (sql: string) => {
      recordedSql.push(sql);
      if (sql.includes('COUNT(*)')) {
        return { count: rows.length };
      }
      return rows[0] ?? null;
    }),
    execute: vi.fn(async () => ({ rowsAffected: 0, success: true })),
    transaction: vi.fn(),
    batch: vi.fn(),
    close: vi.fn(),
    isHealthy: vi.fn(async () => ({ healthy: true, latencyMs: 1 })),
    getType: () => 'd1' as const,
  } as unknown as DatabaseAdapter;
}

function createBaseEnv(
  adapter: DatabaseAdapter,
  overrides?: {
    haipPolicyVersion?: 'draft-06' | 'final-1.0';
    kvStore?: Record<string, string>;
    vcMdocTrustAnchors?: string;
  }
): Env {
  mockResolveAdapter.mockResolvedValue(adapter);
  const kvMap = new Map<string, string>(Object.entries(overrides?.kvStore ?? {}));
  return {
    DB: {} as D1Database,
    AUTHRIM_CONFIG: {
      get: vi.fn(async (key: string) => kvMap.get(key) ?? null),
    } as unknown as KVNamespace,
    VP_REQUEST_STORE: {} as DurableObjectNamespace,
    CREDENTIAL_OFFER_STORE: {} as DurableObjectNamespace,
    KEY_MANAGER: {} as DurableObjectNamespace,
    POLICY_SERVICE: {} as Fetcher,
    VERIFIER_IDENTIFIER: 'x509_hash:test-verifier',
    HAIP_POLICY_VERSION: overrides?.haipPolicyVersion ?? 'final-1.0',
    VP_REQUEST_EXPIRY_SECONDS: '300',
    NONCE_EXPIRY_SECONDS: '300',
    ISSUER_IDENTIFIER: 'https://issuer.example.com',
    CREDENTIAL_OFFER_EXPIRY_SECONDS: '600',
    C_NONCE_EXPIRY_SECONDS: '300',
    VC_MDOC_TRUST_ANCHORS: overrides?.vcMdocTrustAnchors,
  };
}

describe('verifyVPToken (mso_mdoc)', () => {
  it('verifies critical-EKU mDL DS cert against KV-persisted trust anchor under HAIP final-1.0 without querying trusted_issuers', async () => {
    const fx = await buildMdocFixture({ includeCriticalMdlEku: true });
    const recordedSql: string[] = [];
    const adapter = createFakeAdapter([], recordedSql);
    const env = createBaseEnv(adapter, {
      haipPolicyVersion: 'final-1.0',
      kvStore: {
        'vc:mdoc:trust_anchors:tenant-1': fx.iacaPem,
      },
    });

    const result = await verifyVPToken(env, fx.vpToken, {
      tenantId: 'tenant-1',
      audience: fx.clientId,
      nonce: fx.nonce,
      expectedDocType: fx.docType,
      responseUri: fx.responseUri,
    });

    expect(result.verified).toBe(true);
    expect(result.issuerTrusted).toBe(true);
    expect(result.haipCompliant).toBe(true);
    expect(result.format).toBe('mso_mdoc');
    // Pinned anchors decide trust directly without scanning trusted_issuers
    expect(recordedSql).toHaveLength(0);
  });

  it('rejects unanchored mdoc under draft-06 (never trusts CN/DNS name match without cryptographic anchor)', async () => {
    const fx = await buildMdocFixture({ includeCriticalMdlEku: true });
    const adapter = createFakeAdapter([], []);
    const env = createBaseEnv(adapter, { haipPolicyVersion: 'draft-06' });

    const result = await verifyVPToken(env, fx.vpToken, {
      tenantId: 'tenant-1',
      audience: fx.clientId,
      nonce: fx.nonce,
      expectedDocType: fx.docType,
      responseUri: fx.responseUri,
    });

    expect(result.verified).toBe(false);
    expect(result.issuerTrusted).toBe(false);
  });

  it('honors VC_X5C_ISSUING_CA_SHA256 during local CA rollover and rejects unallowlisted local CA', async () => {
    const fx = await buildMdocFixture({ includeCriticalMdlEku: true });
    const adapter = createFakeAdapter([], []);
    const copy = new Uint8Array(fx.iacaCertDer.byteLength);
    copy.set(fx.iacaCertDer);
    const iacaFp = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', copy)), (b) =>
      b.toString(16).padStart(2, '0')
    ).join('');

    // Unset / empty VC_X5C_ISSUING_CA_SHA256 -> local CA is NOT trusted without explicit fingerprint
    const emptyListEnv = createBaseEnv(adapter, { haipPolicyVersion: 'final-1.0' });
    emptyListEnv.VC_ISSUING_CA_CERTIFICATE = bytesToBase64(fx.iacaCertDer);
    emptyListEnv.VC_X5C_ISSUING_CA_SHA256 = '';
    const rejectedEmpty = await verifyVPToken(emptyListEnv, fx.vpToken, {
      tenantId: 'tenant-1',
      audience: fx.clientId,
      nonce: fx.nonce,
      expectedDocType: fx.docType,
      responseUri: fx.responseUri,
    });
    expect(rejectedEmpty.verified).toBe(false);

    // Removed from VC_X5C_ISSUING_CA_SHA256 -> local CA rejected
    const removedEnv = createBaseEnv(adapter, { haipPolicyVersion: 'final-1.0' });
    removedEnv.VC_ISSUING_CA_CERTIFICATE = bytesToBase64(fx.iacaCertDer);
    removedEnv.VC_X5C_ISSUING_CA_SHA256 = '0'.repeat(64);
    const rejected = await verifyVPToken(removedEnv, fx.vpToken, {
      tenantId: 'tenant-1',
      audience: fx.clientId,
      nonce: fx.nonce,
      expectedDocType: fx.docType,
      responseUri: fx.responseUri,
    });
    expect(rejected.verified).toBe(false);

    // Included in VC_X5C_ISSUING_CA_SHA256 -> accepted
    const allowedEnv = createBaseEnv(adapter, { haipPolicyVersion: 'final-1.0' });
    allowedEnv.VC_ISSUING_CA_CERTIFICATE = bytesToBase64(fx.iacaCertDer);
    allowedEnv.VC_X5C_ISSUING_CA_SHA256 = `${'0'.repeat(64)},${iacaFp}`;
    const accepted = await verifyVPToken(allowedEnv, fx.vpToken, {
      tenantId: 'tenant-1',
      audience: fx.clientId,
      nonce: fx.nonce,
      expectedDocType: fx.docType,
      responseUri: fx.responseUri,
    });
    expect(accepted.verified).toBe(true);
    expect(accepted.haipCompliant).toBe(true);
  });

  it('extracts mdoc element names (path[1]) in VPRequestStore.extractRequestedClaimNames', () => {
    const row = {
      dcql_query_json: JSON.stringify({
        credentials: [
          {
            id: 'mdl',
            format: 'mso_mdoc',
            meta: { doctype_value: 'org.iso.18013.5.1.mDL' },
            claims: [
              { id: 'c1', path: ['org.iso.18013.5.1', 'family_name'] },
              { id: 'c2', path: ['org.iso.18013.5.1', 'age_over_18'] },
            ],
          },
        ],
      }),
      presentation_definition_json: null,
    } as Parameters<typeof extractRequestedClaimNames>[0];

    const names = extractRequestedClaimNames(row);
    expect([...names]).toEqual(['family_name', 'age_over_18']);
  });

  it('rejects leaf certificates with unrelated EKU, CA flag, or pathLength violation', async () => {
    // 1. Unrelated EKU (serverAuth 1.3.6.1.5.5.7.3.1)
    const wrongEkuFx = await buildMdocFixture({ customLeafEkuOid: '1.3.6.1.5.5.7.3.1' });
    const adapter = createFakeAdapter([], []);
    const wrongEkuRes = await verifyVPToken(
      createBaseEnv(adapter, {
        haipPolicyVersion: 'final-1.0',
        vcMdocTrustAnchors: wrongEkuFx.iacaPem,
      }),
      wrongEkuFx.vpToken,
      {
        tenantId: 'tenant-1',
        audience: wrongEkuFx.clientId,
        nonce: wrongEkuFx.nonce,
        expectedDocType: wrongEkuFx.docType,
        responseUri: wrongEkuFx.responseUri,
      }
    );
    expect(wrongEkuRes.verified).toBe(false);

    // 2. Leaf with isCA: true
    const caLeafFx = await buildMdocFixture({ leafIsCA: true });
    const caLeafRes = await verifyVPToken(
      createBaseEnv(adapter, {
        haipPolicyVersion: 'final-1.0',
        vcMdocTrustAnchors: caLeafFx.iacaPem,
      }),
      caLeafFx.vpToken,
      {
        tenantId: 'tenant-1',
        audience: caLeafFx.clientId,
        nonce: caLeafFx.nonce,
        expectedDocType: caLeafFx.docType,
        responseUri: caLeafFx.responseUri,
      }
    );
    expect(caLeafRes.verified).toBe(false);

    // 3. Intermediate CA below root CA that has pathLength: 0
    const pathLenFx = await buildMdocFixture({ useIntermediateWithRootPathLen0: true });
    const pathLenRes = await verifyVPToken(
      createBaseEnv(adapter, {
        haipPolicyVersion: 'final-1.0',
        vcMdocTrustAnchors: pathLenFx.iacaPem,
      }),
      pathLenFx.vpToken,
      {
        tenantId: 'tenant-1',
        audience: pathLenFx.clientId,
        nonce: pathLenFx.nonce,
        expectedDocType: pathLenFx.docType,
        responseUri: pathLenFx.responseUri,
      }
    );
    expect(pathLenRes.verified).toBe(false);
  });

  it('propagates KV policy lookup errors so vpResponseRoute can release the reservation for retry', async () => {
    const fx = await buildMdocFixture();
    const adapter = createFakeAdapter([], []);
    const env = createBaseEnv(adapter, { haipPolicyVersion: 'final-1.0' });
    env.AUTHRIM_CONFIG = {
      get: vi.fn(async () => {
        throw new Error('kv_transient_error');
      }),
    } as unknown as KVNamespace;

    await expect(
      verifyVPToken(env, fx.vpToken, {
        tenantId: 'tenant-1',
        audience: fx.clientId,
        nonce: fx.nonce,
        expectedDocType: fx.docType,
        responseUri: fx.responseUri,
      })
    ).rejects.toThrow('kv_transient_error');
  });

  it('rejects mdoc under HAIP final-1.0 (requireTrustChain) when no trust anchor is configured', async () => {
    const fx = await buildMdocFixture({ includeCriticalMdlEku: true });
    const recordedSql: string[] = [];
    const realRow: TrustedIssuerRow = {
      id: 'ti-1',
      tenant_id: 'tenant-1',
      issuer_did: 'https://mdl-issuer.example.com',
      display_name: 'mDL Issuer',
      credential_types: null,
      trust_level: 'high',
      jwks_uri: null,
      status: 'active',
      created_at: 1_700_000_000_000,
      updated_at: 1_700_000_000_000,
    };
    const adapter = createFakeAdapter([realRow], recordedSql);
    const env = createBaseEnv(adapter, { haipPolicyVersion: 'final-1.0' });

    const result = await verifyVPToken(env, fx.vpToken, {
      tenantId: 'tenant-1',
      audience: fx.clientId,
      nonce: fx.nonce,
      expectedDocType: fx.docType,
      responseUri: fx.responseUri,
    });

    expect(result.verified).toBe(false);
    expect(result.haipCompliant).toBe(false);
  });

  it('rejects duplicate DCQL claim IDs and malformed values constraints in haipLoginRequestShape', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const hash = 'A'.repeat(43);
    const encKey = await generateEs256Pair();
    const makePayload = (dcqlQuery: unknown) => ({
      aud: 'https://self-issued.me/v2',
      response_type: 'vp_token',
      response_mode: 'direct_post.jwt',
      client_id: `x509_hash:${hash}`,
      response_uri: 'https://verifier.example.com/vp/response/req-1',
      nonce: 'n'.repeat(32),
      state: 's'.repeat(32),
      iat: nowSec,
      exp: nowSec + 300,
      dcql_query: dcqlQuery,
      client_metadata: {
        jwks: { keys: [{ ...encKey.publicJwk, kid: 'enc-1', use: 'enc', alg: 'ECDH-ES' }] },
        encrypted_response_enc_values_supported: ['A128GCM'],
        vp_formats_supported: {
          mso_mdoc: { issuerauth_alg_values: [-7], deviceauth_alg_values: [-7] },
        },
      },
    });

    // Duplicate claim IDs on two different paths -> rejected
    expect(
      haipLoginRequestShape(
        makePayload({
          credentials: [
            {
              id: 'mdl',
              format: 'mso_mdoc',
              meta: { doctype_value: 'org.iso.18013.5.1.mDL' },
              claims: [
                { id: 'dup', path: ['org.iso.18013.5.1', 'family_name'] },
                { id: 'dup', path: ['org.iso.18013.5.1', 'given_name'] },
              ],
              claim_sets: [['dup']],
            },
          ],
        }),
        nowSec
      )
    ).toBeNull();

    // Non-array or empty `values` -> rejected
    for (const badValues of [true, [], [{ nested: 1 }]]) {
      expect(
        haipLoginRequestShape(
          makePayload({
            credentials: [
              {
                id: 'mdl',
                format: 'mso_mdoc',
                meta: { doctype_value: 'org.iso.18013.5.1.mDL' },
                claims: [
                  { id: 'c1', path: ['org.iso.18013.5.1', 'age_over_18'], values: badValues },
                ],
              },
            ],
          }),
          nowSec
        )
      ).toBeNull();
    }
  });

  it('validates mdoc claim_sets across KeyManager haipLoginRequestShape and verifyVPToken', async () => {
    const fx = await buildMdocFixture({
      discloseClaims: {
        age_over_18: true,
      },
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const hash = 'A'.repeat(43);
    const encKey = await generateEs256Pair();

    const makeRequestPayload = (dcqlQuery: unknown) => ({
      aud: 'https://self-issued.me/v2',
      response_type: 'vp_token',
      response_mode: 'direct_post.jwt',
      client_id: `x509_hash:${hash}`,
      response_uri: 'https://verifier.example.com/vp/response/req-1',
      nonce: 'n'.repeat(32),
      state: 's'.repeat(32),
      iat: nowSec,
      exp: nowSec + 300,
      dcql_query: dcqlQuery,
      client_metadata: {
        jwks: { keys: [{ ...encKey.publicJwk, kid: 'enc-1', use: 'enc', alg: 'ECDH-ES' }] },
        encrypted_response_enc_values_supported: ['A128GCM'],
        vp_formats_supported: {
          mso_mdoc: { issuerauth_alg_values: [-7], deviceauth_alg_values: [-7] },
        },
      },
    });

    const validDcql = {
      credentials: [
        {
          id: 'mdl',
          format: 'mso_mdoc',
          meta: { doctype_value: fx.docType },
          claims: [
            { id: 'c_family', path: [fx.docType, 'family_name'] },
            { id: 'c_age', path: [fx.docType, 'age_over_18'] },
          ],
          claim_sets: [['c_family'], ['c_age']],
        },
      ],
    };
    expect(haipLoginRequestShape(makeRequestPayload(validDcql), nowSec)).not.toBeNull();

    // Unknown claim id in claim_sets -> rejected by KeyManager signing contract
    const invalidDcql = {
      credentials: [
        {
          id: 'mdl',
          format: 'mso_mdoc',
          meta: { doctype_value: fx.docType },
          claims: [{ id: 'c_age', path: [fx.docType, 'age_over_18'] }],
          claim_sets: [['c_nonexistent']],
        },
      ],
    };
    expect(haipLoginRequestShape(makeRequestPayload(invalidDcql), nowSec)).toBeNull();

    // Malformed mdoc claim path (not 2 strings) -> rejected by KeyManager signing contract
    const malformedPathDcql = {
      credentials: [
        {
          id: 'mdl',
          format: 'mso_mdoc',
          meta: { doctype_value: fx.docType },
          claims: [{ id: 'c_age', path: ['only_one'] }],
        },
      ],
    };
    expect(haipLoginRequestShape(makeRequestPayload(malformedPathDcql), nowSec)).toBeNull();

    // claim_sets on dc+sd-jwt -> rejected until SD-JWT claim_sets verification is implemented
    const sdJwtClaimSetsDcql = {
      credentials: [
        {
          id: 'pid',
          format: 'dc+sd-jwt',
          meta: { vct_values: ['urn:eudi:pid:1'] },
          claims: [{ id: 'c_name', path: ['family_name'] }],
          claim_sets: [['c_name']],
        },
      ],
    };
    expect(haipLoginRequestShape(makeRequestPayload(sdJwtClaimSetsDcql), nowSec)).toBeNull();

    // Presentation satisfies second claim_set ['c_age'] -> verified, and reports ONLY the matched claim
    const adapter = createFakeAdapter([], []);
    const env = createBaseEnv(adapter, {
      haipPolicyVersion: 'final-1.0',
      vcMdocTrustAnchors: fx.iacaPem,
    });
    const okRes = await verifyVPToken(env, fx.vpToken, {
      tenantId: 'tenant-1',
      audience: fx.clientId,
      nonce: fx.nonce,
      expectedDocType: fx.docType,
      responseUri: fx.responseUri,
      requestedMdocClaims: [
        { id: 'c_family', namespace: fx.docType, elementIdentifier: 'family_name' },
        { id: 'c_age', namespace: fx.docType, elementIdentifier: 'age_over_18', values: [true] },
      ],
      requestedMdocClaimSets: [['c_family'], ['c_age']],
    });
    expect(okRes.verified).toBe(true);
    expect(Object.keys(okRes.disclosedClaims ?? {})).toEqual(['age_over_18']);

    // Empty `claims: []` or unnamed claim when `claim_sets` is present -> rejected by signing contract
    expect(
      haipLoginRequestShape(
        makeRequestPayload({
          credentials: [
            {
              id: 'mdl',
              format: 'mso_mdoc',
              meta: { doctype_value: fx.docType },
              claims: [],
            },
          ],
        }),
        nowSec
      )
    ).toBeNull();
    expect(
      haipLoginRequestShape(
        makeRequestPayload({
          credentials: [
            {
              id: 'mdl',
              format: 'mso_mdoc',
              meta: { doctype_value: fx.docType },
              claims: [
                { id: 'c_age', path: [fx.docType, 'age_over_18'] },
                { path: [fx.docType, 'family_name'] },
              ],
              claim_sets: [['c_age']],
            },
          ],
        }),
        nowSec
      )
    ).toBeNull();

    // Presentation satisfies neither claim_set -> rejected
    const failRes = await verifyVPToken(env, fx.vpToken, {
      tenantId: 'tenant-1',
      audience: fx.clientId,
      nonce: fx.nonce,
      expectedDocType: fx.docType,
      responseUri: fx.responseUri,
      requestedMdocClaims: [
        { id: 'c_family', namespace: fx.docType, elementIdentifier: 'family_name' },
        { id: 'c_given', namespace: fx.docType, elementIdentifier: 'given_name' },
      ],
      requestedMdocClaimSets: [['c_family'], ['c_given']],
    });
    expect(failRes.verified).toBe(false);
    expect(failRes.errors).toContain('Presentation does not satisfy any requested DCQL claim_set');

    // Discloses age_over_18=false (fails alt 1) and family_name='Yamada' (satisfies alt 2)
    // -> verified, and disclosedClaims reports ONLY 'family_name' (never 'age_over_18')
    const mixedFx = await buildMdocFixture({
      discloseClaims: {
        age_over_18: false,
        family_name: 'Yamada',
      },
    });
    const mixedEnv = createBaseEnv(adapter, {
      haipPolicyVersion: 'final-1.0',
      vcMdocTrustAnchors: mixedFx.iacaPem,
    });
    const mixedRes = await verifyVPToken(mixedEnv, mixedFx.vpToken, {
      tenantId: 'tenant-1',
      audience: mixedFx.clientId,
      nonce: mixedFx.nonce,
      expectedDocType: mixedFx.docType,
      responseUri: mixedFx.responseUri,
      requestedMdocClaims: [
        {
          id: 'c_age',
          namespace: mixedFx.docType,
          elementIdentifier: 'age_over_18',
          values: [true],
        },
        { id: 'c_family', namespace: mixedFx.docType, elementIdentifier: 'family_name' },
      ],
      requestedMdocClaimSets: [['c_age'], ['c_family']],
    });
    expect(mixedRes.verified).toBe(true);
    expect(Object.keys(mixedRes.disclosedClaims ?? {})).toEqual(['family_name']);

    // Inherited Object.prototype property name (e.g. 'toString') must NOT satisfy a requested claim
    const protoRes = await verifyVPToken(mixedEnv, mixedFx.vpToken, {
      tenantId: 'tenant-1',
      audience: mixedFx.clientId,
      nonce: mixedFx.nonce,
      expectedDocType: mixedFx.docType,
      responseUri: mixedFx.responseUri,
      requestedMdocClaims: [
        { id: 'c_proto', namespace: mixedFx.docType, elementIdentifier: 'toString' },
      ],
    });
    expect(protoRes.verified).toBe(false);
  });

  it('rejects a rotated CWT status-list signer for a different tenant host sharing the same local CA', async () => {
    const statusUri = 'https://mdl-issuer.example.com/status/1';
    const fx = await buildMdocFixture({
      includeCriticalMdlEku: true,
      statusList: { uri: statusUri, idx: 0 },
    });
    const parsedIaca = parseCertificate(fx.iacaCertDer);
    const now = new Date();
    const notBefore = new Date(now.getTime() - 60_000);
    const notAfter = new Date(now.getTime() + 86_400_000);

    // Issue a second leaf for a DIFFERENT tenant host under the exact same local CA
    const otherTenantKey = await generateEs256Pair();
    const ekuOid = derOid('1.0.18013.5.1.2');
    const ekuSeq = new Uint8Array(2 + ekuOid.length);
    ekuSeq[0] = 0x30;
    ekuSeq[1] = ekuOid.length;
    ekuSeq.set(ekuOid, 2);
    const otherTenantLeafDer = await buildCertificate(
      {
        subject: { commonName: 'other-tenant.example.com' },
        issuerNameDer: parsedIaca.subjectName,
        subjectPublicKey: otherTenantKey.publicJwk,
        issuerPublicKey: fx.iacaKey.publicJwk,
        isCA: false,
        dnsNames: ['other-tenant.example.com'],
        extraExtensions: [{ oid: '2.5.29.37', critical: true, value: ekuSeq }],
        notBefore,
        notAfter,
      },
      (tbs) => signEs256Raw(fx.iacaKey.privateKey, tbs)
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const statusPayload = cborEncode(
      new Map<unknown, unknown>([
        [2, statusUri],
        [6, nowSec - 10],
        [4, nowSec + 3600],
        [
          65533,
          new Map<unknown, unknown>([
            ['bits', 1],
            ['lst', new Uint8Array([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01])],
          ]),
        ],
      ])
    );
    const cwtBytes = cborEncode(
      new CborTag(
        61,
        await createCoseSign1({
          protectedHeaders: new Map<number, unknown>([
            [COSE_HEADER_ALG, COSE_ALG_ES256],
            [16, 'application/statuslist+cwt'],
          ]),
          unprotectedHeaders: new Map<number, unknown>([[33, [otherTenantLeafDer]]]),
          payload: statusPayload,
          sign: (tbs: Uint8Array) => signEs256Raw(otherTenantKey.privateKey, tbs),
        })
      )
    );

    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      return new Response(cwtBytes, {
        status: 200,
        headers: { 'Content-Type': 'application/statuslist+cwt' },
      });
    }) as typeof fetch;

    try {
      const adapter = createFakeAdapter([], []);
      const copy = new Uint8Array(fx.iacaCertDer.byteLength);
      copy.set(fx.iacaCertDer);
      const iacaFp = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', copy)), (b) =>
        b.toString(16).padStart(2, '0')
      ).join('');
      const env = createBaseEnv(adapter, { haipPolicyVersion: 'final-1.0' });
      env.VC_ISSUING_CA_CERTIFICATE = bytesToBase64(fx.iacaCertDer);
      env.VC_X5C_ISSUING_CA_SHA256 = iacaFp;

      const result = await verifyVPToken(env, fx.vpToken, {
        tenantId: 'tenant-1',
        audience: fx.clientId,
        nonce: fx.nonce,
        expectedDocType: fx.docType,
        responseUri: fx.responseUri,
      });
      expect(result.verified).toBe(false);
      expect(result.statusValid).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('matches expectedAuthorityKeyIds only against the cryptographically verified mdoc chain', async () => {
    // Build an unrelated certificate whose AKI we will request
    const unrelatedCa = await generateEs256Pair();
    const unrelatedLeaf = await generateEs256Pair();
    const now = new Date();
    const notBefore = new Date(now.getTime() - 60_000);
    const notAfter = new Date(now.getTime() + 86_400_000);
    const unrelatedCaDer = await buildCertificate(
      {
        subject: { commonName: 'Unrelated CA', organization: 'Other' },
        issuer: { commonName: 'Unrelated CA', organization: 'Other' },
        subjectPublicKey: unrelatedCa.publicJwk,
        issuerPublicKey: unrelatedCa.publicJwk,
        isCA: true,
        pathLength: 0,
        notBefore,
        notAfter,
      },
      (tbs) => signEs256Raw(unrelatedCa.privateKey, tbs)
    );
    const parsedUnrelatedCa = parseCertificate(unrelatedCaDer);
    const unrelatedLeafDer = await buildCertificate(
      {
        subject: { commonName: 'other.example.com' },
        issuerNameDer: parsedUnrelatedCa.subjectName,
        subjectPublicKey: unrelatedLeaf.publicJwk,
        issuerPublicKey: unrelatedCa.publicJwk,
        isCA: false,
        dnsNames: ['other.example.com'],
        notBefore,
        notAfter,
      },
      (tbs) => signEs256Raw(unrelatedCa.privateKey, tbs)
    );
    const unrelatedAki = parseCertificate(unrelatedLeafDer).authorityKeyIdentifier;
    expect(unrelatedAki).toBeDefined();
    const unrelatedAkiB64u = bytesToBase64Url(unrelatedAki!);

    // Supply unrelatedLeafDer as an unvalidated trailing cert in x5chain
    const fx = await buildMdocFixture({
      includeCriticalMdlEku: true,
      extraTrailingCerts: [unrelatedLeafDer],
    });
    const adapter = createFakeAdapter([], []);
    const env = createBaseEnv(adapter, {
      haipPolicyVersion: 'final-1.0',
      vcMdocTrustAnchors: fx.iacaPem,
    });

    // Requesting the unrelated trailing cert's AKI must fail
    const rejected = await verifyVPToken(env, fx.vpToken, {
      tenantId: 'tenant-1',
      audience: fx.clientId,
      nonce: fx.nonce,
      expectedDocType: fx.docType,
      responseUri: fx.responseUri,
      expectedAuthorityKeyIds: [unrelatedAkiB64u],
    });
    expect(rejected.verified).toBe(false);

    // Requesting the verified DS cert's actual AKI succeeds
    const validAki = parseCertificate(fx.dsCertDer, { profile: 'mdoc' }).authorityKeyIdentifier!;
    const accepted = await verifyVPToken(env, fx.vpToken, {
      tenantId: 'tenant-1',
      audience: fx.clientId,
      nonce: fx.nonce,
      expectedDocType: fx.docType,
      responseUri: fx.responseUri,
      expectedAuthorityKeyIds: [bytesToBase64Url(validAki)],
    });
    expect(accepted.verified).toBe(true);
  });

  it('includes pinned intermediate CA AKI when the intermediate signs leaf and appears in x5chain', async () => {
    const root = await generateEs256Pair();
    const intermediate = await generateEs256Pair();
    const ds = await generateEs256Pair();
    const holder = await generateEs256Pair();
    const now = new Date();
    const notBefore = new Date(now.getTime() - 60_000);
    const notAfter = new Date(now.getTime() + 86_400_000);

    const rootDer = await buildCertificate(
      {
        subject: { commonName: 'Root IACA', organization: 'Test' },
        issuer: { commonName: 'Root IACA', organization: 'Test' },
        subjectPublicKey: root.publicJwk,
        issuerPublicKey: root.publicJwk,
        isCA: true,
        pathLength: 1,
        notBefore,
        notAfter,
      },
      (tbs) => signEs256Raw(root.privateKey, tbs)
    );
    const parsedRoot = parseCertificate(rootDer);
    const interDer = await buildCertificate(
      {
        subject: { commonName: 'Intermediate CA', organization: 'Test' },
        issuerNameDer: parsedRoot.subjectName,
        subjectPublicKey: intermediate.publicJwk,
        issuerPublicKey: root.publicJwk,
        isCA: true,
        pathLength: 0,
        notBefore,
        notAfter,
      },
      (tbs) => signEs256Raw(root.privateKey, tbs)
    );
    const parsedInter = parseCertificate(interDer);
    const dsDer = await buildCertificate(
      {
        subject: { commonName: 'ds.example.com' },
        issuerNameDer: parsedInter.subjectName,
        subjectPublicKey: ds.publicJwk,
        issuerPublicKey: intermediate.publicJwk,
        isCA: false,
        dnsNames: ['ds.example.com'],
        notBefore,
        notAfter,
      },
      (tbs) => signEs256Raw(intermediate.privateKey, tbs)
    );

    const docType = 'org.iso.18013.5.1.mDL';
    const issuerSigned = await createMdocIssuerSigned({
      docType,
      namespaces: { 'org.iso.18013.5.1': { family_name: 'Yamada' } },
      devicePublicJwk: holder.publicJwk,
      issuerCertChainDer: [dsDer, interDer],
      signSigStructure: (sigStructure) => signEs256Raw(ds.privateKey, sigStructure),
      signedAt: now,
      validFrom: notBefore,
      validUntil: notAfter,
    });
    const clientId = 'x509_hash:test-verifier';
    const nonce = 'inter-aki-nonce';
    const responseUri = 'https://verifier.example.com/vp/response';
    const sessionTranscript = await buildOpenID4VPSessionTranscript({
      clientId,
      nonce,
      jwkThumbprintBytes: null,
      responseUri,
    });
    const deviceAuthPayload = cborEncode([
      'DeviceAuthentication',
      sessionTranscript,
      docType,
      new CborTag(24, cborEncode(new Map())),
    ]);
    const deviceSignature = await createCoseSign1({
      protectedHeaders: new Map<number, unknown>([[COSE_HEADER_ALG, COSE_ALG_ES256]]),
      payload: null,
      detachedPayload: cborEncode(new CborTag(24, deviceAuthPayload)),
      sign: (sigStructure) => signEs256Raw(holder.privateKey, sigStructure),
    });
    const deviceResponse = cborEncode(
      new Map<string, unknown>([
        ['version', '1.0'],
        [
          'documents',
          [
            new Map<string, unknown>([
              ['docType', docType],
              ['issuerSigned', cborDecode(issuerSigned.issuerSignedBytes)],
              [
                'deviceSigned',
                new Map<string, unknown>([
                  ['nameSpaces', new CborTag(24, cborEncode(new Map()))],
                  ['deviceAuth', new Map<string, unknown>([['deviceSignature', deviceSignature]])],
                ]),
              ],
            ]),
          ],
        ],
        ['status', 0],
      ])
    );

    // Pin ONLY the intermediate CA as the trust anchor; it both signs leaf (k=0) and appears at k=1.
    const interPem = derToPem(interDer);
    const interAki = parsedInter.authorityKeyIdentifier!;
    const adapter = createFakeAdapter([], []);
    const env = createBaseEnv(adapter, {
      haipPolicyVersion: 'final-1.0',
      vcMdocTrustAnchors: interPem,
    });
    const res = await verifyVPToken(env, bytesToBase64Url(deviceResponse), {
      tenantId: 'tenant-1',
      audience: clientId,
      nonce,
      expectedDocType: docType,
      responseUri,
      expectedAuthorityKeyIds: [bytesToBase64Url(interAki)],
    });
    expect(res.verified).toBe(true);
  });

  it('evaluates SD-JWT x5c trust chain consistently with and without expectedAuthorityKeyIds under final-1.0', async () => {
    const ca = await generateEs256Pair();
    const leaf = await generateEs256Pair();
    const holder = await generateEs256Pair();
    const now = new Date();
    const notBefore = new Date(now.getTime() - 60_000);
    const notAfter = new Date(now.getTime() + 86_400_000);

    const caDer = await buildCertificate(
      {
        subject: { commonName: 'SD-JWT CA', organization: 'Test' },
        issuer: { commonName: 'SD-JWT CA', organization: 'Test' },
        subjectPublicKey: ca.publicJwk,
        issuerPublicKey: ca.publicJwk,
        isCA: true,
        pathLength: 0,
        notBefore,
        notAfter,
      },
      (tbs) => signEs256Raw(ca.privateKey, tbs)
    );
    const parsedCa = parseCertificate(caDer);
    const leafDer = await buildCertificate(
      {
        subject: { commonName: 'issuer.example.com' },
        issuerNameDer: parsedCa.subjectName,
        subjectPublicKey: leaf.publicJwk,
        issuerPublicKey: ca.publicJwk,
        isCA: false,
        dnsNames: ['issuer.example.com'],
        notBefore,
        notAfter,
      },
      (tbs) => signEs256Raw(ca.privateKey, tbs)
    );
    const leafAki = bytesToBase64Url(parseCertificate(leafDer).authorityKeyIdentifier!);

    const issuerDid = 'https://issuer.example.com';
    const vct = 'urn:eudi:pid:1';
    const audience = 'x509_hash:test-verifier';
    const nonce = 'sdjwt-x5c-nonce';
    const iat = Math.floor(now.getTime() / 1000);
    const statusUri = `${issuerDid}/status/1`;
    // zlib([0x00]) -> status 0 (valid) for index 0
    const statusListLst = bytesToBase64Url(
      new Uint8Array([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01])
    );
    const statusListJwt = await new SignJWT({
      iss: issuerDid,
      sub: statusUri,
      iat,
      exp: iat + 3600,
      status_list: { bits: 1, lst: statusListLst },
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'statuslist+jwt', kid: 'issuer-key-1' })
      .sign(leaf.privateKey);
    const issuerJwt = await new SignJWT({
      iss: issuerDid,
      vct,
      iat,
      exp: iat + 3600,
      cnf: { jwk: holder.publicJwk },
      status: { status_list: { uri: statusUri, idx: 0 } },
      given_name: 'Alice',
    })
      .setProtectedHeader({
        alg: 'ES256',
        typ: 'dc+sd-jwt',
        x5c: [bytesToBase64(leafDer), bytesToBase64(caDer)],
      })
      .sign(leaf.privateKey);
    const sdJwtWithoutKb = `${issuerJwt}~`;
    const sdHashBuf = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(sdJwtWithoutKb)
    );
    const kbJwt = await new SignJWT({
      aud: audience,
      nonce,
      iat,
      sd_hash: bytesToBase64Url(new Uint8Array(sdHashBuf)),
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'kb+jwt' })
      .sign(holder.privateKey);
    const vpToken = `${sdJwtWithoutKb}${kbJwt}`;

    const trustedRow = {
      id: 'ti-1',
      tenant_id: 'tenant-1',
      issuer_did: issuerDid,
      display_name: 'Test Issuer',
      credential_types: JSON.stringify([vct]),
      trust_level: 'standard' as const,
      jwks_uri: 'https://issuer.example.com/.well-known/jwks.json',
      status: 'active' as const,
      created_at: iat,
      updated_at: iat,
    };

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === statusUri) {
        return new Response(statusListJwt, {
          status: 200,
          headers: { 'Content-Type': 'application/statuslist+jwt' },
        });
      }
      if (url === trustedRow.jwks_uri) {
        return new Response(
          JSON.stringify({ keys: [{ ...leaf.publicJwk, kid: 'issuer-key-1' }] }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
      throw new Error(`Unexpected network fetch in test: ${url}`);
    });

    try {
      // Unanchored CA under final-1.0 must fail trust chain check BOTH with and without expectedAuthorityKeyIds
      const unanchoredEnv = createBaseEnv(createFakeAdapter([trustedRow], []), {
        haipPolicyVersion: 'final-1.0',
      });
      const unanchoredWithoutFilter = await verifyVPToken(unanchoredEnv, vpToken, {
        tenantId: 'tenant-1',
        audience,
        nonce,
        expectedVcts: [vct],
      });
      const unanchoredWithFilter = await verifyVPToken(unanchoredEnv, vpToken, {
        tenantId: 'tenant-1',
        audience,
        nonce,
        expectedVcts: [vct],
        expectedAuthorityKeyIds: [leafAki],
      });
      expect(unanchoredWithoutFilter.verified).toBe(false);
      expect(unanchoredWithFilter.verified).toBe(false);
      expect(unanchoredWithoutFilter.errors.some((e) => e.includes('Trust chain'))).toBe(true);
      expect(unanchoredWithFilter.errors.some((e) => e.includes('Trust chain'))).toBe(true);

      // Anchored CA under final-1.0 succeeds completely BOTH with and without expectedAuthorityKeyIds
      const anchoredEnv = createBaseEnv(createFakeAdapter([trustedRow], []), {
        haipPolicyVersion: 'final-1.0',
        vcMdocTrustAnchors: derToPem(caDer),
      });
      const anchoredWithoutFilter = await verifyVPToken(anchoredEnv, vpToken, {
        tenantId: 'tenant-1',
        audience,
        nonce,
        expectedVcts: [vct],
      });
      const anchoredWithFilter = await verifyVPToken(anchoredEnv, vpToken, {
        tenantId: 'tenant-1',
        audience,
        nonce,
        expectedVcts: [vct],
        expectedAuthorityKeyIds: [leafAki],
      });
      expect(anchoredWithoutFilter.verified).toBe(true);
      expect(anchoredWithoutFilter.haipCompliant).toBe(true);
      expect(anchoredWithFilter.verified).toBe(true);
      expect(anchoredWithFilter.haipCompliant).toBe(true);

      // Anchored CA signing a leaf cert for a DIFFERENT hostname must fail issuer-host binding
      const wrongHostLeaf = await generateEs256Pair();
      const wrongHostDer = await buildCertificate(
        {
          subject: { commonName: 'other.example.com' },
          issuerNameDer: parsedCa.subjectName,
          subjectPublicKey: wrongHostLeaf.publicJwk,
          issuerPublicKey: ca.publicJwk,
          isCA: false,
          dnsNames: ['other.example.com'],
          notBefore,
          notAfter,
        },
        (tbs) => signEs256Raw(ca.privateKey, tbs)
      );
      const wrongHostJwt = await new SignJWT({
        iss: issuerDid,
        vct,
        iat,
        exp: iat + 3600,
        cnf: { jwk: holder.publicJwk },
        status: { status_list: { uri: statusUri, idx: 0 } },
        given_name: 'Alice',
      })
        .setProtectedHeader({
          alg: 'ES256',
          typ: 'dc+sd-jwt',
          x5c: [bytesToBase64(wrongHostDer), bytesToBase64(caDer)],
        })
        .sign(wrongHostLeaf.privateKey);
      const wrongHostWithoutKb = `${wrongHostJwt}~`;
      const wrongHostHashBuf = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(wrongHostWithoutKb)
      );
      const wrongHostKbJwt = await new SignJWT({
        aud: audience,
        nonce,
        iat,
        sd_hash: bytesToBase64Url(new Uint8Array(wrongHostHashBuf)),
      })
        .setProtectedHeader({ alg: 'ES256', typ: 'kb+jwt' })
        .sign(holder.privateKey);
      const wrongHostRes = await verifyVPToken(
        anchoredEnv,
        `${wrongHostWithoutKb}${wrongHostKbJwt}`,
        {
          tenantId: 'tenant-1',
          audience,
          nonce,
          expectedVcts: [vct],
        }
      );
      expect(wrongHostRes.verified).toBe(false);
      expect(wrongHostRes.haipCompliant).toBe(false);
      expect(
        wrongHostRes.errors.some((e) =>
          e.includes('Issuer certificate does not match credential issuer host')
        )
      ).toBe(true);

      // did:web issuer host binding: matching host succeeds, mismatching host fails
      const didWebIssuer = 'did:web:issuer.example.com';
      const didWebStatusJwt = await new SignJWT({
        iss: didWebIssuer,
        sub: statusUri,
        iat,
        exp: iat + 3600,
        status_list: { bits: 1, lst: statusListLst },
      })
        .setProtectedHeader({ alg: 'ES256', typ: 'statuslist+jwt', kid: 'issuer-key-1' })
        .sign(leaf.privateKey);
      const didWebMatchJwt = await new SignJWT({
        iss: didWebIssuer,
        vct,
        iat,
        exp: iat + 3600,
        cnf: { jwk: holder.publicJwk },
        status: { status_list: { uri: `${issuerDid}/status/didweb`, idx: 0 } },
        given_name: 'Alice',
      })
        .setProtectedHeader({
          alg: 'ES256',
          typ: 'dc+sd-jwt',
          x5c: [bytesToBase64(leafDer), bytesToBase64(caDer)],
        })
        .sign(leaf.privateKey);
      const didWebMatchBase = `${didWebMatchJwt}~`;
      const didWebMatchHash = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(didWebMatchBase)
      );
      const didWebMatchKb = await new SignJWT({
        aud: audience,
        nonce,
        iat,
        sd_hash: bytesToBase64Url(new Uint8Array(didWebMatchHash)),
      })
        .setProtectedHeader({ alg: 'ES256', typ: 'kb+jwt' })
        .sign(holder.privateKey);
      const didWebMismatchJwt = await new SignJWT({
        iss: didWebIssuer,
        vct,
        iat,
        exp: iat + 3600,
        cnf: { jwk: holder.publicJwk },
        status: { status_list: { uri: `${issuerDid}/status/didweb`, idx: 0 } },
        given_name: 'Alice',
      })
        .setProtectedHeader({
          alg: 'ES256',
          typ: 'dc+sd-jwt',
          x5c: [bytesToBase64(wrongHostDer), bytesToBase64(caDer)],
        })
        .sign(wrongHostLeaf.privateKey);
      const didWebMismatchBase = `${didWebMismatchJwt}~`;
      const didWebMismatchHash = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(didWebMismatchBase)
      );
      const didWebMismatchKb = await new SignJWT({
        aud: audience,
        nonce,
        iat,
        sd_hash: bytesToBase64Url(new Uint8Array(didWebMismatchHash)),
      })
        .setProtectedHeader({ alg: 'ES256', typ: 'kb+jwt' })
        .sign(holder.privateKey);
      const didWebRow = { ...trustedRow, id: 'ti-didweb', issuer_did: didWebIssuer };
      const didWebEnv = createBaseEnv(createFakeAdapter([didWebRow], []), {
        haipPolicyVersion: 'final-1.0',
        vcMdocTrustAnchors: derToPem(caDer),
      });
      const prevImpl = fetchSpy.getMockImplementation();
      fetchSpy.mockImplementation(async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === `${issuerDid}/status/didweb`) {
          const jwt = await new SignJWT({
            iss: didWebIssuer,
            sub: url,
            iat,
            exp: iat + 3600,
            status_list: { bits: 1, lst: statusListLst },
          })
            .setProtectedHeader({ alg: 'ES256', typ: 'statuslist+jwt', kid: 'issuer-key-1' })
            .sign(leaf.privateKey);
          return new Response(jwt, {
            status: 200,
            headers: { 'Content-Type': 'application/statuslist+jwt' },
          });
        }
        return prevImpl!(input);
      });
      void didWebStatusJwt;
      const didWebMatchRes = await verifyVPToken(didWebEnv, `${didWebMatchBase}${didWebMatchKb}`, {
        tenantId: 'tenant-1',
        audience,
        nonce,
        expectedVcts: [vct],
      });
      expect(didWebMatchRes.verified).toBe(true);
      expect(didWebMatchRes.haipCompliant).toBe(true);
      const didWebMismatchRes = await verifyVPToken(
        didWebEnv,
        `${didWebMismatchBase}${didWebMismatchKb}`,
        {
          tenantId: 'tenant-1',
          audience,
          nonce,
          expectedVcts: [vct],
        }
      );
      expect(didWebMismatchRes.verified).toBe(false);
      expect(
        didWebMismatchRes.errors.some((e) =>
          e.includes('Issuer certificate does not match credential issuer host')
        )
      ).toBe(true);

      // SD-JWT without x5c under final-1.0 fails strictly due to missing trust chain
      const noX5cIssuerJwt = await new SignJWT({
        iss: issuerDid,
        vct,
        iat,
        exp: iat + 3600,
        cnf: { jwk: holder.publicJwk },
        status: { status_list: { uri: statusUri, idx: 0 } },
        given_name: 'Alice',
      })
        .setProtectedHeader({ alg: 'ES256', typ: 'dc+sd-jwt', kid: 'issuer-key-1' })
        .sign(leaf.privateKey);
      const noX5cWithoutKb = `${noX5cIssuerJwt}~`;
      const noX5cHashBuf = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(noX5cWithoutKb)
      );
      const noX5cKbJwt = await new SignJWT({
        aud: audience,
        nonce,
        iat,
        sd_hash: bytesToBase64Url(new Uint8Array(noX5cHashBuf)),
      })
        .setProtectedHeader({ alg: 'ES256', typ: 'kb+jwt' })
        .sign(holder.privateKey);
      const noX5cRes = await verifyVPToken(anchoredEnv, `${noX5cWithoutKb}${noX5cKbJwt}`, {
        tenantId: 'tenant-1',
        audience,
        nonce,
        expectedVcts: [vct],
      });
      expect(noX5cRes.verified).toBe(false);
      expect(noX5cRes.haipCompliant).toBe(false);
      expect(noX5cRes.errors).toEqual(['Trust chain verification is required but failed']);

      // Under draft-06 without expectedAuthorityKeyIds, anchor KV is not queried
      const draftKvErrorEnv = createBaseEnv(createFakeAdapter([trustedRow], []), {
        haipPolicyVersion: 'draft-06',
      });
      const draftConfig = draftKvErrorEnv.AUTHRIM_CONFIG;
      if (!draftConfig) throw new Error('Expected AUTHRIM_CONFIG');
      const origDraftGet = draftConfig.get.bind(draftConfig) as (
        key: string
      ) => Promise<string | null>;
      draftConfig.get = (async (key: string) => {
        if (key.startsWith('vc:mdoc:trust_anchors')) {
          throw new Error('Unexpected anchor KV read under draft-06');
        }
        return origDraftGet(key);
      }) as typeof draftConfig.get;
      const draftRes = await verifyVPToken(draftKvErrorEnv, vpToken, {
        tenantId: 'tenant-1',
        audience,
        nonce,
        expectedVcts: [vct],
      });
      expect(draftRes.verified).toBe(true);

      // Transient KV error while reading trust anchors under final-1.0 must propagate for retry
      const kvErrorEnv = createBaseEnv(createFakeAdapter([trustedRow], []), {
        haipPolicyVersion: 'final-1.0',
      });
      const kvConfig = kvErrorEnv.AUTHRIM_CONFIG;
      if (!kvConfig) throw new Error('Expected AUTHRIM_CONFIG');
      const origGet = kvConfig.get.bind(kvConfig) as (key: string) => Promise<string | null>;
      kvConfig.get = (async (key: string) => {
        if (key.startsWith('vc:mdoc:trust_anchors')) {
          throw new Error('KV transient read failure');
        }
        return origGet(key);
      }) as typeof kvConfig.get;
      await expect(
        verifyVPToken(kvErrorEnv, vpToken, {
          tenantId: 'tenant-1',
          audience,
          nonce,
          expectedVcts: [vct],
        })
      ).rejects.toThrow('Failed to load pinned trust anchors');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('rejects unsupported DCQL credential properties and malformed AKI values', () => {
    const rejectedMultiple = extractRequestedMdocClaims({
      credentials: [
        {
          id: 'pid_cred',
          format: 'dc+sd-jwt',
          multiple: true,
        } as unknown as { id: string; format: 'dc+sd-jwt' },
      ],
    });
    expect(rejectedMultiple.ok).toBe(false);

    for (const badAki of ['', '   ', 'a', 'abc=', 'AB', 'not+base64/url']) {
      const rejectedAki = extractRequestedMdocClaims({
        credentials: [
          {
            id: 'pid_cred',
            format: 'dc+sd-jwt',
            trusted_authorities: [{ type: 'aki', values: [badAki] }],
          },
        ],
      });
      expect(rejectedAki.ok).toBe(false);
    }

    const validAki = extractRequestedMdocClaims({
      credentials: [
        {
          id: 'pid_cred',
          format: 'dc+sd-jwt',
          trusted_authorities: [{ type: 'aki', values: ['AA'] }],
        },
      ],
    });
    expect(validAki.ok).toBe(true);
  });

  it('excludes self-issued CA rollover certificates from RFC 5280 pathLenConstraint counts', async () => {
    const oldRoot = await generateEs256Pair();
    const newRoot = await generateEs256Pair();
    const ds = await generateEs256Pair();
    const holder = await generateEs256Pair();
    const now = new Date();
    const notBefore = new Date(now.getTime() - 60_000);
    const notAfter = new Date(now.getTime() + 86_400_000);

    // Old root CA with pathLength: 0
    const oldRootDer = await buildCertificate(
      {
        subject: { commonName: 'Rollover IACA', organization: 'Test' },
        issuer: { commonName: 'Rollover IACA', organization: 'Test' },
        subjectPublicKey: oldRoot.publicJwk,
        issuerPublicKey: oldRoot.publicJwk,
        isCA: true,
        pathLength: 0,
        notBefore,
        notAfter,
      },
      (tbs) => signEs256Raw(oldRoot.privateKey, tbs)
    );
    const parsedOldRoot = parseCertificate(oldRootDer);

    // Self-issued rollover cert: same DN as oldRoot (subject === issuer), new key, signed by oldRoot
    const rolloverCaDer = await buildCertificate(
      {
        subject: { commonName: 'Rollover IACA', organization: 'Test' },
        issuerNameDer: parsedOldRoot.subjectName,
        subjectPublicKey: newRoot.publicJwk,
        issuerPublicKey: oldRoot.publicJwk,
        isCA: true,
        pathLength: 0,
        notBefore,
        notAfter,
      },
      (tbs) => signEs256Raw(oldRoot.privateKey, tbs)
    );
    const parsedRollover = parseCertificate(rolloverCaDer);

    // Leaf DS cert signed by newRoot
    const dsDer = await buildCertificate(
      {
        subject: { commonName: 'ds-rollover.example.com' },
        issuerNameDer: parsedRollover.subjectName,
        subjectPublicKey: ds.publicJwk,
        issuerPublicKey: newRoot.publicJwk,
        isCA: false,
        dnsNames: ['ds-rollover.example.com'],
        notBefore,
        notAfter,
      },
      (tbs) => signEs256Raw(newRoot.privateKey, tbs)
    );

    const docType = 'org.iso.18013.5.1.mDL';
    const issuerSigned = await createMdocIssuerSigned({
      docType,
      namespaces: { 'org.iso.18013.5.1': { family_name: 'Yamada' } },
      devicePublicJwk: holder.publicJwk,
      issuerCertChainDer: [dsDer, rolloverCaDer],
      signSigStructure: (sigStructure) => signEs256Raw(ds.privateKey, sigStructure),
      signedAt: now,
      validFrom: notBefore,
      validUntil: notAfter,
    });
    const clientId = 'x509_hash:test-verifier';
    const nonce = 'rollover-pathlen-nonce';
    const responseUri = 'https://verifier.example.com/vp/response';
    const sessionTranscript = await buildOpenID4VPSessionTranscript({
      clientId,
      nonce,
      jwkThumbprintBytes: null,
      responseUri,
    });
    const deviceAuthPayload = cborEncode([
      'DeviceAuthentication',
      sessionTranscript,
      docType,
      new CborTag(24, cborEncode(new Map())),
    ]);
    const deviceSignature = await createCoseSign1({
      protectedHeaders: new Map<number, unknown>([[COSE_HEADER_ALG, COSE_ALG_ES256]]),
      payload: null,
      detachedPayload: cborEncode(new CborTag(24, deviceAuthPayload)),
      sign: (sigStructure) => signEs256Raw(holder.privateKey, sigStructure),
    });
    const deviceResponse = cborEncode(
      new Map<string, unknown>([
        ['version', '1.0'],
        [
          'documents',
          [
            new Map<string, unknown>([
              ['docType', docType],
              ['issuerSigned', cborDecode(issuerSigned.issuerSignedBytes)],
              [
                'deviceSigned',
                new Map<string, unknown>([
                  ['nameSpaces', new CborTag(24, cborEncode(new Map()))],
                  ['deviceAuth', new Map<string, unknown>([['deviceSignature', deviceSignature]])],
                ]),
              ],
            ]),
          ],
        ],
        ['status', 0],
      ])
    );

    const env = createBaseEnv(createFakeAdapter([], []), {
      haipPolicyVersion: 'final-1.0',
      vcMdocTrustAnchors: derToPem(oldRootDer),
    });
    const res = await verifyVPToken(env, bytesToBase64Url(deviceResponse), {
      tenantId: 'tenant-1',
      audience: clientId,
      nonce,
      expectedDocType: docType,
      responseUri,
    });
    expect(res.verified).toBe(true);
  });
});
