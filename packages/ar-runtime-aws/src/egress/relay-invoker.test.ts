import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEgressRelayInvoker, type EgressRelayLambdaClient } from './relay-invoker';
import { EGRESS_RELAY_LIMITS, type EgressRelayRequest } from './relay-contract';

const ARN = 'arn:aws:lambda:ap-northeast-1:123456789012:function:one-relay';
const REQUEST: EgressRelayRequest = {
  url: 'https://idp.example.test/token',
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  bodyBase64: btoa('code=secret'),
  timeoutMs: 1_000,
  sendByMs: 1_800_000_000_500,
  deadlineMs: 1_800_000_001_000,
  maxResponseBytes: 16,
};
const REPLY = { status: 200, headers: { a: 'b' }, bodyBase64: btoa('{}') };
const payload = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

type Send = EgressRelayLambdaClient['send'];
function invoker(send: Send) {
  const reasons: string[] = [];
  const relay = createEgressRelayInvoker(ARN, { send }, (reason) => reasons.push(reason));
  return { relay, reasons };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('createEgressRelayInvoker', () => {
  it('invokes exactly the configured function once, synchronously, with the request', async () => {
    const send = vi.fn<Send>(async () => ({ StatusCode: 200, Payload: payload(REPLY) }));
    const { relay, reasons } = invoker(send);
    expect(await relay.invoke(REQUEST)).toEqual(REPLY);
    expect(send).toHaveBeenCalledTimes(1);
    const { Payload, ...input } = send.mock.calls[0][0].input;
    expect(input).toEqual({
      FunctionName: ARN,
      InvocationType: 'RequestResponse',
      LogType: 'None',
    });
    expect(JSON.parse(new TextDecoder().decode(Payload as Uint8Array))).toEqual(REQUEST);
    expect(reasons).toEqual([]);
  });

  it('takes a reply of the largest size', async () => {
    const maxResponseBytes = EGRESS_RELAY_LIMITS.responseBytes;
    const reply = { ...REPLY, bodyBase64: btoa('x'.repeat(maxResponseBytes)) };
    const { relay, reasons } = invoker(async () => ({ StatusCode: 200, Payload: payload(reply) }));
    const answer = (await relay.invoke({ ...REQUEST, maxResponseBytes })) as typeof reply;
    expect(answer.bodyBase64 === reply.bodyBase64).toBe(true);
    expect(reasons).toEqual([]);
  });

  it('passes the relay’s own error code on', async () => {
    const { relay } = invoker(async () => ({
      StatusCode: 200,
      Payload: payload({ error: 'destination_refused' }),
    }));
    expect(await relay.invoke(REQUEST)).toEqual({ error: 'destination_refused' });
  });

  it.each([
    ['a function error', { StatusCode: 200, FunctionError: 'Unhandled', Payload: payload(REPLY) }],
    ['another status', { StatusCode: 202, Payload: payload(REPLY) }],
    ['no payload', { StatusCode: 200 }],
    ['no JSON', { StatusCode: 200, Payload: new TextEncoder().encode('<html>') }],
    ['another shape', { StatusCode: 200, Payload: payload({ ...REPLY, extra: 1 }) }],
    ['an unknown code', { StatusCode: 200, Payload: payload({ error: 'other' }) }],
    [
      'a body over what was asked for',
      { StatusCode: 200, Payload: payload({ ...REPLY, bodyBase64: btoa('x'.repeat(17)) }) },
    ],
  ])('answers connection_failed for %s', async (_name, result) => {
    const { relay, reasons } = invoker(async () => result);
    expect(await relay.invoke(REQUEST)).toEqual({ error: 'connection_failed' });
    expect(reasons).toHaveLength(1);
  });

  it('never throws an AWS error, and logs its name without its message', async () => {
    const written = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const relay = createEgressRelayInvoker(ARN, {
      send: () =>
        Promise.reject(
          Object.assign(new Error(`User: arn:aws:sts::123456789012:x is not authorized: ${ARN}`), {
            name: 'AccessDeniedException',
          })
        ),
    });
    expect(await relay.invoke(REQUEST)).toEqual({ error: 'connection_failed' });
    const line = String(written.mock.calls[0][0]);
    expect(JSON.parse(line)).toMatchObject({
      event: 'authrim.egress_relay_unavailable',
      reason: 'AccessDeniedException',
    });
    expect(line).not.toMatch(/123456789012|secret/u);
  });

  /** A call that ends only when it is aborted. */
  const hanging: Send = (_command, options) =>
    new Promise((_resolve, reject) => {
      options?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')));
    });

  it('gives up shortly after the request’s own time', async () => {
    vi.useFakeTimers();
    const { relay, reasons } = invoker(hanging);
    const settled = vi.fn();
    void relay.invoke(REQUEST).then(settled);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith({ error: 'timeout' });
    expect(reasons).toEqual(['timeout']);
  });

  it('ends the wait when the caller gives up, and leaves no timer behind', async () => {
    vi.useFakeTimers();
    const { relay, reasons } = invoker(hanging);
    const caller = new AbortController();
    const answer = relay.invoke(REQUEST, caller.signal);
    caller.abort();
    expect(await answer).toEqual({ error: 'timeout' });
    expect(reasons).toEqual(['caller_gave_up']);
    expect(vi.getTimerCount()).toBe(0);
  });
});
