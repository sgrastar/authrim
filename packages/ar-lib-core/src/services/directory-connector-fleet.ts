import type { DatabaseAdapter } from '../db/adapter';

export type DirectoryConnectorFleetStatus =
  | 'connected'
  | 'disconnected'
  | 'stale'
  | 'version_mismatch'
  | 'unhealthy'
  | 'deactivated';

export type DirectoryConnectorDriftSeverity = 'none' | 'warning' | 'critical';

export interface DirectoryConnectorHeartbeatInput {
  tenantId: string;
  connectorId: string;
  instanceId: string;
  displayName?: string | null;
  transport: 'relay' | 'direct' | 'tunnel';
  version: string;
  releaseChannel?: string | null;
  startedAt: string;
  healthStatus: 'healthy' | 'degraded' | 'unhealthy';
  healthSummary?: Record<string, unknown>;
  configFingerprint: string;
  configCategories?: string[];
  driftSeverity?: DirectoryConnectorDriftSeverity;
  now?: number;
}

export interface DirectoryConnectorInstanceRow {
  id: string;
  tenant_id: string;
  connector_id: string;
  instance_id: string;
  display_name: string | null;
  transport: string;
  version: string;
  release_channel: string;
  started_at: string;
  first_seen_at: number;
  last_seen_at: number;
  status: DirectoryConnectorFleetStatus;
  health_status: string;
  health_summary_json: string;
  config_fingerprint: string;
  config_categories_json: string;
  drift_severity: DirectoryConnectorDriftSeverity;
  deactivated_at: number | null;
  deactivated_by: string | null;
  deactivation_reason: string | null;
  updated_at: number;
}

export interface DirectoryConnectorStatusEpisodeRow {
  id: string;
  tenant_id: string;
  connector_id: string;
  instance_id: string;
  status: DirectoryConnectorFleetStatus;
  started_at: number;
  ended_at: number | null;
  last_seen_at: number;
  reason: string | null;
  acknowledged_at: number | null;
  acknowledged_by: string | null;
  created_at: number;
  updated_at: number;
}

export interface DirectoryConnectorFleetRecordInput {
  tenantId: string;
  connectorId: string;
  instanceId: string;
  status: DirectoryConnectorFleetStatus;
  reason?: string | null;
  actorId?: string | null;
  now?: number;
}

export interface DirectoryConnectorFleetPolicy {
  staleAfterMs?: number;
  staleDetectionGraceMs?: number;
  versionMismatchPolicy?: 'warn' | 'block';
  expectedVersion?: string | null;
  minimumVersion?: string | null;
}

interface DirectoryConnectorInstanceWithEpisodesRow extends DirectoryConnectorInstanceRow {
  episodes_json?: string;
}

const MAX_JSON_BYTES = 16 * 1024;
const MAX_STORED_EPISODES_PER_INSTANCE = 50;

export async function recordDirectoryConnectorHeartbeat(
  adapter: DatabaseAdapter,
  input: DirectoryConnectorHeartbeatInput
): Promise<{ accepted: boolean; status: DirectoryConnectorFleetStatus; reason?: string }> {
  const now = input.now ?? Date.now();
  const existing = await getDirectoryConnectorInstance(
    adapter,
    input.tenantId,
    input.connectorId,
    input.instanceId
  );
  if (existing?.deactivated_at) {
    const nextEpisodesJson = buildUpdatedEpisodesJson(existing.episodes_json, {
      tenantId: input.tenantId,
      connectorId: input.connectorId,
      instanceId: input.instanceId,
      status: 'deactivated',
      reason: 'instance_deactivated',
      now,
    });
    await adapter.execute(
      `UPDATE directory_connectors
          SET episodes_json = ?,
              updated_at = ?
        WHERE record_kind = 'instance'
          AND tenant_id = ?
          AND connector_id = ?
          AND instance_id = ?`,
      [nextEpisodesJson, now, input.tenantId, input.connectorId, input.instanceId]
    );
    return { accepted: false, status: 'deactivated', reason: 'instance_deactivated' };
  }

  const status: DirectoryConnectorFleetStatus =
    input.healthStatus === 'unhealthy' || input.healthStatus === 'degraded'
      ? 'unhealthy'
      : 'connected';
  const instanceRowId = `dcinst_${crypto.randomUUID()}`;
  const firstSeenAt = existing?.first_seen_at ?? now;
  const nextEpisodesJson = buildUpdatedEpisodesJson(existing?.episodes_json, {
    tenantId: input.tenantId,
    connectorId: input.connectorId,
    instanceId: input.instanceId,
    status,
    reason: input.healthStatus === 'healthy' ? null : input.healthStatus,
    now,
  });
  await adapter.execute(
    `INSERT INTO directory_connectors (
       id, record_kind, tenant_id, connector_id, instance_id, display_name, transport, version,
       release_channel, started_at, first_seen_at, last_seen_at, status, health_status,
       health_summary_json, config_fingerprint, config_categories_json, drift_severity,
       episodes_json, created_at, updated_at
     ) VALUES (?, 'instance', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (tenant_id, connector_id, instance_id) WHERE record_kind = 'instance' DO UPDATE SET
       display_name = excluded.display_name,
       transport = excluded.transport,
       version = excluded.version,
       release_channel = excluded.release_channel,
       started_at = excluded.started_at,
       last_seen_at = excluded.last_seen_at,
       status = excluded.status,
       health_status = excluded.health_status,
       health_summary_json = excluded.health_summary_json,
       config_fingerprint = excluded.config_fingerprint,
       config_categories_json = excluded.config_categories_json,
       drift_severity = excluded.drift_severity,
       episodes_json = excluded.episodes_json,
       updated_at = excluded.updated_at`,
    [
      instanceRowId,
      input.tenantId,
      input.connectorId,
      input.instanceId,
      input.displayName?.trim() || null,
      input.transport,
      input.version,
      input.releaseChannel?.trim() || 'stable',
      input.startedAt,
      firstSeenAt,
      now,
      status,
      input.healthStatus,
      boundedJson(input.healthSummary ?? {}, '{}'),
      input.configFingerprint,
      boundedJson(input.configCategories ?? [], '[]'),
      input.driftSeverity ?? 'none',
      nextEpisodesJson,
      firstSeenAt,
      now,
    ]
  );
  return { accepted: true, status };
}

export async function markDirectoryConnectorInstanceStatus(
  adapter: DatabaseAdapter,
  input: DirectoryConnectorFleetRecordInput
): Promise<boolean> {
  const now = input.now ?? Date.now();
  const result = await adapter.execute(
    `UPDATE directory_connectors
        SET status = ?,
            updated_at = ?,
            deactivated_at = CASE WHEN ? = 'deactivated' THEN ? ELSE deactivated_at END,
            deactivated_by = CASE WHEN ? = 'deactivated' THEN ? ELSE deactivated_by END,
            deactivation_reason = CASE WHEN ? = 'deactivated' THEN ? ELSE deactivation_reason END
      WHERE record_kind = 'instance'
        AND tenant_id = ?
        AND connector_id = ?
        AND instance_id = ?`,
    [
      input.status,
      now,
      input.status,
      now,
      input.status,
      input.actorId ?? null,
      input.status,
      input.reason ?? null,
      input.tenantId,
      input.connectorId,
      input.instanceId,
    ]
  );
  if (result.rowsAffected !== 1) return false;
  await ensureDirectoryConnectorEpisode(adapter, { ...input, now });
  return true;
}

export async function refreshDirectoryConnectorDerivedStatuses(
  adapter: DatabaseAdapter,
  instances: DirectoryConnectorInstanceRow[],
  policyFor: (row: DirectoryConnectorInstanceRow) => DirectoryConnectorFleetPolicy | null,
  now: number = Date.now()
): Promise<number> {
  let updated = 0;
  for (const instance of instances) {
    const policy = policyFor(instance);
    if (!policy) continue;
    const status = resolveDirectoryConnectorFleetStatus(instance, policy, now);
    if (status === instance.status || status === 'deactivated') continue;
    const result = await markDirectoryConnectorInstanceStatus(adapter, {
      tenantId: instance.tenant_id,
      connectorId: instance.connector_id,
      instanceId: instance.instance_id,
      status,
      reason: status === 'stale' ? 'heartbeat_stale' : status,
      now,
    });
    if (result) updated += 1;
  }
  return updated;
}

export async function reactivateDirectoryConnectorInstance(
  adapter: DatabaseAdapter,
  input: Omit<DirectoryConnectorFleetRecordInput, 'status'>
): Promise<boolean> {
  const now = input.now ?? Date.now();
  const result = await adapter.execute(
    `UPDATE directory_connectors
        SET status = 'disconnected',
            deactivated_at = NULL,
            deactivated_by = NULL,
            deactivation_reason = NULL,
            updated_at = ?
      WHERE record_kind = 'instance'
        AND tenant_id = ?
        AND connector_id = ?
        AND instance_id = ?`,
    [now, input.tenantId, input.connectorId, input.instanceId]
  );
  if (result.rowsAffected !== 1) return false;
  await ensureDirectoryConnectorEpisode(adapter, {
    ...input,
    status: 'disconnected',
    reason: input.reason ?? 'reactivated',
    now,
  });
  return true;
}

export async function acknowledgeDirectoryConnectorEpisode(
  adapter: DatabaseAdapter,
  input: Omit<DirectoryConnectorFleetRecordInput, 'status'>
): Promise<boolean> {
  const now = input.now ?? Date.now();
  const existing = await getDirectoryConnectorInstance(
    adapter,
    input.tenantId,
    input.connectorId,
    input.instanceId
  );
  if (!existing) return false;
  const episodes = parseEpisodesJson(existing.episodes_json);
  const openIndex = episodes.findIndex((episode) => episode.ended_at === null);
  if (openIndex < 0) return false;

  const updatedEpisodes = episodes.map((episode, index) =>
    index === openIndex
      ? {
          ...episode,
          acknowledged_at: now,
          acknowledged_by: input.actorId ?? null,
          updated_at: now,
        }
      : episode
  );
  const result = await adapter.execute(
    `UPDATE directory_connectors
        SET episodes_json = ?,
            updated_at = ?
      WHERE record_kind = 'instance'
        AND tenant_id = ?
        AND connector_id = ?
        AND instance_id = ?`,
    [boundedEpisodesJson(updatedEpisodes), now, input.tenantId, input.connectorId, input.instanceId]
  );
  return result.rowsAffected === 1;
}

export async function listDirectoryConnectorInstances(
  adapter: DatabaseAdapter,
  tenantId: string,
  connectorId?: string
): Promise<DirectoryConnectorInstanceRow[]> {
  const params: unknown[] = [tenantId];
  const connectorClause = connectorId ? 'AND connector_id = ?' : '';
  if (connectorId) params.push(connectorId);
  return adapter.query<DirectoryConnectorInstanceRow>(
    `SELECT id, tenant_id, connector_id, instance_id, display_name, transport, version,
            COALESCE(release_channel, 'stable') AS release_channel,
            started_at, first_seen_at, last_seen_at, status, health_status,
            health_summary_json, config_fingerprint, config_categories_json, drift_severity,
            deactivated_at, deactivated_by, deactivation_reason, updated_at
       FROM directory_connectors
      WHERE record_kind = 'instance'
        AND tenant_id = ?
        ${connectorClause}
      ORDER BY connector_id ASC, last_seen_at DESC`,
    params
  );
}

export function resolveDirectoryConnectorFleetStatus(
  row: DirectoryConnectorInstanceRow,
  policy: DirectoryConnectorFleetPolicy | null = {},
  now: number = Date.now()
): DirectoryConnectorFleetStatus {
  const effectivePolicy = policy ?? {};
  if (row.deactivated_at) return 'deactivated';
  const staleAfterMs = Math.max(60_000, effectivePolicy.staleAfterMs ?? 15 * 60 * 1000);
  const graceMs = Math.max(0, effectivePolicy.staleDetectionGraceMs ?? 0);
  if (now - row.last_seen_at > staleAfterMs + graceMs) return 'stale';

  const expectedVersion = normalizeVersion(effectivePolicy.expectedVersion ?? undefined);
  const minimumVersion = normalizeVersion(effectivePolicy.minimumVersion ?? undefined);
  const actualVersion = normalizeVersion(row.version);
  if (
    (expectedVersion && actualVersion && actualVersion !== expectedVersion) ||
    (minimumVersion && actualVersion && compareVersions(actualVersion, minimumVersion) < 0)
  ) {
    return 'version_mismatch';
  }

  return row.status;
}

export function applyDirectoryConnectorFleetPolicy(
  row: DirectoryConnectorInstanceRow,
  policy: DirectoryConnectorFleetPolicy = {},
  now: number = Date.now()
): DirectoryConnectorInstanceRow {
  const status = resolveDirectoryConnectorFleetStatus(row, policy, now);
  return status === row.status ? row : { ...row, status };
}

export async function listDirectoryConnectorEpisodes(
  adapter: DatabaseAdapter,
  tenantId: string,
  connectorId?: string,
  options: { limit?: number; retentionDays?: number; now?: number } = {}
): Promise<DirectoryConnectorStatusEpisodeRow[]> {
  const params: unknown[] = [tenantId];
  const connectorClause = connectorId ? 'AND connector_id = ?' : '';
  if (connectorId) params.push(connectorId);
  const retentionDays = Math.max(1, Math.min(options.retentionDays ?? 14, 90));
  const cutoff = (options.now ?? Date.now()) - retentionDays * 24 * 60 * 60 * 1000;
  const limit = Math.max(1, options.limit ?? 100);
  const rows = await adapter.query<{ episodes_json?: string }>(
    `SELECT episodes_json
       FROM directory_connectors
      WHERE record_kind = 'instance'
        AND tenant_id = ?
        ${connectorClause}`,
    params
  );
  return rows
    .flatMap((row) => parseEpisodesJson(row.episodes_json))
    .filter((episode) => episode.started_at >= cutoff)
    .sort((left, right) => right.started_at - left.started_at)
    .slice(0, limit);
}

async function getDirectoryConnectorInstance(
  adapter: DatabaseAdapter,
  tenantId: string,
  connectorId: string,
  instanceId: string
): Promise<DirectoryConnectorInstanceWithEpisodesRow | null> {
  return adapter.queryOne<DirectoryConnectorInstanceWithEpisodesRow>(
    `SELECT id, tenant_id, connector_id, instance_id, display_name, transport, version,
            COALESCE(release_channel, 'stable') AS release_channel,
            started_at, first_seen_at, last_seen_at, status, health_status,
            health_summary_json, config_fingerprint, config_categories_json, drift_severity,
            deactivated_at, deactivated_by, deactivation_reason, episodes_json, updated_at
       FROM directory_connectors
      WHERE record_kind = 'instance'
        AND tenant_id = ?
        AND connector_id = ?
        AND instance_id = ?`,
    [tenantId, connectorId, instanceId]
  );
}

async function ensureDirectoryConnectorEpisode(
  adapter: DatabaseAdapter,
  input: DirectoryConnectorFleetRecordInput
): Promise<void> {
  const now = input.now ?? Date.now();
  const existing = await getDirectoryConnectorInstance(
    adapter,
    input.tenantId,
    input.connectorId,
    input.instanceId
  );
  const nextEpisodesJson = buildUpdatedEpisodesJson(existing?.episodes_json, {
    ...input,
    now,
  });
  await adapter.execute(
    `UPDATE directory_connectors
        SET episodes_json = ?,
            updated_at = ?
      WHERE record_kind = 'instance'
        AND tenant_id = ?
        AND connector_id = ?
        AND instance_id = ?`,
    [nextEpisodesJson, now, input.tenantId, input.connectorId, input.instanceId]
  );
}

function buildUpdatedEpisodesJson(
  rawEpisodesJson: string | undefined,
  input: DirectoryConnectorFleetRecordInput
): string {
  const now = input.now ?? Date.now();
  const episodes = parseEpisodesJson(rawEpisodesJson);
  const openIndex = episodes.findIndex((episode) => episode.ended_at === null);
  const current = openIndex >= 0 ? episodes[openIndex] : null;
  if (current && current.status === input.status) {
    episodes[openIndex] = {
      ...current,
      last_seen_at: now,
      updated_at: now,
    };
    return boundedEpisodesJson(episodes);
  }
  if (current) {
    episodes[openIndex] = {
      ...current,
      ended_at: now,
      last_seen_at: now,
      updated_at: now,
    };
  }
  const nextEpisode: DirectoryConnectorStatusEpisodeRow = {
    id: `dcepi_${crypto.randomUUID()}`,
    tenant_id: input.tenantId,
    connector_id: input.connectorId,
    instance_id: input.instanceId,
    status: input.status,
    started_at: now,
    ended_at: null,
    last_seen_at: now,
    reason: input.reason ?? null,
    acknowledged_at: null,
    acknowledged_by: null,
    created_at: now,
    updated_at: now,
  };
  return boundedEpisodesJson([nextEpisode, ...episodes]);
}

function parseEpisodesJson(raw: string | undefined): DirectoryConnectorStatusEpisodeRow[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is DirectoryConnectorStatusEpisodeRow =>
        Boolean(item) && typeof item === 'object' && !Array.isArray(item)
    );
  } catch {
    return [];
  }
}

function boundedEpisodesJson(episodes: DirectoryConnectorStatusEpisodeRow[]): string {
  const trimmed = episodes
    .slice()
    .sort((left, right) => right.started_at - left.started_at)
    .slice(0, MAX_STORED_EPISODES_PER_INSTANCE);
  for (let count = trimmed.length; count > 0; count -= 1) {
    const json = JSON.stringify(trimmed.slice(0, count));
    if (new TextEncoder().encode(json).byteLength <= MAX_JSON_BYTES) {
      return json;
    }
  }
  return '[]';
}

function boundedJson(value: unknown, fallback: '{}' | '[]'): string {
  const json = JSON.stringify(value);
  return new TextEncoder().encode(json).byteLength <= MAX_JSON_BYTES ? json : fallback;
}

function normalizeVersion(value: string | null | undefined): string {
  return value?.trim().replace(/^v/i, '') ?? '';
}

function compareVersions(left: string, right: string): number {
  const leftParts = versionParts(left);
  const rightParts = versionParts(right);
  const max = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < max; index += 1) {
    const diff = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function versionParts(value: string): number[] {
  const core = value.split('-')[0] ?? '';
  return core
    .split('.')
    .map((part) => Number.parseInt(part, 10))
    .map((part) => (Number.isFinite(part) ? part : 0));
}
