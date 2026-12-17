/**
 * The relying parties a browser session has issued tokens to, and the alias from the `sid` an ID
 * token carries to its session, on PostgreSQL. Logout reads both: the alias to find the session an
 * RP names, the records to tell every RP of the session that it has ended.
 *
 * A registration is one statement: the client's record, the expiry of the session's other records
 * and the alias are written together or not at all, and an alias that already names another live
 * session aborts the whole statement. Records live until the longest possible session has ended,
 * plus a day (a logout reads them after its answer), exactly as the Cloudflare store keeps them.
 */
import { createHash, randomUUID } from 'node:crypto';
import { SESSION_MAX_TTL_DEFINITION } from '@authrim/ar-lib-core/services/session-ttl';
import type { SessionClientsPort } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import type { SessionClientRecord } from '@authrim/ar-lib-core/durable-objects/SessionClientStore';
import type { PostgresQueryClient } from './postgres-transient-state';

const TABLE = 'authrim_aws_session_clients';
const TRANSIENT_TABLE = 'authrim_aws_transient_state';
const ALIAS_KIND = 'oidc_sid_alias';
const DB_NOW_MS = 'floor(extract(epoch from clock_timestamp()) * 1000)::bigint';
const TENANT_ID_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/u;
const MAX_VALUE_LENGTH = 512;
const PURGE_BATCH = 100;
const MAX_PRUNE_LIMIT = 10_000;

/**
 * How long records are kept after the last registration (milliseconds): the highest value
 * session.max_ttl accepts, not the tenant's (a tenant may raise it while sessions are live), plus a
 * day for a logout made just before a session's expiry.
 */
export const SESSION_CLIENT_RETENTION_MS = SESSION_MAX_TTL_DEFINITION.maxMs + 24 * 60 * 60 * 1000;

export const OIDC_SID_ALIAS_MISMATCH = 'session_client_store_oidc_sid_alias_mismatch';

type RecordRow = {
  tenant_id: string;
  session_id: string;
  client_id: string;
  record_id: string;
  oidc_sid: string | null;
  oidc_sub: string | null;
  first_token_at: string | number;
  last_token_at: string | number;
  last_seen_at: string | number | null;
};

function assertTenantId(tenantId: string): void {
  if (typeof tenantId !== 'string' || !TENANT_ID_PATTERN.test(tenantId)) {
    throw new Error('session_client_store_missing_tenant_id');
  }
}

/** The Cloudflare store's rule (trimmed, not empty), plus a length and control-character bound. */
function required(value: unknown, field: string): string {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (!normalized || normalized.length > MAX_VALUE_LENGTH) {
    throw new Error(`session_client_store_missing_${field}`);
  }
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    if (code < 32 || code === 127) throw new Error(`session_client_store_missing_${field}`);
  }
  return normalized;
}

function optional(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  return required(value, field);
}

/** The alias row's id: the tenant and the sid, hashed (the sid is RP-facing, not a secret). */
export function oidcSidAliasId(tenantId: string, oidcSid: string): string {
  return createHash('sha256').update(`${tenantId}:${oidcSid}`, 'utf8').digest('hex');
}

function asSeconds(value: string | number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('Invalid session client time');
  return parsed;
}

function toRecord(row: RecordRow): SessionClientRecord {
  return {
    id: row.record_id,
    tenant_id: row.tenant_id,
    session_id: row.session_id,
    client_id: row.client_id,
    ...(row.oidc_sid ? { oidc_sid: row.oidc_sid } : {}),
    ...(row.oidc_sub ? { oidc_sub: row.oidc_sub } : {}),
    first_token_at: asSeconds(row.first_token_at),
    last_token_at: asSeconds(row.last_token_at),
    last_seen_at: row.last_seen_at === null ? null : asSeconds(row.last_seen_at),
  };
}

const RECORD_COLUMNS =
  'tenant_id, session_id, client_id, record_id, oidc_sid, oidc_sub, ' +
  'first_token_at, last_token_at, last_seen_at';

export class PostgresSessionClientStore implements SessionClientsPort {
  constructor(private readonly db: PostgresQueryClient) {}

  async register(input: {
    tenantId: string;
    sessionId: string;
    clientId: string;
    oidcSid?: string;
    oidcSub?: string;
  }): Promise<SessionClientRecord> {
    assertTenantId(input.tenantId);
    const sessionId = required(input.sessionId, 'session_id');
    const clientId = required(input.clientId, 'client_id');
    const oidcSid = optional(input.oidcSid, 'oidc_sid');
    const oidcSub = optional(input.oidcSub, 'oidc_sub');
    const aliasId = oidcSid === null ? null : oidcSidAliasId(input.tenantId, oidcSid);
    // One clock reading for the whole statement. In the client upsert an earlier row "expired"
    // when its expiry is not after this reading (EXCLUDED.expires_at_ms - retention): it is then
    // replaced, as an instance the Cloudflare store had already removed. The alias upsert only
    // takes over an alias of the same session or an expired one; otherwise the final cast fails
    // and the statement, with everything it wrote, is rolled back.
    let rows: RecordRow[];
    try {
      rows = (
        await this.db.query<RecordRow & { alias_check: number }>(
          `/* aws-session-clients:register */
           WITH clock AS (SELECT ${DB_NOW_MS} AS now_ms),
           client AS (
             INSERT INTO ${TABLE} AS current
               (tenant_id, session_id, client_id, record_id, oidc_sid, oidc_sub,
                first_token_at, last_token_at, last_seen_at, expires_at_ms)
             SELECT $1, $2, $3, $4, $5, $6, now_ms / 1000, now_ms / 1000, NULL, now_ms + $7::bigint
               FROM clock
             ON CONFLICT (tenant_id, session_id, client_id) DO UPDATE SET
               record_id = CASE WHEN current.expires_at_ms <= EXCLUDED.expires_at_ms - $7::bigint
                 THEN EXCLUDED.record_id ELSE current.record_id END,
               oidc_sid = CASE WHEN current.expires_at_ms <= EXCLUDED.expires_at_ms - $7::bigint
                 THEN EXCLUDED.oidc_sid ELSE COALESCE(EXCLUDED.oidc_sid, current.oidc_sid) END,
               oidc_sub = CASE WHEN current.expires_at_ms <= EXCLUDED.expires_at_ms - $7::bigint
                 THEN EXCLUDED.oidc_sub ELSE COALESCE(EXCLUDED.oidc_sub, current.oidc_sub) END,
               first_token_at = CASE WHEN current.expires_at_ms <= EXCLUDED.expires_at_ms - $7::bigint
                 THEN EXCLUDED.first_token_at ELSE current.first_token_at END,
               last_token_at = CASE WHEN current.expires_at_ms <= EXCLUDED.expires_at_ms - $7::bigint
                 THEN EXCLUDED.last_token_at
                 ELSE GREATEST(current.last_token_at, EXCLUDED.last_token_at) END,
               last_seen_at = CASE WHEN current.expires_at_ms <= EXCLUDED.expires_at_ms - $7::bigint
                 THEN NULL ELSE current.last_seen_at END,
               expires_at_ms = GREATEST(current.expires_at_ms, EXCLUDED.expires_at_ms)
             RETURNING ${RECORD_COLUMNS}
           ),
           others AS (
             UPDATE ${TABLE} SET expires_at_ms = (SELECT now_ms FROM clock) + $7::bigint
              WHERE tenant_id = $1 AND session_id = $2 AND client_id <> $3
                AND expires_at_ms > (SELECT now_ms FROM clock)
                AND expires_at_ms < (SELECT now_ms FROM clock) + $7::bigint
             RETURNING client_id
           ),
           alias AS (
             INSERT INTO ${TRANSIENT_TABLE} AS current
               (tenant_id, kind, id, payload, created_at_ms, expires_at_ms)
             SELECT $1, '${ALIAS_KIND}', $8::text, jsonb_build_object('sessionId', $2::text),
                    now_ms, now_ms + $7::bigint
               FROM clock WHERE $8::text IS NOT NULL
             ON CONFLICT (tenant_id, kind, id) DO UPDATE SET
               payload = EXCLUDED.payload,
               created_at_ms = CASE WHEN current.expires_at_ms <= EXCLUDED.created_at_ms
                 THEN EXCLUDED.created_at_ms ELSE current.created_at_ms END,
               expires_at_ms = GREATEST(current.expires_at_ms, EXCLUDED.expires_at_ms)
             WHERE current.payload->>'sessionId' = $2::text
                OR current.expires_at_ms <= EXCLUDED.created_at_ms
             RETURNING id
           )
           SELECT ${RECORD_COLUMNS},
                  CAST(CASE WHEN $8::text IS NULL OR EXISTS (SELECT 1 FROM alias)
                            THEN '0' ELSE '${OIDC_SID_ALIAS_MISMATCH}' END AS integer) AS alias_check
             FROM client`,
          [
            input.tenantId,
            sessionId,
            clientId,
            randomUUID(),
            oidcSid,
            oidcSub,
            SESSION_CLIENT_RETENTION_MS,
            aliasId,
          ]
        )
      ).rows;
    } catch (error) {
      if (error instanceof Error && error.message.includes(OIDC_SID_ALIAS_MISMATCH)) {
        throw new Error(OIDC_SID_ALIAS_MISMATCH);
      }
      throw error;
    }
    const row = rows[0];
    if (!row) throw new Error('session_client_store_write_unconfirmed');
    return toRecord(row);
  }

  async list(input: { tenantId: string; sessionId: string }): Promise<SessionClientRecord[]> {
    assertTenantId(input.tenantId);
    const sessionId = required(input.sessionId, 'session_id');
    const result = await this.db.query<RecordRow>(
      `/* aws-session-clients:list */
       SELECT ${RECORD_COLUMNS} FROM ${TABLE}
        WHERE tenant_id = $1 AND session_id = $2 AND expires_at_ms > ${DB_NOW_MS}
        ORDER BY first_token_at, client_id`,
      [input.tenantId, sessionId]
    );
    return result.rows.map(toRecord);
  }

  async resolveOidcSid(input: { tenantId: string; oidcSid: string }): Promise<string | null> {
    assertTenantId(input.tenantId);
    const oidcSid = required(input.oidcSid, 'oidc_sid');
    const result = await this.db.query<{ session_id: string | null }>(
      `/* aws-session-clients:resolve-sid */
       SELECT payload->>'sessionId' AS session_id FROM ${TRANSIENT_TABLE}
        WHERE tenant_id = $1 AND kind = '${ALIAS_KIND}' AND id = $2
          AND expires_at_ms > ${DB_NOW_MS}`,
      [input.tenantId, oidcSidAliasId(input.tenantId, oidcSid)]
    );
    const sessionId = result.rows[0]?.session_id;
    return typeof sessionId === 'string' && sessionId !== '' ? sessionId : null;
  }

  /**
   * Removes the sessions' records, then the aliases the records named, each only while it still
   * names that session. Never throws: what a failed removal leaves expires.
   */
  async purgeEndedSessions(input: {
    tenantId: string;
    sessionIds: readonly string[];
  }): Promise<void> {
    try {
      assertTenantId(input.tenantId);
      const sessionIds = [...new Set(input.sessionIds.map((id) => required(id, 'session_id')))];
      for (let offset = 0; offset < sessionIds.length; offset += PURGE_BATCH) {
        const batch = sessionIds.slice(offset, offset + PURGE_BATCH);
        const removed = await this.db.query<{ session_id: string; oidc_sid: string | null }>(
          `/* aws-session-clients:purge */
           DELETE FROM ${TABLE} WHERE tenant_id = $1 AND session_id = ANY($2::text[])
           RETURNING session_id, oidc_sid`,
          [input.tenantId, batch]
        );
        const aliases = new Map<string, string>();
        for (const row of removed.rows) {
          if (row.oidc_sid)
            aliases.set(oidcSidAliasId(input.tenantId, row.oidc_sid), row.session_id);
        }
        if (aliases.size === 0) continue;
        await this.db.query(
          `/* aws-session-clients:purge-aliases */
           DELETE FROM ${TRANSIENT_TABLE} AS alias
            USING unnest($2::text[], $3::text[]) AS target(id, session_id)
            WHERE alias.tenant_id = $1 AND alias.kind = '${ALIAS_KIND}'
              AND alias.id = target.id AND alias.payload->>'sessionId' = target.session_id`,
          [input.tenantId, [...aliases.keys()], [...aliases.values()]]
        );
      }
    } catch {
      // Records and aliases left behind expire with their retention.
    }
  }

  /** Removes up to `limit` expired records (the maintenance task's bounded clean-up). */
  async pruneExpired(limit = 1000): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PRUNE_LIMIT) {
      throw new Error('Invalid session client prune limit');
    }
    // The outer expiry test is evaluated again on a row a concurrent registration has just
    // extended (READ COMMITTED re-checks updated rows), so a live record is never removed.
    const result = await this.db.query<{ client_id: string }>(
      `/* aws-session-clients:prune */
       DELETE FROM ${TABLE}
        WHERE (tenant_id, session_id, client_id) IN (
          SELECT tenant_id, session_id, client_id FROM ${TABLE}
           WHERE expires_at_ms <= ${DB_NOW_MS}
           ORDER BY expires_at_ms LIMIT $1
        ) AND expires_at_ms <= ${DB_NOW_MS}
       RETURNING client_id`,
      [limit]
    );
    return result.rowCount ?? result.rows.length;
  }
}
