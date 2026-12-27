/**
 * One deadline for all calls a request makes to an identity provider. A callback makes several in
 * a row; each within its own limit, together they can outlast the 30 seconds after which the
 * function is stopped and API Gateway gives up, when the one-time code may already be spent.
 *
 * The external-provider port is made once per environment, so the deadline travels beside it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { LambdaContext, LambdaEvent } from 'hono/aws-lambda';
import {
  EGRESS_RELAY_INVOCATION_MARGIN_MS,
  EGRESS_RELAY_RETURN_MARGIN_MS,
  type EgressRelayMethod,
  type EgressRelayRequest,
} from './relay-contract';

/** `TimeoutInMillis` of the API integration (deploy/saml-idp-workload.yaml). */
export const API_INTEGRATION_TIMEOUT_MS = 30_000;
/** Kept for what follows the last call: the account and session writes, and the answer. */
export const ANSWER_MARGIN_MS = 3_000;
/** The least time worth asking a provider for: name lookup, TLS and an answer fit in it. */
export const MIN_CALL_MS = 2_000;
/**
 * What must be left of the request for a POST. It may spend the one-time code, so there has to be
 * room for the keys or user details read after it; without them the code would be spent for
 * nothing. A GET needs no more than the call itself.
 */
export const MIN_LEFT_FOR_POST_MS = 5_000;

const deadlines = new AsyncLocalStorage<number>();

/**
 * API Gateway's time runs from when it received the request, so a cold start is in it; the
 * function's own runs from the invocation.
 */
function deadlineOf(event: LambdaEvent, context: LambdaContext | undefined): number {
  const now = Date.now();
  const received = (event.requestContext as { timeEpoch?: unknown } | undefined)?.timeEpoch;
  const since = typeof received === 'number' && received > 0 ? Math.min(received, now) : now;
  const remaining = context?.getRemainingTimeInMillis?.();
  return (
    Math.min(
      since + API_INTEGRATION_TIMEOUT_MS,
      typeof remaining === 'number' ? now + remaining : Infinity
    ) - ANSWER_MARGIN_MS
  );
}

/** Run each request of `handler` under its deadline. */
export function withRequestDeadline<Result>(
  handler: (event: LambdaEvent, context?: LambdaContext) => Promise<Result>
): (event: LambdaEvent, context?: LambdaContext) => Promise<Result> {
  return (event, context) =>
    deadlines.run(deadlineOf(event, context), () => handler(event, context));
}

export type EgressTimes = Pick<EgressRelayRequest, 'timeoutMs' | 'sendByMs' | 'deadlineMs'>;

/**
 * The times of a call its caller abandons after `callerLimitMs`. The wait for the relay ends with
 * that limit or, if earlier, the request's deadline; the relay ends before the wait. It may take
 * the wait less the invocation's margin, and has answered by `deadlineMs` even if it started later
 * than that margin allows for. Undefined when too little time is left to start.
 */
export function egressTimes(
  callerLimitMs: number,
  method: EgressRelayMethod
): EgressTimes | undefined {
  const now = Date.now();
  const requestEnd = deadlines.getStore() ?? Infinity;
  const waitEnd = Math.floor(Math.min(now + callerLimitMs, requestEnd));
  const timeoutMs = waitEnd - now - EGRESS_RELAY_INVOCATION_MARGIN_MS;
  const afterPost = method === 'POST' ? requestEnd - MIN_LEFT_FOR_POST_MS : Infinity;
  if (timeoutMs < MIN_CALL_MS || now + EGRESS_RELAY_INVOCATION_MARGIN_MS > afterPost)
    return undefined;
  const deadlineMs = waitEnd - EGRESS_RELAY_RETURN_MARGIN_MS;
  return {
    timeoutMs,
    sendByMs: Math.floor(
      Math.min(deadlineMs - MIN_CALL_MS, afterPost - EGRESS_RELAY_RETURN_MARGIN_MS)
    ),
    deadlineMs,
  };
}
