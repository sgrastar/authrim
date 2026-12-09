import { describe, expect, it } from 'vitest';
import { REPLICATION_RPC_MAX_BYTES, createReplicationRpcClient } from '../transport';

const never = () => new Promise<void>(() => undefined);

function client(response: Response) {
  return createReplicationRpcClient({
    endpoint: 'https://authority.example.test/replication/v1/rpc',
    credentialId: 'cred-1',
    secret: 'ab'.repeat(32),
    fetch: () => Promise.resolve(response),
  });
}

function settled(promise: Promise<unknown>): Promise<string> {
  return Promise.race([
    promise.then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.message : 'rejected')
    ),
    new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 1000)),
  ]);
}

describe('replication RPC client body handling', () => {
  it('returns the parsed response', async () => {
    await expect(client(new Response('{"ok":true}'))('status', {})).resolves.toEqual({
      ok: true,
    });
  });

  it('does not wait for a cancel that never settles on a failed response', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(8));
      },
      cancel: never,
    });
    await expect(settled(client(new Response(body, { status: 500 }))('status', {}))).resolves.toBe(
      'replication_authority_unavailable'
    );
  });

  it('does not wait for a cancel that never settles on an oversized response', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(REPLICATION_RPC_MAX_BYTES));
        controller.enqueue(new Uint8Array(1));
      },
      cancel: never,
    });
    await expect(settled(client(new Response(body))('status', {}))).resolves.toBe(
      'replication_authority_unavailable'
    );
  });
});
