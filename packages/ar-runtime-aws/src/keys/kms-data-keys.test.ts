// The KMS data key adapter of the sealed signing-key state: the encryption context and key pass
// through unchanged, an envelope or response naming another key is refused, and KMS errors
// propagate. A fake client stands in for KMS; no AWS call is made.
import { describe, expect, it, vi } from 'vitest';
import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { createKmsKeyStateDataKeys, type KmsKeyStateClient } from './kms-data-keys';

const KEY_ARN = 'arn:aws:kms:ap-northeast-1:123456789012:key/0123abcd-0123-4abc-8def-0123456789ab';
const CONTEXT = { purpose: 'authrim-key-manager-state', tenant: 'default' };

function fakeClient(respond: (command: unknown) => unknown) {
  const send = vi.fn(
    async (
      command: GenerateDataKeyCommand | DecryptCommand,
      _options?: { abortSignal?: AbortSignal }
    ) => respond(command)
  );
  return { client: { send } satisfies KmsKeyStateClient, send };
}

describe('createKmsKeyStateDataKeys', () => {
  it('accepts a real KMSClient as its client', () => {
    const client: KmsKeyStateClient = new KMSClient({ region: 'ap-northeast-1' });
    expect(createKmsKeyStateDataKeys({ client, keyId: KEY_ARN })).toBeDefined();
  });

  it.each([
    'alias/authrim-signing-keys',
    `arn:aws:kms:ap-northeast-1:123456789012:alias/authrim`,
    '0123abcd-0123-4abc-8def-0123456789ab',
    '',
  ])('refuses %s as the configured key (a key ARN is required)', (keyId) => {
    const { client } = fakeClient(() => ({}));
    expect(() => createKmsKeyStateDataKeys({ client, keyId })).toThrow(
      'kms_key_state_data_key_key_arn_invalid'
    );
  });

  it('generates an AES-256 data key under the context and returns its wrapped form', async () => {
    const plaintext = new Uint8Array(32).fill(7);
    const blob = new Uint8Array([1, 2, 3, 250]);
    const { client, send } = fakeClient(() => ({
      KeyId: KEY_ARN,
      Plaintext: plaintext,
      CiphertextBlob: blob,
    }));
    const port = createKmsKeyStateDataKeys({ client, keyId: KEY_ARN });
    const result = await port.generateDataKey(CONTEXT);
    const command = send.mock.calls[0][0];
    expect(command).toBeInstanceOf(GenerateDataKeyCommand);
    expect(command.input).toEqual({
      KeyId: KEY_ARN,
      KeySpec: 'AES_256',
      EncryptionContext: CONTEXT,
    });
    expect(result).toEqual({ plaintext, wrapped: btoa('\u0001\u0002\u0003ú'), keyId: KEY_ARN });
  });

  it('refuses a generated key from another key or of the wrong size', async () => {
    for (const response of [
      { KeyId: KEY_ARN.replace('0123abcd', 'ffffffff'), Plaintext: new Uint8Array(32) },
      { KeyId: KEY_ARN, Plaintext: new Uint8Array(16) },
      { KeyId: KEY_ARN, Plaintext: new Uint8Array(32), CiphertextBlob: new Uint8Array(0) },
    ]) {
      const { client } = fakeClient(() => ({ CiphertextBlob: new Uint8Array([1]), ...response }));
      const port = createKmsKeyStateDataKeys({ client, keyId: KEY_ARN });
      await expect(port.generateDataKey(CONTEXT)).rejects.toThrow(
        'kms_key_state_data_key_response_invalid'
      );
    }
  });

  it('decrypts with the configured key, the context and the wrapped bytes', async () => {
    const plaintext = new Uint8Array(32).fill(9);
    const { client, send } = fakeClient(() => ({ KeyId: KEY_ARN, Plaintext: plaintext }));
    const port = createKmsKeyStateDataKeys({ client, keyId: KEY_ARN });
    await expect(
      port.unwrapDataKey({ wrapped: btoa('\u0001\u0002ÿ'), keyId: KEY_ARN, context: CONTEXT })
    ).resolves.toBe(plaintext);
    const command = send.mock.calls[0][0];
    expect(command).toBeInstanceOf(DecryptCommand);
    expect(command.input).toEqual({
      KeyId: KEY_ARN,
      CiphertextBlob: new Uint8Array([1, 2, 255]),
      EncryptionContext: CONTEXT,
    });
  });

  it('hands the caller abort signal to the decrypt call, and none when there is no signal', async () => {
    const plaintext = new Uint8Array(32).fill(9);
    const { client, send } = fakeClient(() => ({ KeyId: KEY_ARN, Plaintext: plaintext }));
    const port = createKmsKeyStateDataKeys({ client, keyId: KEY_ARN });
    const controller = new AbortController();
    await port.unwrapDataKey({
      wrapped: btoa('x'),
      keyId: KEY_ARN,
      context: CONTEXT,
      signal: controller.signal,
    });
    expect(send.mock.calls[0][1]).toEqual({ abortSignal: controller.signal });
    await port.unwrapDataKey({ wrapped: btoa('x'), keyId: KEY_ARN, context: CONTEXT });
    expect(send.mock.calls[1][1]).toBeUndefined();
  });

  it('refuses an envelope wrapped under another key without calling KMS', async () => {
    const { client, send } = fakeClient(() => ({}));
    const port = createKmsKeyStateDataKeys({ client, keyId: KEY_ARN });
    await expect(
      port.unwrapDataKey({
        wrapped: btoa('x'),
        keyId: KEY_ARN.replace('0123abcd', 'ffffffff'),
        context: CONTEXT,
      })
    ).rejects.toThrow('kms_key_state_data_key_key_id_not_configured');
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses a decrypt response from another key or of the wrong size', async () => {
    for (const response of [
      { KeyId: KEY_ARN.replace('0123abcd', 'ffffffff'), Plaintext: new Uint8Array(32) },
      { KeyId: KEY_ARN, Plaintext: new Uint8Array(31) },
      { KeyId: KEY_ARN },
    ]) {
      const { client } = fakeClient(() => response);
      const port = createKmsKeyStateDataKeys({ client, keyId: KEY_ARN });
      await expect(
        port.unwrapDataKey({ wrapped: btoa('x'), keyId: KEY_ARN, context: CONTEXT })
      ).rejects.toThrow('kms_key_state_data_key_response_invalid');
    }
  });

  it('propagates KMS errors', async () => {
    const failure = new Error('AccessDeniedException');
    const { client } = fakeClient(() => {
      throw failure;
    });
    const port = createKmsKeyStateDataKeys({ client, keyId: KEY_ARN });
    await expect(port.generateDataKey(CONTEXT)).rejects.toBe(failure);
    await expect(
      port.unwrapDataKey({ wrapped: btoa('x'), keyId: KEY_ARN, context: CONTEXT })
    ).rejects.toBe(failure);
  });
});
