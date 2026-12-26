import { safeFetch, type ExternalIdpHttpTarget } from '@authrim/ar-lib-core';
import { describe, expect, it, vi } from 'vitest';
import {
  AWS_EXTERNAL_IDP_DESTINATION_REFUSED,
  AWS_EXTERNAL_IDP_RELAY_UNAVAILABLE,
  createAwsExternalIdpHttpPort,
} from './external-idp-http';
import type { EgressRelayRequest } from './relay-contract';

const ISSUER = 'https://idp.example.test';
const TARGET: ExternalIdpHttpTarget = {
  issuer: ISSUER,
  endpoints: ['https://tokens.example.test/token'],
};
const LIMITS = { timeoutMs: 5_000, maxResponseSize: 4_096 };

const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) => ({
  status,
  headers: { 'content-type': 'application/json', ...headers },
  bodyBase64: btoa(JSON.stringify(body)),
});

function relayAnswering(answer: (request: EgressRelayRequest) => unknown = () => reply({})) {
  const invoke = vi.fn(async (request: EgressRelayRequest) => answer(request));
  return { invoke, port: createAwsExternalIdpHttpPort({ invoke }) };
}

describe('the destination check', () => {
  it.each([
    ['another host', 'https://evil.example.test/token'],
    ['a host that only ends the same', 'https://evil-idp.example.test/'],
    ['a subdomain', 'https://a.idp.example.test/'],
    ['another port', 'https://idp.example.test:8443/'],
    ['plain http', 'http://idp.example.test/'],
    ['credentials', 'https://idp.example.test@evil.example.test/'],
    ['the metadata address', 'https://169.254.169.254/latest/meta-data'],
  ])('refuses %s before the relay is asked', async (_name, url) => {
    const { invoke, port } = relayAnswering();
    await expect(port.forProvider(TARGET)(url, {}, LIMITS)).rejects.toThrow(
      AWS_EXTERNAL_IDP_DESTINATION_REFUSED
    );
    expect(invoke).not.toHaveBeenCalled();
  });

  it('refuses a method sign-in does not use', async () => {
    const { invoke, port } = relayAnswering();
    await expect(
      port.forProvider(TARGET)(`${ISSUER}/x`, { method: 'DELETE' }, LIMITS)
    ).rejects.toThrow(AWS_EXTERNAL_IDP_DESTINATION_REFUSED);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('allows the issuer and a configured endpoint', async () => {
    const { invoke, port } = relayAnswering();
    const send = port.forProvider(TARGET);
    await send(`${ISSUER}/jwks`, {}, LIMITS);
    await send('https://tokens.example.test/token', { method: 'POST' }, LIMITS);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['Google', 'https://accounts.google.com', 'https://openidconnect.googleapis.com/v1/userinfo'],
    ['Microsoft', 'https://login.microsoftonline.com/common/v2.0', 'https://graph.microsoft.com/x'],
    ['GitHub', 'https://github.com', 'https://api.github.com/user/emails'],
    ['Facebook', 'https://www.facebook.com', 'https://graph.facebook.com/me'],
    ['X', 'https://twitter.com', 'https://api.twitter.com/2/users/me'],
    ['LinkedIn', 'https://www.linkedin.com/oauth', 'https://api.linkedin.com/v2/userinfo'],
  ])('allows the fixed hosts of %s to it and to no other', async (_name, issuer, url) => {
    const { invoke, port } = relayAnswering();
    await port.forProvider({ issuer, endpoints: [] })(url, {}, LIMITS);
    expect(invoke).toHaveBeenCalledTimes(1);
    await expect(port.forProvider(TARGET)(url, {}, LIMITS)).rejects.toThrow(
      AWS_EXTERNAL_IDP_DESTINATION_REFUSED
    );
  });

  it('allows a host the discovery document names, for that provider only', async () => {
    const jwks = 'https://keys.example.test/jwks';
    const { port } = relayAnswering((request) =>
      reply(request.url.endsWith('openid-configuration') ? { issuer: ISSUER, jwks_uri: jwks } : {})
    );
    const send = port.forProvider(TARGET);
    await expect(send(jwks, {}, LIMITS)).rejects.toThrow(AWS_EXTERNAL_IDP_DESTINATION_REFUSED);
    await send(`${ISSUER}/.well-known/openid-configuration`, {}, LIMITS);
    await expect(send(jwks, {}, LIMITS)).resolves.toMatchObject({ status: 200 });
    await expect(port.forProvider(TARGET)(jwks, {}, LIMITS)).rejects.toThrow(
      AWS_EXTERNAL_IDP_DESTINATION_REFUSED
    );
  });

  it.each([
    ['of another issuer', '/.well-known/openid-configuration', 'https://other.example.test', 200],
    ['at another path', '/elsewhere', ISSUER, 200],
    ['with an error status', '/.well-known/openid-configuration', ISSUER, 400],
  ])('learns nothing from a document %s', async (_name, path, issuer, status) => {
    const jwks = 'https://keys.example.test/jwks';
    const { port } = relayAnswering(() => reply({ issuer, jwks_uri: jwks }, status));
    const send = port.forProvider(TARGET);
    await send(`${ISSUER}${path}`, {}, LIMITS);
    await expect(send(jwks, {}, LIMITS)).rejects.toThrow(AWS_EXTERNAL_IDP_DESTINATION_REFUSED);
  });
});

describe('the exchange with the relay', () => {
  it('hands over the form as the caller wrote it and reads the answer', async () => {
    const { invoke, port } = relayAnswering(() =>
      reply({ access_token: 'x' }, 200, { 'content-encoding': 'gzip', 'content-length': '5' })
    );
    const response = await port.forProvider(TARGET)(
      'https://tokens.example.test/token',
      { method: 'POST', body: new URLSearchParams({ code: 'a b' }), headers: { Accept: 'x/y' } },
      LIMITS
    );
    const [request] = invoke.mock.calls[0];
    expect(atob(request.bodyBase64 ?? '')).toBe('code=a+b');
    expect(request).toMatchObject({
      method: 'POST',
      // Two seconds of the caller's five are the invocation's.
      timeoutMs: 3_000,
      sendByMs: expect.any(Number) as unknown,
      deadlineMs: expect.any(Number) as unknown,
      maxResponseBytes: 4_096,
      headers: {
        accept: 'x/y',
        'content-type': expect.stringContaining('application/x-www-form-urlencoded') as unknown,
      },
    });
    expect(response.headers.has('content-encoding')).toBe(false);
    await expect(response.json()).resolves.toEqual({ access_token: 'x' });
  });

  it('does not follow a redirect, also through safeFetch', async () => {
    const { invoke, port } = relayAnswering(() =>
      reply({}, 302, { location: 'https://evil.example.test/' })
    );
    const transport = port.forProvider(TARGET);
    await expect(transport(`${ISSUER}/x`, {}, LIMITS)).resolves.toMatchObject({ status: 302 });
    await safeFetch(`${ISSUER}/x`, { transport }).catch(() => undefined);
    expect(invoke.mock.calls.map(([request]) => request.url)).toEqual([
      `${ISSUER}/x`,
      `${ISSUER}/x`,
    ]);
  });

  it.each([
    ['an error code', { error: 'timeout' }, `${AWS_EXTERNAL_IDP_RELAY_UNAVAILABLE}:timeout`],
    ['an answer outside the contract', { ok: true }, AWS_EXTERNAL_IDP_RELAY_UNAVAILABLE],
  ])('fails on %s', async (_name, answer, message) => {
    const { port } = relayAnswering(() => answer);
    await expect(port.forProvider(TARGET)(`${ISSUER}/x`, {}, LIMITS)).rejects.toThrow(message);
  });

  it('stops waiting when the caller gives up', async () => {
    const { port } = relayAnswering(() => new Promise(() => undefined));
    const controller = new AbortController();
    const pending = port.forProvider(TARGET)(`${ISSUER}/x`, { signal: controller.signal }, LIMITS);
    controller.abort(new Error('gave_up'));
    await expect(pending).rejects.toThrow('gave_up');
  });
});
