import { describe, expect, it, vi } from 'vitest';

const failProbe = vi.hoisted(() => ({ on: false, probes: 0 }));
vi.mock('../flat-reader.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../flat-reader.js')>();
  return {
    ...original,
    readFlatFileWindow: (options: Parameters<typeof original.readFlatFileWindow>[0]) => {
      if (options.transient) {
        failProbe.probes++;
        if (failProbe.on) throw new original.FlatTransientBudgetError('probe cap');
      }
      return original.readFlatFileWindow(options);
    },
  };
});

import { readerFixture } from './reader-mutation-harness.js';
import { record } from './fixtures.js';

const T = 1793000000000;
const ids = (rows: Array<{ event_id: string }>) => rows.map((row) => row.event_id).sort();

describe('filter probe cap', () => {
  it('reads the run without the probe instead of failing, with the same result', async () => {
    const f = readerFixture();
    await f.append(
      'b',
      Array.from({ length: 50 }, (_, i) =>
        record({
          event_id: `e${String(i).padStart(2, '0')}`,
          event_at: T + i,
          action: i % 5 ? 'x' : 'y',
        })
      )
    );
    failProbe.on = false;
    const probed = ids((await f.read({ equals: { action: ['y'] } })).records);
    expect(failProbe.probes).toBeGreaterThan(0);
    failProbe.on = true;
    const unprobed = ids((await f.read({ equals: { action: ['y'] } })).records);
    expect(unprobed).toEqual(probed);
    expect(probed).toHaveLength(10);
  });
});
