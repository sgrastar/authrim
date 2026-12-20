import { describe, it, expect, vi, afterEach } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import {
  CborTag,
  cborDecode,
  cborEncode,
  cborMapGet,
  COSE_ALG_ES256,
  COSE_HEADER_ALG,
  COSE_HEADER_X5CHAIN,
  bytesToBase64Url,
  coseKeyToJwk,
  createCoseSign1,
  jwkToCoseKey,
  createMdocIssuerSigned,
  mdocFullDate,
  buildOpenID4VPSessionTranscript,
  verifyMdocDeviceResponse,
  fetchAndVerifyCwtStatusList,
  fetchAndVerifyCwtIdentifierList,
} from '../index';
import {
  buildCertificate,
  buildEmptyCrl,
  derOid,
  parseCertificate,
  verifyCertificateSignature,
} from '../../x509-certificate';
import {
  createArrayElementDisclosure,
  createDisclosure,
  processNestedDisclosures,
} from '../../../utils/sd-jwt';

async function generateEs256Pair() {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  const publicJwk = await exportJWK(publicKey);
  return { publicKey, privateKey, publicJwk };
}

async function signEs256Raw(privateKey: CryptoKey, data: Uint8Array): Promise<Uint8Array> {
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, data);
  return new Uint8Array(sig);
}

describe('CBOR + COSE + ISO 18013-5 mso_mdoc', () => {
  it('round-trips CBOR primitives, negative keys, tags, and byte strings', () => {
    const map = new Map<unknown, unknown>([
      [1, 2],
      [-1, 1],
      [-2, new Uint8Array([1, 2, 3, 4])],
      ['date', new CborTag(1004, '1990-05-15')],
      ['embedded', new CborTag(24, cborEncode({ ok: true, count: 42, nothing: null }))],
    ]);
    const encoded = cborEncode(map);
    const decoded = cborDecode(encoded) as Map<unknown, unknown>;
    expect(decoded.get(1)).toBe(2);
    expect(decoded.get(-1)).toBe(1);
    expect(decoded.get(-2)).toEqual(new Uint8Array([1, 2, 3, 4]));
    const dateTag = decoded.get('date') as CborTag;
    expect(dateTag.tag).toBe(1004);
    expect(dateTag.value).toBe('1990-05-15');
    const embeddedTag = decoded.get('embedded') as CborTag;
    expect(embeddedTag.tag).toBe(24);
    const inner = cborDecode(embeddedTag.value as Uint8Array) as Map<unknown, unknown>;
    expect(inner.get('ok')).toBe(true);
    expect(inner.get('count')).toBe(42);
    expect(inner.get('nothing')).toBeNull();
  });

  it('converts EC P-256 JWK to COSE_Key and back', async () => {
    const { publicJwk } = await generateEs256Pair();
    const coseKey = jwkToCoseKey(publicJwk);
    const roundTripped = coseKeyToJwk(coseKey);
    expect(roundTripped.kty).toBe('EC');
    expect(roundTripped.crv).toBe('P-256');
    expect(roundTripped.x).toBe(publicJwk.x);
    expect(roundTripped.y).toBe(publicJwk.y);
  });

  it('issues an mso_mdoc and verifies a selectively-disclosed DeviceResponse with OpenID4VPHandover', async () => {
    const issuer = await generateEs256Pair();
    const holder = await generateEs256Pair();

    const now = new Date('2026-12-20T00:00:00Z');
    const validUntil = new Date('2027-12-20T00:00:00Z');

    const issuerCertDer = await buildCertificate(
      {
        subject: { commonName: 'haip.authrim.com' },
        issuer: { commonName: 'haip.authrim.com' },
        subjectPublicKey: issuer.publicJwk,
        issuerPublicKey: issuer.publicJwk,
        isCA: false,
        dnsNames: ['haip.authrim.com'],
        notBefore: new Date(now.getTime() - 60_000),
        notAfter: validUntil,
      },
      (tbs) => signEs256Raw(issuer.privateKey, tbs)
    );

    const issued = await createMdocIssuerSigned({
      docType: 'org.iso.18013.5.1.mDL',
      namespaces: {
        'org.iso.18013.5.1': {
          family_name: 'Dupont',
          given_name: 'Jean',
          birth_date: mdocFullDate('1980-05-23'),
          document_number: 'DL-123456',
        },
      },
      devicePublicJwk: holder.publicJwk,
      issuerCertChainDer: [issuerCertDer],
      signedAt: now,
      validFrom: now,
      validUntil,
      status: {
        status_list: {
          idx: 7,
          uri: 'https://haip.authrim.com/vci/status-list/list-1',
        },
      },
      signSigStructure: (data) => signEs256Raw(issuer.privateKey, data),
    });

    // Wallet selectively discloses only family_name + given_name
    const decodedIssuerSigned = cborDecode(issued.issuerSignedBytes);
    const nsMap = cborMapGet(decodedIssuerSigned, 'nameSpaces') as Map<string, CborTag[]>;
    const allItems = nsMap.get('org.iso.18013.5.1')!;
    expect(allItems).toHaveLength(4);
    const disclosedItems = allItems.filter((tagged) => {
      const item = cborDecode(tagged.value as Uint8Array);
      const id = cborMapGet(item, 'elementIdentifier');
      return id === 'family_name' || id === 'given_name';
    });
    expect(disclosedItems).toHaveLength(2);

    const handover = {
      clientId: 'x509_hash:test-verifier',
      nonce: 'nonce-1234567890abcdef',
      jwkThumbprintBytes: new Uint8Array(32).fill(0x42),
      responseUri: 'https://haip.authrim.com/vp/response/req-1',
    };
    const sessionTranscript = await buildOpenID4VPSessionTranscript(handover);
    const deviceNameSpacesBytes = new CborTag(24, cborEncode(new Map()));
    const deviceAuthBytes = cborEncode(
      new CborTag(
        24,
        cborEncode([
          'DeviceAuthentication',
          sessionTranscript,
          'org.iso.18013.5.1.mDL',
          deviceNameSpacesBytes,
        ])
      )
    );
    const deviceSignature = await createCoseSign1({
      protectedHeaders: new Map([[COSE_HEADER_ALG, COSE_ALG_ES256]]),
      payload: null,
      detachedPayload: deviceAuthBytes,
      sign: (data) => signEs256Raw(holder.privateKey, data),
    });

    const deviceResponse = {
      version: '1.0',
      documents: [
        {
          docType: 'org.iso.18013.5.1.mDL',
          issuerSigned: {
            nameSpaces: { 'org.iso.18013.5.1': disclosedItems },
            issuerAuth: cborMapGet(decodedIssuerSigned, 'issuerAuth'),
          },
          deviceSigned: {
            nameSpaces: deviceNameSpacesBytes,
            deviceAuth: { deviceSignature },
          },
        },
      ],
      status: 0,
    };
    const vpToken = bytesToBase64Url(cborEncode(deviceResponse));

    // Happy path verification
    const result = await verifyMdocDeviceResponse(vpToken, {
      expectedDocType: 'org.iso.18013.5.1.mDL',
      handover,
      now: new Date('2026-12-20T01:00:00Z'),
    });
    expect(result.valid).toBe(true);
    expect(result.document?.docType).toBe('org.iso.18013.5.1.mDL');
    expect(result.document?.claims).toEqual({ family_name: 'Dupont', given_name: 'Jean' });
    expect(result.document?.statusList).toEqual({
      idx: 7,
      uri: 'https://haip.authrim.com/vci/status-list/list-1',
    });

    // Non-detached deviceSignature (embedded payload instead of null) -> rejected even with valid signature!
    const forgedSig = await createCoseSign1({
      protectedHeaders: new Map([[COSE_HEADER_ALG, COSE_ALG_ES256]]),
      payload: cborEncode(['forged']),
      sign: (data) => signEs256Raw(holder.privateKey, data),
    });
    const forgedResp = bytesToBase64Url(
      cborEncode({
        ...deviceResponse,
        documents: [
          {
            ...deviceResponse.documents[0],
            deviceSigned: {
              nameSpaces: deviceNameSpacesBytes,
              deviceAuth: { deviceSignature: forgedSig },
            },
          },
        ],
      })
    );
    const forgedResult = await verifyMdocDeviceResponse(forgedResp, {
      expectedDocType: 'org.iso.18013.5.1.mDL',
      handover,
      now: new Date('2026-12-20T01:00:00Z'),
    });
    expect(forgedResult.valid).toBe(false);
    expect(forgedResult.error).toContain('deviceSignature');

    // Wrong nonce in handover -> deviceSignature fails
    const badNonce = await verifyMdocDeviceResponse(vpToken, {
      expectedDocType: 'org.iso.18013.5.1.mDL',
      handover: { ...handover, nonce: 'wrong-nonce' },
      now: new Date('2026-12-20T01:00:00Z'),
    });
    expect(badNonce.valid).toBe(false);
    expect(badNonce.error).toContain('deviceSignature');

    // Expired credential -> fails
    const expired = await verifyMdocDeviceResponse(vpToken, {
      expectedDocType: 'org.iso.18013.5.1.mDL',
      handover,
      now: new Date('2028-01-01T00:00:00Z'),
    });
    expect(expired.valid).toBe(false);
    expect(expired.error).toContain('expired');

    // Untrusted x5chain -> fails
    const untrusted = await verifyMdocDeviceResponse(vpToken, {
      expectedDocType: 'org.iso.18013.5.1.mDL',
      handover,
      now: new Date('2026-12-20T01:00:00Z'),
      verifyIssuerChain: async () => false,
    });
    expect(untrusted.valid).toBe(false);
  });

  it('embeds CRL Distribution Point on leaf certificates and builds an empty X.509 v2 CRL', async () => {
    const ca = await generateEs256Pair();
    const leaf = await generateEs256Pair();
    const now = new Date('2026-12-20T00:00:00Z');
    const nextWeek = new Date('2026-12-27T00:00:00Z');

    const caCert = await buildCertificate(
      {
        subject: { commonName: 'Test Issuing CA', organization: 'Authrim' },
        issuer: { commonName: 'Test Root CA', organization: 'Authrim' },
        subjectPublicKey: ca.publicJwk,
        issuerPublicKey: ca.publicJwk,
        isCA: true,
        pathLength: 0,
        notBefore: now,
        notAfter: nextWeek,
      },
      (tbs) => signEs256Raw(ca.privateKey, tbs)
    );
    const parsedCa = parseCertificate(caCert);

    const leafCert = await buildCertificate(
      {
        subject: { commonName: 'haip.authrim.com' },
        issuerNameDer: parsedCa.subjectName,
        subjectPublicKey: leaf.publicJwk,
        issuerPublicKey: ca.publicJwk,
        isCA: false,
        dnsNames: ['haip.authrim.com'],
        crlDistributionPointUri: 'https://haip.authrim.com/vci/crl',
        notBefore: now,
        notAfter: nextWeek,
      },
      (tbs) => signEs256Raw(ca.privateKey, tbs)
    );
    const parsedLeaf = parseCertificate(leafCert);
    expect(parsedLeaf.hasCrlDistributionPoints).toBe(true);

    const crlNum = 499_380; // Multi-byte hourly CRL number (> 65535)
    const crlDer = await buildEmptyCrl(
      {
        issuerNameDer: parsedCa.subjectName,
        issuerPublicKey: ca.publicJwk,
        issuerKeyIdentifier: parsedCa.subjectKeyIdentifier,
        crlNumber: crlNum,
        thisUpdate: now,
        nextUpdate: nextWeek,
      },
      (tbs) => signEs256Raw(ca.privateKey, tbs)
    );
    expect(crlDer[0]).toBe(0x30); // ASN.1 SEQUENCE
    expect(crlDer.length).toBeGreaterThan(100);
    // Verify UTCTime timestamps and multi-byte DER INTEGER (499380 = 0x07 0x9e 0xb4) appear in CRL DER
    const crlText = new TextDecoder('latin1').decode(crlDer);
    expect(crlText).toContain('261220000000Z');
    expect(crlText).toContain('261227000000Z');
    // OID 2.5.29.20 (cRLNumber) followed by OCTET STRING wrapping INTEGER 0x02 0x03 0x07 0x9e 0xb4
    const hex = Array.from(crlDer, (b) => b.toString(16).padStart(2, '0')).join('');
    expect(hex).toContain('551d14'); // 2.5.29.20
    expect(hex).toContain('0203079eb4'); // DER INTEGER 499380
  });

  it('parses mDL Document Signer certs with critical EKU under mdoc profile while strict authrim profile rejects them', async () => {
    const ca = await generateEs256Pair();
    const ds = await generateEs256Pair();
    const now = new Date('2026-12-20T00:00:00Z');
    const nextWeek = new Date('2026-12-27T00:00:00Z');

    const caCert = await buildCertificate(
      {
        subject: { commonName: 'Test IACA Root', organization: 'Authrim' },
        issuer: { commonName: 'Test IACA Root', organization: 'Authrim' },
        subjectPublicKey: ca.publicJwk,
        issuerPublicKey: ca.publicJwk,
        isCA: true,
        pathLength: 0,
        notBefore: now,
        notAfter: nextWeek,
      },
      (tbs) => signEs256Raw(ca.privateKey, tbs)
    );
    const parsedCa = parseCertificate(caCert);

    // DER SEQUENCE { OID 1.0.18013.5.1.2 (ISO 18013-5 mDL DS EKU) }
    const ekuOid = derOid('1.0.18013.5.1.2');
    const ekuSeq = new Uint8Array(2 + ekuOid.length);
    ekuSeq[0] = 0x30;
    ekuSeq[1] = ekuOid.length;
    ekuSeq.set(ekuOid, 2);

    const dsCert = await buildCertificate(
      {
        subject: { commonName: 'mdl.example.com' },
        issuerNameDer: parsedCa.subjectName,
        subjectPublicKey: ds.publicJwk,
        issuerPublicKey: ca.publicJwk,
        isCA: false,
        dnsNames: ['mdl.example.com'],
        extraExtensions: [{ oid: '2.5.29.37', critical: true, value: ekuSeq }],
        notBefore: now,
        notAfter: nextWeek,
      },
      (tbs) => signEs256Raw(ca.privateKey, tbs)
    );

    expect(() => parseCertificate(dsCert)).toThrow('unsupported_critical_extension');
    const parsedMdoc = parseCertificate(dsCert, { profile: 'mdoc' });
    expect(parsedMdoc.hasExtendedKeyUsage).toBe(true);
    expect(parsedMdoc.extendedKeyUsageOids).toEqual(['1.0.18013.5.1.2']);
  });

  it('parses and verifies mixed-curve mdoc certificate chains (P-384 and P-521 CA signing P-256 DS) while default profile rejects them', async () => {
    const derLen = (n: number): Uint8Array => {
      if (n < 0x80) return new Uint8Array([n]);
      const bytes: number[] = [];
      for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
      return new Uint8Array([0x80 | bytes.length, ...bytes]);
    };
    const derTag = (tag: number, ...parts: Uint8Array[]): Uint8Array => {
      const total = parts.reduce((acc, p) => acc + p.length, 0);
      const len = derLen(total);
      const out = new Uint8Array(1 + len.length + total);
      out[0] = tag;
      out.set(len, 1);
      let off = 1 + len.length;
      for (const p of parts) {
        out.set(p, off);
        off += p.length;
      }
      return out;
    };
    const derInt = (raw: Uint8Array): Uint8Array => {
      let i = 0;
      while (i < raw.length - 1 && raw[i] === 0) i++;
      const trimmed = raw.subarray(i);
      const padded = trimmed[0] >= 0x80 ? new Uint8Array([0, ...trimmed]) : trimmed;
      return derTag(0x02, padded);
    };
    const derBitString = (bytes: Uint8Array): Uint8Array =>
      derTag(0x03, new Uint8Array([0]), bytes);
    const derCn = (cn: string): Uint8Array =>
      derTag(
        0x30,
        derTag(0x31, derTag(0x30, derOid('2.5.4.3'), derTag(0x0c, new TextEncoder().encode(cn))))
      );
    const derUtc = (s: string): Uint8Array => derTag(0x17, new TextEncoder().encode(s));

    const buildMixedCert = async (opts: {
      subjectCn: string;
      issuerCn: string;
      subjectSpki: Uint8Array;
      issuerPrivateKey: CryptoKey;
      sigOid: string;
      sigHash: 'SHA-384' | 'SHA-512';
      coordBytes: number;
      isCA: boolean;
    }): Promise<Uint8Array> => {
      const sigAlg = derTag(0x30, derOid(opts.sigOid));
      const basicConstraints = derTag(
        0x30,
        derOid('2.5.29.19'),
        new Uint8Array([0x01, 0x01, 0xff]),
        derTag(0x04, opts.isCA ? derTag(0x30, new Uint8Array([0x01, 0x01, 0xff])) : derTag(0x30))
      );
      const keyUsageBits = opts.isCA ? new Uint8Array([0x01, 0x04]) : new Uint8Array([0x07, 0x80]);
      const keyUsage = derTag(
        0x30,
        derOid('2.5.29.15'),
        new Uint8Array([0x01, 0x01, 0xff]),
        derTag(0x04, derTag(0x03, keyUsageBits))
      );
      const tbs = derTag(
        0x30,
        derTag(0xa0, derInt(new Uint8Array([2]))), // v3
        derInt(new Uint8Array([1, 2, 3, 4])),
        sigAlg,
        derCn(opts.issuerCn),
        derTag(0x30, derUtc('261201000000Z'), derUtc('271201000000Z')),
        derCn(opts.subjectCn),
        opts.subjectSpki,
        derTag(0xa3, derTag(0x30, basicConstraints, keyUsage))
      );
      const rawSig = new Uint8Array(
        await crypto.subtle.sign({ name: 'ECDSA', hash: opts.sigHash }, opts.issuerPrivateKey, tbs)
      );
      const r = rawSig.subarray(0, opts.coordBytes);
      const s = rawSig.subarray(opts.coordBytes, opts.coordBytes * 2);
      const derSig = derTag(0x30, derInt(r), derInt(s));
      return derTag(0x30, tbs, sigAlg, derBitString(derSig));
    };

    const dsPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const dsSpki = new Uint8Array(
      (await crypto.subtle.exportKey('spki', dsPair.publicKey)) as ArrayBuffer
    );

    for (const cfg of [
      {
        curve: 'P-384' as const,
        sigOid: '1.2.840.10045.4.3.3',
        sigHash: 'SHA-384' as const,
        coordBytes: 48,
      },
      {
        curve: 'P-521' as const,
        sigOid: '1.2.840.10045.4.3.4',
        sigHash: 'SHA-512' as const,
        coordBytes: 66,
      },
    ]) {
      const caPair = (await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: cfg.curve },
        true,
        ['sign', 'verify']
      )) as CryptoKeyPair;
      const caSpki = new Uint8Array(
        (await crypto.subtle.exportKey('spki', caPair.publicKey)) as ArrayBuffer
      );
      const caDer = await buildMixedCert({
        subjectCn: `${cfg.curve} IACA`,
        issuerCn: `${cfg.curve} IACA`,
        subjectSpki: caSpki,
        issuerPrivateKey: caPair.privateKey,
        sigOid: cfg.sigOid,
        sigHash: cfg.sigHash,
        coordBytes: cfg.coordBytes,
        isCA: true,
      });
      const dsDer = await buildMixedCert({
        subjectCn: 'P-256 DS',
        issuerCn: `${cfg.curve} IACA`,
        subjectSpki: dsSpki,
        issuerPrivateKey: caPair.privateKey,
        sigOid: cfg.sigOid,
        sigHash: cfg.sigHash,
        coordBytes: cfg.coordBytes,
        isCA: false,
      });

      // Default Authrim profile still rejects non-P-256 curves/algorithms
      expect(() => parseCertificate(caDer)).toThrow();
      expect(() => parseCertificate(dsDer)).toThrow();

      // mdoc profile parses both and verifies the mixed-curve signature
      const parsedCa = parseCertificate(caDer, { profile: 'mdoc' });
      const parsedDs = parseCertificate(dsDer, { profile: 'mdoc' });
      expect(parsedCa.publicKeyCurve).toBe(cfg.curve);
      expect(parsedDs.publicKeyCurve).toBe('P-256');
      expect(await verifyCertificateSignature(parsedCa, parsedCa.publicPoint)).toBe(true);
      expect(await verifyCertificateSignature(parsedDs, parsedCa.publicPoint)).toBe(true);
    }
  });

  it('reconstructs nested SD-JWT disclosures under ordinary objects and preserves Object.prototype claim names', async () => {
    const countryDisclosure = await createDisclosure('country', 'JP');
    const claims = {
      profile: {
        addresses: [
          {
            constructor: 'Smith',
            _sd: [countryDisclosure.hash],
          },
        ],
      },
    };
    const { result, undisclosedCount } = processNestedDisclosures(claims, [countryDisclosure]);
    expect(undisclosedCount).toBe(0);
    const addresses = (result.profile as { addresses: Array<Record<string, unknown>> }).addresses;
    expect(addresses[0].country).toBe('JP');
    expect(Object.prototype.hasOwnProperty.call(addresses[0], 'constructor')).toBe(true);
    expect(addresses[0].constructor).toBe('Smith');

    // Positional array preservation: when element 0 is undisclosed and only element 1 is disclosed,
    // index 1 stays at position 1 and index 0 remains undefined.
    const addr0Disclosure = await createArrayElementDisclosure({ country: 'US' });
    const addr1Disclosure = await createArrayElementDisclosure({ country: 'JP' });
    const positional = processNestedDisclosures(
      {
        addresses: [{ '...': addr0Disclosure.hash }, { '...': addr1Disclosure.hash }],
      },
      [addr1Disclosure],
      { preserveArrayPositions: true }
    );
    const posAddresses = positional.result.addresses as Array<Record<string, unknown> | undefined>;
    expect(posAddresses).toHaveLength(2);
    expect(posAddresses[0]).toBeUndefined();
    expect(posAddresses[1]).toEqual({ country: 'JP' });
  });
});

async function zlibCompress(data: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('deflate');
  const writer = cs.writable.getWriter();
  await writer.write(data);
  await writer.close();
  const reader = cs.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.length;
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

describe('CWT Status List & Identifier List verification', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function makeSelfSignedCert(cn: string) {
    const pair = await generateEs256Pair();
    const certDer = await buildCertificate(
      {
        subject: { commonName: cn },
        issuer: { commonName: cn },
        subjectPublicKey: pair.publicJwk,
        issuerPublicKey: pair.publicJwk,
        isCA: false,
        dnsNames: [cn],
        notBefore: new Date('2026-12-01T00:00:00Z'),
        notAfter: new Date('2027-01-01T00:00:00Z'),
      },
      (tbs) => signEs256Raw(pair.privateKey, tbs)
    );
    return { pair, certDer };
  }

  async function buildStatusListCwtBytes(
    uri: string,
    sub: string,
    signer: { pair: Awaited<ReturnType<typeof generateEs256Pair>>; certDer: Uint8Array },
    includeX5chain: boolean,
    bitstringBytes: Uint8Array
  ): Promise<Uint8Array> {
    const compressed = await zlibCompress(bitstringBytes);
    const claims = new Map<unknown, unknown>([
      [2, sub],
      [4, Math.floor(new Date('2026-12-25T00:00:00Z').getTime() / 1000)],
      [
        65533,
        new Map<unknown, unknown>([
          ['bits', 1],
          ['lst', compressed],
        ]),
      ],
    ]);
    const protectedHeaders = new Map<number, unknown>([[COSE_HEADER_ALG, COSE_ALG_ES256]]);
    if (includeX5chain) {
      protectedHeaders.set(COSE_HEADER_X5CHAIN, signer.certDer);
    }
    const cose = await createCoseSign1({
      protectedHeaders,
      payload: cborEncode(claims),
      sign: (toBeSigned) => signEs256Raw(signer.pair.privateKey, toBeSigned),
    });
    return cborEncode(new CborTag(61, cose));
  }

  it('verifies CWT status list signer authorization, rotation callback, and sub matching', async () => {
    const uri = 'https://issuer.example.com/status/1';
    const credSigner = await makeSelfSignedCert('issuer.example.com');
    const rotatedSigner = await makeSelfSignedCert('issuer.example.com');
    const now = new Date('2026-12-20T00:00:00Z');
    // bit 0 = 0 (valid), bit 1 = 1 (revoked)
    const bits = new Uint8Array([0b00000010]);

    // 1. Same signer cert -> valid (idx 0 = 0, idx 1 = 1)
    const sameBytes = await buildStatusListCwtBytes(uri, uri, credSigner, true, bits);
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(sameBytes, { status: 200 })
    );
    expect(await fetchAndVerifyCwtStatusList(uri, 0, credSigner.certDer, now)).toEqual({
      valid: true,
      status: 0,
    });
    expect(await fetchAndVerifyCwtStatusList(uri, 1, credSigner.certDer, now)).toEqual({
      valid: true,
      status: 1,
    });

    // 2. Rotated signer cert WITHOUT verifyListSignerChain -> rejected
    const rotatedBytes = await buildStatusListCwtBytes(uri, uri, rotatedSigner, true, bits);
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(rotatedBytes, { status: 200 })
    );
    const rejectedNoCb = await fetchAndVerifyCwtStatusList(uri, 0, credSigner.certDer, now);
    expect(rejectedNoCb.valid).toBe(false);

    // 3. Rotated signer cert WITH verifyListSignerChain returning false -> rejected
    const rejectedCbFalse = await fetchAndVerifyCwtStatusList(
      uri,
      0,
      credSigner.certDer,
      now,
      async () => false
    );
    expect(rejectedCbFalse.valid).toBe(false);

    // 4. Rotated signer cert WITH verifyListSignerChain returning true -> accepted
    const acceptedCbTrue = await fetchAndVerifyCwtStatusList(
      uri,
      0,
      credSigner.certDer,
      now,
      async () => true
    );
    expect(acceptedCbTrue).toEqual({ valid: true, status: 0 });

    // 5. Mismatched sub -> rejected
    const wrongSubBytes = await buildStatusListCwtBytes(
      uri,
      'https://issuer.example.com/status/other',
      credSigner,
      true,
      bits
    );
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(wrongSubBytes, { status: 200 })
    );
    const wrongSub = await fetchAndVerifyCwtStatusList(uri, 0, credSigner.certDer, now);
    expect(wrongSub.valid).toBe(false);
    expect(wrongSub.error).toContain('sub');
  });

  it('verifies CWT identifier list signer rotation, sub matching, and container validation', async () => {
    const uri = 'https://issuer.example.com/idlist/1';
    const credSigner = await makeSelfSignedCert('issuer.example.com');
    const rotatedSigner = await makeSelfSignedCert('issuer.example.com');
    const now = new Date('2026-12-20T00:00:00Z');
    const revokedId = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]);
    const validId = new Uint8Array([0x11, 0x22, 0x33, 0x44]);

    const signIdList = async (
      claims: Map<unknown, unknown>,
      signer: typeof credSigner
    ): Promise<Uint8Array> => {
      const protectedHeaders = new Map<number, unknown>([
        [COSE_HEADER_ALG, COSE_ALG_ES256],
        [COSE_HEADER_X5CHAIN, signer.certDer],
      ]);
      const cose = await createCoseSign1({
        protectedHeaders,
        payload: cborEncode(claims),
        sign: (toBeSigned) => signEs256Raw(signer.pair.privateKey, toBeSigned),
      });
      return cborEncode(new CborTag(61, cose));
    };

    const validMap = new Map<unknown, unknown>([
      [2, uri],
      [4, Math.floor(new Date('2026-12-25T00:00:00Z').getTime() / 1000)],
      [
        'identifier_list',
        new Map<unknown, unknown>([['identifiers', new Map<unknown, unknown>([[revokedId, 1]])]]),
      ],
    ]);

    // 1. Valid container, matching signer -> detects revoked vs non-revoked
    const validBytes = await signIdList(validMap, credSigner);
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(validBytes, { status: 200 })
    );
    expect(await fetchAndVerifyCwtIdentifierList(uri, revokedId, credSigner.certDer, now)).toEqual({
      valid: true,
      revoked: true,
    });
    expect(await fetchAndVerifyCwtIdentifierList(uri, validId, credSigner.certDer, now)).toEqual({
      valid: true,
      revoked: false,
    });

    // 2. Rotated signer rejected without callback, accepted with callback
    const rotatedBytes = await signIdList(validMap, rotatedSigner);
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(rotatedBytes, { status: 200 })
    );
    expect(
      (await fetchAndVerifyCwtIdentifierList(uri, validId, credSigner.certDer, now)).valid
    ).toBe(false);
    expect(
      await fetchAndVerifyCwtIdentifierList(uri, validId, credSigner.certDer, now, async () => true)
    ).toEqual({ valid: true, revoked: false });

    // 3. Mismatched sub -> rejected
    const badSubMap = new Map(validMap);
    badSubMap.set(2, 'https://issuer.example.com/idlist/other');
    const badSubBytes = await signIdList(badSubMap, credSigner);
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(badSubBytes, { status: 200 })
    );
    expect(
      (await fetchAndVerifyCwtIdentifierList(uri, validId, credSigner.certDer, now)).valid
    ).toBe(false);

    // 4. Malformed containers (missing identifier_list, scalar value, TTL-only claim 65534) -> rejected
    for (const malformed of [
      new Map<unknown, unknown>([
        [2, uri],
        [65534, 3600],
      ]),
      new Map<unknown, unknown>([
        [2, uri],
        ['identifier_list', 'not-a-container'],
      ]),
      new Map<unknown, unknown>([
        [2, uri],
        ['identifier_list', new Map<unknown, unknown>([['other', 1]])],
      ]),
    ]) {
      const badBytes = await signIdList(malformed, credSigner);
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async () => new Response(badBytes, { status: 200 })
      );
      const res = await fetchAndVerifyCwtIdentifierList(uri, validId, credSigner.certDer, now);
      expect(res.valid).toBe(false);
    }
  });
});
