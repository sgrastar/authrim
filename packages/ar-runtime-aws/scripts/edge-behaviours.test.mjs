// The public hosts' CloudFront behaviours: derived from the route inventory per layout and stage,
// and the generated CloudFormation template that carries them.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { URL } from 'node:url';
import { parse } from 'yaml';
import {
  EDGE_BEHAVIOUR_QUOTA,
  STAGES,
  TEMPLATE_PATH,
  buildStage,
  generateEdgeBehaviours,
  generatePublicHostEdgeTemplate,
  patternMatches,
  readInventory,
} from './edge-behaviours.mjs';
import { HOSTED_TEMPLATE_MAX_BYTES } from './setup-template-store.mjs';

const origin = (host) => `https://${host}`;
const layoutOf = (issuer, login, admin) => ({
  issuerOrigin: origin(issuer),
  loginUiOrigin: origin(login),
  adminUiOrigin: origin(admin),
});
const LAYOUTS = {
  allEqual: layoutOf('id.test', 'id.test', 'id.test'),
  issuerIsLogin: layoutOf('id.test', 'id.test', 'console.test'),
  issuerIsAdmin: layoutOf('id.test', 'login.test', 'id.test'),
  allSeparate: layoutOf('id.test', 'login.test', 'console.test'),
  loginIsAdmin: layoutOf('id.test', 'ui.test', 'ui.test'),
};
const inventory = readInventory();
const bySummary = (hosts) =>
  hosts.map((item) => [item.host, item.defaultOrigin, item.behaviours?.length ?? null]);

/** The hosts of a layout at a stage; none for a login host apart from the issuer before its origin exists. */
function hostsAt(layout, stage) {
  try {
    return generateEdgeBehaviours({ layout, stage });
  } catch (error) {
    if (stage === 'A' && error.code === 'aws_edge_login_origin_unavailable') return [];
    throw error;
  }
}

const ADMIN_GROUP = [
  '/api/admin/*',
  '/_authrim_admin/immutable/*',
  '/_authrim_admin/*',
  '/admin/*',
  '/setup/*',
  '/geo/*',
  '/admin',
];

test('the build stage is read from the stage constant', () => {
  assert.equal(buildStage(), 'D');
  assert.deepEqual(STAGES, ['A', 'B1', 'B2', 'C', 'D']);
  assert.equal(EDGE_BEHAVIOUR_QUOTA, 25);
});

test('stage A, all three roles on one host: the console paths only, default origin the API', () => {
  const [host, ...rest] = generateEdgeBehaviours({ layout: LAYOUTS.allEqual, stage: 'A' });
  assert.equal(rest.length, 0);
  assert.equal(host.host, 'id.test');
  assert.deepEqual(host.roles, ['admin', 'issuer', 'login']);
  assert.equal(host.defaultOrigin, 'api');
  assert.equal(host.behaviours.length, 7);
  assert.deepEqual(
    host.behaviours.map((item) => item.pathPattern),
    [
      '/admin',
      '/_authrim_admin/immutable/*',
      '/_authrim_admin/*',
      '/api/admin/*',
      '/admin/*',
      '/setup/*',
      '/geo/*',
    ]
  );
  assert.deepEqual(
    Object.fromEntries(host.behaviours.map((item) => [item.pathPattern, item.origin])),
    {
      '/_authrim_admin/immutable/*': 'console-static',
      '/_authrim_admin/*': 'console-lambda',
      '/admin': 'console-lambda',
      '/admin/*': 'console-lambda',
      '/setup/*': 'console-lambda',
      '/geo/*': 'console-lambda',
      '/api/admin/*': 'api',
    }
  );
  assert.deepEqual(new Set(host.behaviours.map((item) => item.pathPattern)), new Set(ADMIN_GROUP));
});

test('stage A per layout: hosts, default origins and counts', () => {
  const expected = {
    allEqual: [['id.test', 'api', 7]],
    issuerIsLogin: [
      ['id.test', 'api', 0],
      ['console.test', 'console-lambda', 3],
    ],
  };
  for (const [name, layout] of Object.entries(LAYOUTS)) {
    if (!expected[name]) continue;
    assert.deepEqual(
      bySummary(generateEdgeBehaviours({ layout, stage: 'A' })),
      expected[name],
      name
    );
  }
});

test('a login host apart from the issuer needs the login origin: refused before the stage that deploys it', () => {
  for (const layout of [LAYOUTS.issuerIsAdmin, LAYOUTS.allSeparate, LAYOUTS.loginIsAdmin])
    assert.throws(() => generateEdgeBehaviours({ layout, stage: 'A' }), {
      code: 'aws_edge_login_origin_unavailable',
    });
  for (const stage of ['B1', 'B2', 'C', 'D']) {
    const login = generateEdgeBehaviours({ layout: LAYOUTS.allSeparate, stage }).find(
      (item) => item.host === 'login.test'
    );
    assert.equal(login.defaultOrigin, 'login-lambda', stage);
    assert.ok(login.behaviours.length > 0, stage);
  }
});

test('the console-only host lists the static files, the Admin API and readiness, console Lambda by default', () => {
  const admin = generateEdgeBehaviours({ layout: LAYOUTS.issuerIsLogin, stage: 'A' }).find(
    (item) => item.host === 'console.test'
  );
  assert.deepEqual(admin.behaviours, [
    { pathPattern: '/health/ready', origin: 'api' },
    { pathPattern: '/_authrim_admin/immutable/*', origin: 'console-static' },
    { pathPattern: '/api/admin/*', origin: 'api' },
  ]);
});

test('stage B1 per layout: the login UI on its host, the public reads forwarded from a separate login host', () => {
  const expected = {
    allEqual: [['id.test', 'api', 18]],
    issuerIsLogin: [
      ['id.test', 'api', 11],
      ['console.test', 'console-lambda', 3],
    ],
    issuerIsAdmin: [
      ['id.test', 'api', 18],
      ['login.test', 'login-lambda', 5],
    ],
    allSeparate: [
      ['id.test', 'api', 11],
      ['login.test', 'login-lambda', 5],
      ['console.test', 'console-lambda', 3],
    ],
    loginIsAdmin: [
      ['id.test', 'api', 11],
      ['ui.test', 'login-lambda', 13],
    ],
  };
  for (const [name, layout] of Object.entries(LAYOUTS))
    assert.deepEqual(
      bySummary(generateEdgeBehaviours({ layout, stage: 'B1' })),
      expected[name],
      name
    );
  // On a host that is also the issuer the API is the default origin: the reads need no behaviour.
  for (const name of ['allEqual', 'issuerIsLogin'])
    for (const item of generateEdgeBehaviours({ layout: LAYOUTS[name], stage: 'B1' })[0].behaviours)
      assert.ok(!BOOTSTRAP_API.includes(item.pathPattern), `${name} ${item.pathPattern}`);
});

test('stage B2 per layout: the enrolment page on the login host, its API calls forwarded from a separate login host', () => {
  const expected = {
    allEqual: [['id.test', 'api', 19]],
    issuerIsLogin: [
      ['id.test', 'api', 12],
      ['console.test', 'console-lambda', 3],
    ],
    // The issuer host has no enrolment page when the login UI is on another host.
    issuerIsAdmin: [
      ['id.test', 'api', 18],
      ['login.test', 'login-lambda', 6],
    ],
    allSeparate: [
      ['id.test', 'api', 11],
      ['login.test', 'login-lambda', 6],
      ['console.test', 'console-lambda', 3],
    ],
    loginIsAdmin: [
      ['id.test', 'api', 11],
      ['ui.test', 'login-lambda', 14],
    ],
  };
  for (const [name, layout] of Object.entries(LAYOUTS))
    assert.deepEqual(
      bySummary(generateEdgeBehaviours({ layout, stage: 'B2' })),
      expected[name],
      name
    );
  // A separate login host sends the enrolment calls to the API, with every method and uncached.
  const login = generateEdgeBehaviours({ layout: LAYOUTS.allSeparate, stage: 'B2' }).find(
    (item) => item.host === 'login.test'
  );
  assert.deepEqual(
    login.behaviours.find((item) => item.pathPattern === ENROLMENT_API),
    { pathPattern: ENROLMENT_API, origin: 'api' }
  );
  // On a host that is also the issuer the API is the default origin: the calls need no behaviour.
  for (const name of ['allEqual', 'issuerIsLogin'])
    for (const item of generateEdgeBehaviours({ layout: LAYOUTS[name], stage: 'B2' })[0].behaviours)
      assert.notEqual(item.pathPattern, ENROLMENT_API, name);
});

test('an API path a broader behaviour of the same origin covers gets none of its own, unless another origin would take it', () => {
  const entry = (pattern, match, origin, role = 'api') => ({
    pattern,
    match,
    role,
    origin,
    servedOnSeparateLoginHost: true,
    servedFrom: 'existing',
    aws: 'supported',
  });
  const run = (entries) =>
    generateEdgeBehaviours({
      layout: LAYOUTS.allSeparate,
      stage: 'D',
      inventory: { entries },
    })
      .find((item) => item.host === 'login.test')
      .behaviours.map((item) => item.pathPattern);
  assert.deepEqual(run([entry('/api/*', 'prefix', 'api'), entry('/api/a', 'exact', 'api')]), [
    '/api/*',
  ]);
  assert.deepEqual(run([entry('/api/*', 'prefix', 'api'), entry('/api/x', 'exact', 'api')]), [
    '/api/*',
  ]);
  assert.deepEqual(
    run([entry('/api/*', 'prefix', 'api'), entry('/api/x', 'exact', 'login-lambda', 'login-ui')]),
    ['/api/x', '/api/*']
  );
  // Without its own behaviour `/api/a/b` would go to the login UI's `/api/a*`: it is kept.
  assert.deepEqual(
    run([
      entry('/api/*', 'prefix', 'api'),
      entry('/api/a/b', 'exact', 'api'),
      entry('/api/a', 'prefix', 'login-lambda', 'login-ui'),
    ]),
    ['/api/a/b', '/api/a*', '/api/*']
  );
  // On a login-only host `login-lambda` is the default origin, so an uncovered login path needs no
  // behaviour of its own while one sitting under `/api/*` is kept ahead of it.
  assert.deepEqual(
    run([
      entry('/api/*', 'prefix', 'api'),
      entry('/api/set-language', 'exact', 'login-lambda', 'login-ui'),
      entry('/login', 'prefix', 'login-lambda', 'login-ui'),
      entry('/', 'exact', 'login-lambda', 'login-ui'),
    ]),
    ['/api/set-language', '/api/*']
  );
});

test('stage D end-state totals: 22 on the busiest host, 6 on a separate login host, 3 on a console-only host', () => {
  const total = (layout, host) =>
    generateEdgeBehaviours({ layout, stage: 'D' }).find((item) => item.host === host).behaviours
      .length;
  assert.equal(total(LAYOUTS.allEqual, 'id.test'), 22);
  assert.equal(total(LAYOUTS.issuerIsAdmin, 'login.test'), 6);
  assert.equal(total(LAYOUTS.allSeparate, 'login.test'), 6);
  assert.equal(total(LAYOUTS.issuerIsLogin, 'console.test'), 3);
  assert.equal(total(LAYOUTS.allSeparate, 'console.test'), 3);
  assert.equal(total(LAYOUTS.issuerIsLogin, 'id.test'), 15);
  assert.equal(total(LAYOUTS.issuerIsAdmin, 'id.test'), 21);
  assert.equal(total(LAYOUTS.allSeparate, 'id.test'), 14);
  assert.equal(total(LAYOUTS.loginIsAdmin, 'id.test'), 14);
  const login = generateEdgeBehaviours({ layout: LAYOUTS.allSeparate, stage: 'D' }).find(
    (item) => item.host === 'login.test'
  );
  assert.equal(login.defaultOrigin, 'login-lambda');
  assert.deepEqual(
    login.behaviours.filter((item) => item.origin === 'api').map((item) => item.pathPattern),
    ['/authorize', '/logout', '/auth/*', '/api/*']
  );
});

test('the issuer host serves every supported login UI path in every layout but one bound to the login origin, and the API everything else', () => {
  for (const [name, layout] of Object.entries(LAYOUTS)) {
    const issuer = generateEdgeBehaviours({ layout, stage: 'D' }).find(
      (item) => item.host === 'id.test'
    );
    const originOf = (path) =>
      issuer.behaviours.find((item) => patternMatches(item.pathPattern, path))?.origin ??
      issuer.defaultOrigin;
    for (const entry of inventory.entries.filter((item) => item.role !== 'admin')) {
      const elsewhere =
        entry.loginOriginOnly === true && layout.loginUiOrigin !== layout.issuerOrigin;
      assert.equal(
        originOf(entry.pattern.replace(/\*$/u, 'x')),
        // A refused login path, and one that only works on another login host, stay with the API,
        // which answers them with 404.
        entry.aws === 'supported' && !elsewhere ? entry.origin : 'api',
        `${name} ${entry.pattern}`
      );
    }
  }
  assert.deepEqual(
    inventory.entries.filter((entry) => entry.loginOriginOnly).map((entry) => entry.pattern),
    ['/enroll']
  );
});

test('a host the login UI and the console share: the behaviours of both, the login UI by default, no issuer path', () => {
  const [issuer, shared] = generateEdgeBehaviours({ layout: LAYOUTS.loginIsAdmin, stage: 'D' });
  assert.deepEqual([issuer.host, issuer.defaultOrigin], ['id.test', 'api']);
  // The issuer host has the login UI too, and nothing of the console.
  assert.deepEqual(
    new Set(issuer.behaviours.map((item) => item.origin)),
    new Set(['login-lambda', 'login-static'])
  );
  assert.deepEqual(shared.roles, ['admin', 'login']);
  assert.equal(shared.defaultOrigin, 'login-lambda');
  assert.deepEqual(
    Object.fromEntries(shared.behaviours.map((item) => [item.pathPattern, item.origin])),
    {
      '/admin': 'console-lambda',
      '/admin/*': 'console-lambda',
      '/setup/*': 'console-lambda',
      '/geo/*': 'console-lambda',
      '/_authrim_admin/*': 'console-lambda',
      '/_authrim_admin/immutable/*': 'console-static',
      '/_authrim_login/immutable/*': 'login-static',
      '/api/set-language': 'login-lambda',
      '/health/ready': 'api',
      '/authorize': 'api',
      '/logout': 'api',
      '/auth/*': 'api',
      '/api/*': 'api',
    }
  );
  // Where each path goes: the first behaviour that matches, else the default origin.
  const originOf = (path) =>
    shared.behaviours.find((item) => patternMatches(item.pathPattern, path))?.origin ??
    shared.defaultOrigin;
  for (const entry of inventory.entries.filter((item) => item.aws === 'supported')) {
    const path = entry.pattern.replace(/\*$/u, 'x');
    const issuerOnly =
      entry.role === 'api' && !entry.servedOnSeparateLoginHost && entry.pattern !== '/health/ready';
    // An issuer path ends at the login UI's own 404 here, never at the API.
    assert.equal(originOf(path), issuerOnly ? 'login-lambda' : entry.origin, path);
  }
});

const ENROLMENT_API = '/api/v1/auth/passkey-enrolment/*';

const BOOTSTRAP_API = [
  '/api/auth/authentication-methods',
  '/api/auth/tenant-status',
  '/api/auth/discovery',
  '/api/v1/consent-statements/*',
];

test('the login origins appear with their stage: none before B1, the enrolment path from B2, the API paths from C', () => {
  const patterns = (stage) =>
    generateEdgeBehaviours({ layout: LAYOUTS.allSeparate, stage }).find(
      (item) => item.host === 'login.test'
    ).behaviours ?? [];
  const apiPatterns = (stage) =>
    patterns(stage)
      .filter((item) => item.origin === 'api')
      .map((item) => item.pathPattern)
      .sort();
  // Before B1 there is no login origin, so no layout with a login host of its own.
  assert.throws(() => patterns('A'), { code: 'aws_edge_login_origin_unavailable' });
  assert.equal(patterns('B1').length, 5);
  const sharedPatterns = (stage) =>
    generateEdgeBehaviours({ layout: LAYOUTS.issuerIsLogin, stage }).find(
      (item) => item.host === 'id.test'
    ).behaviours ?? [];
  assert.ok(!sharedPatterns('B1').some((item) => item.pathPattern === '/enroll*'));
  assert.ok(sharedPatterns('B2').some((item) => item.pathPattern === '/enroll*'));
  // Before C the login host forwards only the login UI's own API calls to the API.
  assert.deepEqual(apiPatterns('B1'), [...BOOTSTRAP_API].sort());
  // From B2 it also forwards the passkey enrolment calls.
  assert.deepEqual(apiPatterns('B2'), [...BOOTSTRAP_API, ENROLMENT_API].sort());
  assert.equal(patterns('B2').length, 6);
  // From C the broader API patterns cover them, so they need no behaviour of their own.
  assert.deepEqual(apiPatterns('C'), ['/api/*', '/auth/*', '/authorize', '/logout']);
  assert.equal(patterns('C').length, 6);
  for (const [name, layout] of Object.entries(LAYOUTS))
    for (const host of name === 'allEqual' || name === 'issuerIsLogin'
      ? generateEdgeBehaviours({ layout, stage: 'A' })
      : [])
      for (const item of host.behaviours ?? [])
        assert.ok(!item.origin.startsWith('login-'), `${name} ${host.host} ${item.pathPattern}`);
});

test('the quota refuses a host above it, and 25 is the default', () => {
  const busiest = { layout: LAYOUTS.allEqual, stage: 'D' };
  assert.equal(generateEdgeBehaviours({ ...busiest, quota: 22 })[0].behaviours.length, 22);
  assert.throws(() => generateEdgeBehaviours({ ...busiest, quota: 21 }), {
    code: 'aws_edge_behaviour_quota_exceeded',
  });
  // An inventory with enough supported entries to reach 26 behaviours on one host.
  const extra = Array.from({ length: 4 }, (_, index) => ({
    pattern: `/extra-${index}/*`,
    match: 'prefix',
    role: 'admin',
    origin: 'console-lambda',
    servedOnSeparateLoginHost: false,
    servedFrom: 'existing',
    aws: 'supported',
  }));
  const big = { entries: [...inventory.entries, ...extra] };
  assert.equal(
    generateEdgeBehaviours({ ...busiest, inventory: big, quota: 26 })[0].behaviours.length,
    26
  );
  assert.throws(() => generateEdgeBehaviours({ ...busiest, inventory: big }), {
    code: 'aws_edge_behaviour_quota_exceeded',
  });
  assert.throws(() => generatePublicHostEdgeTemplate({ stage: 'D', inventory: big }), {
    code: 'aws_edge_behaviour_quota_exceeded',
  });
});

test('an invalid layout is refused with the host map codes, and an unknown stage is refused', () => {
  assert.throws(
    () =>
      generateEdgeBehaviours({
        layout: { ...LAYOUTS.allEqual, adminUiOrigin: 'http://id.test' },
        stage: 'A',
      }),
    { code: 'aws_host_layout_invalid' }
  );
  assert.throws(
    () =>
      generateEdgeBehaviours({
        layout: { ...LAYOUTS.allEqual, loginUiOrigin: 'https://id.test/path' },
        stage: 'A',
      }),
    { code: 'aws_host_layout_invalid' }
  );
  assert.throws(() => generateEdgeBehaviours({ layout: LAYOUTS.allEqual, stage: 'E' }), {
    code: 'aws_edge_stage_unknown',
  });
});

test('every refused login entry has no behaviour, at any stage and layout', () => {
  const refused = inventory.entries.filter((entry) => entry.aws === 'refused');
  assert.equal(refused.length, 5);
  for (const stage of STAGES)
    for (const layout of Object.values(LAYOUTS))
      for (const host of hostsAt(layout, stage))
        for (const entry of refused) {
          const probes = [entry.pattern, `${entry.pattern}/x`];
          for (const item of host.behaviours ?? [])
            for (const probe of probes)
              assert.ok(
                !patternMatches(item.pathPattern, probe),
                `${stage} ${host.host} ${item.pathPattern} ${probe}`
              );
        }
});

test('every behaviour comes from an inventory entry with the same origin', () => {
  const patternOf = (entry) =>
    entry.match === 'exact' || entry.pattern.endsWith('/*') ? entry.pattern : `${entry.pattern}*`;
  const known = new Map(inventory.entries.map((entry) => [patternOf(entry), entry]));
  for (const stage of STAGES)
    for (const layout of Object.values(LAYOUTS))
      for (const host of hostsAt(layout, stage))
        for (const item of host.behaviours ?? []) {
          const entry = known.get(item.pathPattern);
          assert.ok(entry, item.pathPattern);
          assert.equal(entry.aws, 'supported');
          assert.equal(entry.origin, item.origin);
        }
});

test('no behaviour shadows a more specific one after it, and nothing repeats', () => {
  for (const stage of STAGES)
    for (const layout of Object.values(LAYOUTS))
      for (const host of hostsAt(layout, stage)) {
        const list = host.behaviours ?? [];
        assert.equal(new Set(list.map((item) => item.pathPattern)).size, list.length);
        list.forEach((later, index) => {
          const sample = later.pathPattern.replace(/\*$/u, 'x');
          for (const earlier of list.slice(0, index))
            assert.ok(
              !patternMatches(earlier.pathPattern, sample),
              `${stage} ${host.host}: ${earlier.pathPattern} before ${later.pathPattern}`
            );
        });
      }
});

test('the path-or-below login patterns are one wildcard pattern each', () => {
  const shared = generateEdgeBehaviours({ layout: LAYOUTS.issuerIsLogin, stage: 'D' }).find(
    (item) => item.host === 'id.test'
  );
  const sharedPatterns = shared.behaviours.map((item) => item.pathPattern);
  assert.ok(sharedPatterns.includes('/'));
  assert.ok(sharedPatterns.includes('/login*'));
  assert.ok(!sharedPatterns.includes('/login') && !sharedPatterns.includes('/login/*'));
  const login = generateEdgeBehaviours({ layout: LAYOUTS.allSeparate, stage: 'D' }).find(
    (item) => item.host === 'login.test'
  );
  const patterns = login.behaviours.map((item) => item.pathPattern);
  assert.ok(!patterns.includes('/') && !patterns.includes('/login*'));
  assert.ok(patterns.includes('/api/set-language'));
  assert.ok(patterns.indexOf('/api/set-language') < patterns.indexOf('/api/*'));
});

// The generated template.

const committed = await readFile(TEMPLATE_PATH, 'utf8');

test('the committed template equals the generator output', () => {
  assert.equal(generatePublicHostEdgeTemplate(), committed);
  assert.equal(generatePublicHostEdgeTemplate({ stage: 'D' }), committed);
  // Revocation and introspection are served on the issuer host only, which the distribution's
  // default behaviour already sends to the API: the template is the code sign-in one, byte for
  // byte.
  assert.equal(generatePublicHostEdgeTemplate({ stage: 'C' }), committed);
  assert.notEqual(generatePublicHostEdgeTemplate({ stage: 'B2' }), committed);
  assert.notEqual(generatePublicHostEdgeTemplate({ stage: 'B1' }), committed);
  assert.notEqual(generatePublicHostEdgeTemplate({ stage: 'A' }), committed);
});

const template = parse(committed);
const resources = template.Resources;

/** Evaluates conditions for given parameter values and resolves Fn::If out of a value. */
function evaluator(values, body = template) {
  const conditions = {};
  const evalCondition = (node) => {
    if (node.Condition) return conditions[node.Condition];
    const [name] = Object.keys(node);
    const args = node[name];
    const resolve = (arg) =>
      arg?.Ref !== undefined
        ? (values[arg.Ref] ?? '')
        : arg?.Condition ||
            arg?.['Fn::Equals'] ||
            arg?.['Fn::Not'] ||
            arg?.['Fn::And'] ||
            arg?.['Fn::Or']
          ? evalCondition(arg)
          : arg;
    if (name === 'Fn::Equals') return resolve(args[0]) === resolve(args[1]);
    if (name === 'Fn::Not') return !evalCondition(args[0]);
    if (name === 'Fn::And') return args.every(evalCondition);
    if (name === 'Fn::Or') return args.some(evalCondition);
    throw new Error(`unsupported ${name}`);
  };
  for (const [name, node] of Object.entries(body.Conditions))
    conditions[name] = evalCondition(node);
  const NO_VALUE = Symbol('no value');
  const reduce = (node) => {
    if (Array.isArray(node)) return node.map(reduce).filter((item) => item !== NO_VALUE);
    if (node && typeof node === 'object') {
      if (node['Fn::If']) {
        const [condition, yes, no] = node['Fn::If'];
        return reduce(conditions[condition] ? yes : no);
      }
      if (node.Ref === 'AWS::NoValue') return NO_VALUE;
      return Object.fromEntries(
        Object.entries(node)
          .map(([key, child]) => [key, reduce(child)])
          .filter(([, child]) => child !== NO_VALUE)
      );
    }
    return node;
  };
  return { conditions, reduce };
}

const ORIGIN_OF_ID = {
  api: 'api',
  console: 'console-lambda',
  'console-static': 'console-static',
  login: 'login-lambda',
  'login-static': 'login-static',
};
const SLOTS = [
  ['IssuerDistribution', 'IssuerHost'],
  ['AdminDistribution', 'AdminHost'],
  ['LoginDistribution', 'LoginHost'],
];

function parametersFor(layout, loginOrigin) {
  const url = (value) => new URL(value).host;
  return {
    IssuerHost: url(layout.issuerOrigin),
    LoginHost: url(layout.loginUiOrigin),
    AdminHost: url(layout.adminUiOrigin),
    ...(loginOrigin
      ? {
          LoginOriginDomainName: 'loginapi1.execute-api.test-1.amazonaws.com',
          LoginStaticBucketName: 'login-static',
          LoginStaticBucketDomainName: 'login-static.s3.test-1.amazonaws.com',
          LoginApiDomainName: 'd-bbbb.execute-api.test-1.amazonaws.com',
        }
      : {}),
  };
}

test('every layout at the build stage resolves to the generated behaviours of its hosts', async () => {
  for (const [stage, withLogin] of [
    ['A', false],
    ['B1', true],
    ['B2', true],
    ['D', true],
  ]) {
    const body = parse(generatePublicHostEdgeTemplate({ stage }));
    for (const [name, layout] of Object.entries(LAYOUTS)) {
      const values = parametersFor(layout, withLogin);
      const { conditions, reduce } = evaluator(values, body);
      // Before the login origin exists a login host apart from the issuer is refused (above).
      if (stage === 'A' && values.LoginHost !== values.IssuerHost) continue;
      const expected = generateEdgeBehaviours({ layout, stage });
      for (const [slot, hostParameter] of SLOTS) {
        const resource = body.Resources[slot];
        const present = !resource.Condition || conditions[resource.Condition];
        const host = expected.find((item) => item.host === values[hostParameter]);
        const wanted = (() => {
          if (slot === 'IssuerDistribution') return host.roles.includes('issuer');
          if (host.roles.includes('issuer')) return false;
          // A host the login UI and the console share is the login distribution's.
          return host.roles.includes('login') === (slot === 'LoginDistribution');
        })();
        assert.equal(Boolean(present), wanted, `${stage} ${name} ${slot}`);
        if (!present) continue;
        const config = reduce(resource.Properties.DistributionConfig);
        assert.deepEqual(
          (config.CacheBehaviors ?? []).map((item) => [
            item.PathPattern,
            ORIGIN_OF_ID[item.TargetOriginId],
          ]),
          host.behaviours.map((item) => [item.pathPattern, item.origin]),
          `${stage} ${name} ${slot}`
        );
        assert.equal(ORIGIN_OF_ID[config.DefaultCacheBehavior.TargetOriginId], host.defaultOrigin);
        // Every behaviour and the default point at an origin the distribution has.
        const ids = new Set(config.Origins.map((item) => item.Id));
        for (const item of [config.DefaultCacheBehavior, ...(config.CacheBehaviors ?? [])])
          assert.ok(
            ids.has(item.TargetOriginId),
            `${stage} ${name} ${slot} ${item.TargetOriginId}`
          );
        assert.ok((config.CacheBehaviors ?? []).length <= EDGE_BEHAVIOUR_QUOTA);
      }
    }
  }
});

test('one distribution per host: the template has exactly the three slots and no login origin before it is given', () => {
  const types = Object.entries(resources)
    .filter(([, item]) => item.Type === 'AWS::CloudFront::Distribution')
    .map(([name]) => name);
  assert.deepEqual(types, ['IssuerDistribution', 'AdminDistribution', 'LoginDistribution']);
  assert.equal(resources.IssuerDistribution.Condition, undefined);
  assert.equal(resources.AdminDistribution.Condition, 'AdminOnlyHost');
  assert.equal(resources.LoginDistribution.Condition, 'HasLoginDistribution');
  // Without LoginOriginDomainName no layout resolves a login origin or a login distribution.
  for (const layout of Object.values(LAYOUTS)) {
    const { conditions, reduce } = evaluator(parametersFor(layout, false));
    assert.equal(conditions.HasLoginDistribution, false);
    const config = reduce(resources.IssuerDistribution.Properties.DistributionConfig);
    assert.ok(!config.Origins.some((item) => item.Id.startsWith('login')));
  }
  assert.equal(template.Parameters.LoginOriginDomainName.Default, '');
  assert.equal(template.Parameters.LoginStaticBucketDomainName.Default, '');
});

test('every distribution keeps the console distribution TLS policy, HTTP versions and aliases rule', () => {
  for (const [slot, certificate] of [
    ['IssuerDistribution', 'IssuerCertificateArn'],
    ['AdminDistribution', 'AdminCertificateArn'],
    ['LoginDistribution', 'LoginCertificateArn'],
  ]) {
    const config = resources[slot].Properties.DistributionConfig;
    assert.equal(config.Enabled, true);
    assert.equal(config.HttpVersion, 'http2and3');
    assert.equal(config.IPV6Enabled, true);
    assert.deepEqual(config.PriceClass, { Ref: 'PriceClass' });
    assert.equal(config.Aliases['Fn::If'][0], `Has${certificate}`);
    assert.deepEqual(config.Aliases['Fn::If'][2], { Ref: 'AWS::NoValue' });
    assert.deepEqual(config.ViewerCertificate['Fn::If'], [
      `Has${certificate}`,
      {
        AcmCertificateArn: { Ref: certificate },
        SslSupportMethod: 'sni-only',
        MinimumProtocolVersion: 'TLSv1.2_2021',
      },
      { CloudFrontDefaultCertificate: true, MinimumProtocolVersion: 'TLSv1' },
    ]);
    assert.match(template.Parameters[certificate].AllowedPattern, /:acm:us-east-1:/u);
  }
  assert.equal(template.Parameters.PriceClass.Default, 'PriceClass_200');
  assert.deepEqual(template.Mappings.ManagedPolicies.Ids, {
    CachingOptimized: '658327ea-f89d-4fab-a63d-7e88639e58f6',
    CachingDisabled: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
    AllViewerExceptHostHeader: 'b689b0a8-53d0-40ab-baf2-68738e2966ac',
    AllViewerAndCloudFrontHeaders: '33f36d7e-f396-46d9-90e0-52428a34d9dc',
  });
});

test('origins: custom origins use TLS 1.2 only, S3 origins sign with the access control', () => {
  const { reduce } = evaluator({
    ...parametersFor(LAYOUTS.allEqual, true),
  });
  const config = reduce(resources.IssuerDistribution.Properties.DistributionConfig);
  const byId = Object.fromEntries(config.Origins.map((item) => [item.Id, item]));
  assert.deepEqual(Object.keys(byId).sort(), [
    'api',
    'console',
    'console-static',
    'login',
    'login-static',
  ]);
  for (const id of ['api', 'console', 'login']) {
    assert.equal(byId[id].CustomOriginConfig.OriginProtocolPolicy, 'https-only');
    assert.deepEqual(byId[id].CustomOriginConfig.OriginSSLProtocols, ['TLSv1.2']);
    assert.equal(byId[id].CustomOriginConfig.OriginReadTimeout, 30);
  }
  for (const id of ['console-static', 'login-static']) {
    assert.deepEqual(byId[id].S3OriginConfig, { OriginAccessIdentity: '' });
    assert.deepEqual(byId[id].OriginAccessControlId, {
      'Fn::GetAtt': ['StaticOriginAccessControl', 'Id'],
    });
  }
  assert.deepEqual(byId['console-static'].OriginPath, { Ref: 'ConsoleStaticAssetsPrefix' });
  assert.deepEqual(byId.api.DomainName, { Ref: 'IssuerApiDomainName' });
  assert.deepEqual(byId.console.DomainName, { Ref: 'ConsoleOriginDomainName' });
  // The API origin carries its origin-verify header, the login UI origin its own two headers.
  for (const id of ['console', 'console-static', 'login-static'])
    assert.equal(byId[id].OriginCustomHeaders, undefined, id);
  assert.equal(byId.api.OriginCustomHeaders.length, 1);
  assert.equal(byId.api.OriginCustomHeaders[0].HeaderName, 'x-authrim-origin-verify');
  assert.deepEqual(
    byId.login.OriginCustomHeaders.map((item) => item.HeaderName),
    ['x-authrim-ui-origin-verify', 'x-authrim-public-host']
  );
  const control = resources.StaticOriginAccessControl.Properties.OriginAccessControlConfig;
  assert.equal(control.OriginAccessControlOriginType, 's3');
  assert.equal(control.SigningProtocol, 'sigv4');
  assert.equal(control.SigningBehavior, 'always');
});

test('the origin-verify secret is a NoEcho parameter or one version-pinned dynamic reference, never an output', () => {
  const secret = template.Parameters.OriginVerifySecret;
  assert.equal(secret.NoEcho, true);
  assert.equal(secret.Default, '');
  assert.equal(secret.AllowedPattern, '^$|^[A-Za-z0-9_-]{43,128}$');
  // One reference per API origin (issuer, console host, login host), all the same string, and
  // one per login UI origin (on the issuer host and on a login host of its own).
  assert.equal(committed.split('{{resolve:').length, 6);
  assert.equal(committed.split('SecretString:awsAdminIngressVerifySecret::').length, 4);
  const header =
    resources.IssuerDistribution.Properties.DistributionConfig.Origins[0].OriginCustomHeaders[0]
      .HeaderValue['Fn::If'];
  assert.equal(header[0], 'HasOriginVerifySecretReference');
  assert.equal(
    header[1]['Fn::Sub'],
    '{{resolve:secretsmanager:${OriginVerifySecretArn}:SecretString:awsAdminIngressVerifySecret::${OriginVerifySecretVersionId}}}'
  );
  assert.deepEqual(header[2], { Ref: 'OriginVerifySecret' });
  assert.ok(!JSON.stringify(template.Outputs).includes('OriginVerifySecret'));
  assert.equal(template.Rules.OriginVerifySecretOneSource.Assertions.length, 3);
});

test('each kind of behaviour uses the policies the console distribution used for it', () => {
  const { reduce } = evaluator(parametersFor(LAYOUTS.allEqual, false));
  const issuer = reduce(resources.IssuerDistribution.Properties.DistributionConfig);
  const behaviours = Object.fromEntries(
    issuer.CacheBehaviors.map((item) => [item.PathPattern, item])
  );
  const policy = (item, key) => item[key]['Fn::FindInMap'][2];
  const immutable = behaviours['/_authrim_admin/immutable/*'];
  assert.deepEqual(immutable.AllowedMethods, ['GET', 'HEAD']);
  assert.deepEqual(immutable.CachedMethods, ['GET', 'HEAD']);
  assert.equal(immutable.Compress, true);
  assert.equal(immutable.ViewerProtocolPolicy, 'redirect-to-https');
  assert.equal(policy(immutable, 'CachePolicyId'), 'CachingOptimized');
  assert.deepEqual(immutable.ResponseHeadersPolicyId, { Ref: 'StaticResponseHeadersPolicy' });
  const consoleLambda = behaviours['/admin/*'];
  assert.equal(consoleLambda.AllowedMethods.length, 7);
  assert.equal(consoleLambda.Compress, true);
  assert.equal(consoleLambda.ViewerProtocolPolicy, 'redirect-to-https');
  assert.equal(policy(consoleLambda, 'CachePolicyId'), 'CachingDisabled');
  assert.equal(policy(consoleLambda, 'OriginRequestPolicyId'), 'AllViewerExceptHostHeader');
  const api = behaviours['/api/admin/*'];
  assert.equal(api.ViewerProtocolPolicy, 'https-only');
  assert.equal(api.Compress, false);
  assert.equal(policy(api, 'CachePolicyId'), 'CachingDisabled');
  // Host picks the API's custom domain; CloudFront-Viewer-Address is the client the runtime uses.
  assert.equal(policy(api, 'OriginRequestPolicyId'), 'AllViewerAndCloudFrontHeaders');
  const adminOnly = reduce(resources.AdminDistribution.Properties.DistributionConfig);
  const ready = adminOnly.CacheBehaviors.find((item) => item.PathPattern === '/health/ready');
  assert.deepEqual(ready.AllowedMethods, ['GET', 'HEAD']);
  assert.deepEqual(ready.CachedMethods, ['GET', 'HEAD']);
  assert.equal(ready.ViewerProtocolPolicy, 'https-only');
  assert.equal(policy(ready, 'CachePolicyId'), 'CachingDisabled');
  assert.deepEqual(ready.OriginRequestPolicyId, api.OriginRequestPolicyId);
  const defaultBehaviour = adminOnly.DefaultCacheBehavior;
  assert.equal(defaultBehaviour.TargetOriginId, 'console');
  assert.equal(policy(defaultBehaviour, 'CachePolicyId'), 'CachingDisabled');
  assert.equal(policy(defaultBehaviour, 'OriginRequestPolicyId'), 'AllViewerExceptHostHeader');
  assert.equal(
    resources.StaticResponseHeadersPolicy.Properties.ResponseHeadersPolicyConfig
      .CustomHeadersConfig,
    undefined
  );
});

test('a separate login host sends the enrolment calls to the API: POST with a body, the API policies, never cached', () => {
  // Generated for the stage that first serves them on their own: from the next stage on, the
  // whole API prefix (which covers them) is one behaviour with the same policies.
  const atB2 = parse(generatePublicHostEdgeTemplate({ stage: 'B2' }));
  const { reduce } = evaluator(parametersFor(LAYOUTS.allSeparate, true), atB2);
  const login = reduce(atB2.Resources.LoginDistribution.Properties.DistributionConfig);
  const policy = (item, key) => item[key]['Fn::FindInMap'][2];
  const enrolment = login.CacheBehaviors.find((item) => item.PathPattern === ENROLMENT_API);
  const statement = login.CacheBehaviors.find(
    (item) => item.PathPattern === '/api/v1/consent-statements/*'
  );
  assert.equal(enrolment.TargetOriginId, 'api');
  assert.ok(enrolment.AllowedMethods.includes('POST'));
  assert.ok(enrolment.AllowedMethods.includes('OPTIONS'));
  assert.equal(enrolment.CachedMethods, undefined);
  assert.equal(enrolment.ViewerProtocolPolicy, 'https-only');
  assert.equal(policy(enrolment, 'CachePolicyId'), 'CachingDisabled');
  // The same origin request policy as the other API behaviours: Origin, the login UI's signed
  // statement headers and CloudFront-Viewer-Address reach the API.
  assert.equal(policy(enrolment, 'OriginRequestPolicyId'), 'AllViewerAndCloudFrontHeaders');
  assert.deepEqual(enrolment.OriginRequestPolicyId, statement.OriginRequestPolicyId);
  assert.ok(
    login.Origins.some((item) => item.Id === 'api'),
    'the login distribution has the API origin'
  );
});

test('a separate login host sends every sign-in API call to the API, never cached, and keeps the token and userinfo endpoints on the issuer', () => {
  const { reduce } = evaluator(parametersFor(LAYOUTS.allSeparate, true));
  const login = reduce(resources.LoginDistribution.Properties.DistributionConfig);
  const policy = (item, key) => item[key]['Fn::FindInMap'][2];
  const patterns = login.CacheBehaviors.map((item) => item.PathPattern);
  for (const pattern of ['/api/*', '/auth/*', '/authorize', '/logout']) {
    const behaviour = login.CacheBehaviors.find((item) => item.PathPattern === pattern);
    assert.ok(behaviour, pattern);
    assert.equal(behaviour.TargetOriginId, 'api');
    assert.ok(behaviour.AllowedMethods.includes('POST'));
    assert.equal(behaviour.ViewerProtocolPolicy, 'https-only');
    assert.equal(policy(behaviour, 'CachePolicyId'), 'CachingDisabled');
    assert.equal(policy(behaviour, 'OriginRequestPolicyId'), 'AllViewerAndCloudFrontHeaders');
  }
  // The API prefix covers the enrolment calls and the statement reads.
  assert.ok(!patterns.includes(ENROLMENT_API));
  assert.ok(!patterns.includes('/token'));
  assert.ok(!patterns.includes('/userinfo'));
  // The login UI's own language switch stays ahead of the API prefix.
  assert.ok(patterns.indexOf('/api/set-language') < patterns.indexOf('/api/*'));
});

test('the console static bucket admits only the distribution that serves the console and requires TLS', () => {
  const [allow, deny] = resources.ConsoleStaticBucketPolicy.Properties.PolicyDocument.Statement;
  assert.equal(resources.ConsoleStaticBucketPolicy.Properties.PolicyDocument.Statement.length, 2);
  assert.equal(allow.Effect, 'Allow');
  assert.deepEqual(allow.Principal, { Service: 'cloudfront.amazonaws.com' });
  assert.equal(allow.Action, 's3:GetObject');
  for (const [name, slot] of [
    ['allEqual', 'IssuerDistribution'],
    ['issuerIsAdmin', 'IssuerDistribution'],
    ['issuerIsLogin', 'AdminDistribution'],
    ['allSeparate', 'AdminDistribution'],
    ['loginIsAdmin', 'LoginDistribution'],
  ]) {
    const { reduce } = evaluator(parametersFor(LAYOUTS[name], true));
    const source = reduce(allow.Condition.StringEquals['AWS:SourceArn']);
    assert.ok(source['Fn::Sub'].endsWith(`distribution/\${${slot}}`), name);
  }
  assert.equal(deny.Effect, 'Deny');
  assert.deepEqual(deny.Condition, { Bool: { 'aws:SecureTransport': 'false' } });
});

test('layout rules: the console on a separate login host needs the login origin, a separate console its API domain', () => {
  // Without the login origin there is no login distribution to carry the console.
  assert.deepEqual(template.Rules.ConsoleOnLoginHostNeedsLoginOrigin.Assertions[0].Assert, {
    'Fn::Or': [
      { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'LoginHost' }, { Ref: 'AdminHost' }] }] },
      { 'Fn::Equals': [{ Ref: 'LoginHost' }, { Ref: 'IssuerHost' }] },
      { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'LoginOriginDomainName' }, ''] }] },
    ],
  });
  assert.ok(template.Rules.SeparateAdminHostNeedsApiDomain);
  assert.ok(template.Rules.LoginOriginsComeTogether);
  // Before B1 no behaviour sends API paths to a separate login host; from B1 the login UI's
  // public reads go there, so the API's domain is required with a separate login host.
  const earlier = parse(generatePublicHostEdgeTemplate({ stage: 'A' }));
  assert.equal(earlier.Rules.SeparateLoginHostNeedsApiDomain, undefined);
  assert.ok(template.Rules.SeparateLoginHostNeedsApiDomain);
});

test('outputs name the distribution of each host, those of optional hosts conditional', () => {
  assert.deepEqual(Object.keys(template.Outputs).sort(), [
    'AdminDistributionDomainName',
    'AdminDistributionId',
    'IssuerDistributionDomainName',
    'IssuerDistributionId',
    'LoginDistributionDomainName',
    'LoginDistributionId',
  ]);
  assert.equal(template.Outputs.IssuerDistributionId.Condition, undefined);
  assert.equal(template.Outputs.AdminDistributionId.Condition, 'AdminOnlyHost');
  assert.equal(template.Outputs.LoginDistributionId.Condition, 'HasLoginDistribution');
});

test('the login UI origin: its execute-api name, the two fixed headers on every distribution that serves login, each naming its own host', () => {
  assert.equal(
    template.Parameters.LoginOriginDomainName.AllowedPattern,
    '^$|^[a-z0-9]+\\.execute-api\\.[a-z0-9-]+\\.amazonaws\\.com$'
  );
  const secret = template.Parameters.LoginOriginVerifySecret;
  assert.equal(secret.NoEcho, true);
  assert.equal(secret.Default, '');
  assert.ok(!JSON.stringify(template.Outputs).includes('LoginOriginVerifySecret'));
  const issuerSlot = ['IssuerDistribution', 'IssuerHost'];
  const loginSlot = ['LoginDistribution', 'LoginHost'];
  for (const [name, layout, slot, hostParameter] of [
    ['shared', LAYOUTS.allEqual, ...issuerSlot],
    ['shared with a console host', LAYOUTS.issuerIsLogin, ...issuerSlot],
    ['separate', LAYOUTS.allSeparate, ...loginSlot],
    ['separate, on the issuer', LAYOUTS.allSeparate, ...issuerSlot],
    ['separate beside the console', LAYOUTS.issuerIsAdmin, ...loginSlot],
    ['separate beside the console, on the issuer', LAYOUTS.issuerIsAdmin, ...issuerSlot],
    ['shared with the console only', LAYOUTS.loginIsAdmin, ...loginSlot],
    ['shared with the console only, on the issuer', LAYOUTS.loginIsAdmin, ...issuerSlot],
  ]) {
    for (const reference of [false, true]) {
      const values = {
        ...parametersFor(layout, true),
        ...(reference
          ? {
              LoginOriginVerifySecretArn:
                'arn:aws:secretsmanager:test-1:123456789012:secret:x-login-ui-secret-AbCdEf',
              LoginOriginVerifySecretVersionId: '11111111-2222-3333-4444-555555555555',
            }
          : { LoginOriginVerifySecret: 'V'.repeat(43) }),
      };
      const { conditions, reduce } = evaluator(values);
      assert.ok(!resources[slot].Condition || conditions[resources[slot].Condition], name);
      const config = reduce(resources[slot].Properties.DistributionConfig);
      const login = config.Origins.find((item) => item.Id === 'login');
      assert.deepEqual(login.DomainName, { Ref: 'LoginOriginDomainName' }, name);
      const [verify, host] = login.OriginCustomHeaders;
      assert.equal(verify.HeaderName, 'x-authrim-ui-origin-verify');
      assert.deepEqual(
        verify.HeaderValue,
        reference
          ? {
              'Fn::Sub':
                '{{resolve:secretsmanager:${LoginOriginVerifySecretArn}:SecretString:loginUiOriginVerifySecret::${LoginOriginVerifySecretVersionId}}}',
            }
          : { Ref: 'LoginOriginVerifySecret' }
      );
      assert.deepEqual(host, {
        HeaderName: 'x-authrim-public-host',
        HeaderValue: { Ref: hostParameter },
      });
      // The execute-api endpoint answers to its own Host only: the viewer's is not sent there.
      const policy = (item) => item.OriginRequestPolicyId['Fn::FindInMap'][2];
      for (const behaviour of [config.DefaultCacheBehavior, ...(config.CacheBehaviors ?? [])])
        if (behaviour.TargetOriginId === 'login')
          assert.equal(policy(behaviour), 'AllViewerExceptHostHeader', name);
      // A console-only distribution never has the login origin.
      const adminConfig = reduce(resources.AdminDistribution.Properties.DistributionConfig);
      assert.ok(!adminConfig.Origins.some((item) => item.Id === 'login'), name);
    }
  }
  const rule = template.Rules.LoginOriginVerifySecretOneSource;
  assert.deepEqual(rule.RuleCondition, {
    'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'LoginOriginDomainName' }, ''] }],
  });
  assert.equal(rule.Assertions.length, 3);
});

test('the login static bucket admits only the distributions that serve the login UI and requires TLS', () => {
  const policy = resources.LoginStaticBucketPolicy;
  assert.equal(policy.Condition, 'HasLoginOrigin');
  assert.deepEqual(policy.Properties.Bucket, { Ref: 'LoginStaticBucketName' });
  const [allow, deny] = policy.Properties.PolicyDocument.Statement;
  assert.equal(policy.Properties.PolicyDocument.Statement.length, 2);
  assert.deepEqual(allow.Principal, { Service: 'cloudfront.amazonaws.com' });
  assert.equal(allow.Action, 's3:GetObject');
  assert.equal(allow.Resource['Fn::Sub'], 'arn:${AWS::Partition}:s3:::${LoginStaticBucketName}/*');
  const distributions = (layout, tenantDistributionId = '') => {
    const { reduce } = evaluator({
      ...parametersFor(layout, true),
      TenantDistributionId: tenantDistributionId,
    });
    return reduce(allow.Condition.StringEquals['AWS:SourceArn']).map((item) => {
      const [, name] = /:distribution\/\$\{(\w+)\}$/u.exec(item['Fn::Sub']);
      return name;
    });
  };
  for (const [name, layout] of Object.entries(LAYOUTS)) {
    const expected =
      layout.loginUiOrigin === layout.issuerOrigin
        ? ['IssuerDistribution']
        : ['IssuerDistribution', 'LoginDistribution'];
    assert.deepEqual(distributions(layout), expected, name);
    assert.deepEqual(
      distributions(layout, 'E1234567890ABC'),
      [...expected, 'TenantDistributionId'],
      name
    );
  }
  assert.equal(deny.Effect, 'Deny');
  assert.deepEqual(deny.Condition, { Bool: { 'aws:SecureTransport': 'false' } });
  // Without a login origin there is no policy (and no bucket name is needed).
  const { conditions } = evaluator(parametersFor(LAYOUTS.allSeparate, false));
  assert.equal(conditions.HasLoginOrigin, false);
});

test('every deploy template is one CloudFormation accepts: no YAML anchors or aliases, at most the template store limit', async () => {
  const { readdir } = await import('node:fs/promises');
  const directory = new URL('../deploy/', import.meta.url);
  const names = (await readdir(directory)).filter((name) => /\.ya?ml$/u.test(name));
  assert.ok(names.includes('public-host-edge.yaml'));
  for (const name of names) {
    const body = await readFile(new URL(name, directory));
    // CloudFormation refuses them ("YAML aliases are not allowed in CloudFormation templates").
    const marks = body
      .toString()
      .split('\n')
      .filter((line) => /(?:^|[:-] )[&*][A-Za-z0-9_-]+\s*$/u.test(line));
    assert.deepEqual(marks, [], name);
    assert.ok(body.length <= HOSTED_TEMPLATE_MAX_BYTES, `${name} is ${body.length} bytes`);
  }
});
