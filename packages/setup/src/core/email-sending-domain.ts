/**
 * Cloudflare Email Sending: the sending domain of the From address.
 *
 * A Worker's `send_email` binding only sends from a domain that is onboarded to Email Sending.
 * Onboarding is one REST call on the domain's zone; Cloudflare then adds the MX, SPF, DKIM and
 * DMARC records itself (an existing DMARC record is kept). Setup never writes those records and
 * never removes a sending domain: several environments usually share one From domain.
 *
 * - `inspectEmailSendingDomain` only reads (the DNS check is Cloudflare's `preview` call, which
 *   changes nothing).
 * - `ensureEmailSendingDomain` onboards the domain when it is missing. The create call is sent
 *   once; after an unreadable outcome the list is read again instead of creating twice.
 *
 * The zone is looked up in the account setup deploys to and nowhere else, even when the credential
 * can reach other accounts: from the From domain up through its parents, the most specific zone
 * wins (a subdomain can be a zone of its own).
 *
 * Neither function throws: a domain setup cannot handle (zone in another account or at another
 * DNS provider, missing permission) comes back as a status, and the caller shows the manual steps.
 */
import {
  callCloudflareApi,
  getAccountId,
  type CloudflareApiCallResult,
  type CloudflareApiRetryMode,
} from './cloudflare.js';

export type EmailSendingDomainStatus =
  /** Onboarded, enabled and its DNS records are in place. */
  | 'ready'
  /** Onboarded, but Cloudflare reports missing or wrong DNS records. */
  | 'dns_incomplete'
  /** Onboarded, but sending is turned off for it. */
  | 'disabled'
  /** The zone is in this account, and the domain is not onboarded yet. */
  | 'not_onboarded'
  /** No zone for the domain in this account: setup cannot onboard it. */
  | 'zone_not_found'
  /** The zone exists but is not active yet (name servers not switched). */
  | 'zone_not_active'
  /** The credential may not read the zone or Email Sending. */
  | 'forbidden'
  | 'not_signed_in'
  /** Cloudflare could not be asked, or refused for a reason in `detail`. */
  | 'unavailable';

export interface EmailSendingDnsRecord {
  type: string;
  name: string;
  content: string;
  priority?: number;
}

export interface EmailSendingDnsIssue {
  /** Cloudflare's code, for example `mx.missing` or `dkim.missing`. */
  code: string;
  record?: EmailSendingDnsRecord;
}

export interface EmailSendingDomainState {
  /** The domain of the From address, lower case. */
  domain: string;
  status: EmailSendingDomainStatus;
  zoneId?: string;
  zoneName?: string;
  subdomainId?: string;
  /** With `ready`: false when the DNS check itself could not be read. */
  dnsChecked?: boolean;
  /** With `dns_incomplete`. */
  dnsIssues?: EmailSendingDnsIssue[];
  /** Cloudflare's own words for `unavailable` (API codes and messages; never a credential). */
  detail?: string;
}

export interface EnsureEmailSendingDomainResult extends EmailSendingDomainState {
  /** `created`: this call onboarded the domain. `existing`: it was there. `none`: nothing done. */
  action: 'created' | 'existing' | 'none';
}

export interface EmailSendingLimits {
  quota?: { value: number; unit: string };
  sent?: number;
  overQuota?: boolean;
  recipientMode?: string;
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

interface SendingSubdomain {
  /** The API reference names the identifier `tag`; live replies carry the same value as `id`. */
  tag?: unknown;
  id?: unknown;
  name?: unknown;
  enabled?: unknown;
}

interface SendingPreview {
  errors?: Array<{ code?: unknown; missing?: unknown }>;
}

export interface EmailSendingDomainDependencies {
  /** The Cloudflare account setup deploys to; null when it is not known. */
  accountId: () => Promise<string | null>;
  api: <T>(
    path: string,
    request: { method?: 'GET' | 'POST' | 'DELETE'; body?: unknown },
    options: { label: string; retryMode: CloudflareApiRetryMode }
  ) => Promise<CloudflareApiCallResult<T>>;
}

const defaultDependencies: EmailSendingDomainDependencies = {
  accountId: getAccountId,
  api: callCloudflareApi,
};

/** Cloudflare's code for creating a sending domain that already exists. */
const SUBDOMAIN_EXISTS_CODE = 2040;

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z0-9-]{2,63}$/u;

/** The domain of a From address, lower case; null when the address has no usable domain. */
export function sendingDomainOf(fromAddress: string): string | null {
  const at = fromAddress.lastIndexOf('@');
  if (at <= 0) return null;
  const domain = fromAddress
    .slice(at + 1)
    .trim()
    .replace(/\.$/u, '')
    .toLowerCase();
  return HOSTNAME.test(domain) ? domain : null;
}

function describeErrors(status: number, errors: ApiMessage[] | undefined): string {
  const parts = (errors ?? [])
    .filter((item) => typeof item?.message === 'string' && item.message.length > 0)
    .slice(0, 3)
    .map((item) =>
      item.code === undefined
        ? String(item.message).slice(0, 200)
        : `[${String(item.code)}] ${String(item.message).slice(0, 200)}`
    );
  return parts.length > 0 ? `HTTP ${status}: ${parts.join('; ')}` : `HTTP ${status}`;
}

function hasErrorCode(errors: ApiMessage[] | undefined, code: number): boolean {
  return (errors ?? []).some((item) => Number(item?.code) === code);
}

function asDnsRecord(value: unknown): EmailSendingDnsRecord | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.type !== 'string' ||
    typeof record.name !== 'string' ||
    typeof record.content !== 'string'
  ) {
    return undefined;
  }
  return {
    type: record.type,
    name: record.name,
    content: record.content,
    ...(typeof record.priority === 'number' ? { priority: record.priority } : {}),
  };
}

type Lookup =
  | { kind: 'state'; state: EmailSendingDomainState }
  | { kind: 'zone'; zoneId: string; zoneName: string };

/** The domain itself, then each parent that still has two labels: `a.b.example.com` → 3 names. */
export function zoneCandidates(domain: string): string[] {
  const labels = domain.split('.');
  const names: string[] = [];
  for (let start = 0; start <= labels.length - 2; start++) {
    names.push(labels.slice(start).join('.'));
  }
  return names;
}

interface ZoneRecord {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  account?: { id?: unknown };
}

async function findZone(domain: string, deps: EmailSendingDomainDependencies): Promise<Lookup> {
  const state = (status: EmailSendingDomainStatus, detail?: string): Lookup => ({
    kind: 'state',
    state: { domain, status, ...(detail ? { detail } : {}) },
  });
  let accountId: string | null;
  try {
    accountId = await deps.accountId();
  } catch {
    accountId = null;
  }
  // Without the account, a zone of another account could be picked: do not look at all.
  if (!accountId) return state('not_signed_in');

  for (const name of zoneCandidates(domain)) {
    let reply: CloudflareApiCallResult<ApiEnvelope<ZoneRecord[]>>;
    try {
      reply = await deps.api<ApiEnvelope<ZoneRecord[]>>(
        `zones?name=${encodeURIComponent(name)}&account.id=${encodeURIComponent(accountId)}`,
        {},
        { label: 'Email Sending zone lookup', retryMode: 'read' }
      );
    } catch (error) {
      return state('unavailable', error instanceof Error ? error.message : 'request failed');
    }
    if (reply.kind === 'no_token') return state('not_signed_in');
    if (reply.status === 401 || reply.status === 403) return state('forbidden');
    if (!reply.ok || reply.data.success === false || !Array.isArray(reply.data.result)) {
      return state('unavailable', describeErrors(reply.status, reply.data.errors));
    }
    // The filter is the server's; the account is checked again on what came back.
    const zone = reply.data.result.find(
      (entry) =>
        typeof entry?.id === 'string' &&
        typeof entry.name === 'string' &&
        entry.name.toLowerCase() === name &&
        entry.account?.id === accountId
    );
    if (!zone) continue;
    const found = { zoneId: zone.id as string, zoneName: zone.name as string };
    if (zone.status !== 'active') {
      return { kind: 'state', state: { domain, status: 'zone_not_active', ...found } };
    }
    return { kind: 'zone', ...found };
  }
  return state('zone_not_found');
}

type SubdomainLookup =
  | { kind: 'state'; status: EmailSendingDomainStatus; detail?: string }
  | { kind: 'found'; id: string; enabled: boolean }
  | { kind: 'absent' };

async function findSubdomain(
  zoneId: string,
  domain: string,
  deps: EmailSendingDomainDependencies
): Promise<SubdomainLookup> {
  let reply: CloudflareApiCallResult<ApiEnvelope<SendingSubdomain[]>>;
  try {
    reply = await deps.api<ApiEnvelope<SendingSubdomain[]>>(
      `zones/${encodeURIComponent(zoneId)}/email/sending/subdomains`,
      {},
      { label: 'Email Sending domain list', retryMode: 'read' }
    );
  } catch (error) {
    return {
      kind: 'state',
      status: 'unavailable',
      detail: error instanceof Error ? error.message : 'request failed',
    };
  }
  if (reply.kind === 'no_token') return { kind: 'state', status: 'not_signed_in' };
  if (reply.status === 401 || reply.status === 403) return { kind: 'state', status: 'forbidden' };
  if (!reply.ok || reply.data.success === false || !Array.isArray(reply.data.result)) {
    return {
      kind: 'state',
      status: 'unavailable',
      detail: describeErrors(reply.status, reply.data.errors),
    };
  }
  const match = reply.data.result.find(
    (entry) => typeof entry?.name === 'string' && entry.name.toLowerCase() === domain
  );
  if (!match) return { kind: 'absent' };
  const id = [match.tag, match.id].find(
    (value): value is string => typeof value === 'string' && value.length > 0
  );
  if (!id) return { kind: 'state', status: 'unavailable', detail: 'sending domain has no id' };
  return { kind: 'found', id, enabled: match.enabled === true };
}

/** Cloudflare's own DNS check for the domain; null when it could not be read. */
async function readDnsIssues(
  zoneId: string,
  domain: string,
  deps: EmailSendingDomainDependencies
): Promise<EmailSendingDnsIssue[] | null> {
  try {
    // `preview` is a POST that changes nothing, so it is retried like a read.
    const reply = await deps.api<ApiEnvelope<SendingPreview>>(
      `zones/${encodeURIComponent(zoneId)}/email/sending/subdomains/preview`,
      { method: 'POST', body: { name: domain } },
      { label: 'Email Sending DNS check', retryMode: 'read' }
    );
    if (reply.kind !== 'response' || !reply.ok || reply.data.success === false) return null;
    const errors = reply.data.result?.errors;
    if (!Array.isArray(errors)) return null;
    return errors.map((entry) => {
      const record = asDnsRecord(entry?.missing);
      return {
        code: typeof entry?.code === 'string' ? entry.code : 'unknown',
        ...(record ? { record } : {}),
      };
    });
  } catch {
    return null;
  }
}

async function onboardedState(
  base: { domain: string; zoneId: string; zoneName: string },
  subdomain: { id: string; enabled: boolean },
  deps: EmailSendingDomainDependencies
): Promise<EmailSendingDomainState> {
  const common = { ...base, subdomainId: subdomain.id };
  if (!subdomain.enabled) return { ...common, status: 'disabled' };
  const issues = await readDnsIssues(base.zoneId, base.domain, deps);
  if (issues === null) return { ...common, status: 'ready', dnsChecked: false };
  if (issues.length > 0) return { ...common, status: 'dns_incomplete', dnsIssues: issues };
  return { ...common, status: 'ready', dnsChecked: true };
}

/** Reads whether the From address's domain can send through Cloudflare. Changes nothing. */
export async function inspectEmailSendingDomain(
  fromAddress: string,
  deps: EmailSendingDomainDependencies = defaultDependencies
): Promise<EmailSendingDomainState> {
  const domain = sendingDomainOf(fromAddress);
  if (!domain) return { domain: '', status: 'unavailable', detail: 'invalid From address' };
  const zone = await findZone(domain, deps);
  if (zone.kind === 'state') return zone.state;
  const base = { domain, zoneId: zone.zoneId, zoneName: zone.zoneName };
  const subdomain = await findSubdomain(zone.zoneId, domain, deps);
  if (subdomain.kind === 'state') {
    return {
      ...base,
      status: subdomain.status,
      ...(subdomain.detail ? { detail: subdomain.detail } : {}),
    };
  }
  if (subdomain.kind === 'absent') return { ...base, status: 'not_onboarded' };
  return onboardedState(base, subdomain, deps);
}

/**
 * Onboards the From address's domain to Email Sending when its zone is in this account and it
 * is not onboarded yet. Everything else is reported as it is.
 */
export async function ensureEmailSendingDomain(
  fromAddress: string,
  deps: EmailSendingDomainDependencies = defaultDependencies
): Promise<EnsureEmailSendingDomainResult> {
  const before = await inspectEmailSendingDomain(fromAddress, deps);
  if (before.status !== 'not_onboarded' || !before.zoneId || !before.zoneName) {
    return {
      ...before,
      action: before.subdomainId ? 'existing' : 'none',
    };
  }
  const base = { domain: before.domain, zoneId: before.zoneId, zoneName: before.zoneName };

  let failure: string | undefined;
  let forbidden = false;
  let alreadyThere = false;
  try {
    const reply = await deps.api<ApiEnvelope<SendingSubdomain>>(
      `zones/${encodeURIComponent(base.zoneId)}/email/sending/subdomains`,
      { method: 'POST', body: { name: base.domain } },
      { label: 'Email Sending domain onboarding', retryMode: 'non_idempotent_mutation' }
    );
    if (reply.kind === 'no_token') return { ...base, status: 'not_signed_in', action: 'none' };
    if (reply.status === 409 || hasErrorCode(reply.data.errors, SUBDOMAIN_EXISTS_CODE)) {
      alreadyThere = true;
    } else if (reply.status === 401 || reply.status === 403) {
      forbidden = true;
    } else if (!reply.ok || reply.data.success === false) {
      failure = describeErrors(reply.status, reply.data.errors);
    }
  } catch (error) {
    // Sent once; whether it was applied is unknown until the list is read again.
    failure = error instanceof Error ? error.message : 'request failed';
  }

  // Read back in every case: the reply alone does not prove what exists now.
  const subdomain = await findSubdomain(base.zoneId, base.domain, deps);
  if (subdomain.kind === 'found') {
    const state = await onboardedState(base, subdomain, deps);
    return { ...state, action: alreadyThere ? 'existing' : 'created' };
  }
  if (forbidden) return { ...base, status: 'forbidden', action: 'none' };
  if (subdomain.kind === 'state') {
    return {
      ...base,
      status: subdomain.status,
      ...((failure ?? subdomain.detail) ? { detail: failure ?? subdomain.detail } : {}),
      action: 'none',
    };
  }
  return {
    ...base,
    status: 'unavailable',
    detail: failure ?? 'the sending domain is not listed after onboarding',
    action: 'none',
  };
}

/** The account's Email Sending quota and recipient mode; null when it cannot be read. */
export async function readEmailSendingLimits(
  accountId: string,
  deps: Pick<EmailSendingDomainDependencies, 'api'> = defaultDependencies
): Promise<EmailSendingLimits | null> {
  try {
    const reply = await deps.api<
      ApiEnvelope<{
        quota?: { value?: unknown; unit?: unknown };
        usage?: { sent?: unknown; over_quota?: unknown };
        recipient_mode?: unknown;
      }>
    >(
      `accounts/${encodeURIComponent(accountId)}/email/sending/limits`,
      {},
      { label: 'Email Sending limits', retryMode: 'read' }
    );
    if (reply.kind !== 'response' || !reply.ok || !reply.data.result) return null;
    const { quota, usage, recipient_mode: recipientMode } = reply.data.result;
    return {
      ...(typeof quota?.value === 'number' && typeof quota.unit === 'string'
        ? { quota: { value: quota.value, unit: quota.unit } }
        : {}),
      ...(typeof usage?.sent === 'number' ? { sent: usage.sent } : {}),
      ...(typeof usage?.over_quota === 'boolean' ? { overQuota: usage.over_quota } : {}),
      ...(typeof recipientMode === 'string' ? { recipientMode } : {}),
    };
  } catch {
    return null;
  }
}

function unexpectedFailure(fromAddress: string, error: unknown): EmailSendingDomainState {
  return {
    domain: sendingDomainOf(fromAddress) ?? '',
    status: 'unavailable',
    detail: (error instanceof Error ? error.message : 'unexpected failure').slice(0, 200),
  };
}

/** `inspectEmailSendingDomain` for callers that must not fail: any throw becomes `unavailable`. */
export async function inspectEmailSendingDomainSafely(
  fromAddress: string,
  inspect: (fromAddress: string) => Promise<EmailSendingDomainState> = inspectEmailSendingDomain
): Promise<EmailSendingDomainState> {
  try {
    return await inspect(fromAddress);
  } catch (error) {
    return unexpectedFailure(fromAddress, error);
  }
}

/** `ensureEmailSendingDomain` for callers that must not fail: any throw becomes `unavailable`. */
export async function ensureEmailSendingDomainSafely(
  fromAddress: string,
  ensure: (
    fromAddress: string
  ) => Promise<EnsureEmailSendingDomainResult> = ensureEmailSendingDomain
): Promise<EnsureEmailSendingDomainResult> {
  try {
    return await ensure(fromAddress);
  } catch (error) {
    return { ...unexpectedFailure(fromAddress, error), action: 'none' };
  }
}

/**
 * The sending-domain step of a deployment: onboards the From address's domain before the Workers
 * go out. Returns null when there is nothing to do (another provider, no From address, a dry run,
 * or a resumed deployment that is past this step). Never throws, so it cannot stop a deployment.
 */
export async function ensureEmailSendingDomainForDeploy(
  input: {
    email: { provider?: string; fromAddress?: string } | undefined;
    dryRun: boolean;
    resume: boolean;
  },
  ensure: (
    fromAddress: string
  ) => Promise<EnsureEmailSendingDomainResult> = ensureEmailSendingDomain
): Promise<EnsureEmailSendingDomainResult | null> {
  const fromAddress = input.email?.fromAddress?.trim();
  if (input.dryRun || input.resume || input.email?.provider !== 'cloudflare' || !fromAddress) {
    return null;
  }
  return ensureEmailSendingDomainSafely(fromAddress, ensure);
}

export interface EmailSendingDomainMessage {
  level: 'ok' | 'warning';
  /** An i18n key under `emailSendingDomain.`. */
  key: string;
  params: Record<string, string>;
}

/**
 * Maps a state (or the result of `ensureEmailSendingDomain`) to one i18n key with its
 * parameters, so the CLI and the Web UI say the same thing.
 */
export function emailSendingDomainMessage(
  result: EmailSendingDomainState & { action?: EnsureEmailSendingDomainResult['action'] }
): EmailSendingDomainMessage {
  const domain = result.domain;
  const prefix = 'emailSendingDomain.';
  switch (result.status) {
    case 'ready':
      // Registered, but Cloudflare's DNS check could not be read: not a green light.
      if (result.dnsChecked === false) {
        return { level: 'warning', key: `${prefix}dnsUnchecked`, params: { domain } };
      }
      return {
        level: 'ok',
        key: `${prefix}${result.action === 'created' ? 'created' : 'ready'}`,
        params: { domain },
      };
    case 'dns_incomplete': {
      const codes = (result.dnsIssues ?? []).map((issue) => issue.code).join(', ');
      return {
        level: 'warning',
        key: `${prefix}${result.action === 'created' ? 'createdDnsIncomplete' : 'dnsIncomplete'}`,
        params: { domain, codes: codes || 'unknown' },
      };
    }
    case 'disabled':
      return { level: 'warning', key: `${prefix}disabled`, params: { domain } };
    case 'not_onboarded':
      return { level: 'warning', key: `${prefix}notOnboarded`, params: { domain } };
    case 'zone_not_found':
      return { level: 'warning', key: `${prefix}zoneNotFound`, params: { domain } };
    case 'zone_not_active':
      return {
        level: 'warning',
        key: `${prefix}zoneNotActive`,
        params: { domain, zone: result.zoneName ?? domain },
      };
    case 'forbidden':
      return { level: 'warning', key: `${prefix}forbidden`, params: { domain } };
    case 'not_signed_in':
      return { level: 'warning', key: `${prefix}notSignedIn`, params: { domain } };
    case 'unavailable':
    default:
      return result.detail
        ? {
            level: 'warning',
            key: `${prefix}unavailableDetail`,
            params: { domain, detail: result.detail },
          }
        : { level: 'warning', key: `${prefix}unavailable`, params: { domain } };
  }
}
