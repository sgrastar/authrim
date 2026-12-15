import { describe, expect, it } from 'vitest';
import { lastLoginCompatible } from './state-restore';

describe('lastLoginCompatible', () => {
  const now = 1_800_000_000_000;

  it('requires the imported value exactly while staging', () => {
    expect(lastLoginCompatible(1000, 1000, null, 'staging', now)).toBe(true);
    expect(lastLoginCompatible(1001, 1000, null, 'staging', now)).toBe(false);
    expect(lastLoginCompatible(null, null, null, 'staging', now)).toBe(true);
    expect(lastLoginCompatible(1000, null, null, 'staging', now)).toBe(false);
  });

  it('lets a live value move forward, never back or away', () => {
    expect(lastLoginCompatible(String(now - 10), 1000, null, 'live', now)).toBe(true);
    expect(lastLoginCompatible(now - 10, null, null, 'live', now)).toBe(true);
    expect(lastLoginCompatible(999, 1000, null, 'live', now)).toBe(false);
    expect(lastLoginCompatible(null, 1000, null, 'live', now)).toBe(false);
    expect(lastLoginCompatible(0, null, null, 'live', now)).toBe(false);
  });

  it('refuses a live value no session creation could have written', () => {
    expect(lastLoginCompatible(Number.MAX_SAFE_INTEGER, 1000, null, 'live', now)).toBe(false);
    expect(lastLoginCompatible(now + 3_600_000, 1000, null, 'live', now)).toBe(false);
    // One past a revocation epoch ahead of the clock is what a session creation writes.
    expect(lastLoginCompatible(now + 3_600_001, 1000, now + 3_600_000, 'live', now)).toBe(true);
    expect(lastLoginCompatible(now + 3_600_002, 1000, now + 3_600_000, 'live', now)).toBe(false);
    // An imported value ahead of the clock stays acceptable as it is.
    expect(lastLoginCompatible(now + 9_000_000, now + 9_000_000, null, 'live', now)).toBe(true);
  });
});
