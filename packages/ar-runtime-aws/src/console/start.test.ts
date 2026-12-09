import { describe, expect, it, vi } from 'vitest';
import { loadConsoleSecrets, startConsole } from './start';

const ARN = 'arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:console-AbCdEf';
const VERSION = '11111111-2222-3333-4444-555555555555';
const PEM = '-----BEGIN PRIVATE KEY-----\nTOPSECRETKEYMATERIAL\n-----END PRIVATE KEY-----\n';
const configured = {
  AUTHRIM_AWS_CONSOLE_SECRET_ARN: ARN,
  AUTHRIM_AWS_CONSOLE_SECRET_VERSION_ID: VERSION,
};
const secret = (value: unknown) => JSON.stringify(value);

describe('loadConsoleSecrets', () => {
  it('returns nothing when no secret is configured', async () => {
    const get = vi.fn();
    expect(await loadConsoleSecrets({}, get)).toEqual({});
    expect(
      await loadConsoleSecrets(
        { AUTHRIM_AWS_CONSOLE_SECRET_ARN: '', AUTHRIM_AWS_CONSOLE_SECRET_VERSION_ID: '' },
        get
      )
    ).toEqual({});
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    { AUTHRIM_AWS_CONSOLE_SECRET_ARN: ARN },
    { AUTHRIM_AWS_CONSOLE_SECRET_VERSION_ID: VERSION },
  ])('rejects a half-configured pair %#', async (environment) => {
    const get = vi.fn();
    await expect(loadConsoleSecrets(environment, get)).rejects.toThrow(
      'aws_console_secret_configuration_invalid'
    );
    expect(get).not.toHaveBeenCalled();
  });

  it('rejects a key supplied by both the environment and the secret', async () => {
    const get = vi.fn();
    await expect(
      loadConsoleSecrets({ ...configured, ADMIN_UI_BFF_PRIVATE_KEY_PEM: PEM }, get)
    ).rejects.toThrow('aws_console_secret_configuration_invalid');
    expect(get).not.toHaveBeenCalled();
  });

  it('loads the pinned secret and returns the PEM', async () => {
    const get = vi.fn().mockResolvedValue(secret({ adminUiBffPrivateKeyPem: PEM }));
    expect(await loadConsoleSecrets(configured, get)).toEqual({
      ADMIN_UI_BFF_PRIVATE_KEY_PEM: PEM,
    });
    expect(get).toHaveBeenCalledWith({ secretId: ARN, versionId: VERSION });
  });

  it.each([
    ['not JSON', 'not json'],
    ['array', secret([PEM])],
    ['null', 'null'],
    ['string', secret(PEM)],
    ['extra key', secret({ adminUiBffPrivateKeyPem: PEM, other: 'x' })],
    ['wrong key', secret({ other: PEM })],
    ['empty', secret({ adminUiBffPrivateKeyPem: '' })],
    ['not a string', secret({ adminUiBffPrivateKeyPem: 5 })],
    ['not PEM', secret({ adminUiBffPrivateKeyPem: 'plainly-not-a-pem' })],
    ['too large', secret({ adminUiBffPrivateKeyPem: `-----BEGIN ${'A'.repeat(16 * 1024)}` })],
  ])('rejects an invalid secret: %s', async (_name, raw) => {
    const error = await loadConsoleSecrets(configured, async () => raw).catch((e: Error) => e);
    expect((error as Error).message).toBe('aws_console_secret_invalid');
  });

  it('accepts a PEM of exactly 16 KiB', async () => {
    const pem = `-----BEGIN ${'A'.repeat(16 * 1024 - 11)}`;
    expect(pem.length).toBe(16 * 1024);
    const result = await loadConsoleSecrets(configured, async () =>
      secret({ adminUiBffPrivateKeyPem: pem })
    );
    expect(result.ADMIN_UI_BFF_PRIVATE_KEY_PEM).toBe(pem);
  });

  it('hides the cause of a fetch failure', async () => {
    const error = await loadConsoleSecrets(configured, async () => {
      throw new Error(`denied for ${PEM}`);
    }).catch((e: Error) => e);
    expect((error as Error).message).toBe('aws_console_secret_unavailable');
    expect((error as Error).message).not.toContain('TOPSECRET');
  });

  it('never echoes secret text in validation errors', async () => {
    const error = await loadConsoleSecrets(configured, async () =>
      secret({ adminUiBffPrivateKeyPem: 'TOPSECRETKEYMATERIAL' })
    ).catch((e: Error) => e);
    expect((error as Error).message).not.toContain('TOPSECRET');
  });
});

describe('startConsole', () => {
  it('starts the server without credentials when nothing is configured', async () => {
    const importServer = vi.fn().mockResolvedValue({});
    const environment: Record<string, string | undefined> = {};
    await startConsole({ environment, getSecretString: vi.fn(), importServer });
    expect(importServer).toHaveBeenCalledOnce();
    expect(environment.ADMIN_UI_BFF_PRIVATE_KEY_PEM).toBeUndefined();
  });

  it('assigns the key into the environment before importing the server', async () => {
    const environment: Record<string, string | undefined> = { ...configured };
    let seen: string | undefined;
    await startConsole({
      environment,
      getSecretString: async () => secret({ adminUiBffPrivateKeyPem: PEM }),
      importServer: async () => {
        seen = environment.ADMIN_UI_BFF_PRIVATE_KEY_PEM;
      },
    });
    expect(seen).toBe(PEM);
  });

  it.each([
    ['fetch failure', async () => Promise.reject(new Error('x'))],
    ['invalid secret', async () => 'nope'],
  ])('does not import the server on %s', async (_name, getSecretString) => {
    const importServer = vi.fn();
    await expect(
      startConsole({ environment: { ...configured }, getSecretString, importServer })
    ).rejects.toThrow(/^aws_console_secret_/u);
    expect(importServer).not.toHaveBeenCalled();
  });

  it('does not import the server on a half-configured pair', async () => {
    const importServer = vi.fn();
    await expect(
      startConsole({
        environment: { AUTHRIM_AWS_CONSOLE_SECRET_ARN: ARN },
        getSecretString: vi.fn(),
        importServer,
      })
    ).rejects.toThrow('aws_console_secret_configuration_invalid');
    expect(importServer).not.toHaveBeenCalled();
  });

  it('propagates a server import failure', async () => {
    await expect(
      startConsole({
        environment: {},
        getSecretString: vi.fn(),
        importServer: async () => Promise.reject(new Error('boom')),
      })
    ).rejects.toThrow('boom');
  });
});
