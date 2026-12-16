/**
 * Golden artifacts of the administrator HAIP wallet chain (phase 1B, B0).
 *
 * A golden is a JSON file under `__golden__/`. A test compares what the code produced with it by
 * deep equality, after the keys that change on every run are dropped. A later slice changes a
 * golden only by adding the keys it names, so the diff in review shows what a wallet would see.
 */
import { readFileSync } from 'node:fs';

/** Keys whose values differ between runs; dropped from both sides of a comparison. */
export const VOLATILE_KEYS: ReadonlySet<string> = new Set([
  'createdAt',
  'expiresAt',
  'jti',
  'iat',
  'exp',
  'code',
]);

function dropVolatile(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropVolatile);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !VOLATILE_KEYS.has(key))
        .map(([key, inner]) => [key, dropVolatile(inner)])
    );
  }
  return value;
}

/** What the golden compares: JSON round trip (undefined values vanish, as in storage) minus volatile keys. */
export function goldenView(value: unknown): unknown {
  return dropVolatile(JSON.parse(JSON.stringify(value)));
}

export function readGolden(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../__golden__/${name}`, import.meta.url), 'utf8'));
}
