import { describe, expect, it } from 'vitest';
import {
  runCoveredWithSettledRefusals,
  SETTLED_REFUSAL_HEADER,
  settledRefusal,
} from '../settled-refusal';

/** A permit like runReplicationWriterOperation: a 5xx inside keeps it as an unknown outcome. */
function permit() {
  const state = { completed: 0, unknown: 0 };
  const cover = async (answer: (env: object, context: object) => Promise<Response>) => {
    const response = await answer({}, {});
    if (response.status >= 500) {
      state.unknown++;
      return new Response('Service temporarily unavailable', { status: 503 });
    }
    state.completed++;
    return response;
  };
  return { state, cover };
}

describe('settled refusals inside the writer permit', () => {
  it('completes the permit for a marked 5xx and answers it unchanged, without the marker', async () => {
    const { state, cover } = permit();
    const response = await runCoveredWithSettledRefusals(cover, async () =>
      settledRefusal(Response.json({ error: 'temporarily_unavailable' }, { status: 503 }))
    );
    expect(state).toEqual({ completed: 1, unknown: 0 });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    expect(response.headers.has(SETTLED_REFUSAL_HEADER)).toBe(false);
  });

  it('keeps an unmarked 5xx as an unknown outcome and passes other answers through', async () => {
    const { state, cover } = permit();
    expect(
      (await runCoveredWithSettledRefusals(cover, async () => new Response('x', { status: 500 })))
        .status
    ).toBe(503);
    const ok = new Response('ok');
    expect(await runCoveredWithSettledRefusals(cover, async () => ok)).toBe(ok);
    expect(state).toEqual({ completed: 1, unknown: 1 });
  });

  it('strips the marker when no permit is configured', async () => {
    const response = await runCoveredWithSettledRefusals(
      (answer) => answer({}, {}),
      async () => settledRefusal(new Response(null, { status: 503 }))
    );
    expect(response.headers.has(SETTLED_REFUSAL_HEADER)).toBe(false);
  });
});
