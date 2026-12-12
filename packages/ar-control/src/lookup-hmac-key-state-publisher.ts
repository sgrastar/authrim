import {
  buildLookupHmacKeyStateGenerationKey,
  buildLookupHmacKeyStateSnapshotKey,
  signLookupHmacKeyState,
  type LookupHmacKeyClaim,
  type LookupHmacKeySlot,
  type LookupHmacRotationState,
  type LookupHmacWriteMode,
} from '@authrim/ar-lib-core';
import type { ControlEnv } from './types';
import { runtimeRegistryPrivateJwk } from './lookup-registry-publisher';

const PUBLICATION_TTL_SECONDS = 30 * 60;
const REFRESH_WINDOW_SECONDS = 10 * 60;
const MAX_ENVIRONMENTS_PER_RUN = 100;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;

interface RawStateRow {
  environment_id: string;
  row_count: number | null;
  payload_json: string;
  rotation_state: LookupHmacRotationState;
  write_mode: LookupHmacWriteMode;
  current_key_generation: number;
  current_key_id: string;
  current_key_slot: LookupHmacKeySlot;
  current_key_fingerprint: string;
  previous_key_generation: number | null;
  previous_key_id: string | null;
  previous_key_slot: LookupHmacKeySlot | null;
  previous_key_fingerprint: string | null;
}

interface StateRow {
  environment_id: string;
  state_revision: number;
  rotation_state: LookupHmacRotationState;
  write_mode: LookupHmacWriteMode;
  current_key_generation: number;
  current_key_id: string;
  current_key_slot: LookupHmacKeySlot;
  current_key_fingerprint: string;
  previous_key_generation: number | null;
  previous_key_id: string | null;
  previous_key_slot: LookupHmacKeySlot | null;
  previous_key_fingerprint: string | null;
}

interface PublicationRow {
  environment_id: string;
  publication_generation: number;
  state_revision: number;
  state_digest: string;
  snapshot_jws: string;
  issued_at: number;
  expires_at: number;
  status: 'publishing' | 'active';
}

export interface LookupHmacKeyStatePublishResult {
  environmentId: string;
  generation: number;
  stateRevision: number;
  status: 'published' | 'unchanged' | 'resumed';
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function current(row: StateRow): LookupHmacKeyClaim {
  return {
    generation: row.current_key_generation,
    keyId: row.current_key_id,
    slot: row.current_key_slot,
    fingerprint: row.current_key_fingerprint,
  };
}

function previous(row: StateRow): LookupHmacKeyClaim | null {
  const generation = row.previous_key_generation;
  const keyId = row.previous_key_id;
  const slot = row.previous_key_slot;
  const fingerprint = row.previous_key_fingerprint;
  if (generation === null && keyId === null && slot === null && fingerprint === null) return null;
  if (generation === null || keyId === null || slot === null || fingerprint === null) {
    throw new Error('lookup_hmac_key_state_row_invalid');
  }
  return {
    generation,
    keyId,
    slot,
    fingerprint,
  };
}

function stateDigestInput(row: StateRow): string {
  return JSON.stringify({
    stateRevision: row.state_revision,
    rotationState: row.rotation_state,
    writeMode: row.write_mode,
    current: current(row),
    previous: previous(row),
  });
}

export class LookupHmacKeyStatePublisher {
  constructor(
    private readonly env: ControlEnv,
    private readonly now: () => number
  ) {}

  async reconcile(): Promise<LookupHmacKeyStatePublishResult[]> {
    if (!this.env.TENANT_RUNTIME_REGISTRY) {
      throw new Error('lookup_hmac_key_state_store_unavailable');
    }
    const rows = await this.env.CONTROL_DB.prepare(
      `SELECT state.environment_id
         FROM control_key_states state
         LEFT JOIN control_registry_publications publication
           ON publication.environment_id = state.environment_id
          AND publication.publication_kind = 'lookup_hmac_key_state'
          AND publication.subject_key = 'singleton'
        WHERE state.record_kind = 'lookup_hmac_state'
          AND state.state_key = 'singleton'
        ORDER BY CASE
                   WHEN publication.environment_id IS NULL THEN 0
                   WHEN publication.status = 'publishing' THEN 1
                   ELSE 2
                 END,
                 publication.expires_at, state.environment_id
        LIMIT ?`
    )
      .bind(MAX_ENVIRONMENTS_PER_RUN)
      .all<{ environment_id: string }>();
    const results: LookupHmacKeyStatePublishResult[] = [];
    for (const row of rows.results) results.push(await this.publishEnvironment(row.environment_id));
    return results;
  }

  async publishEnvironment(environmentId: string): Promise<LookupHmacKeyStatePublishResult> {
    if (!SAFE_ID.test(environmentId)) throw new Error('lookup_hmac_key_state_environment_invalid');
    const store = this.env.TENANT_RUNTIME_REGISTRY;
    if (!store) throw new Error('lookup_hmac_key_state_store_unavailable');
    const desired = await this.state(environmentId);
    if (!desired) throw new Error('lookup_hmac_key_state_not_found');
    const now = this.now();
    const existing = await this.publication(environmentId);
    const digest = await sha256(stateDigestInput(desired));
    if (
      existing?.status === 'publishing' &&
      existing.state_revision === desired.state_revision &&
      existing.state_digest === digest &&
      existing.expires_at > now + REFRESH_WINDOW_SECONDS
    ) {
      await this.publishPrepared(existing, store);
      return {
        environmentId,
        generation: existing.publication_generation,
        stateRevision: existing.state_revision,
        status: 'resumed',
      };
    }
    if (
      existing?.status === 'active' &&
      existing.state_revision === desired.state_revision &&
      existing.state_digest === digest &&
      existing.expires_at > now + REFRESH_WINDOW_SECONDS
    ) {
      if (!(await this.isReflected(existing, store))) {
        await this.publishPrepared(existing, store);
        return {
          environmentId,
          generation: existing.publication_generation,
          stateRevision: existing.state_revision,
          status: 'resumed',
        };
      }
      return {
        environmentId,
        generation: existing.publication_generation,
        stateRevision: existing.state_revision,
        status: 'unchanged',
      };
    }
    const generation = (existing?.publication_generation ?? 0) + 1;
    const issuedAt = now;
    const expiresAt = now + PUBLICATION_TTL_SECONDS;
    const snapshot = await signLookupHmacKeyState({
      state: {
        environmentId,
        generation,
        issuedAt,
        expiresAt,
        rotationState: desired.rotation_state,
        writeMode: desired.write_mode,
        current: current(desired),
        previous: previous(desired),
      },
      privateJwk: runtimeRegistryPrivateJwk(this.env),
    });
    const objectKey = buildLookupHmacKeyStateSnapshotKey(environmentId);
    const signingKeyId = this.env.TENANT_RUNTIME_REGISTRY_SIGNING_KEY_ID ?? null;
    if (existing) {
      const updated = await this.env.CONTROL_DB.prepare(
        `UPDATE control_registry_publications
            SET generation = ?, secondary_generation = ?, content_digest = ?,
                registry_object_key = ?, signing_key_id = ?,
                snapshot_jws = ?, issued_at = ?, expires_at = ?, status = 'publishing',
                updated_at = ?
          WHERE environment_id = ?
            AND publication_kind = 'lookup_hmac_key_state'
            AND subject_key = 'singleton'
            AND generation = ?
            AND status = ?`
      )
        .bind(
          generation,
          desired.state_revision,
          digest,
          objectKey,
          signingKeyId,
          snapshot,
          issuedAt,
          expiresAt,
          now,
          environmentId,
          existing.publication_generation,
          existing.status
        )
        .run();
      if ((updated.meta.changes ?? 0) !== 1) {
        throw new Error('lookup_hmac_key_state_publication_stale');
      }
    } else {
      const inserted = await this.env.CONTROL_DB.prepare(
        `INSERT INTO control_registry_publications (
           environment_id, publication_kind, subject_key, generation, secondary_generation,
           status, registry_object_key, content_digest, snapshot_jws, signing_key_id,
           issued_at, expires_at, updated_at
         ) VALUES (?, 'lookup_hmac_key_state', 'singleton', ?, ?, 'publishing', ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(environment_id, publication_kind, subject_key) DO NOTHING`
      )
        .bind(
          environmentId,
          generation,
          desired.state_revision,
          objectKey,
          digest,
          snapshot,
          signingKeyId,
          issuedAt,
          expiresAt,
          now
        )
        .run();
      if ((inserted.meta.changes ?? 0) !== 1) {
        throw new Error('lookup_hmac_key_state_publication_stale');
      }
    }
    const prepared = await this.publication(environmentId);
    if (!prepared) throw new Error('lookup_hmac_key_state_publication_prepare_failed');
    await this.publishPrepared(prepared, store);
    return {
      environmentId,
      generation: prepared.publication_generation,
      stateRevision: prepared.state_revision,
      status: 'published',
    };
  }

  private async state(environmentId: string): Promise<StateRow | null> {
    const row = await this.env.CONTROL_DB.prepare(
      `SELECT environment_id, row_count, payload_json,
              state AS rotation_state, write_mode,
              key_generation AS current_key_generation,
              key_id AS current_key_id,
              slot AS current_key_slot,
              key_fingerprint AS current_key_fingerprint,
              secondary_key_generation AS previous_key_generation,
              secondary_key_id AS previous_key_id,
              secondary_slot AS previous_key_slot,
              secondary_key_fingerprint AS previous_key_fingerprint
         FROM control_key_states
        WHERE environment_id = ?
          AND record_kind = 'lookup_hmac_state'
          AND state_key = 'singleton'`
    )
      .bind(environmentId)
      .first<RawStateRow>();
    if (!row) return null;
    let stateRevision = row.row_count !== null ? Number(row.row_count) : null;
    if (stateRevision === null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.payload_json) as unknown;
      } catch {
        throw new Error('lookup_hmac_key_state_row_invalid');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('lookup_hmac_key_state_row_invalid');
      }
      const candidate = (parsed as { stateRevision?: unknown }).stateRevision;
      stateRevision = candidate === undefined ? 1 : Number(candidate);
    }
    if (!Number.isSafeInteger(stateRevision) || stateRevision < 1) {
      throw new Error('lookup_hmac_key_state_row_invalid');
    }
    return {
      environment_id: row.environment_id,
      state_revision: stateRevision,
      rotation_state: row.rotation_state,
      write_mode: row.write_mode,
      current_key_generation: row.current_key_generation,
      current_key_id: row.current_key_id,
      current_key_slot: row.current_key_slot,
      current_key_fingerprint: row.current_key_fingerprint,
      previous_key_generation: row.previous_key_generation,
      previous_key_id: row.previous_key_id,
      previous_key_slot: row.previous_key_slot,
      previous_key_fingerprint: row.previous_key_fingerprint,
    };
  }

  private async publication(environmentId: string): Promise<PublicationRow | null> {
    return this.env.CONTROL_DB.prepare(
      `SELECT environment_id,
              generation AS publication_generation,
              secondary_generation AS state_revision,
              content_digest AS state_digest,
              snapshot_jws, issued_at, expires_at, status
         FROM control_registry_publications
        WHERE environment_id = ?
          AND publication_kind = 'lookup_hmac_key_state'
          AND subject_key = 'singleton'`
    )
      .bind(environmentId)
      .first<PublicationRow>();
  }

  private async publishPrepared(state: PublicationRow, store: KVNamespace): Promise<void> {
    await store.put(buildLookupHmacKeyStateSnapshotKey(state.environment_id), state.snapshot_jws);
    await store.put(
      buildLookupHmacKeyStateGenerationKey(state.environment_id),
      String(state.publication_generation)
    );
    if (!(await this.isReflected(state, store))) {
      throw new Error('lookup_hmac_key_state_publication_reflection_failed');
    }
    const now = this.now();
    const completed = await this.env.CONTROL_DB.prepare(
      `UPDATE control_registry_publications
          SET status = 'active', published_at = ?, updated_at = ?
        WHERE environment_id = ?
          AND publication_kind = 'lookup_hmac_key_state'
          AND subject_key = 'singleton'
          AND generation = ?
          AND secondary_generation = ?
          AND status = 'publishing'
          AND snapshot_jws = ?`
    )
      .bind(
        now,
        now,
        state.environment_id,
        state.publication_generation,
        state.state_revision,
        state.snapshot_jws
      )
      .run();
    if ((completed.meta.changes ?? 0) !== 1) {
      const adopted = await this.publication(state.environment_id);
      if (
        adopted?.status === 'active' &&
        adopted.publication_generation === state.publication_generation &&
        adopted.state_revision === state.state_revision &&
        adopted.snapshot_jws === state.snapshot_jws
      ) {
        return;
      }
      throw new Error('lookup_hmac_key_state_publication_stale');
    }
  }

  private async isReflected(state: PublicationRow, store: KVNamespace): Promise<boolean> {
    const [snapshot, generation] = await Promise.all([
      store.get(buildLookupHmacKeyStateSnapshotKey(state.environment_id)),
      store.get(buildLookupHmacKeyStateGenerationKey(state.environment_id)),
    ]);
    return snapshot === state.snapshot_jws && generation === String(state.publication_generation);
  }
}
