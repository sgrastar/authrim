import { describe, it, expect, vi, beforeAll } from 'vitest';
import type { Env } from '../../types/env';
import { bytesToBase64 } from '../x509-certificate';
import {
  WALLET_REFUSAL_CAPTURE_SECONDS,
  WALLET_REFUSAL_MAX_ITEMS,
  clearWalletRefusalLog,
  describeRefusedWalletAttempt,
  loadWalletRefusalLog,
  recordRefusedWalletAttempt,
  startWalletRefusalCapture,
  walletRefusalWindowKey,
} from '../wallet-refusal-log';
import {
  NOW_MS,
  attestationJwt,
  generateKey,
  makePki,
  sha256Hex,
  type Pki,
  type TestKey,
} from './wallet-test-pki';

function fakeEnv(initialWindow?: string) {
  const store = new Map<string, string>();
  if (initialWindow !== undefined) store.set(walletRefusalWindowKey('t1'), initialWindow);
  const kv = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(
      async (key: string, value: string, _options?: unknown) => void store.set(key, value)
    ),
    delete: vi.fn(async (key: string) => void store.delete(key)),
  };
  return { env: { SETTINGS: kv } as unknown as Env, store, kv };
}

describe('wallet refusal log', () => {
  let pki: Pki;
  let instance: TestKey;
  beforeAll(async () => {
    pki = await makePki();
    instance = await generateKey();
  });

  const attempt = async (extra: Record<string, unknown> = {}) => ({
    reason: 'wallet_not_allowed',
    clientId: 'some-wallet',
    redirectUri: 'https://wallet.example.com/cb?state=secret#frag',
    userAgent: 'Wallet/1',
    attestation: await attestationJwt(pki, instance),
    ...extra,
  });

  describe('describeRefusedWalletAttempt', () => {
    it('keeps what an administrator needs to allowlist the wallet, and nothing of the instance', async () => {
      const described = await describeRefusedWalletAttempt({ ...(await attempt()), now: NOW_MS });
      expect(described).toMatchObject({
        at: NOW_MS,
        endpoint: 'par',
        reason: 'wallet_not_allowed',
        clientId: 'some-wallet',
        redirectUri: 'https://wallet.example.com/cb',
        userAgent: 'Wallet/1',
        attestation: {
          alg: 'ES256',
          typ: 'oauth-client-attestation+jwt',
          iss: 'https://wallet-provider.example.com',
          sub: 'keyring-wallet',
          x5cCount: 2,
        },
      });
      const certificates = described.attestation?.certificates ?? [];
      expect(certificates.map((certificate) => certificate.sha256)).toEqual([
        await sha256Hex(pki.leafCert),
        await sha256Hex(pki.caCert),
      ]);
      expect(certificates[1]).toMatchObject({
        certificate: bytesToBase64(pki.caCert),
        isCA: true,
        selfIssued: false,
      });
      expect(certificates[0].isCA).toBe(false);
      // The instance key, the JWT itself and its signature are not kept.
      const kept = JSON.stringify(described);
      expect(kept).not.toContain('cnf');
      expect(kept).not.toContain(String(instance.publicJwk.x));
      expect(kept).not.toContain((await attempt()).attestation.split('.')[0]);
    });

    it('keeps the scheme of a custom redirect and drops what is not a URL', async () => {
      const custom = await describeRefusedWalletAttempt(
        await attempt({ redirectUri: 'wallet://app/authorized?code=1' })
      );
      expect(custom.redirectUri).toBe('wallet://app/authorized');
      // Whole: an allowlist entry made from a shortened URI would not match the wallet.
      const long = `https://wallet.example.com/${'a'.repeat(400)}`;
      expect(
        (await describeRefusedWalletAttempt(await attempt({ redirectUri: `${long}?x=1` })))
          .redirectUri
      ).toBe(long);
      // As the wallet wrote it: a URI without an authority is not given one.
      for (const [sent, kept] of [
        ['wallet:/callback?x=1', 'wallet:/callback'],
        ['wallet:callback#f', 'wallet:callback'],
        ['eudi-openid4ci://authorize', 'eudi-openid4ci://authorize'],
        ['https://user:pw@wallet.example.com/cb?x=1', 'https://wallet.example.com/cb'],
      ]) {
        const described = await describeRefusedWalletAttempt(await attempt({ redirectUri: sent }));
        expect(described.redirectUri, sent).toBe(kept);
      }
      const none = await describeRefusedWalletAttempt(await attempt({ redirectUri: 'not a url' }));
      expect('redirectUri' in none).toBe(false);
    });

    it('bounds and cleans untrusted text, and survives an attestation that is not a JWT', async () => {
      const described = await describeRefusedWalletAttempt({
        reason: 'attestation_malformed',
        clientId: 'x'.repeat(1000),
        userAgent: `evil\u0000\n${'a'.repeat(1000)}`,
        attestation: 'not.a.jwt',
      });
      expect(described.clientId).toHaveLength(256);
      expect(described.userAgent).toHaveLength(256);
      expect(described.userAgent?.startsWith('evila')).toBe(true);
      // Characters that reorder or break the text on screen are not kept either.
      const bidi = await describeRefusedWalletAttempt({
        reason: 'wallet_not_allowed',
        clientId: 'wallet',
        userAgent: 'abc\u202Edcba\u2066x\u2069\u2028y\u200F',
      });
      expect(bidi.userAgent).toBe('abcdcbaxy');
      expect('attestation' in described).toBe(false);
    });

    it('leaves out certificates it cannot read or that are too many, but counts them', async () => {
      const leaf = bytesToBase64(pki.leafCert);
      const described = await describeRefusedWalletAttempt(
        await attempt({
          attestation: await attestationJwt(pki, instance, {
            x5c: ['AAAA', leaf, leaf, leaf, leaf, leaf],
          }),
        })
      );
      expect(described.attestation?.x5cCount).toBe(6);
      expect(described.attestation?.certificates).toHaveLength(4);
      // A full chain, as long as the verifier reads: all of it is kept (the root is the last).
      const full = await describeRefusedWalletAttempt(
        await attempt({
          attestation: await attestationJwt(pki, instance, { x5c: [leaf, leaf, leaf, leaf, leaf] }),
        })
      );
      expect(full.attestation?.certificates).toHaveLength(5);
      const huge = await describeRefusedWalletAttempt(
        await attempt({ attestation: 'a'.repeat(17 * 1024) })
      );
      expect('attestation' in huge).toBe(false);
    });
  });

  describe('capture window', () => {
    const EMPTY = { version: 1, captureUntil: 0, items: [] };

    it('records nothing, and writes nothing, until a window is open', async () => {
      const { env, kv } = fakeEnv();
      expect(await recordRefusedWalletAttempt(env, 't1', await attempt())).toBe(false);
      expect(kv.put).not.toHaveBeenCalled();
      expect(await loadWalletRefusalLog(env, 't1')).toEqual(EMPTY);
    });

    it('records inside the window, newest first, and only for that tenant', async () => {
      const { env, kv } = fakeEnv();
      const opened = await startWalletRefusalCapture(env, 't1', NOW_MS);
      expect(opened.captureUntil).toBe(NOW_MS + WALLET_REFUSAL_CAPTURE_SECONDS * 1000);
      expect(kv.put.mock.calls[0][2]).toEqual({ expirationTtl: 24 * 3600 });
      expect(
        await recordRefusedWalletAttempt(env, 't1', {
          ...(await attempt({ clientId: 'first' })),
          now: NOW_MS + 1000,
        })
      ).toBe(true);
      expect(kv.put.mock.calls[1][2]).toEqual({ expirationTtl: 24 * 3600 });
      await recordRefusedWalletAttempt(env, 't1', {
        ...(await attempt({ clientId: 'second' })),
        now: NOW_MS + 2000,
      });
      expect(
        await recordRefusedWalletAttempt(env, 't2', { ...(await attempt()), now: NOW_MS + 2000 })
      ).toBe(false);
      const log = await loadWalletRefusalLog(env, 't1');
      expect(log.items.map((item) => item.clientId)).toEqual(['second', 'first']);
      expect((await loadWalletRefusalLog(env, 't2')).items).toEqual([]);
    });

    it('writes the same attempt once, and nothing without the attestation itself', async () => {
      const { env, kv } = fakeEnv();
      await startWalletRefusalCapture(env, 't1', NOW_MS);
      const same = await attempt();
      expect(await recordRefusedWalletAttempt(env, 't1', { ...same, now: NOW_MS + 1 })).toBe(true);
      const writes = kv.put.mock.calls.length;
      for (let index = 0; index < 5; index++) {
        // Another attestation of the same wallet (a new JWT) tells the administrator nothing new.
        expect(
          await recordRefusedWalletAttempt(env, 't1', { ...(await attempt()), now: NOW_MS + 2 })
        ).toBe(false);
      }
      for (const attestation of [null, undefined, '']) {
        expect(
          await recordRefusedWalletAttempt(env, 't1', {
            ...(await attempt({ clientId: 'no-attestation', attestation })),
            now: NOW_MS + 3,
          })
        ).toBe(false);
      }
      expect(kv.put.mock.calls.length).toBe(writes);
      expect((await loadWalletRefusalLog(env, 't1')).items).toHaveLength(1);
    });

    it('stops at the end of the window, and stops writing once the capture is full', async () => {
      const { env, kv } = fakeEnv();
      await startWalletRefusalCapture(env, 't1', NOW_MS);
      for (let index = 0; index < WALLET_REFUSAL_MAX_ITEMS + 3; index++) {
        await recordRefusedWalletAttempt(env, 't1', {
          ...(await attempt({ clientId: `wallet-${index}` })),
          now: NOW_MS + index,
        });
      }
      // One write for the window, then one per kept entry: a flood cannot write more.
      expect(kv.put.mock.calls.length).toBe(1 + WALLET_REFUSAL_MAX_ITEMS);
      const log = await loadWalletRefusalLog(env, 't1');
      expect(log.items).toHaveLength(WALLET_REFUSAL_MAX_ITEMS);
      expect(log.items[0].clientId).toBe(`wallet-${WALLET_REFUSAL_MAX_ITEMS - 1}`);

      const fresh = fakeEnv();
      await startWalletRefusalCapture(fresh.env, 't1', NOW_MS);
      const end = NOW_MS + WALLET_REFUSAL_CAPTURE_SECONDS * 1000;
      expect(
        await recordRefusedWalletAttempt(fresh.env, 't1', { ...(await attempt()), now: end })
      ).toBe(false);
    });

    it('keeps attempts apart that differ in the subject or the redirect only', async () => {
      const { env } = fakeEnv();
      await startWalletRefusalCapture(env, 't1', NOW_MS);
      const long = `https://wallet.example.com/${'a'.repeat(400)}`;
      const first = await attempt({ redirectUri: `${long}/one` });
      expect(await recordRefusedWalletAttempt(env, 't1', { ...first, now: NOW_MS + 1 })).toBe(true);
      // Same wallet again: nothing new.
      expect(await recordRefusedWalletAttempt(env, 't1', { ...first, now: NOW_MS + 2 })).toBe(
        false
      );
      // The redirect differs after the 256th character only.
      expect(
        await recordRefusedWalletAttempt(env, 't1', {
          ...(await attempt({ redirectUri: `${long}/two` })),
          now: NOW_MS + 3,
        })
      ).toBe(true);
      expect((await loadWalletRefusalLog(env, 't1')).items).toHaveLength(2);
    });

    it('keeps only refusals that are about the allowlist', async () => {
      const { env } = fakeEnv();
      await startWalletRefusalCapture(env, 't1', NOW_MS);
      for (const reason of [
        'attestation_expired',
        'attestation_pop_invalid',
        'attestation_malformed',
      ]) {
        expect(
          await recordRefusedWalletAttempt(env, 't1', {
            ...(await attempt({ reason, clientId: reason })),
            now: NOW_MS + 1,
          })
        ).toBe(false);
      }
      for (const reason of ['wallet_not_allowed', 'attestation_chain_untrusted']) {
        expect(
          await recordRefusedWalletAttempt(env, 't1', {
            ...(await attempt({ reason, clientId: reason })),
            now: NOW_MS + 1,
          })
        ).toBe(true);
      }
    });

    it('leaves out a request refused before the window was opened, however late it arrives', async () => {
      const { env } = fakeEnv();
      await startWalletRefusalCapture(env, 't1', NOW_MS);
      expect(
        await recordRefusedWalletAttempt(env, 't1', { ...(await attempt()), now: NOW_MS - 1 })
      ).toBe(false);
      expect(
        await recordRefusedWalletAttempt(env, 't1', { ...(await attempt()), now: NOW_MS })
      ).toBe(true);
    });

    it('forgets the earlier window when one is opened or the record is cleared', async () => {
      const { env } = fakeEnv();
      await startWalletRefusalCapture(env, 't1', NOW_MS);
      await recordRefusedWalletAttempt(env, 't1', { ...(await attempt()), now: NOW_MS + 1 });
      expect((await startWalletRefusalCapture(env, 't1', NOW_MS + 2)).items).toEqual([]);
      expect((await loadWalletRefusalLog(env, 't1')).items).toEqual([]);
      await recordRefusedWalletAttempt(env, 't1', { ...(await attempt()), now: NOW_MS + 3 });
      await clearWalletRefusalLog(env, 't1');
      expect(await loadWalletRefusalLog(env, 't1')).toEqual(EMPTY);
    });

    it('does not bring back what was cleared or restarted when a write was already under way', async () => {
      for (const then of ['clear', 'restart'] as const) {
        const { env, kv } = fakeEnv();
        await startWalletRefusalCapture(env, 't1', NOW_MS);
        await recordRefusedWalletAttempt(env, 't1', {
          ...(await attempt({ clientId: 'kept-before' })),
          now: NOW_MS + 1,
        });
        // The request has read the window and its entries; the administrator acts before it writes.
        const put = kv.put.getMockImplementation()!;
        let acted = false;
        kv.put.mockImplementation(async (key: string, value: string, options?: unknown) => {
          if (!acted) {
            acted = true;
            kv.put.mockImplementation(put);
            if (then === 'clear') await clearWalletRefusalLog(env, 't1');
            else await startWalletRefusalCapture(env, 't1', NOW_MS + 5);
          }
          return put(key, value, options);
        });
        await recordRefusedWalletAttempt(env, 't1', {
          ...(await attempt({ clientId: 'late' })),
          now: NOW_MS + 2,
        });
        const log = await loadWalletRefusalLog(env, 't1');
        expect(log.items, then).toEqual([]);
        expect(log.captureUntil, then).toBe(
          then === 'clear' ? 0 : NOW_MS + 5 + WALLET_REFUSAL_CAPTURE_SECONDS * 1000
        );
      }
    });

    it('never throws into the request: a failing or corrupt store records nothing', async () => {
      const failing = fakeEnv();
      await startWalletRefusalCapture(failing.env, 't1', NOW_MS);
      failing.kv.put.mockRejectedValue(new Error('kv down'));
      expect(
        await recordRefusedWalletAttempt(failing.env, 't1', { ...(await attempt()), now: NOW_MS })
      ).toBe(false);
      for (const corrupt of ['not json', '{"version":2}', '[]', '{"version":1,"id":"x"}']) {
        const { env } = fakeEnv(corrupt);
        expect((await loadWalletRefusalLog(env, 't1')).captureUntil).toBe(0);
        expect(await recordRefusedWalletAttempt(env, 't1', await attempt())).toBe(false);
      }
      expect(await recordRefusedWalletAttempt({} as Env, 't1', await attempt())).toBe(false);
      // Reading for the administrator is different: a store that cannot be read is not "empty".
      const down = fakeEnv();
      await startWalletRefusalCapture(down.env, 't1', NOW_MS);
      down.kv.get.mockRejectedValue(new Error('kv down'));
      await expect(loadWalletRefusalLog(down.env, 't1')).rejects.toThrow('kv down');
      expect(
        await recordRefusedWalletAttempt(down.env, 't1', { ...(await attempt()), now: NOW_MS })
      ).toBe(false);
      await expect(loadWalletRefusalLog({} as Env, 't1')).rejects.toThrow();
      await expect(startWalletRefusalCapture({} as Env, 't1')).rejects.toThrow();
      await expect(clearWalletRefusalLog({} as Env, 't1')).rejects.toThrow();
    });
  });
});
