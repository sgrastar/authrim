/**
 * PARRequestStore (phase 1B, B2): the two wallet fields are optional record keys. A record without
 * them (written before they existed, or by any non-wallet client) is stored and consumed exactly as
 * it was; a record with them returns them to the consumer unchanged.
 */
import { describe, expect, it } from 'vitest';
import { PARRequestStore, type PARRequestData } from '../PARRequestStore';
import type { Env } from '../../types/env';

class MemoryState {
  private readonly data = new Map<string, unknown>();
  readonly storage = {
    get: async (key: string) => this.data.get(key),
    put: async (keyOrEntries: string | Record<string, unknown>, value?: unknown) => {
      if (typeof keyOrEntries === 'string') this.data.set(keyOrEntries, value);
      else for (const [k, v] of Object.entries(keyOrEntries)) this.data.set(k, v);
    },
    delete: async (key: string) => this.data.delete(key),
    list: async () => new Map(this.data),
    setAlarm: async () => undefined,
    getAlarm: async () => null,
    deleteAlarm: async () => undefined,
  };
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
    return callback();
  }
  waitUntil(): void {}
}

const URI = 'urn:ietf:params:oauth:request_uri:par_fields';
const base: PARRequestData = {
  tenant_id: 'default',
  client_id: 'keyring-wallet',
  redirect_uri: 'https://wallet.example.com/cb',
  scope: 'authrim_admin_credential',
  response_type: 'code',
  dpop_jkt: 'A'.repeat(43),
};

async function roundTrip(data: PARRequestData): Promise<PARRequestData> {
  const store = new PARRequestStore(new MemoryState() as unknown as DurableObjectState, {} as Env);
  await store.storeRequestRpc({ requestUri: URI, data, ttl: 600 });
  return store.consumeRequestRpc({
    requestUri: URI,
    tenant_id: 'default',
    client_id: 'keyring-wallet',
    expected_authorization_server: 'default',
  });
}

describe('PARRequestStore wallet fields', () => {
  it('returns the wallet fields of a record that has them', async () => {
    const consumed = await roundTrip({
      ...base,
      wallet_authenticated: true,
      wallet_instance_key_thumbprint: 'T'.repeat(43),
    });
    expect(consumed).toMatchObject({
      wallet_authenticated: true,
      wallet_instance_key_thumbprint: 'T'.repeat(43),
    });
  });

  it('consumes a record in the old format without adding either field', async () => {
    const consumed = await roundTrip(base);
    expect(consumed).toMatchObject(base);
    expect('wallet_authenticated' in consumed).toBe(false);
    expect('wallet_instance_key_thumbprint' in consumed).toBe(false);
  });

  it('keeps single use for a record with the fields', async () => {
    const store = new PARRequestStore(
      new MemoryState() as unknown as DurableObjectState,
      {} as Env
    );
    await store.storeRequestRpc({
      requestUri: URI,
      data: { ...base, wallet_authenticated: true, wallet_instance_key_thumbprint: 'T'.repeat(43) },
      ttl: 600,
    });
    const request = {
      requestUri: URI,
      tenant_id: 'default',
      client_id: 'keyring-wallet',
      expected_authorization_server: 'default' as const,
    };
    await store.consumeRequestRpc(request);
    await expect(store.consumeRequestRpc(request)).rejects.toThrow();
  });
});
