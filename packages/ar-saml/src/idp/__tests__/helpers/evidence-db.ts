/**
 * A real SQLite database with the D1 core schema (the repository's migrations), holding one
 * person and their assurance evidence, so an IAL read runs the production query against the
 * production columns. Counts the reads of the evidence table.
 */
import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import type { DatabaseAdapter } from '@authrim/ar-lib-core';

type SqlValue = string | number | null;

/** The part of node:sqlite this uses (the package's Node typings predate the module). */
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: SqlValue[]): unknown[];
    get(...params: SqlValue[]): unknown;
    run(...params: SqlValue[]): { changes: number | bigint };
  };
}

const MIGRATIONS = new URL('../../../../../../migrations/core/d1/', import.meta.url);

/** What the migrations' portable tokens render to on SQLite (ar-lib-core migrations/sql-portability). */
function renderForSqlite(sql: string): string {
  return sql
    .replaceAll(
      '__AUTHRIM_NOW_PRECISE_EPOCH_MILLISECONDS__',
      "(CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))"
    )
    .replaceAll('__AUTHRIM_NOW_EPOCH_MILLISECONDS__', '(unixepoch() * 1000)')
    .replaceAll('__AUTHRIM_NOW_EPOCH_SECONDS__', 'unixepoch()');
}

const values = (params: unknown[] = []) =>
  params.map((value): SqlValue => (value === undefined ? null : (value as SqlValue)));

export const EVIDENCE_TENANT = 'tenant-a';
export const EVIDENCE_USER = 'user-1';

export interface EvidenceDb {
  db: SqliteDatabase;
  adapter: DatabaseAdapter;
  /** How many times the evidence table was queried since the last reset. */
  evidenceReads(): number;
  resetReads(): void;
  /** Make every read of the evidence table fail with this error (null: stop failing). */
  failEvidenceReads(error: Error | null): void;
  clearEvidence(): void;
  /** Delete the SP trust rows, the release consent records and the withdrawal generations. */
  clearConsent(): void;
  /** Mark an SP trusted (or skipping authorization consent) in the tenant's trust policies. */
  trustSP(
    spEntityId: string,
    flags?: { trusted?: boolean; skipAuthorizationConsent?: boolean }
  ): void;
  /** A person's current release decision on an SP, as the consent screen would have written it. */
  saveReleaseDecision(input: {
    spEntityId: string;
    userId?: string;
    presented: string[];
    approved: string[];
    declined?: string[];
    mode?: 'once' | 'every_time' | 'when_items_change';
    basis?: 'user' | 'trust' | 'not_asked';
    refused?: boolean;
    revision?: number;
    generation?: number;
  }): void;
  /** Withdraw: the person's generation for an SP (what a withdrawal moves). */
  setReleaseGeneration(spEntityId: string, generation: number, userId?: string): void;
  /** The current decision row (or null). */
  releaseDecision(spEntityId: string, userId?: string): { decision_revision: number } | null;
  addEvidence(
    id: string,
    level: string,
    overrides?: Partial<{
      framework: string | null;
      verified_at: number | null;
      expires_at: number | null;
      revoked_at: number | null;
    }>
  ): void;
}

export async function createEvidenceDb(userId: string = EVIDENCE_USER): Promise<EvidenceDb> {
  const { DatabaseSync } = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (path: string) => SqliteDatabase;
  };
  const db = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(MIGRATIONS)) {
    db.exec(sql);
  }
  let reads = 0;
  let evidenceError: Error | null = null;
  const adapter = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('subject_verifications') || sql.includes('assurance_evidence')) {
        reads += 1;
        if (evidenceError) throw evidenceError;
      }
      return db.prepare(sql).all(...values(params));
    },
    async queryOne(sql: string, params?: unknown[]) {
      if (sql.includes('subject_verifications') || sql.includes('assurance_evidence')) {
        reads += 1;
        if (evidenceError) throw evidenceError;
      }
      return db.prepare(sql).get(...values(params)) ?? null;
    },
    async execute(sql: string, params?: unknown[]) {
      return {
        success: true,
        rowsAffected: Number(db.prepare(sql).run(...values(params)).changes),
      };
    },
    async batch(statements: Array<{ sql: string; params?: unknown[] }>) {
      return statements.map((s) => ({
        success: true,
        rowsAffected: Number(db.prepare(s.sql).run(...values(s.params)).changes),
      }));
    },
    async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      return fn(adapter);
    },
  } as unknown as DatabaseAdapter;

  db.prepare(
    `INSERT INTO identity_subjects (id, tenant_id, subject_type, created_at, updated_at)
     VALUES (?, ?, 'person', 1, 1)`
  ).run(`subject:${userId}`, EVIDENCE_TENANT);
  db.prepare(
    `INSERT INTO identity_accounts
       (id, tenant_id, account_type, user_id, primary_subject_id, created_at, updated_at)
     VALUES (?, ?, 'user', ?, ?, 1, 1)`
  ).run(`account:${userId}`, EVIDENCE_TENANT, userId, `subject:${userId}`);

  return {
    db,
    adapter,
    evidenceReads: () => reads,
    resetReads: () => {
      reads = 0;
    },
    failEvidenceReads: (error) => {
      evidenceError = error;
    },
    clearEvidence: () => {
      db.exec("DELETE FROM subject_verifications WHERE record_kind = 'assurance_evidence'");
    },
    clearConsent: () => {
      db.exec(
        "DELETE FROM external_identity_providers WHERE provider_type = 'saml_sp'; DELETE FROM protocol_release_consents WHERE protocol = 'saml';"
      );
    },
    trustSP(spEntityId, flags = {}) {
      const trustPolicyJson = JSON.stringify({
        first_party: 0,
        trusted: flags.trusted ? 1 : 0,
        skip_authorization_consent: flags.skipAuthorizationConsent ? 1 : 0,
        is_active: 1,
      });
      db.prepare(
        `INSERT INTO external_identity_providers
           (id, tenant_id, protocol, name, provider_type, entity_id, config_json, trust_policy_json, enabled, created_at, updated_at)
         VALUES (?, ?, 'saml_sp', 'Trust', 'saml_sp', ?, ?, ?, 1, 1, 1)
         ON CONFLICT (id) DO UPDATE SET trust_policy_json = excluded.trust_policy_json`
      ).run(
        `trust:${spEntityId}`,
        EVIDENCE_TENANT,
        spEntityId,
        JSON.stringify({ entityId: spEntityId }),
        trustPolicyJson
      );
    },
    saveReleaseDecision(input) {
      const json = (names: string[]) => JSON.stringify([...names].sort());
      const targetUser = input.userId ?? userId;
      const status = input.refused ? 'refused' : 'active';
      const generation = input.generation ?? 0;
      db.prepare(
        `INSERT INTO protocol_release_consents
           (id, tenant_id, protocol, user_id, target_id, status, presented_json, approved_json,
            declined_json, release_mode, release_basis, refused, decision_revision,
            consent_generation, revocation_generation, decided_at, created_at, updated_at)
         VALUES (?, ?, 'saml', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1)
         ON CONFLICT (tenant_id, protocol, user_id, target_id) DO UPDATE SET
           status = excluded.status,
           presented_json = excluded.presented_json,
           approved_json = excluded.approved_json,
           declined_json = excluded.declined_json,
           release_mode = excluded.release_mode,
           release_basis = excluded.release_basis,
           refused = excluded.refused,
           decision_revision = excluded.decision_revision,
           consent_generation = excluded.consent_generation,
           revocation_generation = excluded.revocation_generation,
           decided_at = excluded.decided_at,
           updated_at = excluded.updated_at`
      ).run(
        `prc:${targetUser}:${input.spEntityId}`,
        EVIDENCE_TENANT,
        targetUser,
        input.spEntityId,
        status,
        json(input.presented),
        json(input.approved),
        json(input.declined ?? []),
        input.mode ?? 'once',
        input.basis ?? 'user',
        input.refused ? 1 : 0,
        input.revision ?? 1,
        generation,
        generation
      );
    },
    setReleaseGeneration(spEntityId, generation, forUser) {
      const targetUser = forUser ?? userId;
      db.prepare(
        `INSERT INTO protocol_release_consents
           (id, tenant_id, protocol, user_id, target_id, status, revocation_generation, revoked_at, created_at, updated_at)
         VALUES (?, ?, 'saml', ?, ?, 'revoked', ?, 1, 1, 1)
         ON CONFLICT (tenant_id, protocol, user_id, target_id) DO UPDATE SET
           status = 'revoked',
           revocation_generation = excluded.revocation_generation,
           revoked_at = 1,
           updated_at = 1`
      ).run(`prc:${targetUser}:${spEntityId}`, EVIDENCE_TENANT, targetUser, spEntityId, generation);
    },
    releaseDecision(spEntityId, forUser) {
      return (
        (db
          .prepare(
            `SELECT decision_revision FROM protocol_release_consents
              WHERE tenant_id = ? AND protocol = 'saml' AND user_id = ? AND target_id = ?
                AND status IN ('active', 'refused')`
          )
          .get(EVIDENCE_TENANT, forUser ?? userId, spEntityId) as
          | { decision_revision: number }
          | undefined) ?? null
      );
    },
    addEvidence(id, level, overrides = {}) {
      const row = {
        framework: 'nist_800_63',
        verified_at: Date.now() - 86_400_000,
        expires_at: null,
        revoked_at: null,
        ...overrides,
      };
      db.prepare(
        `INSERT INTO subject_verifications
           (id, record_kind, tenant_id, subject_id, evidence_type, assurance_framework,
            assurance_level, verified_at, expires_at, revoked_at, created_at, updated_at)
         VALUES (?, 'assurance_evidence', ?, ?, 'admin_attestation', ?, ?, ?, ?, ?, 1, 1)`
      ).run(
        id,
        EVIDENCE_TENANT,
        `subject:${userId}`,
        row.framework,
        level,
        row.verified_at === null ? null : String(row.verified_at),
        row.expires_at === null ? null : String(row.expires_at),
        row.revoked_at
      );
    },
  };
}
