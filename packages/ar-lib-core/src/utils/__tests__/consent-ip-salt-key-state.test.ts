// The consent IP hash where tenant secrets are read through KEY_RUNTIME_PORTS: the salt is the
// tenant's secret only, checked strictly, and no failure falls back to KV or to the tenant id.
import { describe, expect, it, vi } from 'vitest';
import type { KeyRuntimePorts, KeyRuntimeSecret } from '../../types/key-runtime-ports';
import {
  ConsentIpSaltUnavailableError,
  consentIpSaltSecretRef,
  hashIpAddress,
} from '../consent-statements';

const TENANT = 'tenant-a';
const SALT = 'k'.repeat(43);

function secret(overrides: Partial<KeyRuntimeSecret> = {}): KeyRuntimeSecret {
  return {
    secretRef: consentIpSaltSecretRef(TENANT),
    active: { kid: 'secret-1', value: SALT, createdAt: 1_000 },
    updatedAt: 2_000,
    revision: '3',
    digest: 'digest',
    ...overrides,
  };
}

function ports(answer: KeyRuntimeSecret | null | Error) {
  const getSecret = vi.fn(async (input: { tenantId: string; secretRef: string }) => {
    if (answer instanceof Error) throw answer;
    return input.secretRef === answer?.secretRef && input.tenantId === TENANT ? answer : null;
  });
  return { getSecret } as unknown as KeyRuntimePorts & { getSecret: typeof getSecret };
}

function kvWith(value: string | null) {
  return {
    get: vi.fn(async () => value),
    put: vi.fn(async () => undefined),
  } as unknown as KVNamespace & { get: ReturnType<typeof vi.fn>; put: ReturnType<typeof vi.fn> };
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

describe('hashIpAddress with KEY_RUNTIME_PORTS', () => {
  it('hashes under the tenant secret, reading it by the tenant and its name only', async () => {
    const keys = ports(secret());
    const kv = kvWith('kv-salt-that-must-not-be-used-here-at-all');
    const hash = await hashIpAddress('192.0.2.1', TENANT, kv, { KEY_RUNTIME_PORTS: keys });
    expect(hash).toBe(await sha256(`${SALT}:192.0.2.1`));
    expect(keys.getSecret).toHaveBeenCalledWith({
      tenantId: TENANT,
      secretRef: 'tenant:tenant-a:consent:ip-salt',
    });
    expect(kv.get).not.toHaveBeenCalled();
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('takes the port before the export reader, which needs a KeyManager binding', async () => {
    const hash = await hashIpAddress('192.0.2.1', TENANT, null, {
      KEY_RUNTIME_PORTS: ports(secret()),
      ENABLE_SAML_DR_EXPORT: 'true',
    });
    expect(hash).toBe(await sha256(`${SALT}:192.0.2.1`));
  });

  const refused: Array<[string, KeyRuntimeSecret | null | Error]> = [
    ['a missing secret', null],
    ['a failed read', new Error('kms unavailable')],
    ['another name', secret({ secretRef: 'tenant:tenant-b:consent:ip-salt' })],
    [
      'a value under 32 characters',
      secret({ active: { kid: 'k', value: 's'.repeat(31), createdAt: 1 } }),
    ],
    ['an empty version id', secret({ active: { kid: '', value: SALT, createdAt: 1 } })],
    ['a negative creation time', secret({ active: { kid: 'k', value: SALT, createdAt: -1 } })],
    ['a fractional creation time', secret({ active: { kid: 'k', value: SALT, createdAt: 1.5 } })],
    ['no updatedAt', secret({ updatedAt: undefined })],
    ['an updatedAt before the version', secret({ updatedAt: 999 })],
  ];
  for (const [name, answer] of refused) {
    it(`refuses ${name}, with neither KV nor the tenant id in its place`, async () => {
      const kv = kvWith('kv-salt-that-must-not-be-used-here-at-all');
      const keys =
        answer && !(answer instanceof Error) && answer.secretRef !== consentIpSaltSecretRef(TENANT)
          ? ({ getSecret: vi.fn(async () => answer) } as unknown as KeyRuntimePorts)
          : ports(answer);
      await expect(
        hashIpAddress('192.0.2.1', TENANT, kv, { KEY_RUNTIME_PORTS: keys })
      ).rejects.toBeInstanceOf(ConsentIpSaltUnavailableError);
      expect(kv.get).not.toHaveBeenCalled();
      expect(kv.put).not.toHaveBeenCalled();
    });
  }

  it('reports a stable code and no secret material', async () => {
    const error = await hashIpAddress('192.0.2.1', TENANT, null, {
      KEY_RUNTIME_PORTS: ports(new Error(`leak ${SALT}`)),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConsentIpSaltUnavailableError);
    expect((error as ConsentIpSaltUnavailableError).code).toBe('consent_ip_salt_unavailable');
    expect(String((error as Error).message)).not.toContain(SALT);
  });

  it('refuses an empty tenant without reading anything', async () => {
    const keys = ports(secret());
    await expect(
      hashIpAddress('192.0.2.1', '', null, { KEY_RUNTIME_PORTS: keys })
    ).rejects.toBeInstanceOf(ConsentIpSaltUnavailableError);
    expect(keys.getSecret).not.toHaveBeenCalled();
  });
});

describe('hashIpAddress without KEY_RUNTIME_PORTS keeps its earlier answers', () => {
  it('uses the KV salt', async () => {
    const hash = await hashIpAddress('192.0.2.1', TENANT, kvWith('stored-kv-salt'), {});
    expect(hash).toBe(await sha256('stored-kv-salt:192.0.2.1'));
  });

  it('falls back to the tenant id when KV fails or is absent, as before', async () => {
    const failing = {
      get: vi.fn(async () => {
        throw new Error('kv down');
      }),
      put: vi.fn(),
    } as unknown as KVNamespace;
    expect(await hashIpAddress('192.0.2.1', TENANT, failing)).toBe(
      await sha256(`${TENANT}:192.0.2.1`)
    );
    expect(await hashIpAddress('192.0.2.1', TENANT, null)).toBe(
      await sha256(`${TENANT}:192.0.2.1`)
    );
  });
});
