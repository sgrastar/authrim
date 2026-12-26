/**
 * The public hosts' DNS and certificates on the guided path, as the bootstrap identity: the
 * console host (`domain` in guided.json) and, when the layout has them, a separate issuer host and
 * a separate login host (`hosts.issuer`, `hosts.login`; setup-guided-hosts.mjs). Each host is
 * handled exactly as the console host: its own zone or the manual mode, its own transports scoped
 * to that host and zone only, its own certificates. Nothing below is shared between hosts.
 *
 * Why the bootstrap identity: the regional certificate's ARN is part of the config and the plan
 * (the workload's API custom domain), so it must exist before the first stack, when only the
 * bootstrap identity exists; and DNS records are account-level, outside every stack, like the
 * input secret the bootstrap identity also creates. The operator gets no Route 53 or ACM rights.
 * What it may do is narrowed in the transport instead (setup-aws-cli.mjs, `scope`): the console
 * host only, the one hosted zone found for it, CREATE-only record changes (never UPSERT or
 * DELETE), ACM validation CNAMEs under the host and A/AAAA aliases of the host to CloudFront.
 *
 * Two modes, chosen once by `configure` and recorded in guided.json (`domain`):
 * - `route53`: a public hosted zone for the host (the longest matching one) is in the account. The
 *   tool creates the validation records and, once the distribution exists, the alias records. A
 *   record it finds with another value is never changed: it stops with
 *   `aws_setup_guided_domain_record_conflict`.
 * - `manual`: no such zone. `domain` lists the exact records to create, `domain-status` reports
 *   when the certificates are issued and the host resolves to the distribution, and `run` waits.
 *
 * Certificates: one in the target Region (API Gateway) and one in us-east-1 (CloudFront), for the
 * host only, DNS validation. An ARN given in the answers is used as is and never validated by the
 * tool (its records are the owner's).
 */
import { randomBytes } from 'node:crypto';
import { lookup as systemLookup } from 'node:dns';
import { Resolver } from 'node:dns/promises';
import { request } from 'node:https';
import {
  AwsSetupError,
  CERTIFICATE_REQUEST_TAG,
  CLOUDFRONT_HOSTED_ZONE_ID,
  notExecuted,
} from './setup-aws-cli.mjs';

const fail = (code) => {
  throw new AwsSetupError(`aws_setup_guided_${code}`);
};
/** CloudFront only accepts ACM certificates from this Region. */
export const GLOBAL_CERTIFICATE_REGION = 'us-east-1';
export const CERTIFICATES = ['regional', 'global'];
/**
 * ACM returns the same certificate for the same idempotency token for one hour. Re-sent only well
 * inside that; after it, the certificate an earlier request may have created is looked up by its
 * tags instead (a blind re-send would create a second one and lose track of the first).
 */
export const CERTIFICATE_RESEND_WINDOW_MS = 45 * 60 * 1000;
const plain = (value) =>
  typeof value === 'string'
    ? value
        .toLowerCase()
        .replace(/^\\052\./u, '*.')
        .replace(/\.$/u, '')
    : '';
const CERTIFICATE_STATUSES = [
  'PENDING_VALIDATION',
  'ISSUED',
  'INACTIVE',
  'EXPIRED',
  'VALIDATION_TIMED_OUT',
  'REVOKED',
  'FAILED',
];

export const consoleHost = (origin) => new URL(origin).hostname;

/** Pages read per candidate name: 2 zones each, so up to 20 zones of one name. */
const ZONE_PAGES = 10;

/**
 * The longest public hosted zone in the account whose name is the host or one of its parents,
 * or undefined. The CLI does not page this API: every page is read while it still holds zones of
 * the candidate name (private and public zones of one name can come in any order). Two public
 * zones of the same name are refused (the tool cannot tell which one the domain is delegated
 * to), and so is a name with more zones than ZONE_PAGES pages.
 */
export async function findHostedZone(aws, host) {
  const labels = host.split('.');
  for (let index = 0; index < labels.length - 1; index += 1) {
    const name = labels.slice(index).join('.');
    const zones = [];
    let next = { DNSName: name };
    for (let page = 0; next; page += 1) {
      if (page === ZONE_PAGES) fail('domain_zone_lookup_incomplete');
      const response = await aws('route53', 'list-hosted-zones-by-name', {
        ...next,
        MaxItems: '2',
      });
      if (!Array.isArray(response.HostedZones)) fail('domain_response_invalid');
      zones.push(...response.HostedZones.filter((zone) => plain(zone?.Name) === name));
      next =
        response.IsTruncated === true && plain(response.NextDNSName) === name
          ? {
              DNSName: name,
              // The API documents a bare id here; a /hostedzone/ prefix is accepted as well.
              HostedZoneId: String(response.NextHostedZoneId ?? '').replace(/^\/hostedzone\//u, ''),
            }
          : undefined;
      if (next && !/^Z[A-Z0-9]{1,32}$/u.test(next.HostedZoneId ?? ''))
        fail('domain_response_invalid');
    }
    const publicZones = zones.filter((zone) => zone?.Config?.PrivateZone !== true);
    if (publicZones.length > 1) fail('domain_zone_ambiguous');
    if (publicZones.length === 1) {
      const id = /^\/hostedzone\/(Z[A-Z0-9]{1,32})$/u.exec(publicZones[0].Id ?? '')?.[1];
      if (!id) fail('domain_response_invalid');
      return { hostedZoneId: id, zoneName: name };
    }
  }
  return undefined;
}

/** Transports for the domain work: the bootstrap profile in both Regions, scoped to the host. */
export function domainTransports({ createAws, profile, region, domain }) {
  const scope = {
    host: domain.host,
    ...(domain.hostedZoneId ? { hostedZoneId: domain.hostedZoneId } : {}),
  };
  return {
    regional: createAws({ region, profile, scope }),
    global: createAws({ region: GLOBAL_CERTIFICATE_REGION, profile, scope }),
  };
}

/**
 * The certificate an unanswered request created, found by its tags (this environment and this
 * request's token), in the transport's Region; undefined when there is none.
 */
async function findRequestedCertificate(aws, host, environment, token) {
  const listed = await aws('acm', 'list-certificates', {
    CertificateStatuses: ['PENDING_VALIDATION', 'ISSUED'],
  });
  if (!Array.isArray(listed.CertificateSummaryList)) fail('domain_response_invalid');
  const found = [];
  for (const summary of listed.CertificateSummaryList) {
    if (plain(summary?.DomainName) !== host) continue;
    const { Tags: tags } = await aws('acm', 'list-tags-for-certificate', {
      CertificateArn: summary.CertificateArn,
    });
    if (!Array.isArray(tags)) fail('domain_response_invalid');
    const value = (key) => tags.find((tag) => tag?.Key === key)?.Value;
    if (value('authrim:environment') === environment && value(CERTIFICATE_REQUEST_TAG) === token)
      found.push(summary.CertificateArn);
  }
  if (found.length > 1) fail('domain_certificate_request_unresolved');
  return found[0];
}

/**
 * `configure`'s domain step, resumable: the zone is looked up once, each certificate is either
 * the given ARN or requested once. The idempotency token and the time are recorded before the
 * first request, and the token is also a tag of the certificate. An unanswered request is re-sent
 * with the same token within CERTIFICATE_RESEND_WINDOW_MS; after that the certificate is looked
 * up by its tags and adopted, or the run stops with `domain_certificate_request_unresolved` (a
 * person must check ACM: no request may be re-sent blindly). Returns both ARNs.
 */
export async function prepareGuidedDomain({
  record,
  save,
  answers,
  accountId,
  createAws,
  wildcard = false,
  now = Date.now,
}) {
  const host = consoleHost(answers.consoleOrigin);
  if (record.domain && record.domain.host !== host) fail('domain_changed');
  if (!record.domain) {
    record.domain = {
      ...(await lookupHostDomain({ host, answers, createAws })),
      ...(wildcard ? { wildcard: true } : {}),
    };
    await save();
  }
  return prepareHostCertificates({
    domain: record.domain,
    kinds: CERTIFICATES,
    given: { regional: answers.certificateArn, global: answers.consoleCertificateArn },
    save,
    answers,
    accountId,
    createAws,
    now,
  });
}

/** The zone lookup of a host, once: `{ host, mode, hostedZoneId?, zoneName?, certificates: {} }`. */
async function lookupHostDomain({ host, answers, createAws }) {
  const lookup = createAws({
    region: answers.region,
    profile: answers.bootstrapProfile,
    scope: { host },
  });
  const zone = await findHostedZone(lookup, host);
  return { host, mode: zone ? 'route53' : 'manual', ...(zone ?? {}), certificates: {} };
}

/**
 * The hosts other than the console host (`layout.hosts` after the first), each recorded once in
 * guided.json under `hosts.issuer` / `hosts.login` exactly as the console host is under `domain`:
 * its own zone (or the manual mode), its own transports scoped to it, and the certificates it
 * needs (`kinds`). A given ARN comes from `answers.certificates[<host>]`. Returns
 * `{ issuer?: {regional, global}, login?: {regional, global} }`.
 */
export async function prepareGuidedHosts({
  record,
  save,
  answers,
  layout,
  accountId,
  createAws,
  now = Date.now,
}) {
  const others = layout.hosts.filter((item) => item.host !== layout.admin);
  const wanted = Object.fromEntries(
    others.map((item) => [item.host === layout.issuer ? 'issuer' : 'login', item])
  );
  const recorded = record.hosts ?? {};
  if (
    Object.keys(recorded).some(
      (key) => wanted[key] === undefined || recorded[key]?.host !== wanted[key].host
    )
  )
    fail('domain_changed');
  const result = {};
  for (const [key, item] of Object.entries(wanted)) {
    if (!recorded[key]) {
      record.hosts = {
        ...(record.hosts ?? {}),
        [key]: {
          ...(await lookupHostDomain({ host: item.host, answers, createAws })),
          kinds: item.certificates,
          ...(key === 'issuer' ? { wildcard: true } : {}),
        },
      };
      await save();
    }
    const domain = record.hosts[key];
    if (domain.kinds.join() !== item.certificates.join()) fail('domain_changed');
    result[key] = await prepareHostCertificates({
      domain,
      kinds: item.certificates,
      given: answers.certificates?.[item.host] ?? {},
      save,
      answers,
      accountId,
      createAws,
      now,
    });
  }
  return result;
}

/** Every host's domain record of an environment: the console host's first. */
export const guidedDomains = (record) => [
  ...(record.domain ? [record.domain] : []),
  ...['issuer', 'login'].flatMap((key) => (record.hosts?.[key] ? [record.hosts[key]] : [])),
];

/** The certificate kinds a domain record carries (the console host: both). */
export const domainKinds = (domain) => domain.kinds ?? CERTIFICATES;

async function prepareHostCertificates({
  domain,
  kinds,
  given,
  save,
  answers,
  accountId,
  createAws,
  now,
}) {
  const host = domain.host;
  const transports = domainTransports({
    createAws,
    profile: answers.bootstrapProfile,
    region: answers.region,
    domain,
  });
  const arns = {};
  for (const which of kinds) {
    const region = which === 'global' ? GLOBAL_CERTIFICATE_REGION : answers.region;
    const pattern = new RegExp(
      `^arn:aws:acm:${region}:${accountId}:certificate/[A-Za-z0-9-]{1,64}$`,
      'u'
    );
    let entry = domain.certificates[which];
    if (given[which] !== undefined) {
      if (entry && (entry.managed || entry.arn !== given[which])) fail('domain_changed');
      if (!pattern.test(given[which])) fail('answers_invalid');
      if (!entry) {
        domain.certificates[which] = { arn: given[which], managed: false };
        await save();
      }
      arns[which] = given[which];
      continue;
    }
    if (entry && !entry.managed) fail('domain_changed');
    if (!entry) {
      entry = domain.certificates[which] = {
        managed: true,
        requestToken: randomBytes(16).toString('hex'),
        status: 'requesting',
      };
      await save();
    }
    if (entry.status !== 'requested') {
      // `requestedAt` marks the first request that may have reached ACM; a call refused before it
      // was sent (or by AWS before it ran) takes it back, so the window starts with a real send.
      const first = entry.requestedAt === undefined;
      if (first) {
        entry.requestedAt = now();
        await save();
      }
      const elapsed = now() - entry.requestedAt;
      let arn;
      if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < CERTIFICATE_RESEND_WINDOW_MS) {
        let response;
        try {
          response = await transports[which]('acm', 'request-certificate', {
            DomainName: host,
            ...(domain.wildcard ? { SubjectAlternativeNames: [`*.${host}`] } : {}),
            ValidationMethod: 'DNS',
            IdempotencyToken: entry.requestToken,
            Tags: [
              { Key: 'authrim:environment', Value: answers.name },
              { Key: CERTIFICATE_REQUEST_TAG, Value: entry.requestToken },
            ],
          });
        } catch (error) {
          if (first && notExecuted(error)) {
            delete entry.requestedAt;
            await save();
          }
          throw error;
        }
        arn = response.CertificateArn;
      } else {
        arn = await findRequestedCertificate(
          transports[which],
          host,
          answers.name,
          entry.requestToken
        );
        if (arn === undefined) fail('domain_certificate_request_unresolved');
      }
      if (!pattern.test(arn ?? '')) fail('domain_response_invalid');
      entry.arn = arn;
      entry.status = 'requested';
      await save();
    }
    arns[which] = entry.arn;
  }
  return arns;
}

/** Each certificate's status and, once ACM gives it, its validation record. */
export async function readCertificates(transports, domain) {
  const result = {};
  for (const which of domainKinds(domain)) {
    const entry = domain.certificates?.[which];
    if (!entry?.arn) fail('domain_not_prepared');
    const certificate = (
      await transports[which]('acm', 'describe-certificate', { CertificateArn: entry.arn })
    ).Certificate;
    if (
      certificate?.CertificateArn !== entry.arn ||
      !CERTIFICATE_STATUSES.includes(certificate.Status) ||
      (entry.managed && plain(certificate.DomainName) !== domain.host)
    )
      fail('domain_response_invalid');
    const option = (certificate.DomainValidationOptions ?? []).find(
      (item) => plain(item?.DomainName) === domain.host
    );
    const record = option?.ResourceRecord;
    let validation;
    if (record !== undefined) {
      if (
        record?.Type !== 'CNAME' ||
        !plain(record.Name).endsWith(`.${domain.host}`) ||
        typeof record.Value !== 'string'
      )
        fail('domain_response_invalid');
      validation = { name: plain(record.Name), type: 'CNAME', value: plain(record.Value) };
    }
    result[which] = {
      arn: entry.arn,
      managed: entry.managed,
      status: certificate.Status,
      validation,
    };
  }
  return result;
}

/** The validation records the tool is responsible for (its own certificates), deduplicated. */
export function validationRecords(certificates) {
  const records = new Map();
  for (const which of CERTIFICATES) {
    const item = certificates[which];
    if (!item?.managed || !item.validation) continue;
    const key = `${item.validation.name}|${item.validation.value}`;
    const existing = records.get(key);
    if (existing) existing.certificates.push(which);
    else
      records.set(key, {
        purpose: 'certificate-validation',
        certificates: [which],
        ...item.validation,
      });
  }
  return [...records.values()];
}

/** The records that point the host at the distribution (`purpose`: which host it is). */
export function aliasRecords(host, distributionDomain, purpose = 'console-host') {
  return ['A', 'AAAA'].map((type) => ({
    purpose,
    name: host,
    type,
    alias: plain(distributionDomain),
  }));
}

/**
 * Creates the wanted records in the hosted zone unless they already exist with the same value.
 * Any other record at a wanted name that would be replaced or clash (a CNAME, or an A/AAAA with
 * another target) is a conflict; the tool never changes or deletes it. Returns each record's
 * state: `created` or `present`. When a change was sent, `onChange(changeId, states)` is awaited
 * right after Route 53 accepted it, so that a caller can keep the id and wait for it to be in sync
 * (`zoneChangeInSync`).
 */
export async function ensureZoneRecords(aws, domain, wanted, comment, onChange) {
  const states = [];
  const changes = [];
  for (const record of wanted) {
    const response = await aws('route53', 'list-resource-record-sets', {
      HostedZoneId: domain.hostedZoneId,
      StartRecordName: record.name,
      MaxItems: '20',
    });
    if (!Array.isArray(response.ResourceRecordSets)) fail('domain_response_invalid');
    const atName = response.ResourceRecordSets.filter((set) => plain(set?.Name) === record.name);
    const same = (set) =>
      set.Type === record.type &&
      (record.type === 'CNAME'
        ? set.ResourceRecords?.length === 1 && plain(set.ResourceRecords[0]?.Value) === record.value
        : set.AliasTarget?.HostedZoneId === CLOUDFRONT_HOSTED_ZONE_ID &&
          plain(set.AliasTarget?.DNSName) === record.alias);
    const clashes = atName.filter(
      (set) => !same(set) && (record.type === 'CNAME' || ['CNAME', record.type].includes(set.Type))
    );
    if (clashes.length > 0) fail('domain_record_conflict');
    if (atName.some(same)) {
      states.push({ ...record, state: 'present' });
      continue;
    }
    changes.push({
      Action: 'CREATE',
      ResourceRecordSet:
        record.type === 'CNAME'
          ? {
              Name: `${record.name}.`,
              Type: 'CNAME',
              TTL: 300,
              ResourceRecords: [{ Value: `${record.value}.` }],
            }
          : {
              Name: `${record.name}.`,
              Type: record.type,
              AliasTarget: {
                HostedZoneId: CLOUDFRONT_HOSTED_ZONE_ID,
                DNSName: `${record.alias}.`,
                EvaluateTargetHealth: false,
              },
            },
    });
    states.push({ ...record, state: 'created' });
  }
  if (changes.length > 0) {
    const response = await aws('route53', 'change-resource-record-sets', {
      HostedZoneId: domain.hostedZoneId,
      ChangeBatch: { Comment: comment, Changes: changes },
    });
    if (typeof response.ChangeInfo?.Id !== 'string') fail('domain_response_invalid');
    await onChange?.(response.ChangeInfo.Id, states);
  }
  return states;
}

/**
 * Whether a record change is in sync: Route 53 reports `INSYNC` once every one of its
 * authoritative servers answers with it. Until then a resolver can still be told the name does
 * not exist and keep that answer for the zone's negative TTL, so nothing resolves or requests the
 * host before this is true. `PENDING` is false; any other answer is refused.
 */
export async function zoneChangeInSync(aws, changeId) {
  const response = await aws('route53', 'get-change', { Id: changeId });
  const status = response.ChangeInfo?.Status;
  const bare = (id) => (typeof id === 'string' ? id.replace(/^\/change\//u, '') : undefined);
  if (bare(response.ChangeInfo?.Id) !== bare(changeId) || !['PENDING', 'INSYNC'].includes(status))
    fail('domain_response_invalid');
  return status === 'INSYNC';
}

/** The manual mode's list: validation CNAMEs, then the host's record once the target exists. */
export function manualRecords(
  certificates,
  host,
  distributionDomain,
  purpose = 'console-host',
  tenantDistributionDomain = undefined
) {
  return [
    ...validationRecords(certificates),
    ...(tenantDistributionDomain
      ? [
          {
            purpose: 'tenant-wildcard',
            name: `*.${host}`,
            type: 'CNAME',
            value: plain(tenantDistributionDomain),
            note: 'Wildcard subdomain record for dynamically created tenants (*.IssuerHost).',
          },
        ]
      : []),
    ...(distributionDomain
      ? [
          {
            purpose,
            name: host,
            type: 'CNAME',
            value: plain(distributionDomain),
            note: 'Or an A and an AAAA alias record to this CloudFront distribution where the DNS provider supports aliases (required at a zone apex).',
          },
        ]
      : []),
  ];
}

function defaultResolver() {
  const resolver = new Resolver({ timeout: 5000, tries: 2 });
  return resolver;
}

/** Whether the host resolves to the distribution: a CNAME to it, or a shared address. */
export async function hostResolvesTo(host, target, resolver = defaultResolver()) {
  const wanted = plain(target);
  const cnames = await resolver.resolveCname(host).catch(() => []);
  if (cnames.map(plain).includes(wanted)) return true;
  const addresses = async (name) => [
    ...(await resolver.resolve4(name).catch(() => [])),
    ...(await resolver.resolve6(name).catch(() => [])),
  ];
  const own = await addresses(host);
  if (own.length === 0) return false;
  const theirs = await addresses(wanted);
  return own.some((address) => theirs.includes(address));
}

/**
 * GET `<origin>/health/ready` over HTTPS: the plan's own console origin only, no redirect
 * followed, a 4 KiB body cap and a 10 s timeout. Ready only on 200 with `{"status":"ready"}`.
 */
export function readinessUrl(origin) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin || url.port !== '')
    fail('console_origin_invalid');
  return `${origin}/health/ready`;
}

/** The DNS servers answered that the name (or its records) does not exist: a real answer. */
const NOT_FOUND = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN', 'NOTFOUND']);

/**
 * Set to `1` on a computer whose operating system resolves the console host through a resolver of
 * its own for that domain (a VPN's, say) while the default DNS servers deny the name: the
 * readiness lookup then asks the system only, giving up the protection described below.
 */
export const SYSTEM_DNS_ENV = 'AUTHRIM_SETUP_SYSTEM_DNS';

/**
 * Address lookup for the readiness request. The name was created moments ago, and the operating
 * system's resolver caches a "no such host" answer (for the zone's negative TTL, 15 minutes with
 * Route 53's default SOA) long after the DNS servers know the record. So the configured DNS
 * servers are asked directly (as `hostResolvesTo` does), and the system lookup is used only when
 * a query to those servers failed outright: never when they answered that the name does not exist
 * yet, since that is exactly the answer the system would then keep and hand to the browser. The
 * TLS check still verifies the host name.
 */
export function freshLookup(
  hostname,
  options,
  callback,
  {
    resolver = defaultResolver(),
    fallback = systemLookup,
    systemOnly = process.env[SYSTEM_DNS_ENV] === '1',
  } = {}
) {
  if (systemOnly) return fallback(hostname, options, callback);
  const family = typeof options === 'number' ? options : (options?.family ?? 0);
  const wants = (value) => family === 0 || family === value || family === `IPv${value}`;
  // A family whose query failed for another reason than "not found" (a timeout, an unreachable
  // server) got no answer: only then may the system be asked, and an answer for the other family
  // (AAAA "no data" beside an A timeout) does not stand in for it.
  let unanswered = false;
  const list = (value, query) =>
    wants(value)
      ? query().then(
          (addresses) => addresses.map((address) => ({ address, family: value })),
          (error) => {
            if (!NOT_FOUND.has(error?.code)) unanswered = true;
            return [];
          }
        )
      : [];
  // Only the wanted family is asked: a query that nobody awaits must not be started.
  Promise.all([
    list(4, () => resolver.resolve4(hostname)),
    list(6, () => resolver.resolve6(hostname)),
  ]).then(([v4, v6]) => {
    const found = [...v4, ...v6];
    if (found.length === 0) {
      if (unanswered) return fallback(hostname, options, callback);
      const error = Object.assign(new Error(`queryA ENOTFOUND ${hostname}`), {
        code: 'ENOTFOUND',
        hostname,
      });
      return callback(error);
    }
    if (options?.all) return callback(null, found);
    return callback(null, found[0].address, found[0].family);
  });
}

/**
 * GET over HTTPS (no redirect followed, 10 s); the body is capped at `maxBytes` (4 KiB).
 * `statusOnly`: any kind of page, answered as soon as its status is known, the body not read.
 */
export function httpsGet(url, { maxBytes = 4096, statusOnly = false } = {}) {
  return new Promise((resolve) => {
    const req = request(
      url,
      {
        method: 'GET',
        timeout: 10_000,
        headers: { accept: statusOnly ? 'text/html, */*;q=0.8' : 'application/json' },
        lookup: freshLookup,
      },
      (response) => {
        if (statusOnly) {
          resolve({ statusCode: response.statusCode, body: '' });
          response.on('error', () => undefined);
          response.destroy();
          return;
        }
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          body += chunk;
          if (body.length > maxBytes) req.destroy();
        });
        response.on('end', () => resolve({ statusCode: response.statusCode, body }));
        response.on('error', () => resolve({ statusCode: 0, body: '' }));
      }
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve({ statusCode: 0, body: '' }));
    req.end();
  });
}

export async function consoleReady(origin, get = httpsGet) {
  const result = await get(readinessUrl(origin));
  if (result?.statusCode !== 200 || typeof result.body !== 'string' || result.body.length > 4096)
    return false;
  try {
    return JSON.parse(result.body)?.status === 'ready';
  } catch {
    return false;
  }
}
