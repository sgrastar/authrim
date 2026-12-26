// Which public addresses the finished environment is asked for in each host layout, and what an
// answer means for one of them.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readInventory } from './edge-behaviours.mjs';
import {
  checkPublicAddresses,
  judgeAddress,
  POST_ONLY_PATHS,
  probePath,
  publicAddressProbes,
} from './setup-guided-addresses.mjs';

const LOGIN_PAGES = [
  '/',
  '/login',
  '/reauth',
  '/consent',
  '/error',
  '/logged-out',
  '/logout-complete',
  '/api/set-language',
  '/enroll/passkey',
  '/account',
  '/signup',
  '/verify-email-code',
  '/invite',
  '/callback',
  '/discover?invite_token=address-check',
];
const ENROLMENT_PAGE = '/enroll/passkey';
/** `/discover` opens an invitation link only: without its token it is refused. */
const REFUSED_PAGES = ['/discover', '/device', '/ciba'];
const API_PATHS = [
  '/.well-known/openid-configuration',
  '/.well-known/oauth-authorization-server',
  '/.well-known/jwks.json',
  '/.well-known/webfinger',
  '/health/ready',
  '/api/auth/authentication-methods',
  '/api/auth/tenant-status',
  '/api/auth/discovery',
  '/authorize',
  '/logout',
  '/userinfo',
  '/me/devices',
];
/** The API paths a login host apart from the issuer forwards. */
const LOGIN_API_PATHS = [
  '/api/auth/authentication-methods',
  '/api/auth/tenant-status',
  '/api/auth/discovery',
  '/authorize',
  '/logout',
];
const layoutOf = (issuer, login, admin) => ({
  issuerOrigin: `https://${issuer}`,
  loginUiOrigin: `https://${login}`,
  adminUiOrigin: `https://${admin}`,
});
/** `{ host: { served: [...], refused: [...] } }`, each list sorted. */
function byHost(probes) {
  const hosts = {};
  for (const { url, expected } of probes) {
    const { host, pathname, search } = new URL(url);
    hosts[host] ??= { served: [], refused: [] };
    hosts[host][expected].push(`${pathname}${search}`);
  }
  for (const lists of Object.values(hosts)) {
    lists.served.sort();
    lists.refused.sort();
  }
  return hosts;
}
const sorted = (...lists) => lists.flat().sort();

test('all roles on one host: every path once, on that host', () => {
  assert.deepEqual(
    byHost(publicAddressProbes({ layout: layoutOf('id.test', 'id.test', 'id.test'), stage: 'D' })),
    {
      'id.test': {
        served: sorted('/admin', LOGIN_PAGES, API_PATHS),
        refused: sorted(REFUSED_PAGES),
      },
    }
  );
});

test('three hosts: the issuer has the login pages too but the enrolment one, the login host the API paths it forwards', () => {
  assert.deepEqual(
    byHost(
      publicAddressProbes({ layout: layoutOf('id.test', 'login.test', 'admin.test'), stage: 'D' })
    ),
    {
      // A passkey enrolment link only works on the login host.
      'id.test': {
        served: sorted(
          LOGIN_PAGES.filter((path) => path !== ENROLMENT_PAGE),
          API_PATHS
        ),
        refused: sorted(REFUSED_PAGES, ENROLMENT_PAGE),
      },
      'login.test': {
        served: sorted(LOGIN_PAGES, LOGIN_API_PATHS),
        refused: sorted(REFUSED_PAGES),
      },
      'admin.test': { served: ['/admin'], refused: [] },
    }
  );
});

test('the login UI and the console on one host, the issuer apart', () => {
  const hosts = byHost(
    publicAddressProbes({ layout: layoutOf('id.test', 'ui.test', 'ui.test'), stage: 'D' })
  );
  assert.deepEqual(Object.keys(hosts).sort(), ['id.test', 'ui.test']);
  assert.deepEqual(hosts['ui.test'].served, sorted('/admin', LOGIN_PAGES, LOGIN_API_PATHS));
  assert.ok(!hosts['id.test'].served.includes('/admin'));
  assert.ok(hosts['id.test'].refused.includes(ENROLMENT_PAGE));
});

test('only what the build has reached is asked for as served', () => {
  const { served, refused } = byHost(
    publicAddressProbes({ layout: layoutOf('id.test', 'id.test', 'id.test'), stage: 'A' })
  )['id.test'];
  assert.ok(served.includes('/.well-known/jwks.json'));
  for (const path of ['/login', '/authorize', '/userinfo']) assert.ok(!served.includes(path), path);
  assert.deepEqual(refused, sorted(REFUSED_PAGES.filter((path) => path !== '/discover')));
});

test('every login UI address asked for as served has a page or an endpoint of its own', () => {
  const routes = fileURLToPath(new URL('../../ar-login-ui/src/routes', import.meta.url));
  for (const entry of readInventory().entries) {
    if (entry.role !== 'login-ui' || entry.aws !== 'supported') continue;
    const path = probePath(entry);
    if (path === undefined) continue;
    const below = path === '/' ? '' : path;
    assert.ok(
      existsSync(`${routes}/(main)${below}/+page.svelte`) ||
        existsSync(`${routes}/(main)${below}/+page.server.ts`) ||
        existsSync(`${routes}${below}/+server.ts`),
      path
    );
  }
});

test('the paths left out are the POST-only ones, the open-ended ones and a named statement', () => {
  const left = readInventory()
    .entries.filter((entry) => probePath(entry) === undefined)
    .map((entry) => entry.pattern)
    .filter((pattern) => !pattern.endsWith('/*'));
  assert.deepEqual(left.sort(), sorted(POST_ONLY_PATHS, '/statements'));
});

test('what an answer means', () => {
  for (const status of [200, 204, 302, 303, 400, 401, 405])
    assert.equal(judgeAddress('served', status), 'match', String(status));
  for (const status of [403, 404]) assert.equal(judgeAddress('served', status), 'mismatch');
  assert.equal(judgeAddress('refused', 404), 'match');
  for (const status of [200, 302, 401, 403])
    assert.equal(judgeAddress('refused', status), 'mismatch', String(status));
  for (const expected of ['served', 'refused'])
    for (const status of [0, 429, 500, 502, 503, 504, undefined])
      assert.equal(judgeAddress(expected, status), 'waiting', String(status));
});

test('collects every mismatch, and stops at an address that cannot be judged yet', async () => {
  const probes = [
    { url: 'https://id.test/login', expected: 'served' },
    { url: 'https://id.test/discover', expected: 'refused' },
    { url: 'https://id.test/authorize', expected: 'served' },
  ];
  const asked = [];
  const answers = (statuses) => async (url, options) => {
    assert.deepEqual(options, { statusOnly: true });
    asked.push(url);
    return { statusCode: statuses[new URL(url).pathname], body: '' };
  };
  assert.deepEqual(
    await checkPublicAddresses(
      probes,
      answers({ '/login': 404, '/discover': 200, '/authorize': 400 })
    ),
    {
      checked: 3,
      mismatches: [
        { url: 'https://id.test/login', expected: 'served', statusCode: 404 },
        { url: 'https://id.test/discover', expected: 'refused', statusCode: 200 },
      ],
    }
  );
  asked.length = 0;
  assert.deepEqual(
    await checkPublicAddresses(
      probes,
      answers({ '/login': 200, '/discover': 503, '/authorize': 400 })
    ),
    { waitingFor: { url: 'https://id.test/discover', expected: 'refused', statusCode: 503 } }
  );
  assert.equal(asked.length, 2);
});

test('an interrupt stops before the next request, and the answer in flight is not a result', async () => {
  const probes = ['/login', '/signup'].map((path) => ({
    url: `https://id.test${path}`,
    expected: 'served',
  }));
  for (const at of [1, 2]) {
    let asked = 0;
    const get = async () => {
      asked += 1;
      return { statusCode: 200, body: '' };
    };
    const check = () => {
      if (asked >= at) throw new Error('interrupted');
    };
    await assert.rejects(checkPublicAddresses(probes, get, check), /interrupted/u);
    assert.equal(asked, at);
  }
});
