import {
  CompactEncrypt,
  CompactSign,
  compactDecrypt,
  compactVerify,
  importJWK,
  importPKCS8,
  type JWK,
} from 'jose';
import {
  PORTABLE_KEY_PURPOSES,
  tombstonePriorStates,
  type PortableKeyPurpose,
} from './key-manager-key-transitions';

export type PortableKeyStatus = 'active' | 'overlap' | 'revoked';
export type PortableECAlgorithm = 'ES256' | 'ES384' | 'ES512';

export interface PortableRsaKey {
  kid: string;
  publicJWK: JWK;
  privatePEM: string;
  createdAt: number;
  status: PortableKeyStatus;
  certificatePEM?: string;
  certificateCreatedAt?: number;
  certificateSha256Thumbprint?: string;
  expiresAt?: number;
  revokedAt?: number;
  revokedReason?: string;
}

export interface PortableEcKey {
  kid: string;
  algorithm: PortableECAlgorithm;
  curve: 'P-256' | 'P-384' | 'P-521';
  publicJWK: JWK;
  privatePEM: string;
  createdAt: number;
  status: PortableKeyStatus;
  expiresAt?: number;
  revokedAt?: number;
  revokedReason?: string;
}

/** Public half of a normally retired EC key, kept so long-lived credentials keep verifying. */
export interface PortableRetiredPublicKey {
  kid: string;
  algorithm: PortableECAlgorithm;
  publicJWK: JWK;
  retiredAt: number;
  retainUntil: number;
}

/** States a deleted key can have been in; which ones a purpose allows follows its transitions. */
export type PortableTombstonePriorState = 'overlap' | 'revoked' | 'retained_public_key';

/**
 * What is left of a deleted key: enough to tell that the kid existed, under which purpose and
 * with which public key, so a later snapshot cannot bring the kid back. Holds no key material.
 */
export interface PortableKeyTombstone {
  kid: string;
  purpose: PortableKeyPurpose;
  /** RFC 7638 SHA-256 thumbprint of the public JWK, base64url. */
  jwkThumbprint: string;
  deletedAt: number;
  priorState: PortableTombstonePriorState;
}

interface RotationConfig {
  rotationIntervalDays: number;
  retentionPeriodDays: number;
}

interface PortableSecretVersion {
  kid: string;
  value: string;
  createdAt: number;
}

interface PortableSecret {
  secretRef: string;
  active: PortableSecretVersion;
  previous?: PortableSecretVersion;
  updatedAt: number;
}

export interface KeyManagerTenantBackupSnapshot {
  kind: 'authrim.key_manager_tenant_backup.v1';
  version: 1;
  /**
   * Grows on every key state change. Absent means 0: the normalized form omits 0 so snapshots
   * written before revisions keep their exact bytes.
   */
  revision?: number;
  /** Deleted keys of every purpose. Absent means none; the normalized form omits an empty list. */
  tombstones?: PortableKeyTombstone[];
  rsa: {
    keys: PortableRsaKey[];
    activeKeyId: string | null;
    config: RotationConfig;
    lastRotation: number | null;
    secrets: Record<string, PortableSecret>;
  };
  vcEc: {
    keys: PortableEcKey[];
    activeKeyIds: Record<PortableECAlgorithm, string | null>;
    config: RotationConfig;
    lastRotation: number | null;
    /** Absent in snapshots made before public-key retention. */
    retiredPublicKeys?: PortableRetiredPublicKey[];
  };
  oidcEs256: {
    keys: PortableEcKey[];
    activeKeyId: string | null;
    config: RotationConfig;
    lastRotation: number | null;
  };
  oidcPs256: {
    keys: PortableRsaKey[];
    activeKeyId: string | null;
    config: RotationConfig;
    lastRotation: number | null;
  };
  /** RSA-OAEP-256 keys apps encrypt request objects to. Absent in snapshots made before them. */
  requestObjectEnc: {
    keys: PortableRsaKey[];
    activeKeyId: string | null;
    config: RotationConfig;
    lastRotation: number | null;
  };
}

/** The algorithm of the request object encryption keys (key management, RFC 7518 4.3). */
const REQUEST_OBJECT_ENC_ALG = 'RSA-OAEP-256';

const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
export const MAX_KEYS_PER_STATE = 128;
/** Public halves retained for 365 days after normal rotation; matches KeyManager's own cap. */
export const MAX_RETIRED_PUBLIC_KEYS = 1024;
/** Tombstones are counted per purpose, apart from the keys and retained public keys. */
export const MAX_TOMBSTONES_PER_PURPOSE = 128;
export const MAX_PORTABLE_SECRETS = 256;
const SECRET_REF = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;
const JWK_THUMBPRINT = /^[A-Za-z0-9_-]{43}$/u;

export function isPortableSecretRef(secretRef: string): boolean {
  return (
    SECRET_REF.test(secretRef) && !['__proto__', 'constructor', 'prototype'].includes(secretRef)
  );
}

function invalid(): never {
  throw new Error('backup_key_manager_snapshot_invalid');
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = []
) {
  const allowed = new Set([...required, ...optional]);
  if (
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => !allowed.has(key))
  )
    invalid();
}

function string(value: unknown, max = 256): string {
  if (typeof value !== 'string' || !value || new TextEncoder().encode(value).length > max)
    invalid();
  return value;
}

function optionalString(value: unknown, max = 4096): string | undefined {
  return value === undefined ? undefined : string(value, max);
}

function timestamp(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) invalid();
  return value as number;
}

function optionalTimestamp(value: unknown): number | undefined {
  return value === undefined ? undefined : timestamp(value);
}

function nullableTimestamp(value: unknown): number | null {
  return value === null ? null : timestamp(value);
}

function status(value: unknown): PortableKeyStatus {
  if (!['active', 'overlap', 'revoked'].includes(value as string)) invalid();
  return value as PortableKeyStatus;
}

function rotationConfig(value: unknown): RotationConfig {
  const source = object(value);
  exactKeys(source, ['rotationIntervalDays', 'retentionPeriodDays']);
  const rotationIntervalDays = timestamp(source.rotationIntervalDays);
  const retentionPeriodDays = timestamp(source.retentionPeriodDays);
  if (rotationIntervalDays < 1 || rotationIntervalDays > 3650 || retentionPeriodDays > 3650)
    invalid();
  return { rotationIntervalDays, retentionPeriodDays };
}

function jwk(value: unknown, kid: string, algorithm: string, curve?: string): JWK {
  const source = object(value) as JWK;
  if (
    source.kid !== kid ||
    source.use !== (algorithm === REQUEST_OBJECT_ENC_ALG ? 'enc' : 'sig') ||
    source.alg !== algorithm ||
    (curve ? source.kty !== 'EC' || source.crv !== curve : source.kty !== 'RSA') ||
    'd' in source
  )
    invalid();
  return structuredClone(source);
}

function commonKey(
  value: unknown,
  additionalRequired: readonly string[],
  additionalOptional: readonly string[] = []
) {
  const source = object(value);
  exactKeys(
    source,
    ['kid', 'privatePEM', 'publicJWK', 'createdAt', 'status', ...additionalRequired],
    ['expiresAt', 'revokedAt', 'revokedReason', ...additionalOptional]
  );
  const kid = string(source.kid);
  const privatePEM = string(source.privatePEM, 64 * 1024);
  if (
    !privatePEM.startsWith('-----BEGIN PRIVATE KEY-----') ||
    !privatePEM.includes('-----END PRIVATE KEY-----')
  )
    invalid();
  const result = {
    kid,
    privatePEM,
    createdAt: timestamp(source.createdAt),
    status: status(source.status),
    expiresAt: optionalTimestamp(source.expiresAt),
    revokedAt: optionalTimestamp(source.revokedAt),
    revokedReason: optionalString(source.revokedReason, 2048),
  };
  if (result.status === 'revoked' && result.revokedAt === undefined) invalid();
  return { source, result };
}

function rsaKey(
  value: unknown,
  algorithm: 'RS256' | 'PS256' | typeof REQUEST_OBJECT_ENC_ALG
): PortableRsaKey {
  const { source, result } = commonKey(
    value,
    [],
    ['certificatePEM', 'certificateCreatedAt', 'certificateSha256Thumbprint']
  );
  const certificatePEM = optionalString(source.certificatePEM, 32 * 1024);
  if (
    certificatePEM &&
    (!certificatePEM.startsWith('-----BEGIN CERTIFICATE-----') ||
      !certificatePEM.includes('-----END CERTIFICATE-----'))
  )
    invalid();
  return {
    ...result,
    publicJWK: jwk(source.publicJWK, result.kid, algorithm),
    certificatePEM,
    certificateCreatedAt: optionalTimestamp(source.certificateCreatedAt),
    certificateSha256Thumbprint: optionalString(source.certificateSha256Thumbprint, 256),
  };
}

const curves: Record<PortableECAlgorithm, PortableEcKey['curve']> = {
  ES256: 'P-256',
  ES384: 'P-384',
  ES512: 'P-521',
};

function ecKey(value: unknown, requiredAlgorithm?: PortableECAlgorithm): PortableEcKey {
  const { source, result } = commonKey(value, ['algorithm', 'curve']);
  const algorithm = source.algorithm as PortableECAlgorithm;
  if (!Object.hasOwn(curves, algorithm) || (requiredAlgorithm && algorithm !== requiredAlgorithm))
    invalid();
  const curve = curves[algorithm];
  if (source.curve !== curve) invalid();
  return {
    ...result,
    algorithm,
    curve,
    publicJWK: jwk(source.publicJWK, result.kid, algorithm, curve),
  };
}

function retiredPublicKey(value: unknown): PortableRetiredPublicKey {
  const source = object(value);
  exactKeys(source, ['kid', 'algorithm', 'publicJWK', 'retiredAt', 'retainUntil']);
  const kid = string(source.kid);
  const algorithm = source.algorithm as PortableECAlgorithm;
  if (!Object.hasOwn(curves, algorithm)) invalid();
  const retiredAt = timestamp(source.retiredAt);
  const retainUntil = timestamp(source.retainUntil);
  if (retainUntil < retiredAt) invalid();
  return {
    kid,
    algorithm,
    publicJWK: jwk(source.publicJWK, kid, algorithm, curves[algorithm]),
    retiredAt,
    retainUntil,
  };
}

async function verifyPair(key: PortableRsaKey | PortableEcKey, algorithm: string): Promise<void> {
  if (algorithm === REQUEST_OBJECT_ENC_ALG) return verifyEncryptionPair(key);
  try {
    const privateKey = await importPKCS8(key.privatePEM, algorithm);
    const publicKey = await importJWK(key.publicJWK, algorithm);
    if (publicKey instanceof Uint8Array) invalid();
    const token = await new CompactSign(new TextEncoder().encode('authrim-backup-key-check'))
      .setProtectedHeader({ alg: algorithm, kid: key.kid })
      .sign(privateKey);
    await compactVerify(token, publicKey, { algorithms: [algorithm] });
  } catch {
    invalid();
  }
}

/** An encryption key pair: what its public key encrypts, its private key decrypts. */
async function verifyEncryptionPair(key: PortableRsaKey | PortableEcKey): Promise<void> {
  try {
    const privateKey = await importPKCS8(key.privatePEM, REQUEST_OBJECT_ENC_ALG);
    const publicKey = await importJWK(key.publicJWK, REQUEST_OBJECT_ENC_ALG);
    if (publicKey instanceof Uint8Array) invalid();
    const plaintext = 'authrim-backup-key-check';
    const token = await new CompactEncrypt(new TextEncoder().encode(plaintext))
      .setProtectedHeader({ alg: REQUEST_OBJECT_ENC_ALG, enc: 'A256GCM', kid: key.kid })
      .encrypt(publicKey);
    const decrypted = await compactDecrypt(token, privateKey, {
      keyManagementAlgorithms: [REQUEST_OBJECT_ENC_ALG],
    });
    if (new TextDecoder().decode(decrypted.plaintext) !== plaintext) invalid();
  } catch {
    invalid();
  }
}

function assertActive(
  keys: readonly { kid: string; status: PortableKeyStatus }[],
  active: unknown
) {
  const activeKeyId = active === null ? null : string(active);
  const activeKeys = keys.filter((key) => key.status === 'active');
  if (
    (activeKeyId === null && activeKeys.length !== 0) ||
    (activeKeyId !== null &&
      (activeKeys.length !== 1 ||
        activeKeys[0].kid !== activeKeyId ||
        !keys.some((k) => k.kid === activeKeyId)))
  )
    invalid();
  return activeKeyId;
}

function keyArray<T>(
  value: unknown,
  read: (item: unknown) => T & { kid: string },
  maxKeys = MAX_KEYS_PER_STATE
): T[] {
  if (!Array.isArray(value) || value.length > maxKeys) invalid();
  const keys = value.map(read);
  if (new Set(keys.map(({ kid }) => kid)).size !== keys.length) invalid();
  return keys;
}

function secretVersion(value: unknown): PortableSecretVersion {
  const source = object(value);
  exactKeys(source, ['kid', 'value', 'createdAt']);
  return {
    kid: string(source.kid),
    value: string(source.value, 128 * 1024),
    createdAt: timestamp(source.createdAt),
  };
}

function secrets(value: unknown): Record<string, PortableSecret> {
  const source = object(value);
  const entries = Object.entries(source);
  if (entries.length > MAX_PORTABLE_SECRETS) invalid();
  return Object.fromEntries(
    entries.map(([secretRef, raw]) => {
      if (!isPortableSecretRef(secretRef)) invalid();
      const record = object(raw);
      exactKeys(record, ['secretRef', 'active', 'updatedAt'], ['previous']);
      const active = secretVersion(record.active);
      const previous = record.previous === undefined ? undefined : secretVersion(record.previous);
      if (record.secretRef !== secretRef || previous?.kid === active.kid) invalid();
      return [
        secretRef,
        {
          secretRef,
          active,
          previous,
          updatedAt: timestamp(record.updatedAt),
        },
      ];
    })
  );
}

function tombstone(value: unknown): PortableKeyTombstone {
  const source = object(value);
  exactKeys(source, ['kid', 'purpose', 'jwkThumbprint', 'deletedAt', 'priorState']);
  const purpose = source.purpose as PortableKeyPurpose;
  if (!PORTABLE_KEY_PURPOSES.includes(purpose)) invalid();
  const jwkThumbprint = string(source.jwkThumbprint);
  if (!JWK_THUMBPRINT.test(jwkThumbprint)) invalid();
  const priorState = source.priorState as PortableTombstonePriorState;
  if (!(tombstonePriorStates(purpose) as string[]).includes(priorState)) invalid();
  return {
    kid: string(source.kid),
    purpose,
    jwkThumbprint,
    deletedAt: timestamp(source.deletedAt),
    priorState,
  };
}

/**
 * Tombstones: at most MAX_TOMBSTONES_PER_PURPOSE per purpose, one per kid within a purpose, and
 * never a kid the same purpose still holds as a key or a retained public key.
 */
function tombstones(
  value: unknown,
  liveKids: Record<PortableKeyPurpose, ReadonlySet<string>>
): PortableKeyTombstone[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_TOMBSTONES_PER_PURPOSE * PORTABLE_KEY_PURPOSES.length
  )
    invalid();
  const result = value.map(tombstone);
  for (const purpose of PORTABLE_KEY_PURPOSES) {
    const kids = result.filter((item) => item.purpose === purpose).map(({ kid }) => kid);
    if (
      kids.length > MAX_TOMBSTONES_PER_PURPOSE ||
      new Set(kids).size !== kids.length ||
      kids.some((kid) => liveKids[purpose].has(kid))
    )
      invalid();
  }
  return result;
}

/**
 * Validate shape, state invariants and every public/private signing key pair.
 *
 * Accepts only the format without `revision` and `tombstones`, and rejects snapshots that carry
 * them: the Durable Object import path persists the per-purpose states only, so it would drop
 * those fields silently. That path switches to the extended entry point once it can persist them.
 */
export async function normalizeKeyManagerTenantBackupSnapshot(
  input: unknown
): Promise<KeyManagerTenantBackupSnapshot> {
  return normalizeSnapshot(input, false);
}

/**
 * Like `normalizeKeyManagerTenantBackupSnapshot`, but also accepts the optional `revision` and
 * `tombstones`. A snapshot without them normalizes to the same bytes as the base entry point.
 */
export async function normalizeExtendedKeyManagerTenantBackupSnapshot(
  input: unknown
): Promise<KeyManagerTenantBackupSnapshot> {
  return normalizeSnapshot(input, true);
}

async function normalizeSnapshot(
  input: unknown,
  extended: boolean
): Promise<KeyManagerTenantBackupSnapshot> {
  let encoded: string;
  try {
    encoded = JSON.stringify(input);
  } catch {
    return invalid();
  }
  if (!encoded || new TextEncoder().encode(encoded).length > MAX_SNAPSHOT_BYTES) invalid();
  const source = object(input);
  exactKeys(
    source,
    ['kind', 'version', 'rsa', 'vcEc', 'oidcEs256', 'oidcPs256'],
    extended ? ['requestObjectEnc', 'revision', 'tombstones'] : ['requestObjectEnc']
  );
  if (source.kind !== 'authrim.key_manager_tenant_backup.v1' || source.version !== 1) invalid();
  const rsaSource = object(source.rsa);
  const vcSource = object(source.vcEc);
  const oidcEsSource = object(source.oidcEs256);
  const oidcPsSource = object(source.oidcPs256);
  const requestObjectEncSource =
    source.requestObjectEnc === undefined ? emptyPurposeState() : object(source.requestObjectEnc);
  exactKeys(rsaSource, ['keys', 'activeKeyId', 'config', 'lastRotation', 'secrets']);
  exactKeys(vcSource, ['keys', 'activeKeyIds', 'config', 'lastRotation'], ['retiredPublicKeys']);
  exactKeys(oidcEsSource, ['keys', 'activeKeyId', 'config', 'lastRotation']);
  exactKeys(oidcPsSource, ['keys', 'activeKeyId', 'config', 'lastRotation']);
  exactKeys(requestObjectEncSource, ['keys', 'activeKeyId', 'config', 'lastRotation']);
  const rsaKeys = keyArray(rsaSource.keys, (key) => rsaKey(key, 'RS256'));
  const vcKeys = keyArray(vcSource.keys, (key) => ecKey(key));
  const oidcEsKeys = keyArray(oidcEsSource.keys, (key) => ecKey(key, 'ES256'));
  const oidcPsKeys = keyArray(oidcPsSource.keys, (key) => rsaKey(key, 'PS256'));
  const requestObjectEncKeys = keyArray(requestObjectEncSource.keys, (key) =>
    rsaKey(key, REQUEST_OBJECT_ENC_ALG)
  );
  const retiredPublicKeys =
    vcSource.retiredPublicKeys === undefined
      ? undefined
      : keyArray(vcSource.retiredPublicKeys, retiredPublicKey, MAX_RETIRED_PUBLIC_KEYS);
  if (retiredPublicKeys?.some(({ kid }) => vcKeys.some((key) => key.kid === kid))) invalid();
  const revision = source.revision === undefined ? 0 : timestamp(source.revision);
  const kidsOf = (keys: readonly { kid: string }[]) => new Set(keys.map(({ kid }) => kid));
  const tombstoneList =
    source.tombstones === undefined
      ? []
      : tombstones(source.tombstones, {
          rsa: kidsOf(rsaKeys),
          vcEc: kidsOf([...vcKeys, ...(retiredPublicKeys ?? [])]),
          oidcEs256: kidsOf(oidcEsKeys),
          oidcPs256: kidsOf(oidcPsKeys),
          requestObjectEnc: kidsOf(requestObjectEncKeys),
        });
  const vcActiveSource = object(vcSource.activeKeyIds);
  exactKeys(vcActiveSource, ['ES256', 'ES384', 'ES512']);
  const vcActive = Object.fromEntries(
    (Object.keys(curves) as PortableECAlgorithm[]).map((algorithm) => [
      algorithm,
      assertActive(
        vcKeys.filter((key) => key.algorithm === algorithm),
        vcActiveSource[algorithm]
      ),
    ])
  ) as Record<PortableECAlgorithm, string | null>;
  await Promise.all([
    ...rsaKeys.map((key) => verifyPair(key, 'RS256')),
    ...vcKeys.map((key) => verifyPair(key, key.algorithm)),
    ...oidcEsKeys.map((key) => verifyPair(key, 'ES256')),
    ...oidcPsKeys.map((key) => verifyPair(key, 'PS256')),
    ...requestObjectEncKeys.map((key) => verifyPair(key, REQUEST_OBJECT_ENC_ALG)),
  ]);
  return {
    kind: 'authrim.key_manager_tenant_backup.v1',
    version: 1,
    rsa: {
      keys: rsaKeys,
      activeKeyId: assertActive(rsaKeys, rsaSource.activeKeyId),
      config: rotationConfig(rsaSource.config),
      lastRotation: nullableTimestamp(rsaSource.lastRotation),
      secrets: secrets(rsaSource.secrets ?? {}),
    },
    vcEc: {
      keys: vcKeys,
      activeKeyIds: vcActive,
      config: rotationConfig(vcSource.config),
      lastRotation: nullableTimestamp(vcSource.lastRotation),
      ...(retiredPublicKeys ? { retiredPublicKeys } : {}),
    },
    oidcEs256: {
      keys: oidcEsKeys,
      activeKeyId: assertActive(oidcEsKeys, oidcEsSource.activeKeyId),
      config: rotationConfig(oidcEsSource.config),
      lastRotation: nullableTimestamp(oidcEsSource.lastRotation),
    },
    oidcPs256: {
      keys: oidcPsKeys,
      activeKeyId: assertActive(oidcPsKeys, oidcPsSource.activeKeyId),
      config: rotationConfig(oidcPsSource.config),
      lastRotation: nullableTimestamp(oidcPsSource.lastRotation),
    },
    requestObjectEnc: {
      keys: requestObjectEncKeys,
      activeKeyId: assertActive(requestObjectEncKeys, requestObjectEncSource.activeKeyId),
      config: rotationConfig(requestObjectEncSource.config),
      lastRotation: nullableTimestamp(requestObjectEncSource.lastRotation),
    },
    // Appended only when set, so a snapshot without them keeps its exact JSON bytes.
    ...(revision > 0 ? { revision } : {}),
    ...(tombstoneList.length > 0 ? { tombstones: tombstoneList } : {}),
  };
}

function emptyPurposeState(): Record<string, unknown> {
  return {
    keys: [],
    activeKeyId: null,
    config: { rotationIntervalDays: 90, retentionPeriodDays: 30 },
    lastRotation: null,
  };
}

export function keyManagerTenantBackupSnapshotIsEmpty(
  snapshot: KeyManagerTenantBackupSnapshot
): boolean {
  return (
    snapshot.rsa.keys.length === 0 &&
    Object.keys(snapshot.rsa.secrets).length === 0 &&
    snapshot.vcEc.keys.length === 0 &&
    snapshot.oidcEs256.keys.length === 0 &&
    snapshot.oidcPs256.keys.length === 0 &&
    snapshot.requestObjectEnc.keys.length === 0
  );
}

export function emptyKeyManagerTenantBackupSnapshot(): KeyManagerTenantBackupSnapshot {
  const config = { rotationIntervalDays: 90, retentionPeriodDays: 30 };
  return {
    kind: 'authrim.key_manager_tenant_backup.v1',
    version: 1,
    rsa: { keys: [], activeKeyId: null, config: { ...config }, lastRotation: null, secrets: {} },
    vcEc: {
      keys: [],
      activeKeyIds: { ES256: null, ES384: null, ES512: null },
      config: { ...config },
      lastRotation: null,
    },
    oidcEs256: { keys: [], activeKeyId: null, config: { ...config }, lastRotation: null },
    oidcPs256: { keys: [], activeKeyId: null, config: { ...config }, lastRotation: null },
    requestObjectEnc: { keys: [], activeKeyId: null, config: { ...config }, lastRotation: null },
  };
}

export function keyManagerTenantBackupSnapshotsEqual(
  left: KeyManagerTenantBackupSnapshot,
  right: KeyManagerTenantBackupSnapshot
): boolean {
  return stableJson(left) === stableJson(right);
}

/**
 * SHA-256 (lowercase hex) of the canonical JSON of a normalized snapshot, revision and tombstones
 * included. Used to detect a concurrent change before replacing a snapshot. A revision of 0 and
 * an empty tombstone list hash the same as when they are absent.
 */
export async function keyManagerTenantBackupSnapshotDigest(
  snapshot: KeyManagerTenantBackupSnapshot
): Promise<string> {
  const canonical = {
    ...snapshot,
    revision: snapshot.revision ? snapshot.revision : undefined,
    tombstones: snapshot.tombstones?.length ? snapshot.tombstones : undefined,
  };
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(canonicalSnapshotJson(canonical))
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Canonical JSON for values compared across runtimes (Workers and Node): object keys sorted by
 * UTF-16 code units, never by locale, and undefined members left out.
 */
export function canonicalSnapshotJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalSnapshotJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalSnapshotJson(item)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}
