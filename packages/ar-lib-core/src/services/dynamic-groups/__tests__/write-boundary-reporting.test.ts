import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../../db';

const boundary = vi.hoisted(() => ({
  settled: [] as string[],
  /** The settle outcomes whose statement fails (no acknowledgement). */
  failing: new Set<string>(),
}));

vi.mock('../../../db/group-input-mutations', () => ({
  beginGroupInputBoundary: vi.fn(async () => {}),
  settleGroupInputBoundary: vi.fn(async (_db: unknown, _scope: unknown, outcome: string) => {
    boundary.settled.push(outcome);
    if (boundary.failing.has(outcome)) throw new Error('network_error');
  }),
}));

import { withGroupInputWriteReporting } from '../write-boundary';

const db = {} as DatabaseAdapter;
const run = (result: string, settle: (r: string) => 'completed' | 'failed') =>
  withGroupInputWriteReporting(db, 't', 'u', 'test', async () => result, settle);

beforeEach(() => {
  boundary.settled = [];
  boundary.failing = new Set();
});

describe('withGroupInputWriteReporting', () => {
  it('settles completed when the write says so', async () => {
    expect(await run('ok', () => 'completed')).toEqual({ result: 'ok', boundary: 'completed' });
    expect(boundary.settled).toEqual(['completed']);
  });

  it('settles failed (kept for an operator) when the write reports a partial result', async () => {
    expect(await run('partial', () => 'failed')).toEqual({ result: 'partial', boundary: 'failed' });
    expect(boundary.settled).toEqual(['failed']);
  });

  it('reports unknown when a failed settle is not acknowledged', async () => {
    boundary.failing.add('failed');
    expect(await run('partial', () => 'failed')).toEqual({
      result: 'partial',
      boundary: 'unknown',
    });
  });

  it('follows an unacknowledged completed with failed and reports unknown', async () => {
    boundary.failing.add('completed');
    expect(await run('ok', () => 'completed')).toEqual({ result: 'ok', boundary: 'unknown' });
    expect(boundary.settled).toEqual(['completed', 'failed']);
  });

  it('settles failed and rethrows when the write throws', async () => {
    await expect(
      withGroupInputWriteReporting(
        db,
        't',
        'u',
        'test',
        async () => {
          throw new Error('boom');
        },
        () => 'completed'
      )
    ).rejects.toThrow('boom');
    expect(boundary.settled).toEqual(['failed']);
  });
});
