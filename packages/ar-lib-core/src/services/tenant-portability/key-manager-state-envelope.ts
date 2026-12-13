/**
 * Sealed form of a tenant's KeyManager snapshot, for runtimes that store the snapshot in a
 * database row instead of the KeyManager Durable Object.
 *
 * Every seal uses a fresh 256-bit data key from `KeyStateDataKeyPort` (a KMS on AWS) and
 * encrypts the canonical snapshot JSON with AES-256-GCM. The additional authenticated data binds
 * the envelope kind, the tenant, the revision and the snapshot digest, so a ciphertext cannot be
 * replayed under another tenant or revision. The data key is wrapped under the encryption
 * context `{ purpose, tenant }`, so it cannot be unwrapped for another tenant either.
 */
import {
  canonicalSnapshotJson,
  keyManagerTenantBackupSnapshotDigest,
  normalizeExtendedKeyManagerTenantBackupSnapshot,
  type KeyManagerTenantBackupSnapshot,
} from './key-manager-portability';

/** Wraps and unwraps data keys under an encryption context (AWS KMS in production). */
export interface KeyStateDataKeyPort {
  /** A new 32-byte data key, its wrapped form (base64) and the id of the wrapping key. */
  generateDataKey(context: Record<string, string>): Promise<{
    plaintext: Uint8Array;
    wrapped: string;
    keyId: string;
  }>;
  /** The 32-byte data key; fails when the context differs from the one it was wrapped under. */
  unwrapDataKey(input: {
    wrapped: string;
    keyId: string;
    context: Record<string, string>;
  }): Promise<Uint8Array>;
}

export const KEY_MANAGER_STATE_ENVELOPE_KIND = 'authrim.key_manager_state_envelope.v1';
export const KEY_MANAGER_STATE_DATA_KEY_PURPOSE = 'authrim-key-manager-state';

export interface KeyManagerStateEnvelope {
  kind: typeof KEY_MANAGER_STATE_ENVELOPE_KIND;
  version: 1;
  tenantId: string;
  /** The snapshot revision (0 when the snapshot has none). */
  revision: number;
  /** `keyManagerTenantBackupSnapshotDigest` of the sealed snapshot (lowercase hex). */
  digest: string;
  /** Id of the key that wrapped the data key. */
  keyId: string;
  /** The wrapped data key, base64. */
  wrappedDataKey: string;
  /** 12-byte AES-GCM nonce, base64. */
  iv: string;
  /** AES-GCM ciphertext with its 16-byte tag, base64. */
  ciphertext: string;
  algorithm: 'AES-256-GCM';
}

export type KeyManagerStateEnvelopeErrorCode =
  | 'envelope_invalid'
  | 'unsupported_kind'
  | 'unsupported_version'
  | 'tenant_mismatch'
  | 'data_key_invalid'
  | 'decrypt_failed'
  | 'snapshot_invalid'
  | 'digest_mismatch'
  | 'revision_mismatch';

export class KeyManagerStateEnvelopeError extends Error {
  readonly code: KeyManagerStateEnvelopeErrorCode;

  constructor(code: KeyManagerStateEnvelopeErrorCode) {
    super(`key_manager_state_envelope_${code}`);
    this.name = 'KeyManagerStateEnvelopeError';
    this.code = code;
  }
}

const ENVELOPE_FIELDS = [
  'kind',
  'version',
  'tenantId',
  'revision',
  'digest',
  'keyId',
  'wrappedDataKey',
  'iv',
  'ciphertext',
  'algorithm',
] as const;
const MAX_TENANT_ID_BYTES = 256;
/** An AWS KMS key ARN is at most 2048 characters. */
const MAX_KEY_ID_LENGTH = 2048;
const MAX_WRAPPED_DATA_KEY_LENGTH = 4096;
/** The normalizer's snapshot cap (8 MiB) plus the GCM tag, base64-encoded. */
const MAX_CIPHERTEXT_LENGTH = Math.ceil((8 * 1024 * 1024 + 16) / 3) * 4;
const DATA_KEY_BYTES = 32;
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const DIGEST = /^[0-9a-f]{64}$/u;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

function fail(code: KeyManagerStateEnvelopeErrorCode): never {
  throw new KeyManagerStateEnvelopeError(code);
}

function dataKeyContext(tenantId: string): Record<string, string> {
  return { purpose: KEY_MANAGER_STATE_DATA_KEY_PURPOSE, tenant: tenantId };
}

function assertTenantId(tenantId: unknown): asserts tenantId is string {
  if (
    typeof tenantId !== 'string' ||
    !tenantId ||
    new TextEncoder().encode(tenantId).length > MAX_TENANT_ID_BYTES
  )
    fail('envelope_invalid');
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function additionalData(envelope: {
  kind: string;
  tenantId: string;
  revision: number;
  digest: string;
}): Uint8Array {
  return new TextEncoder().encode(
    canonicalSnapshotJson({
      kind: envelope.kind,
      tenantId: envelope.tenantId,
      revision: envelope.revision,
      digest: envelope.digest,
    })
  );
}

async function importDataKey(plaintext: Uint8Array, usage: 'encrypt' | 'decrypt') {
  if (!(plaintext instanceof Uint8Array) || plaintext.length !== DATA_KEY_BYTES)
    fail('data_key_invalid');
  return crypto.subtle.importKey('raw', plaintext, { name: 'AES-GCM' }, false, [usage]);
}

/** Seal a snapshot for `tenantId` under a fresh data key. */
export async function sealKeyManagerState(input: {
  tenantId: string;
  snapshot: KeyManagerTenantBackupSnapshot;
  dataKeys: KeyStateDataKeyPort;
}): Promise<KeyManagerStateEnvelope> {
  assertTenantId(input.tenantId);
  let snapshot: KeyManagerTenantBackupSnapshot;
  try {
    snapshot = await normalizeExtendedKeyManagerTenantBackupSnapshot(input.snapshot);
  } catch {
    return fail('snapshot_invalid');
  }
  const revision = snapshot.revision ?? 0;
  const digest = await keyManagerTenantBackupSnapshotDigest(snapshot);
  const dataKey = await input.dataKeys.generateDataKey(dataKeyContext(input.tenantId));
  try {
    if (
      typeof dataKey.keyId !== 'string' ||
      !dataKey.keyId ||
      dataKey.keyId.length > MAX_KEY_ID_LENGTH ||
      typeof dataKey.wrapped !== 'string' ||
      !dataKey.wrapped ||
      dataKey.wrapped.length > MAX_WRAPPED_DATA_KEY_LENGTH ||
      !BASE64.test(dataKey.wrapped)
    )
      fail('data_key_invalid');
    const key = await importDataKey(dataKey.plaintext, 'encrypt');
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const header = {
      kind: KEY_MANAGER_STATE_ENVELOPE_KIND,
      tenantId: input.tenantId,
      revision,
      digest,
    } as const;
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: additionalData(header), tagLength: 128 },
        key,
        new TextEncoder().encode(canonicalSnapshotJson(snapshot))
      )
    );
    return {
      kind: KEY_MANAGER_STATE_ENVELOPE_KIND,
      version: 1,
      tenantId: input.tenantId,
      revision,
      digest,
      keyId: dataKey.keyId,
      wrappedDataKey: dataKey.wrapped,
      iv: toBase64(iv),
      ciphertext: toBase64(ciphertext),
      algorithm: 'AES-256-GCM',
    };
  } finally {
    if (dataKey.plaintext instanceof Uint8Array) dataKey.plaintext.fill(0);
  }
}

function boundedBase64(value: unknown, maxLength: number): string {
  if (typeof value !== 'string' || !value || value.length > maxLength || !BASE64.test(value))
    fail('envelope_invalid');
  return value;
}

/** Strict shape check of a stored envelope. */
export function parseKeyManagerStateEnvelope(value: unknown): KeyManagerStateEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('envelope_invalid');
  const source = value as Record<string, unknown>;
  const allowed = new Set<string>(ENVELOPE_FIELDS);
  if (
    ENVELOPE_FIELDS.some((field) => !Object.hasOwn(source, field)) ||
    Object.keys(source).some((field) => !allowed.has(field))
  )
    fail('envelope_invalid');
  if (source.kind !== KEY_MANAGER_STATE_ENVELOPE_KIND) fail('unsupported_kind');
  if (source.version !== 1) fail('unsupported_version');
  if (source.algorithm !== 'AES-256-GCM') fail('envelope_invalid');
  assertTenantId(source.tenantId);
  if (!Number.isSafeInteger(source.revision) || (source.revision as number) < 0)
    fail('envelope_invalid');
  if (typeof source.digest !== 'string' || !DIGEST.test(source.digest)) fail('envelope_invalid');
  if (typeof source.keyId !== 'string' || !source.keyId || source.keyId.length > MAX_KEY_ID_LENGTH)
    fail('envelope_invalid');
  const wrappedDataKey = boundedBase64(source.wrappedDataKey, MAX_WRAPPED_DATA_KEY_LENGTH);
  const iv = boundedBase64(source.iv, 16);
  if (fromBase64(iv).length !== IV_BYTES) fail('envelope_invalid');
  const ciphertext = boundedBase64(source.ciphertext, MAX_CIPHERTEXT_LENGTH);
  if (fromBase64(ciphertext).length <= GCM_TAG_BYTES) fail('envelope_invalid');
  return {
    kind: KEY_MANAGER_STATE_ENVELOPE_KIND,
    version: 1,
    tenantId: source.tenantId,
    revision: source.revision as number,
    digest: source.digest,
    keyId: source.keyId,
    wrappedDataKey,
    iv,
    ciphertext,
    algorithm: 'AES-256-GCM',
  };
}

/** Open an envelope stored for `tenantId`, verifying its tenant, digest and revision. */
export async function openKeyManagerState(input: {
  tenantId: string;
  envelope: unknown;
  dataKeys: KeyStateDataKeyPort;
}): Promise<{ snapshot: KeyManagerTenantBackupSnapshot; revision: number; digest: string }> {
  assertTenantId(input.tenantId);
  const envelope = parseKeyManagerStateEnvelope(input.envelope);
  if (envelope.tenantId !== input.tenantId) fail('tenant_mismatch');

  let plaintextKey: Uint8Array;
  try {
    plaintextKey = await input.dataKeys.unwrapDataKey({
      wrapped: envelope.wrappedDataKey,
      keyId: envelope.keyId,
      context: dataKeyContext(envelope.tenantId),
    });
  } catch {
    return fail('data_key_invalid');
  }
  let plaintext: Uint8Array;
  try {
    const key = await importDataKey(plaintextKey, 'decrypt');
    plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: fromBase64(envelope.iv),
          additionalData: additionalData(envelope),
          tagLength: 128,
        },
        key,
        fromBase64(envelope.ciphertext)
      )
    );
  } catch (error) {
    if (error instanceof KeyManagerStateEnvelopeError) throw error;
    return fail('decrypt_failed');
  } finally {
    if (plaintextKey instanceof Uint8Array) plaintextKey.fill(0);
  }

  let snapshot: KeyManagerTenantBackupSnapshot;
  try {
    snapshot = await normalizeExtendedKeyManagerTenantBackupSnapshot(
      JSON.parse(
        new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(plaintext)
      ) as unknown
    );
  } catch {
    return fail('snapshot_invalid');
  } finally {
    plaintext.fill(0);
  }
  const digest = await keyManagerTenantBackupSnapshotDigest(snapshot);
  if (digest !== envelope.digest) fail('digest_mismatch');
  const revision = snapshot.revision ?? 0;
  if (revision !== envelope.revision) fail('revision_mismatch');
  return { snapshot, revision, digest };
}
