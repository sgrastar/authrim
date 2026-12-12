import type { DatabaseAdapter } from '../../db/adapter';
import type { TenantBackupLease } from './operation-store';
import type { TenantBundleKeyEnvelope } from './bundle-key-envelope';
import {
  openTenantBackupContentKey,
  type TenantBackupKeyHandoffContext,
} from './operation-key-handoff';

type Database = Pick<DatabaseAdapter, 'queryOne' | 'execute'> &
  Partial<Pick<DatabaseAdapter, 'query'>>;

interface KeyRow {
  id: string;
  tenant_id: string;
  operation_id: string;
  input_upload_id: string | null;
  request_digest: string;
  encryption_key_id: string;
  private_ciphertext: string;
  created_at: number;
  submit_expires_at: number;
  key_expires_at: number;
  state: 'pending' | 'accepted';
  envelope: string | null;
  handoff: string | null;
  accepted_at: number | null;
}

interface BoundInputRef {
  upload_id: string;
}

const SUBMIT_MS = 10 * 60_000;
const KEY_MS = 24 * 60 * 60_000;
const CAS_ATTEMPTS = 12;

function fail(): never {
  throw new Error('backup_operation_key_unavailable');
}
function time(now: number) {
  if (!Number.isSafeInteger(now) || now < 0 || now > Number.MAX_SAFE_INTEGER - KEY_MS) fail();
}
function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
function bytes(value: string): Uint8Array<ArrayBuffer> {
  if (!value || value.length > 20000 || !/^(?:[a-f0-9]{2})+$/.test(value)) fail();
  return Uint8Array.from(value.match(/../g) ?? fail(), (b) => parseInt(b, 16));
}
function context(row: KeyRow): TenantBackupKeyHandoffContext {
  const value: TenantBackupKeyHandoffContext = {
    tenantId: row.tenant_id,
    operationId: row.operation_id,
    requestDigest: row.request_digest,
    challengeId: row.id,
    expiresAt: row.key_expires_at,
  };
  if (row.input_upload_id) value.inputId = row.input_upload_id;
  return value;
}
function aad(row: KeyRow): Uint8Array<ArrayBuffer> {
  return new Uint8Array(
    new TextEncoder().encode(
      JSON.stringify([
        'authrim-backup-private-key-v1',
        context(row),
        row.encryption_key_id,
        row.created_at,
        row.submit_expires_at,
      ])
    )
  );
}
function parseHandoffs(raw: string | null | undefined): KeyRow[] {
  try {
    const parsed = JSON.parse(raw ?? '[]') as unknown;
    return Array.isArray(parsed) ? (parsed as KeyRow[]) : fail();
  } catch {
    return fail();
  }
}
function parseInputs(raw: string | null | undefined): BoundInputRef[] {
  try {
    const parsed = JSON.parse(raw ?? '[]') as unknown;
    return Array.isArray(parsed) ? (parsed as BoundInputRef[]) : fail();
  } catch {
    return fail();
  }
}
function countActiveHandoffs(handoffs: readonly KeyRow[], now: number): number {
  return handoffs.filter(
    (k) => k.key_expires_at > now && (k.state === 'accepted' || k.submit_expires_at > now)
  ).length;
}

/** The caller supplies a dedicated wrapping key from trusted environment configuration. */
export class TenantBackupOperationKeyStore {
  constructor(
    private readonly db: Database,
    private readonly wrapping: { id: string; key: CryptoKey }
  ) {
    if (
      !wrapping.id ||
      wrapping.key.algorithm.name !== 'AES-GCM' ||
      (wrapping.key.algorithm as { length?: number }).length !== 256
    )
      fail();
  }

  async issue(
    tenantId: string,
    operationId: string,
    actorId: string,
    now: number,
    inputId?: string
  ) {
    time(now);
    const op = await this.db.queryOne<{
      request_digest: string;
      kind: 'export' | 'import';
      inputs_json: string;
      key_handoffs_json: string;
    }>(
      `SELECT request_digest,kind,inputs_json,key_handoffs_json
       FROM tenant_backup_operations
       WHERE tenant_id=? AND id=? AND created_by=? AND state IN ('queued','waiting') AND updated_at<=?`,
      [tenantId, operationId, actorId, now]
    );
    if (!op) fail();
    if (inputId && !/^[A-Za-z0-9_.:-]{1,256}$/.test(inputId)) fail();
    if (op.kind === 'export' ? inputId !== undefined : inputId === undefined) fail();
    if (inputId) {
      const inputs = parseInputs(op.inputs_json);
      if (!inputs.some((entry) => entry.upload_id === inputId)) fail();
    }
    if (countActiveHandoffs(parseHandoffs(op.key_handoffs_json), now) >= 32) fail();

    const pair = (await crypto.subtle.generateKey(
      {
        name: 'RSA-OAEP',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['encrypt', 'decrypt']
    )) as { publicKey: CryptoKey; privateKey: CryptoKey };
    const row: KeyRow = {
      id: crypto.randomUUID(),
      tenant_id: tenantId,
      operation_id: operationId,
      input_upload_id: inputId ?? null,
      request_digest: op.request_digest,
      encryption_key_id: this.wrapping.id,
      private_ciphertext: '',
      created_at: now,
      submit_expires_at: now + SUBMIT_MS,
      key_expires_at: now + KEY_MS,
      state: 'pending',
      envelope: null,
      handoff: null,
      accepted_at: null,
    };
    const exported = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
    if (!(exported instanceof ArrayBuffer)) fail();
    const raw = new Uint8Array(exported);
    try {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv, additionalData: aad(row) },
          this.wrapping.key,
          raw
        )
      );
      row.private_ciphertext = hex(iv) + hex(sealed);
    } finally {
      raw.fill(0);
    }

    let saved = false;
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const current = await this.db.queryOne<{ key_handoffs_json: string }>(
        `SELECT key_handoffs_json FROM tenant_backup_operations
         WHERE tenant_id=? AND id=? AND created_by=? AND request_digest=?
           AND state IN ('queued','waiting') AND updated_at<=?`,
        [tenantId, operationId, actorId, row.request_digest, now]
      );
      if (!current) fail();
      const handoffs = parseHandoffs(current.key_handoffs_json);
      if (countActiveHandoffs(handoffs, now) >= 32) fail();
      const nextJson = JSON.stringify([...handoffs, row]);
      const updated = await this.db.queryOne<{ id: string }>(
        `UPDATE tenant_backup_operations
         SET key_handoffs_json=?
         WHERE tenant_id=? AND id=? AND created_by=? AND request_digest=?
           AND state IN ('queued','waiting') AND updated_at<=?
           AND key_handoffs_json=? RETURNING id`,
        [
          nextJson,
          tenantId,
          operationId,
          actorId,
          row.request_digest,
          now,
          current.key_handoffs_json,
        ]
      );
      if (updated) {
        saved = true;
        break;
      }
    }
    if (!saved) fail();
    return {
      publicKey: (await crypto.subtle.exportKey('jwk', pair.publicKey)) as {
        kty: string;
        n: string;
        e: string;
        alg?: string;
        ext?: boolean;
        key_ops?: string[];
      },
      context: context(row),
      submitExpiresAt: row.submit_expires_at,
    };
  }

  private async privateKey(row: KeyRow): Promise<CryptoKey> {
    let raw: Uint8Array<ArrayBuffer> | undefined;
    try {
      if (row.encryption_key_id !== this.wrapping.id) fail();
      const sealed = bytes(row.private_ciphertext);
      raw = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: sealed.slice(0, 12), additionalData: aad(row) },
          this.wrapping.key,
          sealed.slice(12)
        )
      );
      return await crypto.subtle.importKey(
        'pkcs8',
        raw,
        { name: 'RSA-OAEP', hash: 'SHA-256' },
        false,
        ['decrypt']
      );
    } catch {
      return fail();
    } finally {
      raw?.fill(0);
    }
  }

  async accept(
    tenantId: string,
    operationId: string,
    actorId: string,
    challengeId: string,
    envelope: Uint8Array,
    handoff: Uint8Array,
    now: number
  ): Promise<void> {
    time(now);
    const op = await this.db.queryOne<{
      request_digest: string;
      key_handoffs_json: string;
    }>(
      `SELECT request_digest,key_handoffs_json FROM tenant_backup_operations
       WHERE id=? AND tenant_id=? AND created_by=? AND state IN ('queued','waiting') AND updated_at<=?`,
      [operationId, tenantId, actorId, now]
    );
    if (!op) fail();
    const initial = parseHandoffs(op.key_handoffs_json).find(
      (k) =>
        k.id === challengeId &&
        k.tenant_id === tenantId &&
        k.operation_id === operationId &&
        k.request_digest === op.request_digest &&
        k.state === 'pending' &&
        k.created_at <= now &&
        k.submit_expires_at > now
    );
    if (!initial) fail();
    if (
      !(envelope instanceof Uint8Array) ||
      envelope.length !== 93 ||
      !(handoff instanceof Uint8Array) ||
      handoff.length !== 256
    )
      fail();
    const savedEnvelope = new Uint8Array(envelope),
      savedHandoff = new Uint8Array(handoff);
    await openTenantBackupContentKey(
      savedHandoff,
      savedEnvelope,
      await this.privateKey(initial),
      context(initial),
      now
    );

    const envelopeHex = hex(savedEnvelope);
    const handoffHex = hex(savedHandoff);
    let accepted = false;
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const current = await this.db.queryOne<{
        request_digest: string;
        key_handoffs_json: string;
      }>(
        `SELECT request_digest,key_handoffs_json FROM tenant_backup_operations
         WHERE id=? AND tenant_id=? AND created_by=? AND request_digest=?
           AND state IN ('queued','waiting') AND updated_at<=?`,
        [operationId, tenantId, actorId, op.request_digest, now]
      );
      if (!current) fail();
      const handoffs = parseHandoffs(current.key_handoffs_json);
      const targetIndex = handoffs.findIndex(
        (k) =>
          k.id === challengeId &&
          k.tenant_id === tenantId &&
          k.operation_id === operationId &&
          k.request_digest === current.request_digest &&
          k.state === 'pending' &&
          k.created_at <= now &&
          k.submit_expires_at > now
      );
      if (targetIndex < 0) fail();
      const next = handoffs.map((k, index) =>
        index === targetIndex
          ? {
              ...k,
              state: 'accepted' as const,
              envelope: envelopeHex,
              handoff: handoffHex,
              accepted_at: now,
            }
          : k
      );
      const updated = await this.db.queryOne<{ id: string }>(
        `UPDATE tenant_backup_operations
         SET key_handoffs_json=?
         WHERE id=? AND tenant_id=? AND created_by=? AND request_digest=?
           AND state IN ('queued','waiting') AND updated_at<=?
           AND key_handoffs_json=? RETURNING id`,
        [
          JSON.stringify(next),
          operationId,
          tenantId,
          actorId,
          op.request_digest,
          now,
          current.key_handoffs_json,
        ]
      );
      if (updated) {
        accepted = true;
        break;
      }
    }
    if (!accepted) fail();
  }

  async load(
    lease: TenantBackupLease,
    challengeId: string,
    now: number
  ): Promise<TenantBundleKeyEnvelope> {
    time(now);
    const op = await this.db.queryOne<{
      request_digest: string;
      key_handoffs_json: string;
    }>(
      `SELECT request_digest,key_handoffs_json FROM tenant_backup_operations
       WHERE id=? AND tenant_id=? AND state='running' AND lease_owner=?
         AND fencing_token=? AND lease_expires_at>? AND updated_at<=?`,
      [lease.operationId, lease.tenantId, lease.owner, lease.fencingToken, now, now]
    );
    if (!op) fail();
    const row = parseHandoffs(op.key_handoffs_json).find(
      (k) =>
        k.id === challengeId &&
        k.tenant_id === lease.tenantId &&
        k.operation_id === lease.operationId &&
        k.state === 'accepted' &&
        k.created_at <= now &&
        k.key_expires_at > now &&
        k.request_digest === op.request_digest
    );
    if (!row || !row.envelope || !row.handoff) fail();
    return openTenantBackupContentKey(
      bytes(row.handoff),
      bytes(row.envelope),
      await this.privateKey(row),
      context(row),
      now
    );
  }

  /** Resolve the key selected by start, never a caller-selected accepted challenge. */
  async loadActive(lease: TenantBackupLease, now: () => number): Promise<TenantBundleKeyEnvelope> {
    const selected = async () => {
      const timestamp = now();
      time(timestamp);
      const row = await this.db.queryOne<{
        request_digest: string;
        active_key_challenge_id: string | null;
        key_handoffs_json: string;
      }>(
        `SELECT request_digest,active_key_challenge_id,key_handoffs_json
         FROM tenant_backup_operations
         WHERE id=? AND tenant_id=? AND state='running' AND lease_owner=?
           AND fencing_token=? AND lease_expires_at>? AND updated_at<=?`,
        [lease.operationId, lease.tenantId, lease.owner, lease.fencingToken, timestamp, timestamp]
      );
      if (!row?.active_key_challenge_id) fail();
      const handoff = parseHandoffs(row.key_handoffs_json).find(
        (k) =>
          k.id === row.active_key_challenge_id &&
          k.operation_id === lease.operationId &&
          k.tenant_id === lease.tenantId &&
          k.request_digest === row.request_digest &&
          k.state === 'accepted' &&
          k.created_at <= timestamp &&
          k.key_expires_at > timestamp
      );
      if (!handoff) fail();
      return row.active_key_challenge_id;
    };
    const id = await selected();
    const key = await this.load(lease, id, now());
    if ((await selected()) !== id) fail();
    return key;
  }

  /** Load every input key in the immutable request order selected by the atomic import start. */
  async loadActiveInputs(
    lease: TenantBackupLease,
    now: () => number
  ): Promise<{ inputId: string; key: TenantBundleKeyEnvelope }[]> {
    const selected = async () => {
      const timestamp = now();
      time(timestamp);
      const row = await this.db.queryOne<{
        request_digest: string;
        active_input_key_challenges_json: string | null;
        inputs_json: string;
        key_handoffs_json: string;
      }>(
        `SELECT request_digest,active_input_key_challenges_json,inputs_json,key_handoffs_json
         FROM tenant_backup_operations
         WHERE id=? AND tenant_id=? AND kind='import' AND state='running'
           AND lease_owner=? AND fencing_token=? AND lease_expires_at>? AND updated_at<=?`,
        [lease.operationId, lease.tenantId, lease.owner, lease.fencingToken, timestamp, timestamp]
      );
      if (!row?.active_input_key_challenges_json) fail();
      const inputs = parseInputs(row.inputs_json);
      let value: unknown;
      try {
        value = JSON.parse(row.active_input_key_challenges_json);
      } catch {
        return fail();
      }
      if (!Array.isArray(value) || value.length !== inputs.length || value.length > 32) fail();
      const items: unknown[] = value;
      const entries = items.map((item) => {
        if (
          !item ||
          typeof item !== 'object' ||
          Array.isArray(item) ||
          Object.keys(item).sort().join(',') !== 'challengeId,inputId'
        )
          fail();
        const entry = item as Record<string, unknown>;
        if (
          typeof entry.inputId !== 'string' ||
          typeof entry.challengeId !== 'string' ||
          !/^[A-Za-z0-9_.:-]{1,256}$/.test(entry.inputId) ||
          !/^[A-Za-z0-9_.:-]{1,256}$/.test(entry.challengeId)
        )
          fail();
        return { inputId: entry.inputId, challengeId: entry.challengeId };
      });
      if (
        new Set(entries.map((entry) => entry.inputId)).size !== entries.length ||
        new Set(entries.map((entry) => entry.challengeId)).size !== entries.length
      )
        fail();
      return {
        json: row.active_input_key_challenges_json,
        entries,
        inputs,
        handoffs: parseHandoffs(row.key_handoffs_json),
        requestDigest: row.request_digest,
      };
    };
    const fixed = await selected();
    const result: { inputId: string; key: TenantBundleKeyEnvelope }[] = [];
    for (const entry of fixed.entries) {
      const timestamp = now();
      time(timestamp);
      const boundInput = fixed.inputs.some((i) => i.upload_id === entry.inputId);
      const handoff = fixed.handoffs.find(
        (k) =>
          k.id === entry.challengeId &&
          k.operation_id === lease.operationId &&
          k.tenant_id === lease.tenantId &&
          k.input_upload_id === entry.inputId &&
          k.state === 'accepted' &&
          k.request_digest === fixed.requestDigest &&
          k.key_expires_at > timestamp
      );
      if (!boundInput || !handoff) fail();
      result.push({
        inputId: entry.inputId,
        key: await this.load(lease, entry.challengeId, now()),
      });
    }
    if ((await selected()).json !== fixed.json) fail();
    return result;
  }

  /** Bounded GC; state/expiry is checked per handoff, including pending submission expiry. */
  async cleanupPage(now: number): Promise<number> {
    time(now);
    let removedCount = 0;
    const terminalStates = new Set(['ready', 'cancelling', 'cancelled', 'failed', 'completed']);
    type CandidateRow = {
      id: string;
      tenant_id: string;
      state: string;
      key_handoffs_json: string;
    };
    const candidates: CandidateRow[] = this.db.query
      ? await this.db.query<CandidateRow>(
          `SELECT id,tenant_id,state,key_handoffs_json FROM tenant_backup_operations
           WHERE key_handoffs_json <> '[]'
           ORDER BY id LIMIT 100`
        )
      : await (async () => {
          const collected: CandidateRow[] = [];
          let after = '';
          for (let step = 0; step < 100; step++) {
            const next = await this.db.queryOne<CandidateRow>(
              `SELECT id,tenant_id,state,key_handoffs_json FROM tenant_backup_operations
               WHERE key_handoffs_json <> '[]' AND id > ?
               ORDER BY id LIMIT 1`,
              [after]
            );
            if (!next || typeof next.id !== 'string' || next.id <= after) break;
            after = next.id;
            collected.push(next);
          }
          return collected;
        })();
    for (const candidate of candidates) {
      if (removedCount >= 100) break;
      const handoffs = parseHandoffs(candidate.key_handoffs_json);
      const kept: KeyRow[] = [];
      let removedHere = 0;
      for (const k of handoffs) {
        const expired =
          k.key_expires_at <= now ||
          (k.state === 'pending' && k.submit_expires_at <= now) ||
          terminalStates.has(candidate.state);
        if (expired && removedCount + removedHere < 100) {
          removedHere++;
        } else {
          kept.push(k);
        }
      }
      if (!removedHere) continue;
      const updated = await this.db.execute(
        `UPDATE tenant_backup_operations SET key_handoffs_json=?
         WHERE id=? AND tenant_id=? AND key_handoffs_json=?`,
        [JSON.stringify(kept), candidate.id, candidate.tenant_id, candidate.key_handoffs_json]
      );
      if (updated.rowsAffected === 1) removedCount += removedHere;
    }
    return removedCount;
  }
}
