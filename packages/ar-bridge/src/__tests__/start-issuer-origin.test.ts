/**
 * A start asked for on the login UI's own host stays there, and its state says so for the
 * issuer's callback: only for an origin registered for the tenant's login UI client.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mocks, setupStartMocks } from './helpers/start-mocks';
import {
  FIXED_STATE,
  IDP_AUTHORIZE,
  SIGN_IN,
  makeEnv,
  makeKv,
  start,
} from './helpers/start-harness';
import {
  MAX_AUTH_STATE_LENGTH,
  clientStateOf,
  requestScopeOf,
  startOriginOf,
} from '../utils/state';

const LOGIN = 'https://login.example.com';
const ON_LOGIN_HOST = { 'X-Authrim-Ui-Proxy': 'login-ui', 'X-Authrim-Browser-Origin': LOGIN };

/** The registry's active rows and the tenant's login UI client, as the store holds them. */
let registered: { client_id: string; origin: string }[];
const query = vi.fn(async (sql: string, params: unknown[]) =>
  sql.includes('web_origin_registry')
    ? registered.filter((row) => row.origin === params[1])
    : [{ client_id: 'login-ui' }]
);

beforeEach(() => {
  setupStartMocks();
  query.mockClear();
  registered = [{ client_id: 'login-ui', origin: LOGIN }];
  Object.assign(mocks.coreAdapter, { query });
});

async function storedState(headers: Record<string, string>, more = '') {
  const response = await start(SIGN_IN + more, makeEnv(makeKv()), headers);
  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe(IDP_AUTHORIZE);
  const stored = mocks.storeAuthState.mock.calls[0]?.[1] as { state: string };
  // The browser is bound to the very state that was stored, on the host it asked.
  expect(response.headers.getSetCookie().join()).toContain(stored.state);
  return stored.state;
}

describe('a start on the login UI host', () => {
  it('records the registered origin beside what the client asked for', async () => {
    const state = await storedState(ON_LOGIN_HOST, '&state=rp-state&scope=openid');
    expect(startOriginOf(state)).toBe(LOGIN);
    expect(clientStateOf(state)).toBe('rp-state');
    expect(requestScopeOf(state)).toBe('openid');
    expect(query.mock.calls[0]?.[1]).toEqual(['default', LOGIN]);
  });

  it('takes a state up to the limit with the origin in it, and refuses a longer one', async () => {
    // Each of these characters is four of the generated state; the scope is as long as allowed.
    const asked = (count: number) =>
      `&state=${encodeURIComponent('\u3042'.repeat(count))}&scope=${'o'.repeat(2048)}`;
    const state = await storedState(ON_LOGIN_HOST, asked(278));
    expect(startOriginOf(state)).toBe(LOGIN);
    expect(MAX_AUTH_STATE_LENGTH - state.length).toBeGreaterThanOrEqual(0);
    expect(MAX_AUTH_STATE_LENGTH - state.length).toBeLessThan(4);

    mocks.storeAuthState.mockClear();
    const refused = await start(SIGN_IN + asked(279), makeEnv(makeKv()), ON_LOGIN_HOST);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({
      error: 'invalid_request',
      error_description: 'State is too long',
    });
    expect(mocks.storeAuthState).not.toHaveBeenCalled();
    // It is the origin that made it too long.
    expect(startOriginOf(await storedState({}, asked(279)))).toBeUndefined();
  });

  it.each([
    ['an origin that is not registered', [], {}],
    ["another client's origin", [{ client_id: 'client-a', origin: LOGIN }], {}],
    [
      'another port of the registered host',
      undefined,
      { 'X-Authrim-Browser-Origin': `${LOGIN}:8443` },
    ],
    ['no proxy', undefined, { 'X-Authrim-Ui-Proxy': '' }],
    ['the issuer', undefined, { 'X-Authrim-Browser-Origin': 'https://auth.example.com' }],
    [
      'the host the request is addressed to',
      undefined,
      { 'X-Authrim-Forwarded-Host': 'login.example.com' },
    ],
    ['an origin with a path', undefined, { 'X-Authrim-Browser-Origin': `${LOGIN}/x` }],
  ])('records nothing for %s', async (_name, rows, headers) => {
    if (rows) registered = rows;
    expect(await storedState({ ...ON_LOGIN_HOST, ...headers })).toBe(FIXED_STATE);
  });
});
