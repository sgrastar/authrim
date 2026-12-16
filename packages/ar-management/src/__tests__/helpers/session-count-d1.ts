import type { D1Database } from '@cloudflare/workers-types';

/** A D1 binding that counts the sessions opened on it (`withSession` calls). */
export function countingSessions(binding: D1Database): {
  binding: D1Database;
  sessions: () => number;
} {
  let sessions = 0;
  const wrapped = {
    ...binding,
    withSession: (constraint: string) => {
      sessions += 1;
      return binding.withSession(constraint);
    },
  } as unknown as D1Database;
  return { binding: wrapped, sessions: () => sessions };
}
