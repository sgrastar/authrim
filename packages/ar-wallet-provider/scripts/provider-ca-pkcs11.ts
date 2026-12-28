/**
 * Operator CLI for hardware-backed Wallet Provider CA (PKCS#11: SmartCard-HSM, YubiKey PIV,
 * Nitrokey HSM, SoftHSM).
 *
 * Architecture (P-384 CA hierarchy -> short-lived P-256 ES256 leaf):
 *   - Root CA (10 years, P-384 / secp384r1): private key lives exclusively inside the HSM.
 *   - Intermediate CAs (5 years, P-384 / secp384r1): signed by the HSM Root CA (`wallet` and `key`).
 *   - Leaf signers (up to 30 days, P-256 / prime256v1): signed by the P-384 Intermediate CA with
 *     ECDSA-SHA384, uploaded to Cloudflare Worker secrets via `wrangler secret put`.
 *
 * Commands:
 *   tsx scripts/provider-ca-pkcs11.ts init-root-hsm \
 *     --dir <ca-dir> --module <pkcs11.so> --key-id <hex-id> --label production [--org "Authrim"] [--days 3650]
 *
 *   tsx scripts/provider-ca-pkcs11.ts issue-intermediates-hsm \
 *     --dir <ca-dir> --module <pkcs11.so> --key-id <hex-id> --label production [--org "Authrim"] [--days 1825]
 *
 *   tsx scripts/provider-ca-pkcs11.ts pins --dir <ca-dir>
 *
 *   tsx scripts/provider-ca-pkcs11.ts put-secret \
 *     --dir <ca-dir> --purpose wallet|key --env staging|production [--days 30]
 *
 *   tsx scripts/provider-ca-pkcs11.ts put-challenge-key --env staging|production
 *
 * Security notes:
 *   - `<ca-dir>` MUST be outside any git repository and mode 0700.
 *   - Pass the HSM User PIN in the environment variable `HSM_PIN`, so the PIN never appears in
 *     shell history or process arguments. Commands that sign with the card require it.
 *   - Private keys and signer secrets are never printed to stdout/stderr.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  assertOutsideRepo,
  assertPrivateDir,
  MAX_LEAF_DAYS,
  sha256Hex,
  writeSecretFile,
  type Purpose,
} from './provider-ca-lib';

const PURPOSE_NAMES: Record<Purpose, string> = {
  wallet: 'Wallet Attestation CA',
  key: 'Key Attestation CA',
};

const out = (line: string): void => void process.stdout.write(`${line}\n`);

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function need(name: string): string {
  const value = flag(name);
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

function defaultPkcs11Module(): string {
  const candidates = [
    '/opt/homebrew/lib/opensc-pkcs11.so',
    '/usr/local/lib/opensc-pkcs11.so',
    '/usr/lib/x86_64-linux-gnu/opensc-pkcs11.so',
    '/usr/lib/aarch64-linux-gnu/opensc-pkcs11.so',
    '/usr/lib64/opensc-pkcs11.so',
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('Could not find opensc-pkcs11.so; pass --module <path>');
}

function openssl(args: string[], input?: Buffer | string): Buffer {
  return execFileSync('openssl', args, {
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 2 * 1024 * 1024,
  });
}

function pkcs11Tool(modulePath: string, args: string[], input?: Buffer): Buffer {
  const fullArgs = ['--module', modulePath, ...args];
  // The tool reads the PIN from the environment itself: the value is never an argument, where
  // other processes and a failed command's error message would show it.
  // Without a PIN the tool would prompt on the streams that carry the digest in and the
  // signature out, so a login is refused here instead.
  if (fullArgs.includes('--login') && !fullArgs.includes('--pin')) {
    if (!process.env.HSM_PIN) throw new Error('Set HSM_PIN to the HSM User PIN first');
    fullArgs.push('--pin', 'env:HSM_PIN');
  }
  return execFileSync('pkcs11-tool', fullArgs, {
    input,
    stdio: [input ? 'pipe' : 'inherit', 'pipe', 'inherit'],
    maxBuffer: 2 * 1024 * 1024,
  });
}

// ---------------------------------------------------------------------------
// Minimal DER / X.509 v3 builder for ECDSA-SHA384 (P-384) CA certificates
// ---------------------------------------------------------------------------

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

const seq = (...parts: Buffer[]): Buffer => tlv(0x30, Buffer.concat(parts));
const set = (...parts: Buffer[]): Buffer => tlv(0x31, Buffer.concat(parts));
const explicit = (tagNum: number, content: Buffer): Buffer => tlv(0xa0 | tagNum, content);
const bitString = (bytes: Buffer): Buffer => tlv(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
const octets = (bytes: Buffer): Buffer => tlv(0x04, bytes);

function derInt(unsignedBigEndian: Buffer): Buffer {
  let i = 0;
  while (i < unsignedBigEndian.length - 1 && unsignedBigEndian[i] === 0) i += 1;
  const trimmed = unsignedBigEndian.subarray(i);
  const body = (trimmed[0] & 0x80) !== 0 ? Buffer.concat([Buffer.from([0x00]), trimmed]) : trimmed;
  return tlv(0x02, body);
}

function smallInt(n: number): Buffer {
  return tlv(0x02, Buffer.from([n]));
}

function derOid(dotString: string): Buffer {
  const parts = dotString.split('.').map(Number);
  const outBytes: number[] = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let v = parts[i];
    const enc = [v & 0x7f];
    while (v >= 0x80) {
      v >>= 7;
      enc.unshift((v & 0x7f) | 0x80);
    }
    outBytes.push(...enc);
  }
  return tlv(0x06, Buffer.from(outBytes));
}

function utf8Str(text: string): Buffer {
  return tlv(0x0c, Buffer.from(text, 'utf8'));
}

function derName(cn: string, org?: string): Buffer {
  const rdns: Buffer[] = [];
  if (org) rdns.push(set(seq(derOid('2.5.4.10'), utf8Str(org))));
  rdns.push(set(seq(derOid('2.5.4.3'), utf8Str(cn))));
  return seq(...rdns);
}

function derTime(date: Date): Buffer {
  const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
  const y = date.getUTCFullYear();
  const body =
    `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  if (y >= 1950 && y <= 2049) {
    return tlv(0x17, Buffer.from(`${pad(y % 100)}${body}`, 'ascii'));
  }
  return tlv(0x18, Buffer.from(`${pad(y, 4)}${body}`, 'ascii'));
}

function ext(oid: string, critical: boolean, value: Buffer): Buffer {
  return seq(derOid(oid), ...(critical ? [tlv(0x01, Buffer.from([0xff]))] : []), octets(value));
}

/** Extracts the raw uncompressed EC point (0x04 || X || Y) from a SubjectPublicKeyInfo DER. */
function spkiPublicBitStringPayload(spkiDer: Buffer): Buffer {
  // Verify with OpenSSL that this is a valid P-384 SPKI and extract the raw BIT STRING bytes.
  const text = openssl(['pkey', '-pubin', '-inform', 'DER', '-text', '-noout'], spkiDer).toString(
    'utf8'
  );
  if (!text.includes('secp384r1') && !text.includes('P-384')) {
    throw new Error('HSM public key must be ECDSA P-384 (secp384r1)');
  }
  // Last 97 bytes of a P-384 SPKI DER are always the uncompressed point (0x04 || 48B X || 48B Y).
  const point = spkiDer.subarray(spkiDer.length - 97);
  if (point.length !== 97 || point[0] !== 0x04) {
    throw new Error('Unexpected P-384 SPKI encoding');
  }
  return point;
}

function keyIdFromSpki(spkiDer: Buffer): Buffer {
  const point = spkiPublicBitStringPayload(spkiDer);
  return createHash('sha1').update(point).digest();
}

function rawEcdsaToDer(rawSig: Buffer, coordSize: number): Buffer {
  if (rawSig.length !== coordSize * 2) {
    throw new Error(`Expected ${coordSize * 2}-byte raw ECDSA signature, got ${rawSig.length}`);
  }
  const r = rawSig.subarray(0, coordSize);
  const s = rawSig.subarray(coordSize, coordSize * 2);
  return seq(derInt(r), derInt(s));
}

function signTbsWithHsmP384(modulePath: string, keyId: string, tbsDer: Buffer): Buffer {
  const digest = createHash('sha384').update(tbsDer).digest();
  const rawSig = pkcs11Tool(
    modulePath,
    ['--login', '--sign', '--id', keyId, '--mechanism', 'ECDSA'],
    digest
  );
  return rawEcdsaToDer(rawSig, 48);
}

function buildP384CaCertificate(input: {
  subjectCn: string;
  subjectOrg?: string;
  issuerCn: string;
  issuerOrg?: string;
  subjectSpkiDer: Buffer;
  issuerSpkiDer: Buffer;
  pathLen: number;
  days: number;
  sign: (tbsDer: Buffer) => Buffer;
}): Buffer {
  const now = new Date();
  const notBefore = new Date(now.getTime() - 5 * 60_000);
  const notAfter = new Date(now.getTime() + input.days * 86_400_000);
  const serialBytes = randomBytes(16);
  serialBytes[0] = (serialBytes[0] & 0x7f) | 0x10; // positive, non-zero MSB
  const algId = seq(derOid('1.2.840.10045.4.3.3')); // ecdsa-with-SHA384
  const ski = keyIdFromSpki(input.subjectSpkiDer);
  const aki = keyIdFromSpki(input.issuerSpkiDer);

  const extensions = seq(
    ext('2.5.29.19', true, seq(tlv(0x01, Buffer.from([0xff])), smallInt(input.pathLen))),
    ext('2.5.29.15', true, tlv(0x03, Buffer.from([0x01, 0x06]))), // keyCertSign | cRLSign
    ext('2.5.29.14', false, octets(ski)),
    ext('2.5.29.35', false, seq(tlv(0x80, aki)))
  );

  const tbs = seq(
    explicit(0, smallInt(2)), // v3
    derInt(serialBytes),
    algId,
    derName(input.issuerCn, input.issuerOrg),
    seq(derTime(notBefore), derTime(notAfter)),
    derName(input.subjectCn, input.subjectOrg),
    input.subjectSpkiDer,
    explicit(3, extensions)
  );

  const sigDer = input.sign(tbs);
  return seq(tbs, algId, bitString(sigDer));
}

function derToPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64').replace(/(.{64})/gu, '$1\n');
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

function pemToDer(pemPath: string): Buffer {
  return openssl(['x509', '-in', pemPath, '-outform', 'DER']);
}

function putWranglerSecret(name: string, value: string, env: string): void {
  if (env !== 'staging' && env !== 'production') {
    throw new Error('--env must be staging or production');
  }
  execFileSync('npx', ['wrangler', 'secret', 'put', name, '--env', env], {
    input: value,
    env: { ...process.env, WRANGLER_LOG_SANITIZE: 'true', WRANGLER_WRITE_LOGS: 'false' },
    stdio: ['pipe', 'ignore', 'inherit'],
  });
  out(`secret ${name} set for ${env}`);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const command = process.argv[2];

if (command === 'init-root-hsm') {
  const dir = resolve(need('dir'));
  const modulePath = flag('module') ?? defaultPkcs11Module();
  const keyId = need('key-id');
  const label = need('label');
  const org = flag('org') ?? 'Authrim';
  const days = Number(flag('days') ?? '3650');

  assertOutsideRepo(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertPrivateDir(dir);
  const rootPemPath = join(dir, 'root.pem');
  if (existsSync(rootPemPath)) throw new Error(`root.pem already exists in ${dir}`);

  const rootSpkiDer = pkcs11Tool(modulePath, ['--read-object', '--type', 'pubkey', '--id', keyId]);
  const rootCn = `${org} Wallet Provider Root (${label})`;
  const rootCertDer = buildP384CaCertificate({
    subjectCn: rootCn,
    subjectOrg: org,
    issuerCn: rootCn,
    issuerOrg: org,
    subjectSpkiDer: rootSpkiDer,
    issuerSpkiDer: rootSpkiDer,
    pathLen: 1,
    days,
    sign: (tbs) => signTbsWithHsmP384(modulePath, keyId, tbs),
  });

  writeSecretFile(rootPemPath, derToPem('CERTIFICATE', rootCertDer));
  // Self-verify with OpenSSL
  openssl(['verify', '-CAfile', rootPemPath, rootPemPath]);
  out(`root.pem written to ${rootPemPath}`);
  out(`ROOT_SHA256=${sha256Hex(rootCertDer)}`);
  out(`WALLET_PROVIDER_ROOT_1=${rootCertDer.toString('base64')}`);
} else if (command === 'issue-intermediates-hsm') {
  const dir = resolve(need('dir'));
  const modulePath = flag('module') ?? defaultPkcs11Module();
  const keyId = need('key-id');
  const label = need('label');
  const org = flag('org') ?? 'Authrim';
  const days = Number(flag('days') ?? '1825');

  assertOutsideRepo(dir);
  assertPrivateDir(dir);
  const rootPemPath = join(dir, 'root.pem');
  if (!existsSync(rootPemPath)) throw new Error('Run init-root-hsm first');
  if (!process.env.HSM_PIN) throw new Error('Set HSM_PIN to the HSM User PIN first');

  const rootSpkiDer = pkcs11Tool(modulePath, ['--read-object', '--type', 'pubkey', '--id', keyId]);
  const rootCn = `${org} Wallet Provider Root (${label})`;

  for (const purpose of ['wallet', 'key'] as const) {
    const interKeyPath = join(dir, `${purpose}-intermediate.key`);
    const interPemPath = join(dir, `${purpose}-intermediate.pem`);
    // A purpose issued by an earlier run is kept, so a run that failed half way can be repeated.
    if (existsSync(interKeyPath) && existsSync(interPemPath)) {
      out(`${purpose}-intermediate already exists in ${dir}; kept`);
      continue;
    }
    if (existsSync(interKeyPath) || existsSync(interPemPath)) {
      throw new Error(`${purpose}-intermediate is incomplete in ${dir}; remove its files first`);
    }
    const interKeyPem = openssl([
      'genpkey',
      '-algorithm',
      'EC',
      '-pkeyopt',
      'ec_paramgen_curve:P-384',
    ]);
    writeSecretFile(interKeyPath, interKeyPem);
    let interCertDer: Buffer;
    try {
      interCertDer = issueIntermediate(interKeyPath, interPemPath, purpose);
    } catch (error) {
      // Nothing of a failed issuance stays behind: the key was never certified.
      rmSync(interKeyPath, { force: true });
      rmSync(interPemPath, { force: true });
      throw error;
    }
    out(`${purpose.toUpperCase()}_INTERMEDIATE_SHA256=${sha256Hex(interCertDer)}`);
    out(`${purpose.toUpperCase()}_INTERMEDIATE_CERT=${interCertDer.toString('base64')}`);
  }

  function issueIntermediate(interKeyPath: string, interPemPath: string, purpose: Purpose): Buffer {
    const interSpkiDer = openssl(['pkey', '-in', interKeyPath, '-pubout', '-outform', 'DER']);
    const interCertDer = buildP384CaCertificate({
      subjectCn: `${org} ${PURPOSE_NAMES[purpose]} (${label})`,
      subjectOrg: org,
      issuerCn: rootCn,
      issuerOrg: org,
      subjectSpkiDer: interSpkiDer,
      issuerSpkiDer: rootSpkiDer,
      pathLen: 0,
      days,
      sign: (tbs) => signTbsWithHsmP384(modulePath, keyId, tbs),
    });
    writeSecretFile(interPemPath, derToPem('CERTIFICATE', interCertDer));
    openssl(['verify', '-CAfile', rootPemPath, interPemPath]);
    return interCertDer;
  }
} else if (command === 'pins') {
  const dir = resolve(need('dir'));
  assertPrivateDir(dir);
  const rootDer = pemToDer(join(dir, 'root.pem'));
  out(`ROOT_SHA256=${sha256Hex(rootDer)}`);
  out(`WALLET_PROVIDER_ROOT_1=${rootDer.toString('base64')}`);
  for (const purpose of ['wallet', 'key'] as const) {
    const interDer = pemToDer(join(dir, `${purpose}-intermediate.pem`));
    out(`${purpose.toUpperCase()}_INTERMEDIATE_SHA256=${sha256Hex(interDer)}`);
    out(`${purpose.toUpperCase()}_INTERMEDIATE_CERT=${interDer.toString('base64')}`);
  }
} else if (command === 'put-secret') {
  const dir = resolve(need('dir'));
  const purpose = need('purpose') as Purpose;
  if (purpose !== 'wallet' && purpose !== 'key') {
    throw new Error('--purpose must be wallet or key');
  }
  const env = need('env');
  const days = Number(flag('days') ?? String(MAX_LEAF_DAYS));
  if (!Number.isInteger(days) || days < 1 || days > MAX_LEAF_DAYS) {
    throw new Error(`--days must be 1..${MAX_LEAF_DAYS}`);
  }
  const org = flag('org') ?? 'Authrim';

  assertOutsideRepo(dir);
  assertPrivateDir(dir);
  const rootPemPath = join(dir, 'root.pem');
  const interKeyPath = join(dir, `${purpose}-intermediate.key`);
  const interPemPath = join(dir, `${purpose}-intermediate.pem`);
  if (!existsSync(interKeyPath) || !existsSync(interPemPath)) {
    throw new Error('Intermediate CA files not found; run issue-intermediates-hsm first');
  }

  // The leaf is signed with the hash that goes with the intermediate's curve: the signer accepts
  // P-256 with SHA-256 and P-384 with SHA-384, and no other pairing.
  const interText = openssl(['x509', '-in', interPemPath, '-noout', '-text']).toString('utf8');
  const leafSignatureHash = /ASN1 OID: secp384r1/.test(interText)
    ? '-sha384'
    : /ASN1 OID: prime256v1/.test(interText)
      ? '-sha256'
      : undefined;
  if (!leafSignatureHash) throw new Error('The intermediate CA key must be P-256 or P-384');

  const work = join(dir, `.leaf-${randomBytes(4).toString('hex')}`);
  mkdirSync(work, { mode: 0o700 });
  try {
    const leafKeyPath = join(work, 'leaf.key');
    const leafPemPath = join(work, 'leaf.pem');
    const extPath = join(work, 'ext.cnf');
    writeSecretFile(
      leafKeyPath,
      openssl(['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256'])
    );
    const csrPem = openssl([
      'req',
      '-new',
      '-key',
      leafKeyPath,
      '-subj',
      `/O=${org}/CN=${org} ${PURPOSE_NAMES[purpose]} leaf`,
      '-sha256',
    ]);
    writeFileSync(
      extPath,
      'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\n',
      { mode: 0o600 }
    );
    const serialHex = `0x1${randomBytes(15).toString('hex')}`;
    const leafCertPem = openssl(
      [
        'x509',
        '-req',
        '-CA',
        interPemPath,
        '-CAkey',
        interKeyPath,
        leafSignatureHash,
        '-days',
        String(days),
        '-set_serial',
        serialHex,
        '-extfile',
        extPath,
      ],
      csrPem
    );
    writeSecretFile(leafPemPath, leafCertPem);
    // Verify the full chain (root -> intermediate -> P-256 leaf)
    openssl(['verify', '-CAfile', rootPemPath, '-untrusted', interPemPath, leafPemPath]);

    const pkcs8Der = openssl([
      'pkcs8',
      '-topk8',
      '-nocrypt',
      '-in',
      leafKeyPath,
      '-outform',
      'DER',
    ]);
    const leafDer = pemToDer(leafPemPath);
    const interDer = pemToDer(interPemPath);
    const secretJson = JSON.stringify({
      privateKeyPkcs8: pkcs8Der.toString('base64'),
      chain: [leafDer.toString('base64'), interDer.toString('base64')],
    });
    putWranglerSecret(
      purpose === 'wallet' ? 'WALLET_ATTESTATION_SIGNER' : 'KEY_ATTESTATION_SIGNER',
      secretJson,
      env
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
} else if (command === 'put-challenge-key') {
  putWranglerSecret('CHALLENGE_HMAC_KEY', randomBytes(32).toString('base64'), need('env'));
} else {
  out('commands: init-root-hsm | issue-intermediates-hsm | pins | put-secret | put-challenge-key');
  process.exitCode = 1;
}
