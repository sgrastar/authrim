/**
 * The edge of an AWS environment: which CloudFront behaviours each public host gets, and the
 * CloudFormation template (deploy/public-host-edge.yaml) that carries them.
 *
 * Everything is derived from src/ingress/route-inventory.json, the one list of public paths the
 * API's host dispatch and the route tests read too; this file holds no second path list. An entry
 * becomes a behaviour only when the stage serves it, AWS supports it and the origin it names
 * exists at that stage (the login origins arrive with the stage that deploys them).
 *
 * CloudFront path patterns: an inventory pattern ending in `/*` and an exact pattern are used as
 * they are. A `prefix` pattern without `/*` ("the path itself or below it") has no CloudFront
 * equivalent: `/login/*` does not match `/login`, and `/login*` also matches `/loginx`. One
 * pattern per entry keeps the behaviour count at the quota the design budgets, so it becomes
 * `<pattern>*`; the API's host dispatch still answers `/loginx` with 404 where it decides.
 *
 *   node scripts/edge-behaviours.mjs --write   regenerate deploy/public-host-edge.yaml
 *   node scripts/edge-behaviours.mjs --check   fail when the committed file differs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import { Document, stringify, visit } from 'yaml';
import { AwsSetupError } from './setup-aws-cli.mjs';
import { edgeTemplate, tenantEdgeTemplate } from './edge-template.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const TEMPLATE_PATH = join(root, 'deploy', 'public-host-edge.yaml');
export const TENANT_TEMPLATE_PATH = join(root, 'deploy', 'tenant-host-edge.yaml');

/** Project policy: the most behaviours one distribution may carry (the AWS default is 75). */
export const EDGE_BEHAVIOUR_QUOTA = 25;
export const STAGES = ['A', 'B1', 'B2', 'C', 'D'];
/** The readiness path: on a host without the issuer role it is the console's own. */
export const READINESS_PATH = '/health/ready';

/** The stage that first deploys each origin; the others exist from the start. */
const ORIGIN_FROM = {
  api: 'existing',
  'console-lambda': 'existing',
  'console-static': 'existing',
  'login-lambda': 'B1',
  'login-static': 'B1',
};

const fail = (code) => {
  throw new AwsSetupError(code);
};

export function readInventory() {
  return JSON.parse(readFileSync(join(root, 'src', 'ingress', 'route-inventory.json'), 'utf8'));
}

/** The stage this build serves, read from src/stage.ts (the one place it is set). */
export function buildStage() {
  const match = /AWS_RUNTIME_STAGE\s*=\s*'([A-D][12]?)'/u.exec(
    readFileSync(join(root, 'src', 'stage.ts'), 'utf8')
  );
  if (!match || !STAGES.includes(match[1])) fail('aws_edge_stage_unknown');
  return match[1];
}

const stageIndex = (stage) => STAGES.indexOf(stage);
const servedAt = (from, stage) => from === 'existing' || stageIndex(from) <= stageIndex(stage);

/** Whether `stage` serves the entry: supported, reached, and its origin exists by then. */
export const servesEntry = (entry, stage) =>
  entry.aws === 'supported' &&
  servedAt(entry.servedFrom, stage) &&
  servedAt(ORIGIN_FROM[entry.origin], stage);

/** The layout rules of the host map (src/ingress/host-map.ts), with the same error codes. */
function canonicalHost(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return fail('aws_host_layout_invalid');
  }
  if (url.protocol !== 'https:' || url.origin !== value) fail('aws_host_layout_invalid');
  return url;
}

export function hostRoles(layout) {
  const issuer = canonicalHost(layout?.issuerOrigin);
  const login = canonicalHost(layout?.loginUiOrigin);
  const admin = canonicalHost(layout?.adminUiOrigin);
  const hosts = new Map();
  for (const [url, role] of [
    [issuer, 'issuer'],
    [login, 'login'],
    [admin, 'admin'],
  ]) {
    if (!hosts.has(url.host)) hosts.set(url.host, new Set());
    hosts.get(url.host).add(role);
  }
  return hosts;
}

/** The issuer host serves the login UI's paths in every layout, on a login host of its own too. */
export const servedRoles = (roles) => (roles.has('issuer') ? new Set([...roles, 'login']) : roles);

/**
 * Whether the entry only works on the login origin and a host whose own roles are `ownRoles` is
 * not one: an issuer host apart from the login host has the login UI's paths, but not this one.
 */
export const needsOtherLoginHost = (entry, ownRoles) =>
  entry.loginOriginOnly === true && !ownRoles.has('login');

function cloudFrontPattern(entry) {
  if (entry.match === 'exact' || entry.pattern.endsWith('/*')) return entry.pattern;
  return `${entry.pattern}*`;
}

/** Whether CloudFront's `*` (any characters, `/` included) pattern matches `path`. */
export function patternMatches(pattern, path) {
  if (!pattern.includes('*')) return pattern === path;
  return path.startsWith(pattern.slice(0, -1));
}

/** Whether every path matched by `narrower` is also matched by `broader`. */
function patternCovers(broader, narrower) {
  if (!broader.includes('*')) return broader === narrower;
  const prefix = broader.slice(0, -1);
  const target = narrower.includes('*') ? narrower.slice(0, -1) : narrower;
  return target.startsWith(prefix);
}

function defaultOriginFor(roles) {
  if (roles.has('issuer')) return 'api';
  return roles.has('login') ? 'login-lambda' : 'console-lambda';
}

/** Most specific first: exact patterns, then wildcards by longer fixed part. */
function bySpecificity(a, b) {
  const aWild = a.pathPattern.includes('*');
  const bWild = b.pathPattern.includes('*');
  if (aWild !== bWild) return aWild ? 1 : -1;
  return b.pathPattern.length - a.pathPattern.length || (a.pathPattern < b.pathPattern ? -1 : 1);
}

/**
 * The behaviours of a host with `roles` at `stage`, before the quota. `ownRoles` are the roles the
 * layout gives the host, without the login UI that every issuer host serves (`servedRoles`).
 */
export function behavioursForRoles(roles, stage, inventory = readInventory(), ownRoles = roles) {
  const defaultOrigin = defaultOriginFor(roles);
  const found = [];
  for (const entry of inventory.entries) {
    if (!servesEntry(entry, stage)) continue;
    let wanted = false;
    if (entry.role === 'admin') {
      // On a console-only host the console Lambda is the default, so only the paths that go
      // elsewhere are listed.
      wanted = roles.has('admin') && (roles.has('issuer') || defaultOrigin !== entry.origin);
    } else if (entry.role === 'login-ui') {
      wanted = roles.has('login') && !needsOtherLoginHost(entry, ownRoles);
    } else if (!roles.has('issuer')) {
      // The API's own paths only reach a host that is not the issuer's: the login host's
      // forwarded paths, and readiness on a console host.
      wanted =
        (roles.has('login') && entry.servedOnSeparateLoginHost) ||
        (roles.has('admin') && entry.pattern === READINESS_PATH);
    }
    if (wanted)
      found.push({ pathPattern: cloudFrontPattern(entry), origin: entry.origin, role: entry.role });
  }
  found.sort(bySpecificity);
  if (new Set(found.map((item) => item.pathPattern)).size !== found.length)
    fail('aws_edge_behaviour_duplicate');
  // A later behaviour that an earlier one already matches would never be reached.
  found.forEach((later, index) => {
    for (const earlier of found.slice(0, index))
      if (patternCovers(earlier.pathPattern, later.pathPattern))
        fail('aws_edge_behaviour_shadowed');
  });
  // On a host without the issuer role, a behaviour whose paths already fall through to a broader
  // behaviour of the same origin — or to the distribution's default origin — needs no behaviour of
  // its own: it would only spend the quota and inline template budget. It is kept when a broader
  // behaviour of another origin would otherwise take its paths (such as `/api/set-language` ahead
  // of `/api/*`).
  const behaviours = [];
  for (let index = found.length - 1; index >= 0; index -= 1) {
    const item = found[index];
    if (!roles.has('issuer') && item.pathPattern !== READINESS_PATH) {
      const next = behaviours.find((later) => patternCovers(later.pathPattern, item.pathPattern));
      const fallbackOrigin = next ? next.origin : defaultOrigin;
      if (fallbackOrigin === item.origin) continue;
    }
    behaviours.unshift({ pathPattern: item.pathPattern, origin: item.origin });
  }
  return { defaultOrigin, behaviours };
}

/**
 * The public hosts of a layout with their behaviours at `stage`, most specific first. A login host
 * apart from the issuer needs the login UI's origin (its default): at a stage before it exists
 * such a layout is refused.
 */
export function generateEdgeBehaviours({
  layout,
  stage,
  quota = EDGE_BEHAVIOUR_QUOTA,
  inventory = readInventory(),
}) {
  if (!STAGES.includes(stage)) fail('aws_edge_stage_unknown');
  if (!Number.isInteger(quota) || quota < 1) fail('aws_edge_quota_invalid');
  const hosts = [];
  for (const [host, roles] of hostRoles(layout)) {
    const sortedRoles = [...roles].sort();
    const loginByDefault = roles.has('login') && !roles.has('issuer');
    if (loginByDefault && !servedAt(ORIGIN_FROM['login-lambda'], stage))
      fail('aws_edge_login_origin_unavailable');
    const { defaultOrigin, behaviours } = behavioursForRoles(
      servedRoles(roles),
      stage,
      inventory,
      roles
    );
    if (behaviours.length > quota) fail('aws_edge_behaviour_quota_exceeded');
    hosts.push({ host, roles: sortedRoles, defaultOrigin, behaviours });
  }
  return hosts;
}

/** The CloudFormation text for `stage` (deploy/public-host-edge.yaml). */
export function generatePublicHostEdgeTemplate({
  stage = buildStage(),
  quota = EDGE_BEHAVIOUR_QUOTA,
  inventory = readInventory(),
} = {}) {
  if (!STAGES.includes(stage)) fail('aws_edge_stage_unknown');
  const slot = (roles, ownRoles = roles) => {
    const { defaultOrigin, behaviours } = behavioursForRoles(
      new Set(roles),
      stage,
      inventory,
      new Set(ownRoles)
    );
    if (behaviours.length > quota) fail('aws_edge_behaviour_quota_exceeded');
    return { defaultOrigin, behaviours };
  };
  const template = edgeTemplate({
    stage,
    issuer: slot(['issuer']),
    issuerAdmin: slot(['issuer', 'admin']),
    issuerLogin: slot(['issuer', 'login']),
    issuerLoginApart: slot(['issuer', 'login'], ['issuer']),
    issuerBoth: slot(['issuer', 'admin', 'login']),
    admin: slot(['admin']),
    login: slot(['login']),
    loginAdmin: slot(['admin', 'login']),
  });
  // CloudFormation refuses YAML aliases, so what every behaviour repeats is written out each time: the
  // method lists on one line, and other sequences at their key's indent, to keep the file compact
  // (it is deployed from the template store, at most 1 MB). The two-space indent is what setup-cloudformation.mjs reads
  // resource types and parameters by.
  const document = new Document(template, { aliasDuplicateObjects: false });
  visit(document, {
    Pair(_key, pair) {
      if (['AllowedMethods', 'CachedMethods'].includes(pair.key?.value)) pair.value.flow = true;
    },
  });
  const body = document.toString({
    lineWidth: 0,
    singleQuote: true,
    indentSeq: false,
    flowCollectionPadding: false,
  });
  return `# Generated by scripts/edge-behaviours.mjs from src/ingress/route-inventory.json.\n# Do not edit by hand: change the inventory and run the script with --write.\n${body}`;
}

/** The CloudFormation text for `stage` (deploy/tenant-host-edge.yaml). */
export function generateTenantHostEdgeTemplate({
  stage = buildStage(),
  quota = EDGE_BEHAVIOUR_QUOTA,
  inventory = readInventory(),
} = {}) {
  if (!STAGES.includes(stage)) fail('aws_edge_stage_unknown');
  const { defaultOrigin, behaviours } = behavioursForRoles(
    new Set(['issuer', 'login']),
    stage,
    inventory
  );
  if (behaviours.length > quota) fail('aws_edge_behaviour_quota_exceeded');
  const template = tenantEdgeTemplate({ issuerLogin: { defaultOrigin, behaviours } });
  const body = stringify(template, {
    lineWidth: 0,
    singleQuote: true,
    aliasDuplicateObjects: false,
    indentSeq: false,
  });
  return `# Generated by scripts/edge-behaviours.mjs from src/ingress/route-inventory.json.\n# Do not edit by hand: change the inventory and run the script with --write.\n${body}`;
}

function main(argv) {
  const mode = argv.find((arg) => arg === '--write' || arg === '--check');
  const stageIndexArg = argv.indexOf('--stage');
  const stage = stageIndexArg >= 0 ? argv[stageIndexArg + 1] : buildStage();
  if (!mode) {
    process.stderr.write('usage: edge-behaviours.mjs --write|--check [--stage A|B1|B2|C|D]\n');
    return 2;
  }
  const generated = generatePublicHostEdgeTemplate({ stage });
  const generatedTenant = generateTenantHostEdgeTemplate({ stage });
  if (mode === '--write') {
    writeFileSync(TEMPLATE_PATH, generated);
    writeFileSync(TENANT_TEMPLATE_PATH, generatedTenant);
    return 0;
  }
  let committed = '';
  let committedTenant = '';
  try {
    committed = readFileSync(TEMPLATE_PATH, 'utf8');
    committedTenant = readFileSync(TENANT_TEMPLATE_PATH, 'utf8');
  } catch {
    // Missing counts as drift.
  }
  if (committed === generated && committedTenant === generatedTenant) return 0;
  process.stderr.write('public_host_edge_template_drift\n');
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error?.code ?? 'edge_behaviours_failed'}\n`);
    process.exitCode = 1;
  }
}
