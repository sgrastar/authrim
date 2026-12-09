/**
 * Worker custom domains: a read-only check before the Workers are deployed.
 *
 * A Worker is attached to a hostname by its `custom_domain` route when it is deployed. That step
 * fails late, after other Workers are already out, when the hostname has a DNS record of its own
 * or belongs to another Worker, and it cannot work while the zone is missing or not active. This
 * module reads the same facts first, so the operator sees them before the deployment starts.
 *
 * It only reads: it never creates a zone, never writes or replaces a DNS record and never
 * attaches or detaches a domain. It never throws either: what cannot be read comes back as a
 * status, and a deployment goes on as before.
 *
 * The zone is looked up in the account setup deploys to and nowhere else, from the hostname up
 * through its parents (the most specific zone wins).
 */
import {
  callCloudflareApi,
  getAccountId,
  type CloudflareApiCallResult,
  type CloudflareApiRetryMode,
} from './cloudflare.js';
import type { AuthrimConfig } from './config.js';
import { zoneCandidates } from './email-sending-domain.js';
import { resolveUiDeploymentSettings, type UiComponent } from './ui-deployment.js';

export type CustomDomainComponent = 'ar-router' | UiComponent;

export interface PlannedCustomDomain {
  /** Lower case. */
  hostname: string;
  component: CustomDomainComponent;
  /** The Worker the deployment attaches the hostname to. */
  workerName: string;
}

export type CustomDomainStatus =
  /** Already attached to this Worker. */
  | 'attached'
  /** The zone is active and nothing is at the hostname: the deployment can attach it. */
  | 'available'
  /** Attached to another Worker (`otherWorker`). */
  | 'attached_elsewhere'
  /** The configuration gives the same hostname to another Worker too (`otherWorker`). */
  | 'config_conflict'
  /** Not a Worker custom domain, and an A, AAAA or CNAME record is at the hostname (`recordTypes`). */
  | 'dns_conflict'
  /** No zone for the hostname in this account. */
  | 'zone_not_found'
  /** The zone exists but is not active yet (name servers not switched). */
  | 'zone_not_active'
  /** The credential may not read the zone, its DNS records or Worker domains. */
  | 'forbidden'
  | 'not_signed_in'
  /** Cloudflare could not be asked, or refused for a reason in `detail`. */
  | 'unavailable';

export type CustomDomainCertificate =
  /** An active edge certificate covers the hostname. */
  | 'active'
  /** A certificate that covers the hostname exists but is not active yet. */
  | 'pending'
  /** No certificate covers the hostname yet; Cloudflare issues one when the domain is attached. */
  | 'none'
  /** The certificates could not be read. */
  | 'unknown';

export interface CustomDomainCheck extends PlannedCustomDomain {
  status: CustomDomainStatus;
  zoneId?: string;
  zoneName?: string;
  /** With `attached_elsewhere` and `config_conflict`. */
  otherWorker?: string;
  /** With `dns_conflict`: the record types found, sorted and without duplicates. */
  recordTypes?: string[];
  /** With `attached` and `available`. */
  certificate?: CustomDomainCertificate;
  /** Cloudflare's own words for `unavailable` (API codes and messages; never a credential). */
  detail?: string;
}

interface ApiMessage {
  code?: number | string;
  message?: string;
}

interface ApiEnvelope<T> {
  success?: boolean;
  result?: T;
  errors?: ApiMessage[];
}

interface ZoneRecord {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  account?: { id?: unknown };
}

interface WorkerDomainRecord {
  hostname?: unknown;
  service?: unknown;
}

interface DnsRecord {
  name?: unknown;
  type?: unknown;
}

interface CertificatePack {
  status?: unknown;
  hosts?: unknown;
}

export interface CustomDomainPrecheckDependencies {
  /** The Cloudflare account setup deploys to; null when it is not known. */
  accountId: () => Promise<string | null>;
  api: <T>(
    path: string,
    request: { method?: 'GET' },
    options: { label: string; retryMode: CloudflareApiRetryMode }
  ) => Promise<CloudflareApiCallResult<T>>;
}

const defaultDependencies: CustomDomainPrecheckDependencies = {
  accountId: getAccountId,
  api: callCloudflareApi,
};

/**
 * The record types a Worker custom domain cannot share a hostname with. TXT, MX, CAA and the like
 * stay beside it (an apex usually has mail records).
 */
const ADDRESS_RECORD_TYPES = new Set(['A', 'AAAA', 'CNAME']);

/** Certificate pack states that end in `active` without anyone doing anything. */
const CERTIFICATE_IN_PROGRESS = new Set([
  'initializing',
  'pending_validation',
  'pending_issuance',
  'pending_deployment',
]);

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z0-9-]{2,63}$/u;

function hostnameOf(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  try {
    const hostname = new URL(
      trimmed.includes('://') ? trimmed : `https://${trimmed}`
    ).hostname.toLowerCase();
    return HOSTNAME.test(hostname) ? hostname : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The hostnames a deployment of `config` attaches as Worker custom domains, in deployment order.
 * It follows the routes setup generates: the Router's hostname when the API uses a custom domain
 * binding, and each UI Worker's own custom domain. With `components`, only those Workers count
 * (an update that leaves a Worker alone does not touch its domain).
 */
export function plannedWorkerCustomDomains(
  config: Partial<AuthrimConfig>,
  components?: readonly string[]
): PlannedCustomDomain[] {
  const env = config.environment?.prefix;
  if (!env) return [];
  const wanted = (component: CustomDomainComponent): boolean =>
    components === undefined || components.includes(component);
  const planned: PlannedCustomDomain[] = [];
  const add = (hostname: string | undefined, component: CustomDomainComponent): void => {
    // The same hostname for two Workers stays in the list: the check reports it.
    if (!hostname || planned.some((e) => e.hostname === hostname && e.component === component)) {
      return;
    }
    planned.push({ hostname, component, workerName: `${env}-${component}` });
  };

  if (wanted('ar-router') && config.urls?.api?.customDomainBinding === true) {
    const custom = hostnameOf(config.urls.api.custom);
    if (custom) {
      // The Router's route is the tenant base domain in multi-tenant mode.
      const base =
        config.tenant?.multiTenant === true ? hostnameOf(config.tenant.baseDomain) : undefined;
      add(base ?? custom, 'ar-router');
    }
  }

  for (const component of ['ar-login-ui', 'ar-admin-ui'] as const) {
    const enabled =
      component === 'ar-login-ui'
        ? config.components?.loginUi !== false
        : config.components?.adminUi !== false;
    if (!enabled || !wanted(component)) continue;
    try {
      for (const route of resolveUiDeploymentSettings({
        component,
        // A partial configuration the UI deployment cannot read throws, and is skipped below.
        config: config as AuthrimConfig,
      }).routes) {
        if (route.custom_domain) add(hostnameOf(route.pattern), component);
      }
    } catch {
      // A configuration the UI deployment itself rejects: nothing to check here.
    }
  }
  return planned;
}

function describeErrors(status: number, errors: ApiMessage[] | undefined): string {
  const parts = (errors ?? [])
    .filter((entry) => entry && (entry.code !== undefined || entry.message))
    .slice(0, 3)
    .map((entry) => `${entry.code ?? '?'}: ${String(entry.message ?? '').slice(0, 120)}`);
  return (parts.length > 0 ? parts.join('; ') : `HTTP ${status}`).slice(0, 200);
}

type Read<T> =
  | { kind: 'ok'; result: T[] }
  | { kind: 'status'; status: 'forbidden' | 'not_signed_in' | 'unavailable'; detail?: string };

async function readList<T>(
  path: string,
  label: string,
  deps: CustomDomainPrecheckDependencies
): Promise<Read<T>> {
  let reply: CloudflareApiCallResult<ApiEnvelope<T[]>>;
  try {
    reply = await deps.api<ApiEnvelope<T[]>>(path, {}, { label, retryMode: 'read' });
  } catch (error) {
    return {
      kind: 'status',
      status: 'unavailable',
      detail: (error instanceof Error ? error.message : 'request failed').slice(0, 200),
    };
  }
  if (reply.kind === 'no_token') return { kind: 'status', status: 'not_signed_in' };
  if (reply.status === 401 || reply.status === 403) return { kind: 'status', status: 'forbidden' };
  if (!reply.ok || reply.data.success === false || !Array.isArray(reply.data.result)) {
    return {
      kind: 'status',
      status: 'unavailable',
      detail: describeErrors(reply.status, reply.data.errors),
    };
  }
  return { kind: 'ok', result: reply.data.result };
}

/** True when a certificate host (`example.com` or `*.example.com`) covers the hostname. */
function hostCovers(host: string, hostname: string): boolean {
  const name = host.toLowerCase();
  if (name === hostname) return true;
  if (!name.startsWith('*.')) return false;
  // A wildcard covers exactly one label.
  const dot = hostname.indexOf('.');
  return dot > 0 && hostname.slice(dot + 1) === name.slice(2);
}

async function readCertificate(
  zoneId: string,
  hostname: string,
  deps: CustomDomainPrecheckDependencies
): Promise<CustomDomainCertificate> {
  const packs = await readList<CertificatePack>(
    `zones/${encodeURIComponent(zoneId)}/ssl/certificate_packs?status=all&per_page=50`,
    'Custom domain certificate list',
    deps
  );
  if (packs.kind !== 'ok') return 'unknown';
  const covering = packs.result.filter(
    (pack) =>
      Array.isArray(pack?.hosts) &&
      pack.hosts.some((host) => typeof host === 'string' && hostCovers(host, hostname))
  );
  if (covering.some((pack) => pack.status === 'active')) return 'active';
  // Being issued or deployed. A pack on its way out (`pending_deletion`, `pending_expiration`)
  // or expired, deleted or timed out does not count: it will not become active by waiting.
  const inProgress = (status: unknown): boolean =>
    typeof status === 'string' && CERTIFICATE_IN_PROGRESS.has(status);
  if (covering.some((pack) => inProgress(pack.status))) return 'pending';
  // A full page may hide the pack that covers the hostname: say unknown, not none.
  return packs.result.length >= 50 ? 'unknown' : 'none';
}

/** Checks one planned custom domain. Only reads; never throws. */
export async function inspectWorkerCustomDomain(
  planned: PlannedCustomDomain,
  deps: CustomDomainPrecheckDependencies = defaultDependencies
): Promise<CustomDomainCheck> {
  const done = (status: CustomDomainStatus, extra: Partial<CustomDomainCheck> = {}) => ({
    ...planned,
    status,
    ...extra,
  });
  try {
    let accountId: string | null;
    try {
      accountId = await deps.accountId();
    } catch {
      accountId = null;
    }
    // Without the account, a zone of another account could be picked: do not look at all.
    if (!accountId) return done('not_signed_in');
    const { hostname } = planned;

    let zone: { zoneId: string; zoneName: string; active: boolean } | undefined;
    for (const name of zoneCandidates(hostname)) {
      const zones = await readList<ZoneRecord>(
        `zones?name=${encodeURIComponent(name)}&account.id=${encodeURIComponent(accountId)}`,
        'Custom domain zone lookup',
        deps
      );
      if (zones.kind !== 'ok') {
        return done(zones.status, zones.detail ? { detail: zones.detail } : {});
      }
      // The filter is the server's; the account is checked again on what came back.
      const found = zones.result.find(
        (entry) =>
          typeof entry?.id === 'string' &&
          typeof entry.name === 'string' &&
          entry.name.toLowerCase() === name &&
          entry.account?.id === accountId
      );
      if (found) {
        zone = {
          zoneId: found.id as string,
          zoneName: found.name as string,
          active: found.status === 'active',
        };
        break;
      }
    }
    if (!zone) return done('zone_not_found');
    const where = { zoneId: zone.zoneId, zoneName: zone.zoneName };
    if (!zone.active) return done('zone_not_active', where);

    const domains = await readList<WorkerDomainRecord>(
      `accounts/${encodeURIComponent(accountId)}/workers/domains?hostname=${encodeURIComponent(hostname)}`,
      'Custom domain attachment lookup',
      deps
    );
    if (domains.kind !== 'ok') {
      return done(domains.status, {
        ...where,
        ...(domains.detail ? { detail: domains.detail } : {}),
      });
    }
    // The filter is the server's; the hostname is checked again on what came back.
    const attachment = domains.result.find(
      (entry) =>
        typeof entry?.hostname === 'string' &&
        entry.hostname.toLowerCase() === hostname &&
        typeof entry.service === 'string'
    );
    if (attachment) {
      const service = attachment.service as string;
      if (service !== planned.workerName) {
        return done('attached_elsewhere', { ...where, otherWorker: service });
      }
      return done('attached', {
        ...where,
        certificate: await readCertificate(zone.zoneId, hostname, deps),
      });
    }

    const records = await readList<DnsRecord>(
      `zones/${encodeURIComponent(zone.zoneId)}/dns_records?name=${encodeURIComponent(hostname)}&per_page=100`,
      'Custom domain DNS record lookup',
      deps
    );
    if (records.kind !== 'ok') {
      return done(records.status, {
        ...where,
        ...(records.detail ? { detail: records.detail } : {}),
      });
    }
    const recordTypes = [
      ...new Set(
        records.result
          .filter(
            (record) =>
              typeof record?.name === 'string' &&
              record.name.toLowerCase() === hostname &&
              typeof record.type === 'string' &&
              ADDRESS_RECORD_TYPES.has(record.type.toUpperCase())
          )
          .map((record) => (record.type as string).toUpperCase())
      ),
    ].sort();
    if (recordTypes.length > 0) return done('dns_conflict', { ...where, recordTypes });

    return done('available', {
      ...where,
      certificate: await readCertificate(zone.zoneId, hostname, deps),
    });
  } catch (error) {
    return done('unavailable', {
      detail: (error instanceof Error ? error.message : 'unexpected failure').slice(0, 200),
    });
  }
}

/**
 * The custom-domain step of a deployment or an update: checks every hostname the deployment
 * attaches. Returns an empty list when there is nothing to check (no custom domain, or a resumed
 * deployment that is past this step). Never throws, so it cannot stop a deployment.
 */
export async function precheckWorkerCustomDomainsForDeploy(
  input: {
    config: Partial<AuthrimConfig>;
    /** Only these Workers are deployed; omit for all of them. */
    components?: readonly string[];
    resume: boolean;
  },
  inspect: (planned: PlannedCustomDomain) => Promise<CustomDomainCheck> = inspectWorkerCustomDomain
): Promise<CustomDomainCheck[]> {
  if (input.resume) return [];
  let planned: PlannedCustomDomain[];
  try {
    planned = plannedWorkerCustomDomains(input.config, input.components);
  } catch {
    return [];
  }
  // The checks only read and do not depend on each other.
  return Promise.all(
    planned.map(async (entry): Promise<CustomDomainCheck> => {
      // One hostname cannot be the custom domain of two Workers: nothing to ask Cloudflare.
      const rival = planned.find(
        (other) => other.hostname === entry.hostname && other.component !== entry.component
      );
      if (rival) return { ...entry, status: 'config_conflict', otherWorker: rival.workerName };
      try {
        return await inspect(entry);
      } catch (error) {
        return {
          ...entry,
          status: 'unavailable',
          detail: (error instanceof Error ? error.message : 'unexpected failure').slice(0, 200),
        };
      }
    })
  );
}

export interface CustomDomainMessage {
  level: 'ok' | 'warning';
  /** An i18n key under `customDomainCheck.`. */
  key: string;
  params: Record<string, string>;
}

/** Maps a check to one i18n key with its parameters, so the CLI and the Web UI say the same. */
export function customDomainMessage(check: CustomDomainCheck): CustomDomainMessage {
  const prefix = 'customDomainCheck.';
  const params = { hostname: check.hostname, worker: check.workerName };
  const withCertificate = (base: string): CustomDomainMessage => {
    switch (check.certificate) {
      case 'active':
        return { level: 'ok', key: `${prefix}${base}`, params };
      case 'pending':
        return { level: 'warning', key: `${prefix}${base}CertificatePending`, params };
      case 'none':
        // Normal before the first attach: Cloudflare issues the certificate then.
        return base === 'attached'
          ? { level: 'warning', key: `${prefix}attachedCertificateMissing`, params }
          : { level: 'ok', key: `${prefix}availableCertificateOnAttach`, params };
      default:
        return { level: 'ok', key: `${prefix}${base}CertificateUnknown`, params };
    }
  };
  switch (check.status) {
    case 'attached':
      return withCertificate('attached');
    case 'available':
      return withCertificate('available');
    case 'attached_elsewhere':
      return {
        level: 'warning',
        key: `${prefix}attachedElsewhere`,
        params: { ...params, other: check.otherWorker ?? '?' },
      };
    case 'config_conflict':
      return {
        level: 'warning',
        key: `${prefix}configConflict`,
        params: { ...params, other: check.otherWorker ?? '?' },
      };
    case 'dns_conflict':
      return {
        level: 'warning',
        key: `${prefix}dnsConflict`,
        params: { ...params, types: (check.recordTypes ?? []).join(', ') || '?' },
      };
    case 'zone_not_found':
      return { level: 'warning', key: `${prefix}zoneNotFound`, params };
    case 'zone_not_active':
      return {
        level: 'warning',
        key: `${prefix}zoneNotActive`,
        params: { ...params, zone: check.zoneName ?? check.hostname },
      };
    case 'forbidden':
      return { level: 'warning', key: `${prefix}forbidden`, params };
    case 'not_signed_in':
      return { level: 'warning', key: `${prefix}notSignedIn`, params };
    case 'unavailable':
    default:
      return check.detail
        ? {
            level: 'warning',
            key: `${prefix}unavailableDetail`,
            params: { ...params, detail: check.detail },
          }
        : { level: 'warning', key: `${prefix}unavailable`, params };
  }
}
