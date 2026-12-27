/** `EgressRelayInvoker` over the Lambda Invoke API, through the VPC's private Lambda endpoint. */
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import {
  EGRESS_RELAY_INVOCATION_MARGIN_MS,
  parseEgressRelayResponse,
  type EgressRelayInvoker,
} from './relay-contract';

/** What the invoker needs of a `LambdaClient`; tests inject a fake. */
export interface EgressRelayLambdaClient {
  send(
    command: InvokeCommand,
    options?: { abortSignal?: AbortSignal }
  ): Promise<{ StatusCode?: number; FunctionError?: string; Payload?: Uint8Array }>;
}

export function createEgressRelayLambdaClient(region: string | undefined): EgressRelayLambdaClient {
  return new LambdaClient({
    region,
    // The relay sends each request once; a repeated invocation could send a code or token twice.
    maxAttempts: 1,
    ignoreConfiguredEndpointUrls: true,
    // With one attempt, a kept connection that died while this function was frozen would fail a
    // sign-in, so each invocation opens its own.
    requestHandler: { connectionTimeout: 3_000, httpsAgent: { keepAlive: false, maxSockets: 8 } },
  });
}

/** The reason alone: an AWS error's message can name roles and account ids. */
function warn(reason: string): void {
  process.stderr.write(
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'WARN',
      event: 'authrim.egress_relay_unavailable',
      reason,
    })}\n`
  );
}

/**
 * Whatever keeps the relay from answering is one of the contract's codes, so no AWS error reaches
 * a sign-in; what it was is in this function's log.
 */
export function createEgressRelayInvoker(
  functionArn: string,
  client: EgressRelayLambdaClient,
  log: (reason: string) => void = warn
): EgressRelayInvoker {
  return {
    async invoke(request, callerSignal) {
      const wait = new AbortController();
      const timer = setTimeout(
        () => wait.abort(),
        request.timeoutMs + EGRESS_RELAY_INVOCATION_MARGIN_MS
      );
      const signal = callerSignal ? AbortSignal.any([wait.signal, callerSignal]) : wait.signal;
      try {
        const result = await client.send(
          new InvokeCommand({
            FunctionName: functionArn,
            InvocationType: 'RequestResponse',
            LogType: 'None',
            Payload: new TextEncoder().encode(JSON.stringify(request)),
          }),
          { abortSignal: signal }
        );
        if (result.FunctionError !== undefined || result.StatusCode !== 200) {
          log('function_error');
          return { error: 'connection_failed' };
        }
        let answer: unknown;
        try {
          answer = JSON.parse(new TextDecoder().decode(result.Payload));
        } catch {
          answer = undefined;
        }
        const checked = parseEgressRelayResponse(answer, request.maxResponseBytes);
        if (checked) return checked;
        log('answer_invalid');
        return { error: 'connection_failed' };
      } catch (error) {
        if (signal.aborted) {
          log(wait.signal.aborted ? 'timeout' : 'caller_gave_up');
          return { error: 'timeout' };
        }
        const name = error instanceof Error ? error.name : '';
        log(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(name) ? name : 'unknown');
        return { error: 'connection_failed' };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
