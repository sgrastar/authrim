/**
 * Marks a 5xx answer given before any write of the request (the gate could not be read). The
 * covered fetch in `index.ts` completes the replication permit for it instead of keeping the
 * permit as an unconfirmed write, then answers the 5xx unchanged.
 */
export const SETTLED_REFUSAL_HEADER = 'X-Authrim-Settled-Refusal';

export function settledRefusal(response: Response): Response {
  response.headers.set(SETTLED_REFUSAL_HEADER, '1');
  return response;
}

/**
 * Runs `answer` inside `cover` (the replication/backup permit). A 5xx marked as a settled refusal
 * leaves the permit as a carrier response, so the permit is completed; the 5xx itself is answered
 * afterwards, without the marker. Any other 5xx stays visible to the permit (outcome unknown).
 */
export async function runCoveredWithSettledRefusals<E, C>(
  cover: (answer: (env: E, context: C) => Promise<Response>) => Promise<Response>,
  answer: (env: E, context: C) => Promise<Response>
): Promise<Response> {
  const refusals = new WeakMap<Response, Response>();
  const response = await cover(async (env, context) => {
    const answered = await answer(env, context);
    if (answered.status < 500 || answered.headers.get(SETTLED_REFUSAL_HEADER) !== '1')
      return answered;
    const carrier = new Response(null, { status: 204 });
    refusals.set(carrier, answered);
    return carrier;
  });
  const settled = refusals.get(response) ?? response;
  if (settled.headers.has(SETTLED_REFUSAL_HEADER)) {
    try {
      settled.headers.delete(SETTLED_REFUSAL_HEADER);
    } catch {
      // Immutable headers: the marker carries nothing for the client.
    }
  }
  return settled;
}
