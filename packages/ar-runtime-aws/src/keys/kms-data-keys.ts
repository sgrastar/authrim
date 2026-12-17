/**
 * `KeyStateDataKeyPort` over AWS KMS: a fresh AES-256 data key per seal (GenerateDataKey) and its
 * unwrap (Decrypt), both under the envelope's encryption context
 * `{ purpose: 'authrim-key-manager-state', tenant }`.
 *
 * The configured key must be a key ARN, not an alias or a bare key id: KMS reports the key ARN as
 * the `KeyId` of both responses, and the envelope records it, so an exact comparison with the
 * configuration is possible only with the ARN. An envelope wrapped under any other key is refused
 * before KMS is called, and a response naming another key is refused too. KMS errors propagate.
 */
import { DecryptCommand, GenerateDataKeyCommand } from '@aws-sdk/client-kms';
import type { KeyStateDataKeyPort } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';

/** What this adapter needs of a `KMSClient`; tests inject a fake. */
export interface KmsKeyStateClient {
  send(
    command: GenerateDataKeyCommand | DecryptCommand,
    options?: { abortSignal?: AbortSignal }
  ): Promise<unknown>;
}

/** The unwrap of a `KeyStateDataKeyPort` that can be cut short by an abort signal. */
export interface AbortableKeyStateDataKeyPort extends KeyStateDataKeyPort {
  unwrapDataKey(input: {
    wrapped: string;
    keyId: string;
    context: Record<string, string>;
    /** Aborts the KMS call (the caller's time bound). */
    signal?: AbortSignal;
  }): Promise<Uint8Array>;
}

/** A symmetric KMS key ARN (single- or multi-Region key), as the template's output gives it. */
export const KMS_KEY_ARN =
  /^arn:aws(?:-cn|-us-gov)?:kms:[a-z]{2}(?:-[a-z]+)+-\d:\d{12}:key\/(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|mrk-[0-9a-f]{32})$/u;
const DATA_KEY_BYTES = 32;

export class KmsKeyStateDataKeyError extends Error {
  constructor(code: 'key_arn_invalid' | 'key_id_not_configured' | 'response_invalid') {
    super(`kms_key_state_data_key_${code}`);
    this.name = 'KmsKeyStateDataKeyError';
  }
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

function responseOf(value: unknown): {
  KeyId?: unknown;
  Plaintext?: unknown;
  CiphertextBlob?: unknown;
} {
  if (!value || typeof value !== 'object') throw new KmsKeyStateDataKeyError('response_invalid');
  return value;
}

function wipe(value: unknown): void {
  if (value instanceof Uint8Array) value.fill(0);
}

export function createKmsKeyStateDataKeys(input: {
  client: KmsKeyStateClient;
  keyId: string;
}): AbortableKeyStateDataKeyPort {
  const { client, keyId } = input;
  if (typeof keyId !== 'string' || !KMS_KEY_ARN.test(keyId))
    throw new KmsKeyStateDataKeyError('key_arn_invalid');
  return {
    async generateDataKey(context) {
      const response = responseOf(
        await client.send(
          new GenerateDataKeyCommand({
            KeyId: keyId,
            KeySpec: 'AES_256',
            EncryptionContext: { ...context },
          })
        )
      );
      const { Plaintext: plaintext, CiphertextBlob: wrapped } = response;
      if (
        response.KeyId !== keyId ||
        !(plaintext instanceof Uint8Array) ||
        plaintext.length !== DATA_KEY_BYTES ||
        !(wrapped instanceof Uint8Array) ||
        wrapped.length === 0
      ) {
        wipe(plaintext);
        throw new KmsKeyStateDataKeyError('response_invalid');
      }
      return { plaintext, wrapped: toBase64(wrapped), keyId };
    },

    async unwrapDataKey({ wrapped, keyId: wrappedUnder, context, signal }) {
      if (wrappedUnder !== keyId) throw new KmsKeyStateDataKeyError('key_id_not_configured');
      const response = responseOf(
        await client.send(
          new DecryptCommand({
            KeyId: keyId,
            CiphertextBlob: fromBase64(wrapped),
            EncryptionContext: { ...context },
          }),
          signal ? { abortSignal: signal } : undefined
        )
      );
      const plaintext = response.Plaintext;
      if (
        response.KeyId !== keyId ||
        !(plaintext instanceof Uint8Array) ||
        plaintext.length !== DATA_KEY_BYTES
      ) {
        wipe(plaintext);
        throw new KmsKeyStateDataKeyError('response_invalid');
      }
      return plaintext;
    },
  };
}
