import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { safeFetch } from '@authrim/ar-lib-core';
import type { LambdaContext, LambdaEvent } from 'hono/aws-lambda';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { createAwsExternalIdpHttpPort } from './external-idp-http';
import {
  EGRESS_RELAY_INVOCATION_MARGIN_MS,
  EGRESS_RELAY_LIMITS,
  type EgressRelayRequest,
} from './relay-contract';
import { createEgressRelayHandler, type EgressRelayDependencies } from './relay-handler';
import { createEgressRelayInvoker, type EgressRelayLambdaClient } from './relay-invoker';
import {
  ANSWER_MARGIN_MS,
  API_INTEGRATION_TIMEOUT_MS,
  MIN_CALL_MS,
  MIN_LEFT_FOR_POST_MS,
  egressTimes,
  withRequestDeadline,
} from './request-deadline';

const ISSUER = 'https://idp.example.test';
const NOW = 1_800_000_000_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Run `work` as a request received at `timeEpoch`, with `remaining` left to the function. */
function during<T>(
  work: () => Promise<T>,
  options: { timeEpoch?: unknown; remaining?: number } = {}
): Promise<T> {
  const { timeEpoch, remaining } = { timeEpoch: NOW, remaining: 30_000, ...options };
  const event = { requestContext: { timeEpoch } } as unknown as LambdaEvent;
  const context =
    remaining === undefined
      ? undefined
      : ({ getRemainingTimeInMillis: () => remaining } as unknown as LambdaContext);
  return withRequestDeadline(work)(event, context);
}
const timeoutFor = async (limit: number, method: 'GET' | 'POST' = 'GET') =>
  egressTimes(limit, method)?.timeoutMs;

/**
 * The real port, invoker and relay. The Lambda client between them starts the relay `startup` after
 * it was called and, as AWS does, lets it run on when the caller gives up. The provider answers
 * `provider` after the request reached it. All of them, and `safeFetch`, race on the same timers.
 */
function relayWith({ startup = 0, provider }: { startup?: number; provider: number }) {
  const requests: EgressRelayRequest[] = [];
  /** What reached the provider, and when each relay had finished. */
  const sent: number[] = [];
  const finished: number[] = [];
  const aborted: number[] = [];
  const open: EgressRelayDependencies['open'] = (_options, onResponse) => {
    const socket = new EventEmitter();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outgoing = Object.assign(new EventEmitter(), {
      end() {
        sent.push(Date.now() - NOW);
        timer = setTimeout(
          () =>
            onResponse(
              Object.assign(Readable.from([new TextEncoder().encode('{}')]), {
                statusCode: 200,
                headers: {},
              }) as unknown as IncomingMessage
            ),
          provider
        );
      },
      destroy: () => clearTimeout(timer),
    });
    queueMicrotask(() => {
      outgoing.emit('socket', socket);
      socket.emit('connect');
    });
    return outgoing as unknown as ClientRequest;
  };
  const relay = createEgressRelayHandler({
    resolve: async () => [{ address: '93.184.215.14', family: 4 }],
    open,
    log: () => undefined,
  });
  const send: EgressRelayLambdaClient['send'] = (command, options) =>
    new Promise((resolve, reject) => {
      const request = JSON.parse(
        new TextDecoder().decode(command.input.Payload as Uint8Array)
      ) as EgressRelayRequest;
      requests.push(request);
      const start = () => {
        void relay(request).then((answer) => {
          finished.push(Date.now() - NOW);
          resolve({ StatusCode: 200, Payload: new TextEncoder().encode(JSON.stringify(answer)) });
        });
      };
      // A fake timer of zero set during another one takes a millisecond.
      if (startup > 0) setTimeout(start, startup);
      else start();
      options?.abortSignal?.addEventListener('abort', () => {
        aborted.push(Date.now() - NOW);
        reject(new Error('aborted'));
      });
    });
  const port = createAwsExternalIdpHttpPort(
    createEgressRelayInvoker('arn:aws:lambda:x:1:function:relay', { send }, () => undefined)
  );
  const transport = port.forProvider({ issuer: ISSUER, endpoints: [] });
  const call = async (
    path: string,
    method: 'GET' | 'POST' = 'GET',
    timeoutMs = 10_000,
    signal?: AbortSignal
  ) => {
    const response = await safeFetch(`${ISSUER}/${path}`, {
      method,
      ...(method === 'POST' ? { body: 'code=one-time' } : {}),
      ...(signal ? { signal } : {}),
      timeoutMs,
      transport,
    });
    return response.text();
  };
  return { call, requests, sent, finished, aborted };
}

/** What `work` came to and when, with every timer run in order. */
async function outcome(work: () => Promise<unknown>, options?: Parameters<typeof during>[1]) {
  const settled = during(work, options).then(
    (value) => ({ value, at: Date.now() - NOW }),
    (error: Error) => ({ error: error.message, at: Date.now() - NOW })
  );
  await vi.advanceTimersByTimeAsync(60_000);
  return settled;
}

describe('one deadline for the calls of a request', () => {
  it('does not send the token call when the calls before it used the time up', async () => {
    const { call, requests } = relayWith({ startup: 1_900, provider: 7_500 });
    const result = await outcome(async () => {
      await call('.well-known/openid-configuration');
      await call('jwks');
      await call('userinfo', 'GET', 5_000).catch(() => undefined);
      await call('token', 'POST');
    });
    expect(result).toMatchObject({ error: 'aws_external_idp_relay_unavailable:timeout' });
    expect(requests.map(({ url }) => url)).toEqual([
      `${ISSUER}/.well-known/openid-configuration`,
      `${ISSUER}/jwks`,
      `${ISSUER}/userinfo`,
    ]);
  });

  it('shrinks the relay’s time with the time left', async () => {
    const { call, requests } = relayWith({ provider: 7_000 });
    await outcome(async () => {
      for (const path of ['a', 'b', 'c', 'd']) await call(path);
    });
    // Of 27 seconds, 27, 20, 13 and 6 are left; two of each are the invocation's.
    expect(requests.map(({ timeoutMs }) => timeoutMs)).toEqual([8_000, 8_000, 8_000, 4_000]);
  });

  it('ends the relay before the caller, however late the relay starts', async () => {
    // Had the relay been given all ten seconds, the caller would have left at ten with the
    // provider still answering, or having answered with the code spent.
    const late = relayWith({ startup: 1_400, provider: 9_000 });
    expect(await outcome(() => late.call('token', 'POST'))).toEqual({
      error: 'aws_external_idp_relay_unavailable:timeout',
      at: 9_400,
    });
    expect(late.requests[0].timeoutMs).toBe(8_000);
    expect(late.aborted).toEqual([]);
  });

  it('cuts a relay that starts late at the end of the wait, not after its own full time', async () => {
    // Three seconds late with eight of its own, it would have run to eleven; the caller left at ten.
    const late = relayWith({ startup: 3_000, provider: 7_000 });
    expect(await outcome(() => late.call('token', 'POST'))).toEqual({
      error: 'aws_external_idp_relay_unavailable:timeout',
      at: 9_500,
    });
    expect(late.aborted).toEqual([]);
    const intime = relayWith({ startup: 3_000, provider: 6_000 });
    vi.setSystemTime(NOW);
    expect(await outcome(() => intime.call('token', 'POST'))).toEqual({ value: '{}', at: 9_000 });
  });

  it('does not send when the relay starts too late for an answer', async () => {
    const late = relayWith({ startup: 7_501, provider: 100 });
    expect(await outcome(() => late.call('token', 'POST'))).toMatchObject({ at: 7_501 });
    expect(late.sent).toEqual([]);
  });

  it('does not send a POST that starts too late for the reads after it', async () => {
    // Twelve seconds left to the request, three of them for the answer: nine for calls.
    const options = { remaining: 12_000 };
    const post = relayWith({ startup: 3_501, provider: 100 });
    expect(await outcome(() => post.call('token', 'POST'), options)).toMatchObject({ at: 3_501 });
    expect(post.sent).toEqual([]);
    vi.setSystemTime(NOW);
    const get = relayWith({ startup: 3_501, provider: 100 });
    expect(await outcome(() => get.call('userinfo'), options)).toMatchObject({ value: '{}' });
  });

  it('gets the answer of a provider that takes all of its time', async () => {
    const { call } = relayWith({ startup: 1_400, provider: 7_999 });
    expect(await outcome(() => call('token', 'POST'))).toEqual({ value: '{}', at: 9_399 });
  });

  it('gets it within a short limit too', async () => {
    const { call, requests } = relayWith({ startup: 1_400, provider: 2_999 });
    expect(await outcome(() => call('jwks', 'GET', 5_000))).toEqual({ value: '{}', at: 4_399 });
    expect(requests[0].timeoutMs).toBe(3_000);
  });

  it('ends the wait when the caller’s signal aborts, and sends nothing after it', async () => {
    const { call, requests, sent, finished, aborted } = relayWith({
      startup: 3_000,
      provider: 20_000,
    });
    const caller = new AbortController();
    setTimeout(() => caller.abort(new Error('caller left')), 1_500);
    const result = await outcome(() => call('token', 'POST', 10_000, caller.signal));
    expect(result).toEqual({ error: 'caller left', at: 1_500 });
    expect(aborted).toEqual([1_500]);
    // The relay, which nothing can call back, is done within its own deadline.
    expect(sent).toEqual([3_000]);
    expect(finished).toEqual([9_500]);
    await expect(call('token', 'POST', 10_000, caller.signal)).rejects.toThrow('caller left');
    expect(requests).toHaveLength(1);
  });

  it('counts from API Gateway’s receipt, or the function’s remaining time where that is less', async () => {
    // A cold start of six seconds.
    expect(await during(() => timeoutFor(60_000), { timeEpoch: NOW - 6_000 })).toBe(19_000);
    expect(await during(() => timeoutFor(60_000), { remaining: 15_000 })).toBe(10_000);
    expect(await during(() => timeoutFor(60_000), { remaining: undefined })).toBe(25_000);
    // A receipt that is missing or in the future gives no more than the whole time.
    for (const timeEpoch of [NOW + 60_000, 0, undefined, '1'])
      expect(await during(() => timeoutFor(60_000), { timeEpoch })).toBe(25_000);
  });

  it('starts nothing below the least useful time, which is more for a POST', async () => {
    const left = (ms: number) => ({
      remaining: ms + EGRESS_RELAY_INVOCATION_MARGIN_MS + ANSWER_MARGIN_MS,
    });
    for (const [method, least] of [
      ['GET', MIN_CALL_MS],
      ['POST', MIN_LEFT_FOR_POST_MS],
    ] as const) {
      expect(await during(() => timeoutFor(10_000, method), left(least))).toBe(least);
      expect(await during(() => timeoutFor(10_000, method), left(least - 1))).toBeUndefined();
    }
    // A short limit of the caller's own does not stop a POST; one with no room for a call does.
    expect(await during(() => timeoutFor(5_000, 'POST'))).toBe(3_000);
    expect(await during(() => timeoutFor(3_999))).toBeUndefined();
  });

  it('keeps each request to its own deadline, and outside one to the caller’s limit alone', async () => {
    const results = await Promise.all([
      during(() => timeoutFor(60_000)),
      during(() => timeoutFor(60_000), { remaining: 12_000 }),
    ]);
    expect(results).toEqual([25_000, 7_000]);
    expect(egressTimes(10_000, 'POST')).toEqual({
      timeoutMs: 8_000,
      sendByMs: NOW + 7_500,
      deadlineMs: NOW + 9_500,
    });
  });
});

describe('the limits of the deployed links', () => {
  const resources = (file: string) =>
    (
      parse(readFileSync(new URL(`../../deploy/${file}`, import.meta.url), 'utf8'), {
        logLevel: 'silent',
      }) as { Resources: Record<string, { Properties: Record<string, unknown> }> }
    ).Resources;

  it('end from the inside out: request, relay, wait, answer', () => {
    const workload = resources('saml-idp-workload.yaml');
    const serving = (workload.RuntimeFunction.Properties.Timeout as number) * 1_000;
    const integration = workload.LambdaIntegration.Properties.TimeoutInMillis as number;
    const relay =
      (resources('egress-relay.yaml').RelayFunction.Properties.Timeout as number) * 1_000;
    const longestWait = EGRESS_RELAY_LIMITS.timeoutMs + EGRESS_RELAY_INVOCATION_MARGIN_MS;
    expect(integration).toBe(API_INTEGRATION_TIMEOUT_MS);
    expect(serving).toBeGreaterThanOrEqual(integration);
    expect(longestWait + ANSWER_MARGIN_MS).toBeLessThanOrEqual(integration);
    expect(relay).toBeGreaterThan(EGRESS_RELAY_LIMITS.timeoutMs);
    expect(relay).toBeLessThanOrEqual(longestWait);
  });
});
