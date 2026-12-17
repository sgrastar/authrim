import { describe, expect, it } from 'vitest';
import {
  canonicalLoginUiAssertion,
  signLoginUiAssertion,
  verifyLoginUiAssertion,
  type LoginUiAssertionV1,
} from '../login-ui-assertion';

const SECRET = 'assertion-secret-for-tests';
const NOW = 1_800_000_000_000;

function assertion(overrides: Partial<LoginUiAssertionV1> = {}): LoginUiAssertionV1 {
  return {
    v: 1,
    hostRole: 'login',
    publicHost: 'login.example.test',
    hostBrowserOrigin: 'https://login.example.test',
    presentedOrigin: { kind: 'present', origin: 'https://login.example.test', source: 'origin' },
    method: 'POST',
    target: '/api/auth/login',
    ts: NOW,
    clientIp: '203.0.113.9',
    ...overrides,
  };
}

const expectation = { method: 'POST', target: '/api/auth/login', nowMs: NOW };

describe('login UI assertion', () => {
  it('round-trips through sign and verify', async () => {
    const header = await signLoginUiAssertion(SECRET, assertion());
    await expect(verifyLoginUiAssertion(SECRET, header, expectation)).resolves.toEqual(assertion());
  });

  it('round-trips an absent presented origin', async () => {
    const value = assertion({ presentedOrigin: { kind: 'absent' } });
    const header = await signLoginUiAssertion(SECRET, value);
    await expect(verifyLoginUiAssertion(SECRET, header, expectation)).resolves.toEqual(value);
  });

  it('drops a different secret', async () => {
    const header = await signLoginUiAssertion(SECRET, assertion());
    await expect(verifyLoginUiAssertion('another-secret', header, expectation)).resolves.toBeNull();
  });

  it('drops a payload altered by one byte even when the MAC part is kept', async () => {
    const header = await signLoginUiAssertion(SECRET, assertion());
    const [payload, mac] = header.split('.');
    const flipped = (payload[10] === 'A' ? 'B' : 'A') + '';
    const tampered = `${payload.slice(0, 10)}${flipped}${payload.slice(11)}.${mac}`;
    await expect(verifyLoginUiAssertion(SECRET, tampered, expectation)).resolves.toBeNull();
  });

  it('drops a damaged MAC', async () => {
    const header = await signLoginUiAssertion(SECRET, assertion());
    const [payload, mac] = header.split('.');
    const damaged = `${payload}.${mac.slice(0, -2)}${mac.endsWith('AA') ? 'BB' : 'AA'}`;
    await expect(verifyLoginUiAssertion(SECRET, damaged, expectation)).resolves.toBeNull();
  });

  it.each(['', 'nodot', 'a.b.c', '.', '!!!.???', 'e30.e30'])(
    'drops the malformed header %j without throwing',
    async (header) => {
      await expect(verifyLoginUiAssertion(SECRET, header, expectation)).resolves.toBeNull();
    }
  );

  it('accepts the edge of the 60 s window and drops 61 s, in both directions', async () => {
    const header = await signLoginUiAssertion(SECRET, assertion());
    await expect(
      verifyLoginUiAssertion(SECRET, header, { ...expectation, nowMs: NOW + 60_000 })
    ).resolves.not.toBeNull();
    await expect(
      verifyLoginUiAssertion(SECRET, header, { ...expectation, nowMs: NOW + 61_000 })
    ).resolves.toBeNull();
    await expect(
      verifyLoginUiAssertion(SECRET, header, { ...expectation, nowMs: NOW - 61_000 })
    ).resolves.toBeNull();
  });

  it('never widens the window past 60 s', async () => {
    const header = await signLoginUiAssertion(SECRET, assertion());
    await expect(
      verifyLoginUiAssertion(SECRET, header, {
        ...expectation,
        nowMs: NOW + 120_000,
        maxSkewMs: 600_000,
      })
    ).resolves.toBeNull();
  });

  it('drops a method or target that does not match the request', async () => {
    const header = await signLoginUiAssertion(SECRET, assertion());
    await expect(
      verifyLoginUiAssertion(SECRET, header, { ...expectation, method: 'GET' })
    ).resolves.toBeNull();
    await expect(
      verifyLoginUiAssertion(SECRET, header, { ...expectation, target: '/api/auth/other' })
    ).resolves.toBeNull();
  });

  it('accepts a replay inside the window (de-duplication is downstream)', async () => {
    const header = await signLoginUiAssertion(SECRET, assertion());
    expect(await verifyLoginUiAssertion(SECRET, header, expectation)).not.toBeNull();
    expect(
      await verifyLoginUiAssertion(SECRET, header, { ...expectation, nowMs: NOW + 30_000 })
    ).not.toBeNull();
  });

  it('drops a correctly signed payload that is not a well-formed assertion', async () => {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(SECRET),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const bytes = encoder.encode(canonicalLoginUiAssertion({ ...assertion(), v: 2 } as never));
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes));
    const b64 = (data: Uint8Array) =>
      btoa(String.fromCharCode(...data))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
    await expect(
      verifyLoginUiAssertion(SECRET, `${b64(bytes)}.${b64(mac)}`, expectation)
    ).resolves.toBeNull();
  });

  describe('only the canonical encoding verifies', () => {
    const encoder = new TextEncoder();
    const b64 = (data: Uint8Array) =>
      btoa(String.fromCharCode(...data))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
    async function signedBytes(bytes: Uint8Array): Promise<[string, string]> {
      const key = await crypto.subtle.importKey(
        'raw',
        encoder.encode(SECRET),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
      );
      const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes));
      return [b64(bytes), b64(mac)];
    }
    const signedText = (text: string) => signedBytes(encoder.encode(text));

    it('drops padded parts', async () => {
      const [payload, mac] = (await signLoginUiAssertion(SECRET, assertion())).split('.');
      const pad = (part: string) => part + '='.repeat((4 - (part.length % 4)) % 4);
      expect(pad(mac)).not.toBe(mac);
      await expect(
        verifyLoginUiAssertion(SECRET, `${pad(payload)}.${pad(mac)}`, expectation)
      ).resolves.toBeNull();
      await expect(
        verifyLoginUiAssertion(SECRET, `${payload}.${pad(mac)}`, expectation)
      ).resolves.toBeNull();
    });

    it('drops a part whose unused trailing bits differ', async () => {
      const [payload, mac] = (await signLoginUiAssertion(SECRET, assertion())).split('.');
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
      const last = alphabet.indexOf(mac[mac.length - 1]);
      // The final character of a 32 byte MAC carries 2 unused bits: flip them.
      const alternate = mac.slice(0, -1) + alphabet[last ^ 1];
      await expect(
        verifyLoginUiAssertion(SECRET, `${payload}.${alternate}`, expectation)
      ).resolves.toBeNull();
    });

    it('drops a signed payload with reordered keys', async () => {
      const value = assertion();
      const reordered = JSON.stringify(Object.fromEntries(Object.entries(value).reverse()));
      expect(reordered).not.toBe(canonicalLoginUiAssertion(value));
      const [payload, mac] = await signedText(reordered);
      await expect(
        verifyLoginUiAssertion(SECRET, `${payload}.${mac}`, expectation)
      ).resolves.toBeNull();
    });

    it('drops a signed payload with an extra key or whitespace', async () => {
      const canonical = canonicalLoginUiAssertion(assertion());
      const firstComma = canonical.indexOf(',');
      expect(canonical.endsWith('}')).toBe(true);
      expect(firstComma).toBeGreaterThan(0);
      for (const text of [
        `${canonical.slice(0, -1)},"extra":1}`,
        `${canonical.slice(0, firstComma)}, ${canonical.slice(firstComma + 1)}`,
      ]) {
        const [payload, mac] = await signedText(text);
        await expect(
          verifyLoginUiAssertion(SECRET, `${payload}.${mac}`, expectation)
        ).resolves.toBeNull();
      }
    });

    it('drops a signed payload led by a UTF-8 byte order mark', async () => {
      const canonical = encoder.encode(canonicalLoginUiAssertion(assertion()));
      const [payload, mac] = await signedBytes(new Uint8Array([0xef, 0xbb, 0xbf, ...canonical]));
      await expect(
        verifyLoginUiAssertion(SECRET, `${payload}.${mac}`, expectation)
      ).resolves.toBeNull();
    });

    it('drops a signed payload that is not well-formed UTF-8', async () => {
      const canonical = encoder.encode(
        canonicalLoginUiAssertion(assertion({ publicHost: 'loginX.example.test' }))
      );
      const at = canonical.indexOf('X'.charCodeAt(0));
      expect(at).toBeGreaterThan(0);
      // A lone continuation byte and a truncated two-byte sequence in a string value.
      for (const invalid of [0x80, 0xc3]) {
        const bytes = Uint8Array.from(canonical);
        bytes[at] = invalid;
        const [payload, mac] = await signedBytes(bytes);
        await expect(
          verifyLoginUiAssertion(SECRET, `${payload}.${mac}`, expectation)
        ).resolves.toBeNull();
      }
    });

    it('accepts the canonical encoding of the same payload', async () => {
      const [payload, mac] = await signedText(canonicalLoginUiAssertion(assertion()));
      await expect(
        verifyLoginUiAssertion(SECRET, `${payload}.${mac}`, expectation)
      ).resolves.not.toBeNull();
    });
  });

  it('the canonical form does not depend on key order', () => {
    const value = assertion();
    const reordered = Object.fromEntries(Object.entries(value).reverse()) as LoginUiAssertionV1;
    expect(canonicalLoginUiAssertion(reordered)).toBe(canonicalLoginUiAssertion(value));
    expect(canonicalLoginUiAssertion(value)).not.toMatch(/\s/);
    expect(canonicalLoginUiAssertion(value).startsWith('{"clientIp":')).toBe(true);
  });
});
