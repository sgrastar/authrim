import type { Env } from '../types/env';
import { getPrimaryTenantVanityDomain } from '../services/tenant-vanity-domain-resolver';
import {
  buildIssuerUrl,
  buildRequestIdentifier,
  buildRequestIssuerUrl,
  getRequestHost,
} from './issuer';
import { getTenantSettingsDocument } from './tenant-settings';

export interface TenantBindingPolicy {
  allowedHosts: string[];
  allowedIdentifiers: string[];
}

function parseDelimitedValues(value: unknown): string[] {
  if (typeof value !== 'string') {
    return [];
  }

  return value
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function normalizeHostEntry(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  try {
    if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
      return new URL(trimmed).hostname.toLowerCase();
    }
  } catch {
    return null;
  }

  const host = trimmed.toLowerCase().replace(/\/$/, '');
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host)
    ? host
    : null;
}

function normalizeIdentifierEntry(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  try {
    if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
      return new URL(trimmed).origin;
    }
  } catch {
    return null;
  }

  return trimmed;
}

function normalizeIdentifierCandidate(value: string): string {
  if (value.startsWith('https://') || value.startsWith('http://')) {
    return new URL(value).origin;
  }

  return value;
}

export async function getTenantBindingPolicy(
  kv: KVNamespace | undefined,
  env: Partial<Env>,
  tenantId: string,
  /** strictVanity: a primary custom domain lookup that fails throws, instead of reading as none. */
  options: { strictVanity?: boolean } = {}
): Promise<TenantBindingPolicy> {
  const settings = await getTenantSettingsDocument(
    { SETTINGS: env.SETTINGS, AUTHRIM_CONFIG: kv },
    tenantId,
    'tenant'
  );
  const configuredHosts = new Set<string>();
  const configuredIdentifiers = new Set<string>();
  const defaultIdentifiers = new Set<string>();
  let canonicalHost: string | null = null;
  let canonicalIssuerUrl: string | null = null;

  try {
    canonicalIssuerUrl = buildIssuerUrl(env, tenantId);
    canonicalHost = new URL(canonicalIssuerUrl).hostname.toLowerCase();
    defaultIdentifiers.add(normalizeIdentifierCandidate(canonicalIssuerUrl));
    defaultIdentifiers.add(`did:web:${canonicalHost}`);
  } catch {
    // Ignore invalid canonical issuer configuration here; callers already validate
    // runtime issuer configuration elsewhere.
  }

  for (const entry of parseDelimitedValues(settings?.['tenant.allowed_domains'])) {
    const normalized = normalizeHostEntry(entry);
    if (normalized) {
      configuredHosts.add(normalized);
    }
  }

  for (const entry of parseDelimitedValues(settings?.['tenant.allowed_identifiers'])) {
    const normalized = normalizeIdentifierEntry(entry);
    if (normalized) {
      configuredIdentifiers.add(normalized);
    }
  }

  const primaryVanityDomain = await getPrimaryTenantVanityDomain(env, tenantId, {
    strict: options.strictVanity === true,
  });
  if (primaryVanityDomain) {
    configuredHosts.add(primaryVanityDomain.hostname);
    configuredIdentifiers.add(`https://${primaryVanityDomain.hostname}`);
    configuredIdentifiers.add(`did:web:${primaryVanityDomain.hostname}`);
  }

  const allowedHosts =
    configuredHosts.size > 0 ? [...configuredHosts] : canonicalHost ? [canonicalHost] : [];
  const allowedIdentifiers =
    configuredIdentifiers.size > 0 ? [...configuredIdentifiers] : [...defaultIdentifiers];

  return {
    allowedHosts,
    allowedIdentifiers,
  };
}

/**
 * Whether a request passes a tenant's binding policy: its host is one of the tenant's allowed
 * hosts, and the issuer or identifier it implies is one of the tenant's allowed identifiers.
 */
function requestMatchesBindingPolicy(
  policy: TenantBindingPolicy,
  request: Request,
  env: Partial<Env>,
  tenantId: string
): boolean {
  const requestHost = getRequestHost(request)?.split(':')[0]?.toLowerCase();

  if (requestHost && policy.allowedHosts.length > 0 && !policy.allowedHosts.includes(requestHost)) {
    return false;
  }

  const identifierCandidates = new Set<string>();
  const issuerUrl = buildRequestIssuerUrl(request, env, tenantId);
  identifierCandidates.add(normalizeIdentifierCandidate(issuerUrl));
  identifierCandidates.add(
    normalizeIdentifierCandidate(
      buildRequestIdentifier(
        request,
        env,
        tenantId,
        (env as Partial<Env> & { ISSUER_IDENTIFIER?: string }).ISSUER_IDENTIFIER
      )
    )
  );

  const verifierIdentifier = (env as Partial<Env> & { VERIFIER_IDENTIFIER?: string })
    .VERIFIER_IDENTIFIER;
  if (verifierIdentifier) {
    identifierCandidates.add(
      normalizeIdentifierCandidate(
        buildRequestIdentifier(request, env, tenantId, verifierIdentifier)
      )
    );
  }

  return [...identifierCandidates].some((candidate) =>
    policy.allowedIdentifiers.includes(candidate)
  );
}

export async function validateTenantRequestBinding(
  request: Request,
  kv: KVNamespace | undefined,
  env: Partial<Env>,
  tenantId: string
): Promise<boolean> {
  return (await evaluateTenantRequestBinding(request, kv, env, tenantId)).allowed;
}

/**
 * validateTenantRequestBinding, with the policy it read (kept on the request context so later
 * steps can use it without another read).
 */
export async function evaluateTenantRequestBinding(
  request: Request,
  kv: KVNamespace | undefined,
  env: Partial<Env>,
  tenantId: string
): Promise<{ allowed: boolean; policy: TenantBindingPolicy }> {
  const policy = await getTenantBindingPolicy(kv, env, tenantId);
  return { allowed: requestMatchesBindingPolicy(policy, request, env, tenantId), policy };
}

/**
 * Every issuer URL a tenant is configured to answer protocol requests on: for each host of the
 * tenant's binding policy (its allowed domains, its primary custom domain, else its configured
 * issuer host), the issuer a request to that host would have, when the same policy that guards
 * the router (`validateTenantRequestBinding`) lets that request through. The tenant's configured
 * issuer is always included.
 *
 * Every issuer host the tenant's host/identifier policy allows is reserved, whether or not a
 * vanity/lookup assignment routes it today: the list is meant to be conservative, so a host the
 * tenant has configured but that nothing routes yet is still returned.
 *
 * With `strictVanity` a failing primary custom domain lookup THROWS instead of reading as "no
 * custom domain" (for callers that must not decide on a guess); routing does not set it.
 */
export async function getTenantReachableIssuers(
  kv: KVNamespace | undefined,
  env: Partial<Env>,
  tenantId: string,
  options: { strictVanity?: boolean } = {}
): Promise<string[]> {
  const policy = await getTenantBindingPolicy(kv, env, tenantId, options);
  const issuers = new Set<string>();
  const configured = buildIssuerUrl(env, tenantId);
  if (configured) issuers.add(configured);
  for (const host of policy.allowedHosts) {
    let request: Request;
    try {
      request = new Request(`https://${host}/`);
    } catch {
      continue;
    }
    if (!requestMatchesBindingPolicy(policy, request, env, tenantId)) continue;
    const issuer = buildRequestIssuerUrl(request, env, tenantId);
    if (issuer) issuers.add(issuer);
  }
  return [...issuers];
}
