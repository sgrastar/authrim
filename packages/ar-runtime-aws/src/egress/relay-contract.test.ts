import { describe, expect, it } from 'vitest';
import {
  EGRESS_RELAY_ERROR_CODES,
  decodeEgressBody,
  EGRESS_RELAY_LIMITS,
  encodeEgressBody,
  isEgressRelayFailure,
  parseEgressRelayRequest,
  parseEgressRelayResponse,
  parseEgressUrl,
} from './relay-contract';

const REQUEST = {
  url: 'https://idp.example.test/token',
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  bodyBase64: btoa('a=1'),
  timeoutMs: 5_000,
  maxResponseBytes: 1_024,
};
const REPLY = {
  status: 200,
  headers: { 'content-type': 'application/json' },
  bodyBase64: btoa('{}'),
};
const base64Of = (bytes: number) => btoa('\0'.repeat(bytes));

describe('parseEgressUrl', () => {
  it('takes an absolute https URL only', () => {
    expect(parseEgressUrl('https://idp.example.test:8443/a?b=c')?.host).toBe(
      'idp.example.test:8443'
    );
    for (const value of [
      'http://idp.example.test/',
      'https://user:pass@idp.example.test/',
      'https://idp.example.test/#x',
      '/token',
      'file:///etc/passwd',
      `https://idp.example.test/${'a'.repeat(EGRESS_RELAY_LIMITS.urlLength)}`,
      undefined,
    ])
      expect(parseEgressUrl(value)).toBeNull();
  });
});

describe('the body encoding', () => {
  it('gives every byte back, over more than one part', () => {
    const bytes = Uint8Array.from({ length: 20_000 }, (_value, index) => index % 256);
    expect(decodeEgressBody(encodeEgressBody(bytes))).toEqual(bytes);
    expect(encodeEgressBody(new Uint8Array())).toBe('');
  });
});

describe('parseEgressRelayRequest', () => {
  it('takes a request within the limits, also after JSON', () => {
    expect(parseEgressRelayRequest(JSON.parse(JSON.stringify(REQUEST)) as unknown)).toEqual(
      REQUEST
    );
    const { bodyBase64: _body, ...withoutBody } = REQUEST;
    expect(parseEgressRelayRequest({ ...withoutBody, method: 'GET' })).not.toBeNull();
  });

  it.each([
    ['nothing', null],
    ['a list', [REQUEST]],
    ['an unknown key', { ...REQUEST, followRedirects: true }],
    ['plain http', { ...REQUEST, url: 'http://idp.example.test/token' }],
    ['another method', { ...REQUEST, method: 'DELETE' }],
    ['a GET with a body', { ...REQUEST, method: 'GET' }],
    ['a Host header', { ...REQUEST, headers: { host: 'other.example.test' } }],
    ['an upper-case header name', { ...REQUEST, headers: { Accept: '*/*' } }],
    ['a line break in a header', { ...REQUEST, headers: { accept: 'a\r\nx: y' } }],
    ['a header that is not text', { ...REQUEST, headers: { accept: 1 } }],
    ['a body that is not base64', { ...REQUEST, bodyBase64: 'a=1' }],
    ['too long a body', { ...REQUEST, bodyBase64: base64Of(EGRESS_RELAY_LIMITS.requestBytes + 1) }],
    ['no time', { ...REQUEST, timeoutMs: 0 }],
    ['too much time', { ...REQUEST, timeoutMs: EGRESS_RELAY_LIMITS.timeoutMs + 1 }],
    [
      'too large a response',
      { ...REQUEST, maxResponseBytes: EGRESS_RELAY_LIMITS.responseBytes + 1 },
    ],
  ])('refuses %s', (_name, value) => {
    expect(parseEgressRelayRequest(value)).toBeNull();
  });
});

describe('parseEgressRelayResponse', () => {
  it('takes a reply within the size asked for, a redirect included', () => {
    expect(parseEgressRelayResponse(REPLY, 2)).toEqual(REPLY);
    expect(parseEgressRelayResponse({ ...REPLY, status: 302 }, 2)).not.toBeNull();
    expect(parseEgressRelayResponse(REPLY, 1)).toBeNull();
  });

  it('takes each error code and no other', () => {
    for (const error of EGRESS_RELAY_ERROR_CODES) {
      const answer = parseEgressRelayResponse({ error }, 1);
      expect(answer && isEgressRelayFailure(answer)).toBe(true);
    }
    expect(parseEgressRelayResponse({ error: 'something_else' }, 1)).toBeNull();
  });

  it.each([
    ['nothing', undefined],
    ['text', 'ok'],
    ['an unknown key', { ...REPLY, url: 'https://idp.example.test/' }],
    ['a status outside HTTP', { ...REPLY, status: 99 }],
    ['no body', { status: 200, headers: {} }],
    ['an error beside a reply', { ...REPLY, error: 'timeout' }],
  ])('refuses %s', (_name, value) => {
    expect(parseEgressRelayResponse(value, 1_024)).toBeNull();
  });
});
