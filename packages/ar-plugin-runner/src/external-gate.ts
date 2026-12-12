/**
 * The tenant gate for external (dynamic worker) plugin code.
 *
 * ar-plugin-runner cannot read tenant settings, so ar-management projects the tenant's
 * `plugin.enabled` into `plugin_installations` (`record_kind = 'tenant_gate'`) via
 * `setTenantExternalGate`, and every SQL that resolves a `dynamic_worker` installation for
 * execution carries `EXTERNAL_GATE_OPEN`.
 */

import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;

export function tenantGateInstallationId(tenantId: string): string {
  return `tenant-gate:${tenantId}`;
}

export function pluginPolicyInstallationId(pluginId: string): string {
  return `plugin-policy:${pluginId}`;
}

/**
 * SQL predicate for a query that has `plugin_installations` under the alias `installation`:
 * the installation is not external, or its tenant's gate row (`record_kind = 'tenant_gate'`) is open.
 */
export const EXTERNAL_GATE_OPEN = `(installation.backend_kind <> 'dynamic_worker' OR EXISTS (
              SELECT 1 FROM plugin_installations external_gate
               WHERE external_gate.installation_id = 'tenant-gate:' || installation.tenant_id
                 AND external_gate.record_kind = 'tenant_gate'
                 AND external_gate.tenant_id = installation.tenant_id
                 AND external_gate.state = 'enabled'))`;

/** The gate was closed (or reopened) after the opener read it: the "open" is stale. */
export const EXTERNAL_GATE_GENERATION_CONFLICT = 'plugin_dynamic_external_gate_generation_conflict';

/** An external installation was about to be launched but its tenant's gate is closed. */
export class ExternalGateClosedError extends Error {
  constructor() {
    super('plugin_dynamic_external_gate_closed');
    this.name = 'ExternalGateClosedError';
  }
}

export interface TenantExternalGate {
  tenantId: string;
  allowed: boolean;
  /** Grows by one for each change of `allowed`; 0 when the tenant has no row (closed). */
  generation: number;
}

interface GateRow {
  tenant_id: string;
  state: string;
  config_version: number | string;
}

function primary(db: D1Database): D1DatabaseSession {
  if (typeof db.withSession !== 'function') {
    throw new Error('plugin_dynamic_external_gate_d1_session_required');
  }
  return db.withSession('first-primary');
}

function parseRow(row: GateRow | null, tenantId: string): TenantExternalGate {
  if (!row) return { tenantId, allowed: false, generation: 0 };
  const generation = Number(row.config_version);
  if (
    row.tenant_id !== tenantId ||
    (row.state !== 'disabled' && row.state !== 'enabled') ||
    !Number.isSafeInteger(generation) ||
    generation < 1
  ) {
    throw new Error('plugin_dynamic_external_gate_state_invalid');
  }
  return { tenantId, allowed: row.state === 'enabled', generation };
}

export interface TenantExternalGateCandidate {
  tenantId: string;
  allowed: boolean;
  generation: number;
}

interface CandidateRow {
  tenant_id: string;
  allowed: number | string;
  generation: number | string;
}

export const GATE_CANDIDATE_DEFAULT_LIMIT = 50;
export const GATE_CANDIDATE_MAX_LIMIT = 200;

export class D1TenantExternalGateStore {
  constructor(
    private readonly db: D1Database,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000)
  ) {}

  async get(tenantId: string): Promise<TenantExternalGate> {
    if (!SAFE_ID.test(tenantId)) throw new Error('plugin_dynamic_external_gate_input_invalid');
    const row = await primary(this.db)
      .prepare(
        `SELECT tenant_id, state, config_version
           FROM plugin_installations
          WHERE installation_id = ? AND record_kind = 'tenant_gate' AND tenant_id = ?`
      )
      .bind(tenantGateInstallationId(tenantId), tenantId)
      .first<GateRow>();
    return parseRow(row, tenantId);
  }

  async set(input: {
    tenantId: string;
    allowed: boolean;
    ifGeneration?: number;
  }): Promise<TenantExternalGate> {
    const ifGeneration = input.ifGeneration;
    if (
      !SAFE_ID.test(input.tenantId) ||
      typeof input.allowed !== 'boolean' ||
      (input.allowed
        ? !Number.isSafeInteger(ifGeneration) || (ifGeneration as number) < 0
        : ifGeneration !== undefined)
    ) {
      throw new Error('plugin_dynamic_external_gate_input_invalid');
    }
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 1) {
      throw new Error('plugin_dynamic_external_gate_input_invalid');
    }
    const gateId = tenantGateInstallationId(input.tenantId);
    const session = primary(this.db);
    if (!input.allowed) {
      await session
        .prepare(
          `INSERT INTO plugin_installations (
             installation_id, record_kind, tenant_id, plugin_id, backend_kind, script_name,
             state, config_version, external_gate_json, created_at, updated_at
           ) VALUES (?, 'tenant_gate', ?, '__tenant_gate__', 'in_process', NULL, 'disabled', 1,
                     '{"allowed":0,"generation":1}', ?, ?)
           ON CONFLICT(installation_id) DO UPDATE SET
             state = 'disabled',
             config_version = plugin_installations.config_version + 1,
             external_gate_json = '{"allowed":0}',
             updated_at = excluded.updated_at
           WHERE plugin_installations.record_kind = 'tenant_gate'
             AND plugin_installations.tenant_id = excluded.tenant_id`
        )
        .bind(gateId, input.tenantId, now, now)
        .run();
    } else if (ifGeneration === 0) {
      await session
        .prepare(
          `INSERT INTO plugin_installations (
             installation_id, record_kind, tenant_id, plugin_id, backend_kind, script_name,
             state, config_version, external_gate_json, created_at, updated_at
           ) VALUES (?, 'tenant_gate', ?, '__tenant_gate__', 'in_process', NULL, 'enabled', 1,
                     '{"allowed":1,"generation":1}', ?, ?)
           ON CONFLICT(installation_id) DO NOTHING`
        )
        .bind(gateId, input.tenantId, now, now)
        .run();
    } else {
      await session
        .prepare(
          `UPDATE plugin_installations
              SET state = 'enabled',
                  config_version = config_version + 1,
                  external_gate_json = '{"allowed":1}',
                  updated_at = ?
            WHERE installation_id = ? AND record_kind = 'tenant_gate'
              AND tenant_id = ? AND config_version = ? AND state = 'disabled'`
        )
        .bind(now, gateId, input.tenantId, ifGeneration as number)
        .run();
    }
    const reflected = await session
      .prepare(
        `SELECT tenant_id, state, config_version
           FROM plugin_installations
          WHERE installation_id = ? AND record_kind = 'tenant_gate' AND tenant_id = ?`
      )
      .bind(gateId, input.tenantId)
      .first<GateRow>();
    const gate = parseRow(reflected, input.tenantId);
    if (!input.allowed) {
      if (gate.allowed) throw new Error('plugin_dynamic_external_gate_reflection_invalid');
      return gate;
    }
    const expected = ifGeneration === 0 ? 1 : (ifGeneration as number) + 1;
    if (gate.allowed && (gate.generation === expected || gate.generation === ifGeneration)) {
      return gate;
    }
    throw new Error(EXTERNAL_GATE_GENERATION_CONFLICT);
  }

  async listCandidates(input: {
    limit?: number;
    after?: string | null;
  }): Promise<TenantExternalGateCandidate[]> {
    const limit = input.limit ?? GATE_CANDIDATE_DEFAULT_LIMIT;
    const after = input.after ?? '';
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > GATE_CANDIDATE_MAX_LIMIT ||
      (after !== '' && !SAFE_ID.test(after))
    ) {
      throw new Error('plugin_dynamic_external_gate_input_invalid');
    }
    const rows = await primary(this.db)
      .prepare(
        `SELECT tenant_id, allowed, generation FROM (
           SELECT tenant_id,
                  1 AS allowed,
                  config_version AS generation
             FROM plugin_installations
            WHERE record_kind = 'tenant_gate'
              AND state = 'enabled'
              AND tenant_id > ?
           UNION ALL
           SELECT installation.tenant_id AS tenant_id,
                  0 AS allowed,
                  COALESCE(MAX(gate.config_version), 0) AS generation
             FROM plugin_installations installation
             LEFT JOIN plugin_installations gate
               ON gate.installation_id = 'tenant-gate:' || installation.tenant_id
              AND gate.record_kind = 'tenant_gate'
              AND gate.tenant_id = installation.tenant_id
            WHERE installation.record_kind = 'installation'
              AND installation.backend_kind = 'dynamic_worker'
              AND installation.state = 'enabled'
              AND installation.tenant_id > ?
              AND NOT EXISTS (
                SELECT 1 FROM plugin_installations open_gate
                 WHERE open_gate.installation_id = 'tenant-gate:' || installation.tenant_id
                   AND open_gate.record_kind = 'tenant_gate'
                   AND open_gate.tenant_id = installation.tenant_id
                   AND open_gate.state = 'enabled')
            GROUP BY installation.tenant_id
         ) candidates
         ORDER BY tenant_id
         LIMIT ?`
      )
      .bind(after, after, limit)
      .all<CandidateRow>();
    return (rows.results ?? []).map((row) => {
      const allowed = Number(row.allowed);
      const generation = Number(row.generation);
      if (
        !SAFE_ID.test(row.tenant_id) ||
        (allowed !== 0 && allowed !== 1) ||
        !Number.isSafeInteger(generation) ||
        generation < 0
      ) {
        throw new Error('plugin_dynamic_external_gate_state_invalid');
      }
      return { tenantId: row.tenant_id, allowed: allowed === 1, generation };
    });
  }
}
