/**
 * Fixture of the end-user credential revocation tests: one real Core store (every executable
 * migration) standing for the tenant metadata database, reporting itself as D1 so the audited
 * status transition runs, with seeders for the setting, the status list, credentials and events.
 */
import {
  IETF_TSL_FORMAT,
  bitOrderForFormat,
  computeClaimsDigest,
  decodeStatusListBytes,
  loadClaimsDigestKeysFromEnv,
  encodeStatusListBytes,
  readStatusEntry,
  type ClaimsDigestKeys,
  type DatabaseAdapter,
  type EndUserCredentialEligibility,
} from '@authrim/ar-lib-core';
import type { EndUserReviewDependencies } from '../../end-user-credential-review';
import { openCoreStore } from './core-schema-sqlite';
import type { SQLiteDatabase } from '../test-sqlite';

export const TENANT = 'tenant-a';
export const KEYRING = JSON.stringify({
  current: 2,
  keys: {
    '1': 'old-claims-digest-secret-0123456789abcdef',
    '2': 'new-claims-digest-secret-0123456789abcdef',
  },
});

export const keys: ClaimsDigestKeys = loadClaimsDigestKeysFromEnv({
  VC_CLAIMS_DIGEST_HMAC_KEYRING: KEYRING,
}) as ClaimsDigestKeys;
export const CLAIMS = { given_name: 'Ada' };
/** The digest of CLAIMS (given_name) under generation 2: what an unchanged credential carries. */
export const matchingDigest = (): Promise<string> => digestOf(keys, CLAIMS, ['given_name'], 2);

export interface RevocationStore {
  db: SQLiteDatabase;
  adapter: DatabaseAdapter;
  setSetting(enabled: boolean, revision: number, document?: string): void;
  seedCredential(seed: CredentialSeed): Promise<void>;
  seedEvent(seed?: EventSeed): void;
  credential(id: string): { status: string; reevaluate_at: number | null };
  event(id: string): Record<string, unknown>;
  auditIds(): string[];
  listBit(index: number): Promise<number>;
}

export interface CredentialSeed {
  id: string;
  user?: string;
  status?: string;
  mode?: 'end_user_haip' | 'admin_haip' | 'pre_authorized';
  index?: number;
  includedClaims?: string[];
  digest?: string;
  generation?: number;
  revision?: number;
  reevaluateAt?: number | null;
  /** The wallet client (default `wallet-<id>`) and creation time in epoch ms (default 1). */
  wallet?: string;
  createdAt?: number;
  /** The lifecycle version recorded at issuance (epoch ms; default 1, null for none). */
  lifecycleVersion?: number | null;
  /** The credential configuration (default 'Cfg'). */
  configId?: string;
  walletLabel?: string | null;
  /** Epoch seconds. */
  expiresAt?: number | null;
  revokedReason?: string | null;
}

export interface EventSeed {
  id?: string;
  type?: string;
  revision?: number;
  status?: string;
  attempts?: number;
  maxAttempts?: number;
  nextAttemptAt?: number | null;
  leaseOwner?: string | null;
  leaseExpiresAt?: number | null;
  payload?: string;
  createdAt?: number;
  completedAt?: number | null;
}

export function openRevocationStore(open: typeof openCoreStore = openCoreStore): RevocationStore {
  const { db, adapter: base } = open(TENANT);
  const adapter = { ...base, getType: () => 'd1' };
  db.prepare(
    `INSERT INTO status_lists (internal_id, public_id, tenant_id, purpose, encoded_list, capacity,
       format, bits) VALUES ('list-internal', 'list-1', ?, 'revocation', 'x', 64, ?, 2)`
  ).run(TENANT, IETF_TSL_FORMAT);
  // Filled below (async encode) by the first seedCredential.
  let listReady: Promise<void> | null = null;
  const prepareList = () =>
    (listReady ??= encodeStatusListBytes(new Uint8Array(16), IETF_TSL_FORMAT).then((encoded) => {
      db.prepare(
        "UPDATE status_lists SET encoded_list = ? WHERE internal_id = 'list-internal'"
      ).run(encoded);
    }));

  return {
    db,
    adapter,
    setSetting(enabled, revision, document) {
      db.prepare('DELETE FROM credential_issuance_settings').run();
      db.prepare(
        `INSERT INTO credential_issuance_settings
           (tenant_id, setting_kind, revision, document_json, updated_by, created_at, updated_at)
         VALUES (?, 'end_user_haip', ?, ?, 'admin', 1, 1)`
      ).run(
        TENANT,
        revision,
        document ??
          JSON.stringify({ enabled, allowedRoleIds: [], minimumKeyStorage: 'iso_18045_high' })
      );
    },
    async seedCredential(seed) {
      await prepareList();
      const mode = seed.mode ?? 'end_user_haip';
      const endUser = mode === 'end_user_haip';
      db.prepare(
        `INSERT INTO issued_credentials (internal_id, public_id, tenant_id, user_id, credential_type,
           format, claims, status, status_list_id, status_list_internal_id, status_list_index,
           created_at, updated_at, credential_configuration_id, issuance_mode, wallet_client_id,
           wallet_instance_key_thumbprint, included_claims, claims_digest,
           claims_digest_key_generation, policy_revision, consent_id, account_lifecycle_version,
           reevaluate_at, wallet_label, expires_at, revoked_reason)
         VALUES (?, ?, ?, ?, 'vct', 'dc+sd-jwt', '{}', ?, 'list-1', 'list-internal', ?, ?, 1,
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        `${seed.id}-internal`,
        seed.id,
        TENANT,
        seed.user ?? `user-${seed.id}`,
        seed.status ?? 'active',
        seed.index ?? Number(seed.id.replace(/\D/gu, '') || 0) % 64,
        seed.createdAt ?? 1,
        seed.configId ?? 'Cfg',
        mode,
        endUser ? (seed.wallet ?? `wallet-${seed.id}`) : null,
        endUser ? `thumb-${seed.id}` : null,
        JSON.stringify(seed.includedClaims ?? ['given_name']),
        endUser ? (seed.digest ?? 'digest') : null,
        endUser ? (seed.generation ?? 2) : null,
        seed.revision ?? 1,
        endUser ? 'consent' : null,
        endUser ? (seed.lifecycleVersion === undefined ? 1 : seed.lifecycleVersion) : null,
        seed.reevaluateAt ?? null,
        seed.walletLabel ?? null,
        seed.expiresAt ?? null,
        seed.revokedReason ?? null
      );
    },
    seedEvent(seed = {}) {
      const id = seed.id ?? 'evt-1';
      db.prepare(
        `INSERT INTO core_event_outbox (id, tenant_id, outbox_kind, topic, event_type, event_version,
           dedupe_key, status, attempt_count, max_attempts, next_attempt_at, lease_owner,
           lease_expires_at, payload_json, created_at, updated_at, completed_at)
         VALUES (?, ?, 'credential_revocation', 'credential.revocation', ?, 1, ?, ?, ?, ?, ?, ?, ?,
                 ?, ?, ?, ?)`
      ).run(
        id,
        TENANT,
        seed.type ?? 'policy.revoke',
        `end_user_haip:rev:${id}`,
        seed.status ?? 'pending',
        seed.attempts ?? 0,
        seed.maxAttempts ?? 10,
        seed.nextAttemptAt ?? 1_000,
        seed.leaseOwner ?? null,
        seed.leaseExpiresAt ?? null,
        seed.payload ??
          JSON.stringify({
            tenant_id: TENANT,
            setting_kind: 'end_user_haip',
            revision: seed.revision ?? 2,
          }),
        seed.createdAt ?? 1_000,
        seed.createdAt ?? 1_000,
        seed.completedAt ?? null
      );
    },
    credential(id) {
      return db
        .prepare('SELECT status, reevaluate_at FROM issued_credentials WHERE public_id = ?')
        .get(id) as { status: string; reevaluate_at: number | null };
    },
    event(id) {
      return db.prepare('SELECT * FROM core_event_outbox WHERE id = ?').get(id) as Record<
        string,
        unknown
      >;
    },
    auditIds() {
      return (
        db
          .prepare(
            "SELECT id FROM core_audit_events WHERE event_category = 'credential_status' ORDER BY id"
          )
          .all() as { id: string }[]
      ).map((row) => row.id);
    },
    async listBit(index) {
      const row = db
        .prepare("SELECT encoded_list FROM status_lists WHERE public_id = 'list-1'")
        .get() as { encoded_list: string };
      const bytes = await decodeStatusListBytes(row.encoded_list, IETF_TSL_FORMAT);
      return readStatusEntry(bytes, index, 2, bitOrderForFormat(IETF_TSL_FORMAT));
    },
  };
}

export async function digestOf(
  keys: ClaimsDigestKeys,
  claims: Record<string, string>,
  includedClaims: string[],
  generation: number
): Promise<string> {
  return (await computeClaimsDigest({ keys, tenantId: TENANT, claims, includedClaims, generation }))
    .digest;
}

export function eligible(
  claims: Record<string, string>,
  roleDueAt: number | null = null
): EndUserCredentialEligibility {
  return {
    eligible: true,
    reason: 'eligible',
    retryable: false,
    claims,
    includedClaims: Object.keys(claims) as never,
    roleDueAt,
  };
}

export function refused(
  reason: EndUserCredentialEligibility['reason'],
  retryable = false
): EndUserCredentialEligibility {
  return { eligible: false, reason, retryable, roleDueAt: null };
}

export function stubDeps(
  evaluate: (
    userId: string
  ) => EndUserCredentialEligibility | Promise<EndUserCredentialEligibility>,
  keys: ClaimsDigestKeys | null = null,
  gone: Record<string, 'account_not_found' | 'account_not_active'> = {}
): EndUserReviewDependencies {
  return {
    async resolveAccount(_tenantId, userId) {
      if (gone[userId]) return { kind: 'gone', reason: gone[userId] };
      return {
        kind: 'resolved',
        accountCoreAdapter: undefined as never,
        piiAdapter: undefined as never,
      };
    },
    evaluate: async (input) => evaluate(input.userId),
    loadDigestKeys: () => keys,
  };
}
