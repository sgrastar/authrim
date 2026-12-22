/**
 * Where a tenant's login page lives. One decision for every caller that sends a person to the
 * login UI or accepts a request from it, so a link built by the Admin API and the origin the
 * end-user API checks never disagree:
 *
 *   1. a UI base URL the tenant itself set;
 *   2. the tenant's canonical base URL (its primary custom domain, else its issuer host);
 *   3. only in single-tenant mode with the login UI on a dedicated host: the UI base URL
 *      (the platform's setting, else UI_URL), before the issuer host.
 *
 * In a multi-tenant deployment the API tells tenants apart by host, so the deployment-wide
 * UI_URL is never chosen there.
 */
import type { Env } from '../types/env';
import { buildCanonicalTenantIssuerUrl } from '../services/tenant-vanity-domain-resolver';
import { buildIssuerUrl } from './issuer';
import { getTenantUIConfig, isValidUIPath } from './ui-config';

/** Without BASE_DOMAIN there is one tenant, served on ISSUER_URL. */
function singleTenantMode(env: Partial<Env>): boolean {
  return !env.BASE_DOMAIN;
}

/** The URL of the tenant's login page, path included. */
export async function resolveTenantLoginUrl(env: Env, tenantId: string): Promise<string> {
  // The tenant's UI settings (its own values, else the platform's): its login path applies on
  // whichever host is chosen, and a UI base URL the tenant set goes before the tenant's host.
  const tenantUi = await getTenantUIConfig(env, tenantId).catch(() => null);
  const configuredPath = tenantUi?.paths.login;
  const loginPath = isValidUIPath(configuredPath) ? configuredPath : '/login';
  if (tenantUi?.tenantBaseUrl && tenantUi.config) {
    try {
      return new URL(loginPath, tenantUi.config.baseUrl).toString();
    } catch {
      // Fall back to the tenant's host
    }
  }
  const deploymentLoginOrigin = env.TENANT_INFO_ISSUER?.loginOriginOf?.(tenantId);
  if (deploymentLoginOrigin) {
    try {
      return new URL(loginPath, deploymentLoginOrigin).toString();
    } catch {
      // Fall back to the canonical host resolution below
    }
  }
  const canonicalBaseUrl = await buildCanonicalTenantIssuerUrl(
    env,
    tenantId,
    buildIssuerUrl(env, tenantId)
  );
  const canonicalLoginUrl = `${canonicalBaseUrl}${loginPath}`;
  if (!singleTenantMode(env) || env.LOGIN_UI_EXECUTION_HOST_MODE !== 'dedicated') {
    return canonicalLoginUrl;
  }

  const uiBaseUrl = tenantUi?.config?.baseUrl || env.UI_URL;
  if (!uiBaseUrl) {
    return canonicalLoginUrl;
  }

  try {
    return new URL(loginPath, uiBaseUrl).toString();
  } catch {
    return canonicalLoginUrl;
  }
}

/**
 * The origin of the tenant's login page (http or https only). Throws
 * `tenant_login_origin_unavailable` when no usable origin is configured.
 */
export async function resolveTenantLoginOrigin(env: Env, tenantId: string): Promise<string> {
  let url: URL;
  try {
    url = new URL(await resolveTenantLoginUrl(env, tenantId));
  } catch (error) {
    throw new Error('tenant_login_origin_unavailable', { cause: error });
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new Error('tenant_login_origin_unavailable');
  return url.origin;
}
