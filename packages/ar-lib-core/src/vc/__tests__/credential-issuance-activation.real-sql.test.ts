/**
 * `activateEndUserCredentialReplacing` (1C C4) against the real migrated Core schema (foreign keys
 * on), through independent connections where a race matters. The migrated database is built once
 * and copied per test.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { activateEndUserCredentialReplacing } from '../credential-issuance-activation';
import { reserveCredentialStatusSlot } from '../credential-status-reservation';
import { transitionCredentialStatus } from '../credential-status-transition';
import {
  bitOrderForFormat,
  decodeStatusListBytes,
  readStatusEntry,
  type StatusListFormat,
} from '../status-list-codec';
import type { DatabaseAdapter } from '../../db/adapter';
import {
  buildMigratedCoreTemplate,
  type MigratedCoreCopy,
  type MigratedCoreTemplate,
} from '../../repositories/__tests__/helpers/migrated-core-template';
import { hooked } from '../../repositories/__tests__/helpers/two-connection-stores';
import type { Sqlite } from '../../repositories/__tests__/helpers/two-connection-stores';
import { createStatusTestDb } from './status-test-db';

const TENANT = 'tenant-1';
const CONFIGURATION = 'AuthrimIdentityCredential';
const WALLET = 'keyring-wallet';
const THUMB = 'A'.repeat(43);
const OTHER_THUMB = 'B'.repeat(43);
const NOW = 1_800_000_000_000;

let template: MigratedCoreTemplate;
beforeAll(() => {
  template = buildMigratedCoreTemplate(TENANT);
}, 120_000);
afterAll(() => template.dispose());

describe('activateEndUserCredentialReplacing (real SQL)', () => {
  let copy: MigratedCoreCopy;
  let adapter: DatabaseAdapter;
  let sqlite: Sqlite;

  beforeEach(() => {
    copy = template.copy();
    ({ adapter, db: sqlite } = copy.connect());
  });
  afterEach(() => copy.close());

  interface ReserveOptions {
    userId?: string;
    thumb?: string;
    wallet?: string;
    mode?: 'end_user_haip' | 'admin_haip';
  }
  async function reserve(options: ReserveOptions = {}, db: DatabaseAdapter = adapter) {
    const mode = options.mode ?? 'end_user_haip';
    const slot = await reserveCredentialStatusSlot(db, {
      tenantId: TENANT,
      userId: options.userId ?? 'user-1',
      credentialType: 'https://authrim.com/credentials/identity/v1',
      format: 'dc+sd-jwt',
      issuance:
        mode === 'end_user_haip'
          ? {
              credentialConfigurationId: CONFIGURATION,
              issuanceMode: 'end_user_haip',
              walletClientId: options.wallet ?? WALLET,
              walletInstanceKeyThumbprint: options.thumb ?? THUMB,
              includedClaims: ['family_name', 'given_name'],
              claimsDigest: 'd'.repeat(64),
              claimsDigestKeyGeneration: 1,
              policyRevision: 3,
              consentId: `consent-${crypto.randomUUID()}`,
              reevaluateAt: 1_900_000_000,
            }
          : { credentialConfigurationId: 'AuthrimAdminCredential', issuanceMode: 'admin_haip' },
      now: NOW,
    });
    return slot;
  }
  /** A credential that is `active` the way a finished issuance leaves it. */
  async function issued(options: ReserveOptions = {}) {
    const slot = await reserve(options);
    const result = await activateEndUserCredentialReplacing(adapter, {
      tenantId: TENANT,
      credentialId: slot.credentialId,
      now: NOW,
    });
    expect(result.outcome).toBe('activated');
    return slot;
  }

  const row = (id: string) =>
    sqlite.prepare('SELECT * FROM issued_credentials WHERE public_id = ?').get(id) as Record<
      string,
      unknown
    >;
  const statusOf = (id: string) => row(id).status;
  const audits = () =>
    sqlite
      .prepare(
        `SELECT id, event_type, actor_type, actor_id, resource_id, reason_code, payload_json, event_at
           FROM core_audit_events WHERE event_category = 'credential_status' ORDER BY id`
      )
      .all() as {
      id: string;
      event_type: string;
      actor_id: string;
      resource_id: string;
      reason_code: string;
      payload_json: string;
      event_at: number;
    }[];
  async function entry(slot: { listInternalId: string; index: number }): Promise<number> {
    const list = sqlite
      .prepare('SELECT encoded_list, format, bits FROM status_lists WHERE internal_id = ?')
      .get(slot.listInternalId) as { encoded_list: string; format: StatusListFormat; bits: number };
    return readStatusEntry(
      await decodeStatusListBytes(list.encoded_list, list.format),
      slot.index,
      list.bits,
      bitOrderForFormat(list.format)
    );
  }
  const activeIds = (userId = 'user-1') =>
    (
      sqlite
        .prepare(
          `SELECT public_id FROM issued_credentials
            WHERE user_id = ? AND issuance_mode = 'end_user_haip' AND status = 'active'`
        )
        .all(userId) as { public_id: string }[]
    ).map((r) => r.public_id);

  it('activates a first credential with its audit row and nothing else', async () => {
    const slot = await reserve();
    expect(statusOf(slot.credentialId)).toBe('pending');
    const result = await activateEndUserCredentialReplacing(adapter, {
      tenantId: TENANT,
      credentialId: slot.credentialId,
      now: NOW,
    });
    expect(result).toEqual({ outcome: 'activated' });
    expect(statusOf(slot.credentialId)).toBe('active');
    expect(row(slot.credentialId).updated_at).toBe(NOW);
    expect(await entry(slot)).toBe(0);
    const rows = audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: `${slot.credentialId}:issued`,
      event_type: 'credential.issued.end_user',
      actor_id: 'user-1',
      resource_id: slot.credentialId,
      event_at: NOW,
    });
    const payload = JSON.parse(rows[0].payload_json) as Record<string, unknown>;
    expect(payload).toEqual({
      consent_id: row(slot.credentialId).consent_id,
      wallet_client_id: WALLET,
      included_claims: ['family_name', 'given_name'],
      policy_revision: 3,
      claims_digest_key_generation: 1,
    });
  });

  it('replaces the earlier active credential in one unit: row, list entry and both audit rows', async () => {
    const first = await issued();
    const second = await reserve();
    const result = await activateEndUserCredentialReplacing(adapter, {
      tenantId: TENANT,
      credentialId: second.credentialId,
      now: NOW + 1000,
    });
    expect(result).toEqual({ outcome: 'activated', replacedCredentialId: first.credentialId });
    expect(statusOf(first.credentialId)).toBe('revoked');
    expect(row(first.credentialId)).toMatchObject({
      revoked_reason: 'replaced',
      revoked_at: new Date(NOW + 1000).toISOString(),
    });
    expect(statusOf(second.credentialId)).toBe('active');
    expect(await entry(first)).toBe(1);
    expect(await entry(second)).toBe(0);
    expect(activeIds()).toEqual([second.credentialId]);
    const byId = Object.fromEntries(audits().map((r) => [r.id, r]));
    const replaced = byId[`${second.credentialId}:replaced:${first.credentialId}`];
    expect(replaced).toMatchObject({
      event_type: 'credential.revoked.replaced',
      reason_code: 'replaced',
      resource_id: first.credentialId,
    });
    expect(JSON.parse(replaced.payload_json)).toEqual({
      previous_credential_id: first.credentialId,
      replaced_by_credential_id: second.credentialId,
    });
    expect(JSON.parse(byId[`${second.credentialId}:issued`].payload_json)).toMatchObject({
      replaced_credential_id: first.credentialId,
    });
  });

  it('is idempotent: a re-run after the commit says activated and writes no second audit row', async () => {
    const first = await issued();
    const second = await reserve();
    const run = () =>
      activateEndUserCredentialReplacing(adapter, {
        tenantId: TENANT,
        credentialId: second.credentialId,
        now: NOW + 5,
      });
    await run();
    const before = audits().length;
    expect(await run()).toEqual({ outcome: 'activated' });
    expect(audits()).toHaveLength(before);
    expect(statusOf(first.credentialId)).toBe('revoked');
  });

  it('activates plainly when the earlier credential was revoked meanwhile', async () => {
    const first = await issued();
    const second = await reserve();
    const hook = hooked(adapter);
    // Between the read and the write the worker revokes the earlier credential.
    hook.on({
      when: (statements) => statements.length === 5,
      before: async () => {
        await transitionCredentialStatus(adapter, {
          tenantId: TENANT,
          credentialId: first.credentialId,
          from: ['active'],
          to: 'revoked',
          reason: 'policy',
        });
      },
    });
    const result = await activateEndUserCredentialReplacing(hook.adapter, {
      tenantId: TENANT,
      credentialId: second.credentialId,
      now: NOW + 1,
    });
    expect(result).toEqual({ outcome: 'activated' });
    expect(row(first.credentialId).revoked_reason).toBe('policy');
    expect(statusOf(second.credentialId)).toBe('active');
    expect(audits().filter((r) => r.event_type === 'credential.revoked.replaced')).toHaveLength(0);
  });

  it('leaves the earlier credential untouched when the new row is revoked while it is signed', async () => {
    const first = await issued();
    const second = await reserve();
    const hook = hooked(adapter);
    hook.on({
      when: (statements) => statements.length === 5,
      before: async () => {
        await transitionCredentialStatus(adapter, {
          tenantId: TENANT,
          credentialId: second.credentialId,
          from: ['pending'],
          to: 'revoked',
          reason: 'user',
        });
      },
    });
    const auditsBefore = audits().length;
    const result = await activateEndUserCredentialReplacing(hook.adapter, {
      tenantId: TENANT,
      credentialId: second.credentialId,
      now: NOW + 1,
    });
    expect(result).toEqual({ outcome: 'new_not_pending', current: 'revoked' });
    expect(statusOf(first.credentialId)).toBe('active');
    expect(await entry(first)).toBe(0);
    expect(statusOf(second.credentialId)).toBe('revoked');
    expect(audits()).toHaveLength(auditsBefore);
  });

  it('refuses a missing credential and one that is not an end-user credential', async () => {
    expect(
      await activateEndUserCredentialReplacing(adapter, { tenantId: TENANT, credentialId: 'nope' })
    ).toEqual({ outcome: 'new_not_pending', current: null });
    const admin = await reserve({ mode: 'admin_haip' });
    expect(
      await activateEndUserCredentialReplacing(adapter, {
        tenantId: TENANT,
        credentialId: admin.credentialId,
      })
    ).toEqual({ outcome: 'new_not_pending', current: null });
    expect(statusOf(admin.credentialId)).toBe('pending');
  });

  it('two concurrent activations for the same wallet end with exactly one active, the other replaced', async () => {
    const first = await reserve();
    const second = await reserve();
    const rival = copy.connect();
    const hook = hooked(adapter);
    // The first activation has read "no earlier credential" when the rival commits its own.
    hook.on({
      when: (statements) => statements.length === 2,
      before: async () => {
        expect(
          await activateEndUserCredentialReplacing(rival.adapter, {
            tenantId: TENANT,
            credentialId: first.credentialId,
            now: NOW + 1,
          })
        ).toEqual({ outcome: 'activated' });
      },
    });
    const result = await activateEndUserCredentialReplacing(hook.adapter, {
      tenantId: TENANT,
      credentialId: second.credentialId,
      now: NOW + 2,
    });
    expect(result).toEqual({ outcome: 'activated', replacedCredentialId: first.credentialId });
    expect(activeIds()).toEqual([second.credentialId]);
    expect(statusOf(first.credentialId)).toBe('revoked');
    expect(row(first.credentialId).revoked_reason).toBe('replaced');
    expect(await entry(first)).toBe(1);
    expect(await entry(second)).toBe(0);
  });

  it('two concurrent replacements of the same earlier credential end with one active', async () => {
    const earlier = await issued();
    const first = await reserve();
    const second = await reserve();
    const rival = copy.connect();
    const hook = hooked(adapter);
    hook.on({
      when: (statements) => statements.length === 5,
      before: async () => {
        expect(
          await activateEndUserCredentialReplacing(rival.adapter, {
            tenantId: TENANT,
            credentialId: first.credentialId,
            now: NOW + 1,
          })
        ).toEqual({ outcome: 'activated', replacedCredentialId: earlier.credentialId });
      },
    });
    const result = await activateEndUserCredentialReplacing(hook.adapter, {
      tenantId: TENANT,
      credentialId: second.credentialId,
      now: NOW + 2,
    });
    expect(result).toEqual({ outcome: 'activated', replacedCredentialId: first.credentialId });
    expect(activeIds()).toEqual([second.credentialId]);
    expect(row(earlier.credentialId).revoked_reason).toBe('replaced');
    expect(row(first.credentialId).revoked_reason).toBe('replaced');
  });

  it('revokes the earlier entry on its own list when the lists differ', async () => {
    const first = await issued();
    sqlite.prepare(`UPDATE status_lists SET state = 'sealed'`).run();
    const second = await reserve();
    expect(second.listInternalId).not.toBe(first.listInternalId);
    const listVersionOfSecond = (
      sqlite
        .prepare('SELECT version FROM status_lists WHERE internal_id = ?')
        .get(second.listInternalId) as { version: number }
    ).version;
    await activateEndUserCredentialReplacing(adapter, {
      tenantId: TENANT,
      credentialId: second.credentialId,
      now: NOW + 1,
    });
    expect(await entry(first)).toBe(1);
    expect(await entry(second)).toBe(0);
    expect(
      (
        sqlite
          .prepare('SELECT version FROM status_lists WHERE internal_id = ?')
          .get(second.listInternalId) as { version: number }
      ).version
    ).toBe(listVersionOfSecond);
  });

  it('rolls the whole unit back when an audit row cannot be written (fail closed)', async () => {
    const first = await issued();
    const second = await reserve();
    sqlite
      .prepare(
        `INSERT INTO core_audit_events (id, tenant_id, event_category, event_type, result, severity,
           actor_type, resource_type, resource_id, payload_json, event_at, created_at)
         VALUES (?, ?, 'credential_status', 'other', 'success', 'info', 'system', 'issued_credential',
           'x', '{}', 1, 1)`
      )
      .run(`${second.credentialId}:issued`, TENANT);
    const auditsBefore = audits().length;
    await expect(
      activateEndUserCredentialReplacing(adapter, {
        tenantId: TENANT,
        credentialId: second.credentialId,
        now: NOW + 1,
      })
    ).rejects.toThrow();
    expect(statusOf(first.credentialId)).toBe('active');
    expect(await entry(first)).toBe(0);
    expect(statusOf(second.credentialId)).toBe('pending');
    expect(audits()).toHaveLength(auditsBefore);
  });

  it('never matches another wallet instance, another wallet, another user, or an administrator credential', async () => {
    const otherInstance = await issued({ thumb: OTHER_THUMB });
    const otherWallet = await issued({ wallet: 'other-wallet' });
    const otherUser = await issued({ userId: 'user-2' });
    const admin = await reserve({ mode: 'admin_haip', userId: 'user-1' });
    sqlite
      .prepare(`UPDATE issued_credentials SET status = 'active' WHERE public_id = ?`)
      .run(admin.credentialId);
    const mine = await reserve();
    const result = await activateEndUserCredentialReplacing(adapter, {
      tenantId: TENANT,
      credentialId: mine.credentialId,
      now: NOW + 1,
    });
    expect(result).toEqual({ outcome: 'activated' });
    for (const other of [otherInstance, otherWallet, otherUser, admin]) {
      expect(statusOf(other.credentialId)).toBe('active');
      expect(await entry(other)).toBe(0);
    }
    expect(statusOf(mine.credentialId)).toBe('active');
  });

  it('does not touch another tenant', async () => {
    const mine = await reserve();
    expect(
      await activateEndUserCredentialReplacing(adapter, {
        tenantId: 'tenant-2',
        credentialId: mine.credentialId,
      })
    ).toEqual({ outcome: 'new_not_pending', current: null });
    expect(statusOf(mine.credentialId)).toBe('pending');
  });

  it('gives up with conflict while a rival keeps winning the list', async () => {
    const earlier = await issued();
    const mine = await reserve();
    const hook = hooked(adapter);
    // Every attempt finds the list changed under it: bump the version before each batch.
    for (let i = 0; i < 6; i++) {
      hook.on({
        when: (statements) => statements.length === 5,
        before: async () => {
          sqlite
            .prepare(`UPDATE status_lists SET version = version + 1 WHERE internal_id = ?`)
            .run(earlier.listInternalId);
        },
      });
    }
    const result = await activateEndUserCredentialReplacing(hook.adapter, {
      tenantId: TENANT,
      credentialId: mine.credentialId,
      now: NOW + 1,
    });
    expect(result).toEqual({ outcome: 'conflict' });
    expect(statusOf(earlier.credentialId)).toBe('active');
    expect(statusOf(mine.credentialId)).toBe('pending');
  }, 20_000);
});

describe('activateEndUserCredentialReplacing on the PostgreSQL transaction path', () => {
  it('replaces in one transaction and rolls it back as a whole when a statement is refused', async () => {
    const db = createStatusTestDb({ engine: 'postgres' });
    const reserve = (userId: string) =>
      reserveCredentialStatusSlot(db.adapter, {
        tenantId: TENANT,
        userId,
        credentialType: 'vct',
        format: 'dc+sd-jwt',
        issuance: {
          credentialConfigurationId: CONFIGURATION,
          issuanceMode: 'end_user_haip',
          walletClientId: WALLET,
          walletInstanceKeyThumbprint: THUMB,
          includedClaims: ['given_name'],
          claimsDigest: 'd'.repeat(64),
          claimsDigestKeyGeneration: 1,
          policyRevision: 1,
          consentId: `consent-${crypto.randomUUID()}`,
        },
        now: NOW,
      });
    const status = (id: string) =>
      (
        db.sqlite.prepare('SELECT status FROM issued_credentials WHERE public_id = ?').get(id) as {
          status: string;
        }
      ).status;
    const first = await reserve('user-1');
    expect(
      await activateEndUserCredentialReplacing(db.adapter, {
        tenantId: TENANT,
        credentialId: first.credentialId,
        now: NOW,
      })
    ).toEqual({ outcome: 'activated' });
    const second = await reserve('user-1');
    db.sqlite
      .prepare(
        `INSERT INTO core_audit_events (id, tenant_id, event_category, event_type, result, severity,
           actor_type, resource_type, resource_id, payload_json, event_at, created_at)
         VALUES (?, ?, 'credential_status', 'other', 'success', 'info', 'system', 'issued_credential',
           'x', '{}', 1, 1)`
      )
      .run(`${second.credentialId}:issued`, TENANT);
    await expect(
      activateEndUserCredentialReplacing(db.adapter, {
        tenantId: TENANT,
        credentialId: second.credentialId,
        now: NOW + 1,
      })
    ).rejects.toThrow();
    expect(status(first.credentialId)).toBe('active');
    expect(status(second.credentialId)).toBe('pending');
    db.sqlite
      .prepare('DELETE FROM core_audit_events WHERE id = ?')
      .run(`${second.credentialId}:issued`);
    expect(
      await activateEndUserCredentialReplacing(db.adapter, {
        tenantId: TENANT,
        credentialId: second.credentialId,
        now: NOW + 2,
      })
    ).toEqual({ outcome: 'activated', replacedCredentialId: first.credentialId });
    expect(status(first.credentialId)).toBe('revoked');
    expect(status(second.credentialId)).toBe('active');
  });
});
