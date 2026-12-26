/**
 * The account a plain OAuth 2.0 provider names: the callback with the real client and the built-in
 * attribute mappings, over answers shaped like the providers' own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { M, REQUEST_CONTEXT, TOKENS, setupCallbackMocks } from './helpers/callback-mocks';
import {
  authState,
  callback,
  oauthProvider,
  oidcProvider,
  paramsOf,
} from './helpers/callback-harness';
import { argRec } from './helpers/mock-args';
import { FACEBOOK_DEFAULT_CONFIG } from '../providers/facebook';
import { GITHUB_DEFAULT_CONFIG } from '../providers/github';
import { TWITTER_DEFAULT_CONFIG } from '../providers/twitter';
import { ExternalIdPErrorCode, type UpstreamProvider } from '../types';

const { OIDCRPClient } =
  await vi.importActual<typeof import('../clients/oidc-client')>('../clients/oidc-client');

const fetchMock = vi.fn<(url: string) => Promise<Response>>();

beforeEach(() => {
  setupCallbackMocks();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  M.fromProvider.mockImplementation((provider: UpstreamProvider, redirectUri: string) => {
    const client = OIDCRPClient.fromProvider(provider, redirectUri, 'upstream-secret');
    return {
      exchangeCode: M.exchangeCode,
      validateIdToken: M.validateIdToken,
      fetchUserInfoWithMeta: client.fetchUserInfoWithMeta.bind(client),
    };
  });
});
afterEach(() => vi.unstubAllGlobals());

const provider = (config: Partial<UpstreamProvider>): UpstreamProvider => ({
  ...oauthProvider,
  ...config,
});
const github = provider(GITHUB_DEFAULT_CONFIG);
const answers = (config: UpstreamProvider, body: unknown) => {
  M.getProvider.mockResolvedValue(config);
  fetchMock.mockImplementation(async () => Response.json(body));
};
const signedInAs = () => argRec(M.handleIdentity, 0, 1).userInfo;

async function expectRefused(): Promise<void> {
  const params = paramsOf(await callback());
  expect(params.error).toBe(ExternalIdPErrorCode.CALLBACK_FAILED);
  expect(params.error_description).toContain('did not return a user identifier');
  expect(M.handleIdentity).not.toHaveBeenCalled();
}

describe('the subject of a plain OAuth 2.0 provider', () => {
  it("is GitHub's numeric id, as text", async () => {
    answers(github, {
      login: 'octocat',
      id: 583231,
      node_id: 'MDQ6VXNlcjU4MzIzMQ==',
      avatar_url: 'https://avatars.githubusercontent.com/u/583231?v=4',
      html_url: 'https://github.com/octocat',
      name: 'The Octocat',
      email: null,
    });
    M.safeFetchJson.mockResolvedValue([
      { email: 'octocat@example.com', primary: true, verified: true, visibility: 'private' },
    ]);
    await callback();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://api.github.com/user']);
    expect(signedInAs()).toMatchObject({
      sub: '583231',
      preferred_username: 'octocat',
      email: 'octocat@example.com',
      email_verified: true,
    });
  });

  it("is Facebook's id, also after the re-fetch with the app secret proof", async () => {
    const person = {
      id: '10158000000000001',
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      first_name: 'Ada',
      last_name: 'Lovelace',
      picture: { data: { url: 'https://platform-lookaside.fbsbx.com/p.jpg', width: 200 } },
    };
    answers(provider(FACEBOOK_DEFAULT_CONFIG), { id: person.id, name: person.name });
    M.safeFetchJson.mockResolvedValue(person);
    await callback();
    expect(signedInAs()).toMatchObject({
      sub: '10158000000000001',
      given_name: 'Ada',
      picture: 'https://platform-lookaside.fbsbx.com/p.jpg',
    });
  });

  it("is X's data.id, also after the re-fetch with the configured fields", async () => {
    const data = { id: '2244994945', name: 'X Dev', username: 'XDevelopers' };
    answers(provider(TWITTER_DEFAULT_CONFIG), { data });
    M.safeFetchJson.mockResolvedValue({
      data: { ...data, profile_image_url: 'https://pbs.twimg.com/i.png' },
    });
    await callback();
    expect(signedInAs()).toMatchObject({
      sub: '2244994945',
      preferred_username: 'XDevelopers',
      picture: 'https://pbs.twimg.com/i.png',
    });
  });

  it.each([
    ['missing', { login: 'octocat' }],
    ['null', { id: null }],
    ['empty', { id: '' }],
    ['blank', { id: '  ' }],
    ['an object', { id: { value: 1 } }],
    ['a number too large to be exact', { id: 2 ** 53 }],
  ])('is refused when it is %s', async (_name, body) => {
    answers(github, body);
    M.safeFetchJson.mockResolvedValue([]);
    await expectRefused();
  });

  it('is refused when no mapping names it', async () => {
    answers(oauthProvider, { id: 'account-1' });
    await expectRefused();
  });
});

describe('the subject of an OpenID Connect provider', () => {
  const oidc = {
    ...oidcProvider,
    userinfoEndpoint: 'https://idp.example.com/userinfo',
    attributeMapping: { sub: 'id' },
  };

  it('is never taken from a mapping when the userinfo has none', async () => {
    fetchMock.mockImplementation(async () => Response.json({ id: 'account-1' }));
    const client = OIDCRPClient.fromProvider(oidc, 'https://auth.example.com/cb', 'secret');
    await expect(client.fetchUserInfoWithMeta('token')).rejects.toThrow(
      'Userinfo response missing required sub claim'
    );
  });

  it('is the one of the ID token, and a userinfo without it adds nothing', async () => {
    answers({ ...oidc, attributeMapping: {}, alwaysFetchUserinfo: true }, { id: 7, name: 'Other' });
    M.consumeAuthState.mockResolvedValue(authState());
    M.exchangeCode.mockResolvedValue({
      tokens: { ...TOKENS, id_token: 'id.token.jwt' },
      requestContext: REQUEST_CONTEXT,
    });
    M.validateIdToken.mockResolvedValue({ sub: 'ext-sub' });
    await callback();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signedInAs()).toEqual({ sub: 'ext-sub' });
  });
});
