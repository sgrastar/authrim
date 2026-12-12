/**
 * Admin Tenant Domain Mappings API Endpoints
 *
 * Platform-level CRUD for tenant domain mappings (ar_super_admin only).
 * Maps email domains (hashed) to specific tenants for signup auto-routing.
 *
 * - GET    /api/admin/platform/tenant-domain-mappings          - List mappings
 * - POST   /api/admin/platform/tenant-domain-mappings          - Create mapping
 * - GET    /api/admin/platform/tenant-domain-mappings/:id      - Get mapping
 * - PUT    /api/admin/platform/tenant-domain-mappings/:id      - Update mapping
 * - DELETE /api/admin/platform/tenant-domain-mappings/:id      - Delete mapping
 * - POST   /api/admin/platform/tenant-domain-mappings/verify          - Initiate DNS verification
 * - POST   /api/admin/platform/tenant-domain-mappings/verify/confirm  - Confirm DNS verification
 *
 * @packageDocumentation
 */

import type { Context } from 'hono';
import type { AdminAuthContext, Env } from '@authrim/ar-lib-core';
import {
  createErrorResponse,
  AR_ERROR_CODES,
  resolveOptionalCoreAdapterFromHono,
  getLogger,
  generateEmailDomainHashWithVersion,
  getEmailDomainHashConfig,
  generateVerificationToken,
  getVerificationRecordName,
  getExpectedRecordValue,
  verifyDomainDnsTxt,
  calculateVerificationExpiry,
  isVerificationExpired,
  refuseMachineOnExcludedTenant,
  machineTenantSqlCondition,
  isAllScopeNonPlatformMachine,
} from '@authrim/ar-lib-core';
import { z } from './zod';
import { recordAdminOperationAudit } from './admin-operation-audit';

// =============================================================================
// Constants
// =============================================================================

/** Domain format validation regex (RFC 1035 compliant) */
const DOMAIN_REGEX = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
const MAX_DOMAIN_LENGTH = 253;

// =============================================================================
// Types
// =============================================================================

interface TenantDomainMappingRow {
  id: string;
  domain_hash: string;
  hash_version: number;
  tenant_id: string;
  priority: number;
  is_active: number;
  verified: number;
  verification_token: string | null;
  verification_expires_at: number | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

// =============================================================================
// Validation
// =============================================================================

function validateDomain(domain: string): { valid: boolean; error?: string } {
  if (!domain?.trim()) return { valid: false, error: 'domain is required' };
  const normalized = domain.toLowerCase().trim();
  if (normalized.length > MAX_DOMAIN_LENGTH)
    return {
      valid: false,
      error: `domain exceeds maximum length of ${MAX_DOMAIN_LENGTH} characters`,
    };
  if (!DOMAIN_REGEX.test(normalized))
    return {
      valid: false,
      error:
        'invalid domain format. Must be lowercase letters, numbers, hyphens, and dots. Labels cannot start or end with hyphens.',
    };
  return { valid: true };
}

const CreateSchema = z.object({
  domain: z.string().min(1).max(MAX_DOMAIN_LENGTH),
  tenant_id: z.string().min(1).max(63),
  priority: z.number().int().min(0).max(1000).optional().default(0),
  is_active: z.boolean().optional().default(true),
  verified: z.boolean().optional().default(false),
});

const UpdateSchema = z.object({
  priority: z.number().int().min(0).max(1000).optional(),
  is_active: z.boolean().optional(),
});

// =============================================================================
// Helpers
// =============================================================================

function formatMapping(row: TenantDomainMappingRow) {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    hash_version: row.hash_version,
    priority: row.priority,
    is_active: row.is_active === 1,
    verified: row.verified === 1,
    verification_expires_at: row.verification_expires_at,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    // domain_hash is intentionally omitted from responses (security)
  };
}

function getActiveDomainHash(domainHash: string, isActive: boolean): string | null {
  return isActive ? domainHash : null;
}

function getCoreAdapter(c: Context<{ Bindings: Env }>) {
  const adapter = resolveOptionalCoreAdapterFromHono(c, 'tenant-domain-mappings');
  if (!adapter) {
    throw new Error('Core database is not configured');
  }
  return adapter;
}

/**
 * The submitted domain must be the one the mapping was created for: it is validated, normalised,
 * and hashed with the row's own hash version, and the hash has to equal the stored one. Without
 * this, a mapping could be verified (or have a challenge issued) for any domain the caller controls.
 * Returns the normalised domain, or the error response to return.
 */
async function requireDomainOfMapping(
  c: Context<{ Bindings: Env }>,
  existing: TenantDomainMappingRow,
  submitted: unknown
): Promise<{ domain: string } | { response: Response }> {
  const raw = typeof submitted === 'string' ? submitted : '';
  const validation = validateDomain(raw);
  if (!validation.valid) {
    return {
      response: await createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'domain', reason: validation.error! },
      }),
    };
  }
  const domain = raw.toLowerCase().trim();
  const hashConfig = await getEmailDomainHashConfig(c.env);
  const { hash } = await generateEmailDomainHashWithVersion(
    `user@${domain}`,
    hashConfig,
    existing.hash_version
  );
  if (hash !== existing.domain_hash) {
    return {
      response: await createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'domain', reason: 'The domain does not match this mapping' },
      }),
    };
  }
  return { domain };
}

/**
 * A mapping decides which tenant a sign-in domain belongs to, so it is judged by the tenant it
 * belongs to, as stored: an all-tenants machine token of a non-platform principal does not read or
 * change a mapping of a tenant the platform excludes from that scope. Null when it may go ahead
 * (also when the mapping does not exist: the handler answers not found as it did).
 */
async function refuseOnStoredMappingTenant(
  c: Context<{ Bindings: Env }>,
  adapter: ReturnType<typeof getCoreAdapter>,
  id: string
): Promise<Response | null> {
  // Only an all-tenants machine of a non-platform principal is limited: no extra read for others.
  const caller = (c as unknown as { get(key: string): AdminAuthContext | undefined }).get(
    'adminAuth'
  );
  if (!isAllScopeNonPlatformMachine(caller)) return null;
  const row = await adapter.queryOne<{ tenant_id: string }>(
    "SELECT tenant_id FROM tenant_domains WHERE domain_kind = 'email_mapping' AND id = ?",
    [id]
  );
  return row ? refuseMachineOnExcludedTenant(c as never, row.tenant_id) : null;
}

// =============================================================================
// Handlers
// =============================================================================

/**
 * GET /api/admin/platform/tenant-domain-mappings
 * List all tenant domain mappings
 */
export async function listTenantDomainMappingsHandler(c: Context<{ Bindings: Env }>) {
  const tenantIdFilter = c.req.query('tenant_id');
  const verified = c.req.query('verified');
  const limit = Math.min(parseInt(c.req.query('limit') || '50', 10), 100);
  const offset = parseInt(c.req.query('offset') || '0', 10);

  try {
    const adapter = getCoreAdapter(c);

    let query = `SELECT * FROM tenant_domains WHERE domain_kind = 'email_mapping'`;
    const params: unknown[] = [];

    if (tenantIdFilter) {
      query += ` AND tenant_id = ?`;
      params.push(tenantIdFilter);
    }
    if (verified !== undefined) {
      query += ` AND verified = ?`;
      params.push(verified === 'true' ? 1 : 0);
    }

    // A machine token of a non-platform principal does not see (or count) the mappings of a tenant
    // the platform excludes from its all-tenants scope: the same condition for the total and the page.
    const hide = await machineTenantSqlCondition(c as never, 'tenant_id');
    if (hide) {
      query += ` AND ${hide.sql}`;
      params.push(...hide.params);
    }

    const countQuery = query.replace('SELECT *', 'SELECT COUNT(*) as count');
    const countRow = await adapter.queryOne<{ count: number }>(countQuery, params);
    const total = countRow?.count ?? 0;

    query += ` ORDER BY priority DESC, created_at ASC LIMIT ? OFFSET ?`;
    params.push(limit, offset);

    const rows = await adapter.query<TenantDomainMappingRow>(query, params);

    return c.json({
      mappings: rows.map(formatMapping),
      total,
      limit,
      offset,
    });
  } catch (error) {
    const log = getLogger(c).module('ADMIN-TENANT-DOMAIN-MAPPINGS');
    log.error('Failed to list tenant domain mappings', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * POST /api/admin/platform/tenant-domain-mappings
 * Create a new tenant domain mapping
 */
export async function createTenantDomainMappingHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('ADMIN-TENANT-DOMAIN-MAPPINGS');

  try {
    const body = await c.req.json<unknown>();
    const parseResult = CreateSchema.safeParse(body);

    if (!parseResult.success) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: {
          field: 'body',
          reason: parseResult.error.issues.map((i) => i.message).join(', '),
        },
      });
    }

    const { domain, tenant_id, priority, is_active, verified } = parseResult.data;

    const domainValidation = validateDomain(domain);
    if (!domainValidation.valid) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'domain', reason: domainValidation.error! },
      });
    }

    {
      const refused = await refuseMachineOnExcludedTenant(c as never, tenant_id);
      if (refused) return refused;
    }

    const adapter = getCoreAdapter(c);

    // Verify tenant exists
    const tenant = await adapter.queryOne<{ id: string }>('SELECT id FROM tenants WHERE id = ?', [
      tenant_id,
    ]);
    if (!tenant) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
        variables: { resource: 'tenant' },
      });
    }

    // Generate domain hash
    const hashConfig = await getEmailDomainHashConfig(c.env);
    const hashResult = await generateEmailDomainHashWithVersion(
      `user@${domain.toLowerCase()}`,
      hashConfig
    );

    // Check for duplicate (active mappings)
    const existing = await adapter.queryOne<{ id: string }>(
      "SELECT id FROM tenant_domains WHERE domain_kind = 'email_mapping' AND active_domain_hash = ?",
      [hashResult.hash]
    );
    if (existing) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'domain', reason: 'An active mapping for this domain already exists' },
      });
    }

    // The caller: the Admin user id, or the machine principal id.
    const adminAuth = (c as unknown as { get(key: string): unknown }).get('adminAuth') as
      | { actorId?: string; userId?: string }
      | undefined;
    const createdBy = adminAuth?.actorId ?? adminAuth?.userId;
    const nowTs = Math.floor(Date.now() / 1000);
    const id = crypto.randomUUID();

    await adapter.execute(
      `INSERT INTO tenant_domains
        (id, domain_kind, domain_hash, hash_version, tenant_id, priority, is_active, active_domain_hash, verified,
         created_by, created_at, updated_at)
       VALUES (?, 'email_mapping', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        hashResult.hash,
        hashResult.version,
        tenant_id,
        priority,
        is_active ? 1 : 0,
        getActiveDomainHash(hashResult.hash, is_active),
        verified ? 1 : 0,
        createdBy ?? null,
        nowTs,
        nowTs,
      ]
    );

    const created = await adapter.queryOne<TenantDomainMappingRow>(
      "SELECT * FROM tenant_domains WHERE domain_kind = 'email_mapping' AND id = ?",
      [id]
    );

    await recordAdminOperationAudit(c, {
      action: 'tenant_domain_mapping.created',
      resourceType: 'tenant_domain_mapping',
      resourceId: id,
      metadata: {
        tenant_id,
        priority,
      },
    });

    return c.json(formatMapping(created!), 201);
  } catch (error) {
    log.error('Failed to create tenant domain mapping', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * GET /api/admin/platform/tenant-domain-mappings/:id
 * Get a single tenant domain mapping
 */
export async function getTenantDomainMappingHandler(c: Context<{ Bindings: Env }>) {
  const id = c.req.param('id')!;

  try {
    {
      const refused = await refuseOnStoredMappingTenant(c, getCoreAdapter(c), id);
      if (refused) return refused;
    }
    const adapter = getCoreAdapter(c);
    const row = await adapter.queryOne<TenantDomainMappingRow>(
      "SELECT * FROM tenant_domains WHERE domain_kind = 'email_mapping' AND id = ?",
      [id]
    );

    if (!row) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
        variables: { resource: 'tenant_domain_mapping' },
      });
    }

    return c.json(formatMapping(row));
  } catch (error) {
    const log = getLogger(c).module('ADMIN-TENANT-DOMAIN-MAPPINGS');
    log.error('Failed to get tenant domain mapping', { id }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * PUT /api/admin/platform/tenant-domain-mappings/:id
 * Update a tenant domain mapping (priority and is_active only; domain cannot change)
 */
export async function updateTenantDomainMappingHandler(c: Context<{ Bindings: Env }>) {
  const id = c.req.param('id')!;

  try {
    {
      const refused = await refuseOnStoredMappingTenant(c, getCoreAdapter(c), id);
      if (refused) return refused;
    }
    const body = await c.req.json<unknown>();
    const parseResult = UpdateSchema.safeParse(body);

    if (!parseResult.success) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: {
          field: 'body',
          reason: parseResult.error.issues.map((i) => i.message).join(', '),
        },
      });
    }

    const updates = parseResult.data;
    const adapter = getCoreAdapter(c);

    const existing = await adapter.queryOne<TenantDomainMappingRow>(
      "SELECT * FROM tenant_domains WHERE domain_kind = 'email_mapping' AND id = ?",
      [id]
    );

    if (!existing) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
        variables: { resource: 'tenant_domain_mapping' },
      });
    }

    if (updates.is_active === true && existing.is_active === 0) {
      const collision = await adapter.queryOne<{ id: string }>(
        "SELECT id FROM tenant_domains WHERE domain_kind = 'email_mapping' AND active_domain_hash = ? AND id != ?",
        [existing.domain_hash, id]
      );
      if (collision) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
          variables: {
            field: 'is_active',
            reason: 'An active mapping for this domain already exists',
          },
        });
      }
    }

    const fields: string[] = [];
    const values: unknown[] = [];

    if (updates.priority !== undefined) {
      fields.push('priority = ?');
      values.push(updates.priority);
    }
    if (updates.is_active !== undefined) {
      fields.push('is_active = ?');
      values.push(updates.is_active ? 1 : 0);
      fields.push('active_domain_hash = ?');
      values.push(getActiveDomainHash(existing.domain_hash, updates.is_active));
    }

    if (fields.length === 0) {
      return c.json(formatMapping(existing));
    }

    const nowTs = Math.floor(Date.now() / 1000);
    fields.push('updated_at = ?');
    values.push(nowTs);
    values.push(id);

    await adapter.execute(
      `UPDATE tenant_domains SET ${fields.join(', ')} WHERE domain_kind = 'email_mapping' AND id = ?`,
      values
    );

    const updated = await adapter.queryOne<TenantDomainMappingRow>(
      "SELECT * FROM tenant_domains WHERE domain_kind = 'email_mapping' AND id = ?",
      [id]
    );

    await recordAdminOperationAudit(c, {
      action: 'tenant_domain_mapping.updated',
      resourceType: 'tenant_domain_mapping',
      resourceId: id,
      metadata: {
        changes: updates,
      },
    });

    return c.json(formatMapping(updated!));
  } catch (error) {
    const log = getLogger(c).module('ADMIN-TENANT-DOMAIN-MAPPINGS');
    log.error('Failed to update tenant domain mapping', { id }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * DELETE /api/admin/platform/tenant-domain-mappings/:id
 * Delete a tenant domain mapping
 */
export async function deleteTenantDomainMappingHandler(c: Context<{ Bindings: Env }>) {
  const id = c.req.param('id')!;

  try {
    {
      const refused = await refuseOnStoredMappingTenant(c, getCoreAdapter(c), id);
      if (refused) return refused;
    }
    const adapter = getCoreAdapter(c);

    const existing = await adapter.queryOne<{ id: string }>(
      "SELECT id FROM tenant_domains WHERE domain_kind = 'email_mapping' AND id = ?",
      [id]
    );

    if (!existing) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
        variables: { resource: 'tenant_domain_mapping' },
      });
    }

    await adapter.execute(
      "DELETE FROM tenant_domains WHERE domain_kind = 'email_mapping' AND id = ?",
      [id]
    );

    await recordAdminOperationAudit(c, {
      action: 'tenant_domain_mapping.deleted',
      resourceType: 'tenant_domain_mapping',
      resourceId: id,
      metadata: {},
    });

    return c.json({ success: true });
  } catch (error) {
    const log = getLogger(c).module('ADMIN-TENANT-DOMAIN-MAPPINGS');
    log.error('Failed to delete tenant domain mapping', { id }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * POST /api/admin/platform/tenant-domain-mappings/verify
 * Initiate DNS TXT verification for a mapping
 */
export async function initiateTenantDomainVerificationHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('ADMIN-TENANT-DOMAIN-MAPPINGS');

  try {
    const body = await c.req.json<{ id: string; domain: string }>();

    if (!body.id || !body.domain) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'id, domain' },
      });
    }

    const adapter = getCoreAdapter(c);
    {
      const refused = await refuseOnStoredMappingTenant(c, adapter, body.id);
      if (refused) return refused;
    }
    const existing = await adapter.queryOne<TenantDomainMappingRow>(
      "SELECT * FROM tenant_domains WHERE domain_kind = 'email_mapping' AND id = ?",
      [body.id]
    );

    if (!existing) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
        variables: { resource: 'tenant_domain_mapping' },
      });
    }

    const checked = await requireDomainOfMapping(c, existing, body.domain);
    if ('response' in checked) return checked.response;
    const { domain } = checked;

    const token = await generateVerificationToken();
    const expiresAt = calculateVerificationExpiry();
    const nowTs = Math.floor(Date.now() / 1000);

    await adapter.execute(
      "UPDATE tenant_domains SET verification_token = ?, verification_expires_at = ?, verified = 0, updated_at = ? WHERE domain_kind = 'email_mapping' AND id = ?",
      [token, expiresAt, nowTs, body.id]
    );

    await recordAdminOperationAudit(c, {
      action: 'tenant_domain_mapping.verification_initiated',
      resourceType: 'tenant_domain_mapping',
      resourceId: body.id,
      metadata: { domain },
    });

    return c.json({
      id: body.id,
      dns_record_name: getVerificationRecordName(domain),
      dns_record_value: getExpectedRecordValue(token),
      dns_record_type: 'TXT',
      expires_at: expiresAt,
    });
  } catch (error) {
    log.error('Failed to initiate tenant domain verification', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * POST /api/admin/platform/tenant-domain-mappings/verify/confirm
 * Confirm DNS TXT verification for a mapping
 */
export async function confirmTenantDomainVerificationHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('ADMIN-TENANT-DOMAIN-MAPPINGS');

  try {
    const body = await c.req.json<{ id: string; domain: string }>();

    if (!body.id || !body.domain) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'id, domain' },
      });
    }

    const adapter = getCoreAdapter(c);
    {
      const refused = await refuseOnStoredMappingTenant(c, adapter, body.id);
      if (refused) return refused;
    }
    const existing = await adapter.queryOne<TenantDomainMappingRow>(
      "SELECT * FROM tenant_domains WHERE domain_kind = 'email_mapping' AND id = ?",
      [body.id]
    );

    if (!existing) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
        variables: { resource: 'tenant_domain_mapping' },
      });
    }

    if (!existing.verification_token) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'id', reason: 'Verification not initiated. Call /verify first.' },
      });
    }

    if (isVerificationExpired(existing.verification_expires_at ?? 0)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: {
          field: 'id',
          reason: 'Verification token has expired. Re-initiate verification.',
        },
      });
    }

    // Before any DNS lookup or state change: the domain has to be the mapping's own.
    const checked = await requireDomainOfMapping(c, existing, body.domain);
    if ('response' in checked) return checked.response;
    const { domain } = checked;
    const verified = await verifyDomainDnsTxt(domain, existing.verification_token);

    if (!verified) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: {
          field: 'domain',
          reason: `DNS TXT record not found or does not match. Add TXT record: ${getVerificationRecordName(domain)} = ${getExpectedRecordValue(existing.verification_token)}`,
        },
      });
    }

    const nowTs = Math.floor(Date.now() / 1000);
    // Only the challenge that was just checked: a re-initiated one (new token) is left alone.
    const marked = await adapter.execute(
      "UPDATE tenant_domains SET verified = 1, verification_token = NULL, verification_expires_at = NULL, updated_at = ? WHERE domain_kind = 'email_mapping' AND id = ? AND verification_token = ?",
      [nowTs, body.id, existing.verification_token]
    );
    if (marked.rowsAffected !== 1) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: {
          field: 'id',
          reason: 'Verification was re-initiated meanwhile. Confirm the new challenge.',
        },
      });
    }

    const updated = await adapter.queryOne<TenantDomainMappingRow>(
      "SELECT * FROM tenant_domains WHERE domain_kind = 'email_mapping' AND id = ?",
      [body.id]
    );

    await recordAdminOperationAudit(c, {
      action: 'tenant_domain_mapping.verified',
      resourceType: 'tenant_domain_mapping',
      resourceId: body.id,
      metadata: { domain },
    });

    return c.json(formatMapping(updated!));
  } catch (error) {
    log.error('Failed to confirm tenant domain verification', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}
