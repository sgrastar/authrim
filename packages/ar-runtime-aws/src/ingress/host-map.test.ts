import { describe, expect, it } from 'vitest';
import {
  buildAwsHostMap,
  dispatchAwsRequest,
  lookupAwsPublicHost,
  type AwsHostLayout,
  type AwsHostRole,
  type AwsPublicHost,
} from './host-map';
import { AWS_ROUTE_INVENTORY } from './route-inventory';
import { isServedAtStage, type AwsRuntimeStage } from '../stage';

const ISSUER = 'https://id.example.test';
const LOGIN = 'https://login.example.test';
const ADMIN = 'https://admin.example.test';

const LAYOUTS: Record<string, AwsHostLayout> = {
  allEqual: { issuerOrigin: ISSUER, loginUiOrigin: ISSUER, adminUiOrigin: ISSUER },
  issuerIsLogin: { issuerOrigin: ISSUER, loginUiOrigin: ISSUER, adminUiOrigin: ADMIN },
  issuerIsAdmin: { issuerOrigin: ISSUER, loginUiOrigin: LOGIN, adminUiOrigin: ISSUER },
  allSeparate: { issuerOrigin: ISSUER, loginUiOrigin: LOGIN, adminUiOrigin: ADMIN },
};

function roles(host: AwsPublicHost | undefined): AwsHostRole[] {
  return host ? [...host.roles].sort() : [];
}

describe('host map', () => {
  it('builds the four allowed layouts', () => {
    const allEqual = buildAwsHostMap(LAYOUTS.allEqual);
    expect([...allEqual.keys()]).toEqual(['id.example.test']);
    expect(roles(allEqual.get('id.example.test'))).toEqual(['admin', 'issuer', 'login']);

    const issuerIsLogin = buildAwsHostMap(LAYOUTS.issuerIsLogin);
    expect(roles(issuerIsLogin.get('id.example.test'))).toEqual(['issuer', 'login']);
    expect(roles(issuerIsLogin.get('admin.example.test'))).toEqual(['admin']);

    const issuerIsAdmin = buildAwsHostMap(LAYOUTS.issuerIsAdmin);
    expect(roles(issuerIsAdmin.get('id.example.test'))).toEqual(['admin', 'issuer']);
    expect(roles(issuerIsAdmin.get('login.example.test'))).toEqual(['login']);

    const allSeparate = buildAwsHostMap(LAYOUTS.allSeparate);
    expect(allSeparate.size).toBe(3);
    expect(allSeparate.get('login.example.test')?.origin).toBe(LOGIN);
  });

  it('refuses the login UI and the console on one host without the issuer', () => {
    expect(() =>
      buildAwsHostMap({ issuerOrigin: ISSUER, loginUiOrigin: LOGIN, adminUiOrigin: LOGIN })
    ).toThrow('aws_setup_guided_hosts_ui_without_issuer');
  });

  it('refuses origins that are not exact https origins', () => {
    for (const bad of [
      'http://id.example.test',
      'https://id.example.test/',
      'https://id.example.test/path',
      'https://user@id.example.test',
      'https://ID.example.test',
      'not a url',
    ]) {
      expect(() => buildAwsHostMap({ ...LAYOUTS.allEqual, issuerOrigin: bad })).toThrow(
        'aws_host_layout_invalid'
      );
    }
  });

  it('looks hosts up exactly, never by suffix or another port', () => {
    const hosts = buildAwsHostMap(LAYOUTS.allSeparate);
    expect(lookupAwsPublicHost(hosts, 'ID.EXAMPLE.TEST')?.origin).toBe(ISSUER);
    for (const other of [
      'evil.id.example.test',
      'id.example.test.evil',
      'id.example.test:8443',
      'example.test',
      '',
    ]) {
      expect(lookupAwsPublicHost(hosts, other)).toBeUndefined();
    }
  });
});

describe('dispatch sweep', () => {
  const methods = ['GET', 'POST', 'OPTIONS'];
  const stages: AwsRuntimeStage[] = ['A', 'B1', 'D'];

  /** A concrete path under an inventory pattern. */
  function samplePath(pattern: string): string {
    return pattern.endsWith('/*') ? `${pattern.slice(0, -1)}sample` : pattern;
  }

  function expected(
    host: AwsPublicHost,
    entry: (typeof AWS_ROUTE_INVENTORY)[number],
    stage: AwsRuntimeStage
  ): 'admin' | 'tenant' | 'not_found' {
    if (entry.role === 'admin') return host.roles.has('admin') ? 'admin' : 'not_found';
    if (entry.role === 'login-ui') return 'not_found';
    if (entry.pattern === '/health/ready') {
      if (host.roles.has('issuer')) return 'tenant';
      return host.roles.has('admin') ? 'admin' : 'not_found';
    }
    if (entry.aws !== 'supported' || !isServedAtStage(entry.servedFrom, stage)) return 'not_found';
    if (host.roles.has('issuer')) return 'tenant';
    return host.roles.has('login') && entry.servedOnSeparateLoginHost ? 'tenant' : 'not_found';
  }

  for (const [name, layout] of Object.entries(LAYOUTS)) {
    const hosts = [...buildAwsHostMap(layout).values()];
    for (const stage of stages) {
      it(`dispatches every inventory path on every host of ${name} at stage ${stage}`, () => {
        for (const host of hosts) {
          for (const entry of AWS_ROUTE_INVENTORY) {
            for (const method of methods) {
              expect(
                dispatchAwsRequest(host, method, samplePath(entry.pattern), stage),
                `${method} ${entry.pattern} on ${host.host}`
              ).toBe(expected(host, entry, stage));
            }
          }
        }
      });
    }
  }

  it('answers the stage A tenant routes on the issuer host only', () => {
    const hosts = buildAwsHostMap(LAYOUTS.allSeparate);
    const hostOf = (name: string): AwsPublicHost => {
      const host = hosts.get(name);
      if (!host) throw new Error(`no host ${name}`);
      return host;
    };
    const issuer = hostOf('id.example.test');
    const login = hostOf('login.example.test');
    const admin = hostOf('admin.example.test');
    expect(dispatchAwsRequest(issuer, 'GET', '/.well-known/jwks.json', 'A')).toBe('tenant');
    expect(dispatchAwsRequest(login, 'GET', '/.well-known/jwks.json', 'A')).toBe('not_found');
    expect(dispatchAwsRequest(admin, 'GET', '/.well-known/jwks.json', 'A')).toBe('not_found');
    expect(dispatchAwsRequest(issuer, 'GET', '/api/admin/users', 'A')).toBe('not_found');
    expect(dispatchAwsRequest(admin, 'GET', '/api/admin/users', 'A')).toBe('admin');
    expect(dispatchAwsRequest(admin, 'GET', '/health/ready', 'A')).toBe('admin');
    expect(dispatchAwsRequest(login, 'GET', '/health/ready', 'A')).toBe('not_found');
    expect(dispatchAwsRequest(issuer, 'GET', '/unknown', 'A')).toBe('not_found');
    expect(dispatchAwsRequest(issuer, 'GET', '/.well-known/jwks.json/x', 'A')).toBe('not_found');
    // A login API path is the issuer's at stage C, and the login host forwards it too.
    expect(dispatchAwsRequest(login, 'POST', '/api/auth/passkey/verify', 'A')).toBe('not_found');
    expect(dispatchAwsRequest(login, 'POST', '/api/auth/passkey/verify', 'C')).toBe('tenant');
    // The login UI's own API path is never the API's.
    expect(dispatchAwsRequest(issuer, 'POST', '/api/set-language', 'D')).toBe('not_found');
  });
});
