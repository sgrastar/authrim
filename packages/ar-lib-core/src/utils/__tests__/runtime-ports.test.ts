import { describe, expect, it } from 'vitest';
import {
  RuntimePortUnavailableError,
  hasRefreshStore,
  hasSessionStore,
  issuesRefreshTokens,
  requirePort,
} from '../runtime-ports';
import type { Env } from '../../types/env';

describe('requirePort', () => {
  it('returns the port itself when present', () => {
    const port = { read: () => 1 };
    expect(requirePort(port, 'sessions')).toBe(port);
  });

  it('treats falsy but present values as present', () => {
    expect(requirePort(0, 'counter')).toBe(0);
    expect(requirePort('', 'text')).toBe('');
  });

  it.each([undefined, null])('refuses %s with the named code', (missing) => {
    let caught: unknown;
    try {
      requirePort(missing, 'auth_code_store');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RuntimePortUnavailableError);
    expect((caught as RuntimePortUnavailableError).code).toBe('auth_code_store_unavailable');
  });

  it.each(['', 'Sessions', '1sessions', 'a-b', 'a b', 'a'.repeat(64), '../x'])(
    'rejects the invalid port name %j as a programming error, not a refusal',
    (name) => {
      let caught: unknown;
      try {
        requirePort({}, name);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TypeError);
      expect(caught).not.toBeInstanceOf(RuntimePortUnavailableError);
    }
  );

  it('accepts the longest valid name (63 characters)', () => {
    expect(requirePort(1, 'a'.repeat(63))).toBe(1);
  });
});

describe('hasSessionStore', () => {
  const binding = {} as Env['SESSION_STORE'];
  const ports = { sessions: {} } as unknown as Env['AUTH_RUNTIME_PORTS'];

  it('is true for the binding, true for the sessions port, false for neither', () => {
    expect(hasSessionStore({ SESSION_STORE: binding })).toBe(true);
    expect(hasSessionStore({ AUTH_RUNTIME_PORTS: ports } as Env)).toBe(true);
    expect(hasSessionStore({} as Env)).toBe(false);
  });

  it('a runtime ports object without a sessions member does not count', () => {
    expect(hasSessionStore({ AUTH_RUNTIME_PORTS: {} as Env['AUTH_RUNTIME_PORTS'] } as Env)).toBe(
      false
    );
  });
});

describe('hasRefreshStore', () => {
  it('is true for the rotator binding or the refresh port', () => {
    expect(hasRefreshStore({ REFRESH_TOKEN_ROTATOR: {} } as Env)).toBe(true);
    expect(hasRefreshStore({} as Env)).toBe(false);
    expect(hasRefreshStore({ AUTH_RUNTIME_PORTS: { sessions: {} } } as unknown as Env)).toBe(false);
    expect(
      hasRefreshStore({ AUTH_RUNTIME_PORTS: { sessions: {}, refreshTokens: {} } } as unknown as Env)
    ).toBe(true);
  });
});

describe('issuesRefreshTokens', () => {
  it('keeps the Cloudflare answer (always) and needs a refresh store on a runtime with ports', () => {
    expect(issuesRefreshTokens({} as Env)).toBe(true);
    expect(issuesRefreshTokens({ REFRESH_TOKEN_ROTATOR: {} } as Env)).toBe(true);
    expect(issuesRefreshTokens({ AUTH_RUNTIME_PORTS: { sessions: {} } } as unknown as Env)).toBe(
      false
    );
    expect(
      issuesRefreshTokens({
        AUTH_RUNTIME_PORTS: { sessions: {} },
        REFRESH_TOKEN_ROTATOR: {},
      } as unknown as Env)
    ).toBe(true);
    expect(
      issuesRefreshTokens({
        AUTH_RUNTIME_PORTS: { sessions: {}, refreshTokens: {} },
      } as unknown as Env)
    ).toBe(true);
  });
});
