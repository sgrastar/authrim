// The addresses the guided setup asks a finished environment for (scripts/setup-guided-addresses.mjs)
// against the routes this runtime mounts: the setup treats a 404 on them as a broken host, so each
// must have a GET route, and the ones it leaves out as POST-only must have none.
import { describe, expect, it } from 'vitest';
import { isAwsDiscoveryRoute } from '@authrim/ar-discovery/aws-discovery';
import { isAwsOidcEndUserRoute } from '@authrim/ar-auth/aws-oidc-end-user';
import { isAwsAccountSelfServiceRoute } from '@authrim/ar-management/aws-account-self-service';
import { isAwsPublicBootstrapRoute } from '@authrim/ar-management/aws-public-bootstrap';
import { isAwsTokenManagementRoute } from '@authrim/ar-management/aws-token-management';
import { isAwsTokenRoute } from '@authrim/ar-token/aws-token';
import { isAwsUserinfoRoute } from '@authrim/ar-userinfo/aws-userinfo';
import { buildAwsHostMap, dispatchAwsRequest } from './host-map';
import { AWS_ROUTE_INVENTORY } from './route-inventory';
import { AWS_RUNTIME_STAGE } from '../stage';

interface AddressScripts {
  POST_ONLY_PATHS: readonly string[];
  publicAddressProbes(input: {
    layout: { issuerOrigin: string; loginUiOrigin: string; adminUiOrigin: string };
  }): { url: string; expected: 'served' | 'refused' }[];
}

const ISSUER = 'https://id.example.test';
const layout = {
  issuerOrigin: ISSUER,
  loginUiOrigin: 'https://login.example.test',
  adminUiOrigin: 'https://console.example.test',
};

const mounted = (method: string, path: string) =>
  [
    isAwsDiscoveryRoute,
    isAwsOidcEndUserRoute,
    isAwsPublicBootstrapRoute,
    isAwsTokenRoute,
    isAwsUserinfoRoute,
    isAwsTokenManagementRoute,
    isAwsAccountSelfServiceRoute,
  ].some((matches) => matches(method, path));

const load = async () =>
  (await import(
    new URL('../../scripts/setup-guided-addresses.mjs', import.meta.url).href
  )) as AddressScripts;

describe('the addresses the guided setup checks', () => {
  it('has a GET route for every API address it expects to be served', async () => {
    const { publicAddressProbes } = await load();
    const issuer = buildAwsHostMap(layout).get('id.example.test');
    if (!issuer) throw new Error('no issuer host');
    const paths = publicAddressProbes({ layout })
      .filter(({ url, expected }) => expected === 'served' && url.startsWith(layout.issuerOrigin))
      .map(({ url }) => new URL(url).pathname)
      .filter((path) => dispatchAwsRequest(issuer, 'GET', path, AWS_RUNTIME_STAGE) === 'tenant');
    expect(paths).toContain('/userinfo');
    for (const path of paths)
      expect(path === '/health/ready' || mounted('GET', path), path).toBe(true);
  });

  it.each([
    ['three hosts', layout],
    ['all roles on one host', { ...layout, loginUiOrigin: ISSUER, adminUiOrigin: ISSUER }],
    ['the login UI on the issuer host', { ...layout, loginUiOrigin: ISSUER }],
    ['the console on the issuer host', { ...layout, adminUiOrigin: ISSUER }],
    [
      'the login UI and the console on one host',
      { ...layout, adminUiOrigin: layout.loginUiOrigin },
    ],
  ])('asks each host for the API paths its dispatch answers: %s', async (_name, hosts) => {
    const { publicAddressProbes } = await load();
    const api = AWS_ROUTE_INVENTORY.filter(
      ({ role, pattern }) => role === 'api' && !pattern.endsWith('/*')
    ).map(({ pattern }) => pattern);
    const asked = publicAddressProbes({ layout: hosts })
      .filter(({ url }) => api.includes(new URL(url).pathname))
      .map(({ url }) => url);
    const answered = [...buildAwsHostMap(hosts).values()].flatMap((host) =>
      api
        .filter((path) => dispatchAwsRequest(host, 'GET', path, AWS_RUNTIME_STAGE) === 'tenant')
        .filter((path) => path === '/health/ready' || mounted('GET', path))
        .map((path) => `${host.origin}${path}`)
    );
    expect(asked.sort()).toEqual(answered.sort());
  });

  it('leaves out only paths that answer a POST and no GET', async () => {
    const { POST_ONLY_PATHS } = await load();
    for (const path of POST_ONLY_PATHS) {
      expect(mounted('GET', path), path).toBe(false);
      expect(mounted('POST', path), path).toBe(true);
    }
  });
});
