import { describe, expect, it } from 'vitest';
import { logPageRequest } from '../log-read-adapter';

const scopeOf = (query: string) =>
  logPageRequest(
    { req: { url: `https://x.example/api/a?${query}`, query: () => undefined } } as never,
    't',
    50
  ).scope;

describe('logPageRequest scope', () => {
  it('names the same query alike however its values are spelled or ordered', () => {
    const a = scopeOf('severity=warn,error&action=b&action=a');
    expect(scopeOf('severity=error&severity=warn&action=a,b')).toBe(a);
    expect(scopeOf('severity=warn&action=a,b')).not.toBe(a);
  });

  it('keeps a long query within what a cursor can carry', () => {
    const actions = Array.from({ length: 20 }, (_, i) => `${i}${'x'.repeat(150)}`);
    const long = scopeOf(`action=${actions.join(',')}`);
    expect(long.length).toBeLessThan(100);
    expect(scopeOf(`action=${actions.slice().reverse().join(',')}`)).toBe(long);
    expect(scopeOf(`action=${actions.slice(1).join(',')}`)).not.toBe(long);
  });

  it('leaves a short scope as plain text', () => {
    expect(scopeOf('user_id=u1')).toContain('user_id');
  });
});
