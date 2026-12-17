/**
 * The public hosts of a guided new environment: the console (admin) host, the issuer host and the
 * login host, chosen once by `configure` and permanent afterwards.
 *
 * Layouts: all three on one host; issuer = login with a separate console host; issuer = console
 * with a separate login host; all three separate. A login host shared with the console but not
 * with the issuer is refused (`aws_setup_guided_hosts_ui_without_issuer`, the host map's rule:
 * edge-behaviours.mjs hostRoles). Only the tenant `default` exists
 * (`aws_setup_guided_multi_tenant_unsupported` otherwise).
 *
 * Certificates per distinct host: every host gets a us-east-1 certificate (its CloudFront
 * distribution); a host that carries API paths (the issuer host, and a console host of its own)
 * also gets one in the target Region (its API Gateway custom domain). A login-only host has no API
 * paths yet and no distribution at this runtime stage (`login_host_pending`): it gets its
 * certificate and DNS decision now, its distribution with the stage that deploys the login UI.
 *
 * `freshEnvironment.oidc` in the config (and so in the plan):
 *   { issuerOrigin, loginUiOrigin, adminUiOrigin, tokenFamilyId,
 *     certificates: { issuer: {regional, global}, admin?: {regional, global}, login?: {global} } }
 * `admin` only when the console host is not the issuer host, `login` only for a login-only host.
 * The console host's certificates are also the ones `freshEnvironment.certificateArn` (regional,
 * when it is the issuer host) and `freshEnvironment.console.certificateArn` (global) name; the
 * normalizer keeps the two places equal.
 */
import { AwsSetupError } from './setup-aws-cli.mjs';
import { buildStage, generateEdgeBehaviours, hostRoles } from './edge-behaviours.mjs';

/** The edge stack (deploy/public-host-edge.yaml): one CloudFront distribution per public host. */
export const EDGE_STACK = 'edge';
export const EDGE_TEMPLATE = 'public-host-edge.yaml';
/**
 * Every resource type of deploy/public-host-edge.yaml, sent as the change set's ResourceTypes
 * (CloudFormation then refuses any other type, an IAM one included).
 */
export const EDGE_RESOURCE_TYPES = Object.freeze([
  'AWS::CloudFront::Distribution',
  'AWS::CloudFront::OriginAccessControl',
  'AWS::CloudFront::ResponseHeadersPolicy',
  'AWS::S3::BucketPolicy',
]);
/** The only tenant of a new environment. */
export const GUIDED_TENANT_ID = 'default';

const fail = (code) => {
  throw new AwsSetupError(`aws_setup_guided_${code}`);
};
const invalid = () => {
  throw new AwsSetupError('aws_setup_config_invalid');
};
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;
const TOKEN_FAMILY_ID = /^[A-Za-z0-9_-]{22}$/u;

/** An HTTPS origin exactly as URL.origin writes it, with no port; its host. */
export function originHost(origin) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    return fail('answers_invalid');
  }
  if (url.protocol !== 'https:' || url.origin !== origin || url.port || !HOST.test(url.hostname))
    fail('answers_invalid');
  return url.hostname;
}

/**
 * The layout of three origins: `{ admin, issuer, login }` (hosts) and `hosts`, each distinct host
 * with its sorted roles and the certificates it needs (`regional`, `global`), the console host
 * first. Refuses a layout the host map refuses, under the guided code.
 */
export function guidedHostLayout({ consoleOrigin, issuerOrigin, loginUiOrigin }) {
  const admin = originHost(consoleOrigin);
  const issuer = originHost(issuerOrigin);
  const login = originHost(loginUiOrigin);
  let roles;
  try {
    roles = hostRoles({ issuerOrigin, loginUiOrigin, adminUiOrigin: consoleOrigin });
  } catch (error) {
    if (error?.code === 'aws_setup_guided_hosts_ui_without_issuer') throw error;
    return fail('answers_invalid');
  }
  const hosts = [...roles]
    .map(([host, set]) => {
      const sorted = [...set].sort();
      // A login-only host carries no API path yet: no regional certificate.
      const loginOnly = sorted.length === 1 && sorted[0] === 'login';
      return { host, roles: sorted, certificates: loginOnly ? ['global'] : ['regional', 'global'] };
    })
    .sort((left, right) => (left.host === admin ? -1 : right.host === admin ? 1 : 0));
  return { admin, issuer, login, hosts };
}

/** The layout's role of a host other than the console host: `issuer` or `login`. */
export const hostKey = (layout, host) => (host === layout.issuer ? 'issuer' : 'login');

/**
 * The login-only host a layout has while this runtime stage deploys no login origin (none
 * otherwise). Asked of the edge generator, so a later stage only flips the runtime constant.
 */
export function pendingLoginHost(layout, stage = buildStage()) {
  const entry = generateEdgeBehaviours({
    layout: {
      issuerOrigin: `https://${layout.issuer}`,
      loginUiOrigin: `https://${layout.login}`,
      adminUiOrigin: `https://${layout.admin}`,
    },
    stage,
  }).find((item) => item.pending !== undefined);
  return entry ? { host: entry.host, pending: entry.pending } : undefined;
}

/** The `oidc` block of the config, checked against the target and the console's own pins. */
export function normalizeSetupOidc(input, adminOrigin) {
  const value = input.freshEnvironment?.oidc;
  if (value === undefined) return undefined;
  const { accountId, region } = input.target ?? {};
  const plain = (item) => item && Object.getPrototypeOf(item) === Object.prototype;
  const exactKeys = (item, keys) =>
    plain(item) && Object.keys(item).sort().join() === [...keys].sort().join();
  if (
    !exactKeys(value, [
      'issuerOrigin',
      'loginUiOrigin',
      'adminUiOrigin',
      'tokenFamilyId',
      'certificates',
    ]) ||
    value.adminUiOrigin !== adminOrigin ||
    !TOKEN_FAMILY_ID.test(value.tokenFamilyId ?? '')
  )
    invalid();
  let layout;
  try {
    layout = guidedHostLayout({
      consoleOrigin: value.adminUiOrigin,
      issuerOrigin: value.issuerOrigin,
      loginUiOrigin: value.loginUiOrigin,
    });
  } catch {
    return invalid();
  }
  const arn = (item, which) =>
    typeof item === 'string' &&
    new RegExp(
      `^arn:aws:acm:${which === 'global' ? 'us-east-1' : region}:${accountId}:certificate/[A-Za-z0-9-]{1,64}$`,
      'u'
    ).test(item);
  const expected = { issuer: ['regional', 'global'] };
  if (layout.admin !== layout.issuer) expected.admin = ['regional', 'global'];
  if (layout.login !== layout.issuer && layout.login !== layout.admin) expected.login = ['global'];
  if (!exactKeys(value.certificates, Object.keys(expected))) invalid();
  for (const [key, kinds] of Object.entries(expected))
    if (
      !exactKeys(value.certificates[key], kinds) ||
      kinds.some((which) => !arn(value.certificates[key][which], which))
    )
      invalid();
  // The console host's certificates are named twice: the same ARNs in both places.
  const consoleCertificates = value.certificates.admin ?? value.certificates.issuer;
  if (
    input.freshEnvironment.certificateArn !== value.certificates.issuer.regional ||
    input.freshEnvironment.console?.certificateArn !== consoleCertificates.global
  )
    invalid();
  return {
    issuerOrigin: value.issuerOrigin,
    loginUiOrigin: value.loginUiOrigin,
    adminUiOrigin: value.adminUiOrigin,
    tokenFamilyId: value.tokenFamilyId,
    certificates: value.certificates,
    layout,
  };
}

/**
 * The serving manifest's `oidc` block (src/startup/deployment-config.ts parseFreshOidcManifest):
 * exact keys, the tenant `default`, the three origins, the token family id, the signing-key KMS
 * key the bootstrap stage created and the runtime stage this build serves.
 */
export function freshOidcManifest(oidc, kmsKeyArn, stage = buildStage()) {
  if (
    typeof kmsKeyArn !== 'string' ||
    !/^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[A-Za-z0-9-]+$/u.test(kmsKeyArn)
  )
    throw new AwsSetupError('aws_kms_endpoint_required');
  return {
    formatVersion: 1,
    tenantId: GUIDED_TENANT_ID,
    issuerOrigin: oidc.issuerOrigin,
    loginUiOrigin: oidc.loginUiOrigin,
    adminUiOrigin: oidc.adminUiOrigin,
    tokenFamilyId: oidc.tokenFamilyId,
    keyState: { kmsKeyArn },
    stage,
  };
}

/**
 * The edge stack's parameters (deploy/public-host-edge.yaml). Never the origin-verify value: the
 * console's own origin-verify secret by ARN and pinned version, resolved by CloudFormation. No
 * login origin at this runtime stage (its parameters keep their empty defaults).
 */
export function edgeStackParameters({ oidc, consoleConfig, workload, console: consoleOutputs }) {
  const { layout, certificates } = oidc;
  const separateAdmin = layout.admin !== layout.issuer;
  const separateLogin = certificates.login !== undefined;
  return {
    IssuerHost: layout.issuer,
    LoginHost: layout.login,
    AdminHost: layout.admin,
    IssuerCertificateArn: certificates.issuer.global,
    AdminCertificateArn: separateAdmin ? certificates.admin.global : '',
    LoginCertificateArn: separateLogin ? certificates.login.global : '',
    IssuerApiDomainName: workload.issuer,
    AdminApiDomainName: separateAdmin ? workload.admin : '',
    OriginVerifySecretArn: consoleConfig.originVerifySecretArn,
    OriginVerifySecretVersionId: consoleConfig.originVerifySecretVersionId,
    ConsoleOriginDomainName: consoleOutputs.originDomainName,
    ConsoleStaticBucketName: consoleOutputs.bucketName,
    ConsoleStaticBucketDomainName: consoleOutputs.bucketDomainName,
  };
}

/** The distribution domain the edge stack gave `host` (undefined for a pending login host). */
export function hostDistribution(layout, outputs, host) {
  if (host === layout.issuer) return outputs?.IssuerDistributionDomainName;
  if (host === layout.admin) return outputs?.AdminDistributionDomainName;
  return outputs?.LoginDistributionDomainName;
}
