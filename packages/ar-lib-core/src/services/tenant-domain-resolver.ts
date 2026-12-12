/**
 * Tenant Domain Resolver Service
 *
 * Platform-level email domain → tenant routing.
 * When the Host header cannot determine a specific tenant (resolves to 'default'),
 * this service checks if the user's email domain maps to a specific tenant.
 *
 * Used during signup to automatically route users to their tenant.
 */

import type { DatabaseSource } from '../db';
import { ensureDatabaseAdapter } from '../db';
import {
  generateEmailDomainHashWithVersion,
  getEmailDomainHashConfig,
} from '../utils/email-domain-hash';
import { createLogger } from '../utils/logger';

const log = createLogger().module('TENANT-DOMAIN-RESOLVER');

// =============================================================================
// Types
// =============================================================================

interface TenantDomainMappingRow {
  tenant_id: string;
  priority: number;
}

export interface TenantDomainCandidate {
  tenant_id: string;
  priority: number;
}

// =============================================================================
// Resolver
// =============================================================================

/**
 * Resolve a tenant ID from an email address's domain.
 *
 * Looks up the email domain in `tenant_domain_mappings` (verified=1, is_active=1),
 * filters to tenants with `lifecycle_state='active'`, and returns the
 * highest-priority matching tenant ID, or null if none found.
 *
 * This should only be called when the Host header resolves to 'default',
 * as Host-header tenant resolution always takes precedence.
 *
 * @param db - Database source
 * @param email - User email address (e.g. "user@company.com")
 * @param env - Cloudflare Workers environment bindings
 * @returns Tenant ID string, or null if no mapping found
 */
export async function resolveTenantCandidatesFromEmailDomain(
  db: DatabaseSource,
  email: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  env: any
): Promise<TenantDomainCandidate[]> {
  try {
    const adapter = ensureDatabaseAdapter(db, 'tenant-domain-resolver');
    const hashConfig = await getEmailDomainHashConfig(env);
    const hashResult = await generateEmailDomainHashWithVersion(email, hashConfig);

    const results = await adapter.query<TenantDomainMappingRow>(
      `SELECT tenant_domains.tenant_id, tenant_domains.priority
       FROM tenant_domains
       INNER JOIN tenants ON tenants.id = tenant_domains.tenant_id
       WHERE tenant_domains.domain_kind = 'email_mapping'
         AND tenant_domains.active_domain_hash = ?
         AND tenant_domains.verified = 1
         AND tenant_domains.is_active = 1
         AND tenants.lifecycle_state = 'active'
       ORDER BY tenant_domains.priority DESC, tenant_domains.tenant_id ASC`,
      [hashResult.hash]
    );

    if (results.length === 0) {
      return [];
    }

    log.debug('Resolved tenant candidates from email domain', {
      count: results.length,
      tenant_ids: results.map((row) => row.tenant_id),
    });

    return results;
  } catch (error) {
    // Non-fatal: fall back to default tenant
    log.warn('Tenant domain resolution failed', { error: (error as Error).message });
    return [];
  }
}

export async function resolveTenantFromEmailDomain(
  db: DatabaseSource,
  email: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  env: any
): Promise<string | null> {
  const candidates = await resolveTenantCandidatesFromEmailDomain(db, email, env);
  const first = candidates[0];
  if (!first) {
    return null;
  }

  return first.tenant_id;
}
