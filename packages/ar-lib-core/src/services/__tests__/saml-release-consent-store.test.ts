/**
 * The record of a person's information release decision on a SAML SP, on the executable core D1
 * schema: written only under the current withdrawal generation, with a revision every decision
 * moves on, its history in the same batch, and a withdrawal that ends it.
 */
import { describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import {
  findSamlSpReleaseConsent,
  findSamlSpReleaseConsentGeneration,
  isSamlSpReleaseConsentChanged,
  listSamlSpReleaseConsentsWithProviders,
  recordSamlSpReleaseDecision,
  withdrawSamlSpReleaseConsent,
  type SamlSpReleaseDecision,
} from '../saml-release-consent-store';

function createDatabase() {
  const { db, adapter } = sqliteAdapter('core');
  db.exec('PRAGMA foreign_keys = ON');
  return { db, adapter };
}

const KEY = { tenantId: 'tenant-a', userId: 'user-1', spEntityId: 'https://sp.example.edu/sp' };
const NAMEID = '["nameid","urn:oasis:names:tc:SAML:2.0:nameid-format:persistent"]';
const MAIL = '["attribute","mail",null]';
const AFFILIATION = '["attribute","eduPersonAffiliation",null]';

function approval(overrides: Partial<SamlSpReleaseDecision> = {}): SamlSpReleaseDecision {
  return {
    presented: [NAMEID, MAIL, AFFILIATION],
    approved: [NAMEID, MAIL],
    declined: [AFFILIATION],
    mode: 'once',
    basis: 'user',
    refused: false,
    ...overrides,
  };
}

describe('SAML SP information release decisions', () => {
  it('records a decision at revision 1 and moves the revision on with each new one', async () => {
    const { adapter } = createDatabase();
    const first = await recordSamlSpReleaseDecision(adapter, {
      ...KEY,
      consentGeneration: 0,
      decision: approval(),
      operationId: 'op-1',
      now: 1000,
    });
    expect(first.revision).toBe(1);
    const second = await recordSamlSpReleaseDecision(adapter, {
      ...KEY,
      consentGeneration: 0,
      decision: approval({ approved: [NAMEID, MAIL, AFFILIATION], declined: [] }),
      operationId: 'op-2',
      now: 2000,
    });
    expect(second.revision).toBe(2);
    await expect(
      findSamlSpReleaseConsent(adapter, { ...KEY, consentGeneration: 0 })
    ).resolves.toMatchObject({
      revision: 2,
      approved: [AFFILIATION, NAMEID, MAIL].sort(),
      declined: [],
      refused: false,
      decidedAt: 2000,
    });
  });

  it('writes a decision carrying earlier answers only under the revision they came from', async () => {
    const { adapter } = createDatabase();
    const write = (operationId: string, expectedRevision: number) =>
      recordSamlSpReleaseDecision(adapter, {
        ...KEY,
        consentGeneration: 0,
        decision: approval(),
        operationId,
        now: 1000,
        expectedRevision,
      });
    // No record yet: nothing to carry from.
    await expect(write('op-0', 1)).rejects.toThrow('saml_sp_release_consent_changed');
    await recordSamlSpReleaseDecision(adapter, {
      ...KEY,
      consentGeneration: 0,
      decision: approval({ approved: [NAMEID], declined: [MAIL, AFFILIATION] }),
      operationId: 'op-1',
      now: 1000,
    });
    // The person refused in another tab meanwhile (revision 2): the carried answers are stale.
    await recordSamlSpReleaseDecision(adapter, {
      ...KEY,
      consentGeneration: 0,
      decision: approval({ refused: true, approved: [], declined: [NAMEID, MAIL, AFFILIATION] }),
      operationId: 'op-2',
      now: 2000,
    });
    await expect(write('op-3', 1)).rejects.toThrow('saml_sp_release_consent_changed');
    await expect(
      findSamlSpReleaseConsent(adapter, { ...KEY, consentGeneration: 0 })
    ).resolves.toMatchObject({ revision: 2, refused: true });
    await expect(write('op-4', 2)).resolves.toEqual({ revision: 3 });
  });

  it('keeps each decision in the history, with its items and the SAML protocol', async () => {
    const { adapter, db } = createDatabase();
    await recordSamlSpReleaseDecision(adapter, {
      ...KEY,
      consentGeneration: 0,
      decision: approval({ refused: true, approved: [], declined: [NAMEID, MAIL, AFFILIATION] }),
      operationId: 'op-1',
      now: 1000,
      history: { userAgent: 'test-agent' },
    });
    const rows = db
      .prepare(
        `SELECT client_id, event_type AS action, user_agent, payload_json
           FROM core_audit_events
          WHERE event_category = 'consent'`
      )
      .all() as Array<{ client_id: string; action: string; payload_json: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ client_id: KEY.spEntityId, action: 'denied' });
    expect((JSON.parse(rows[0].payload_json) as { metadata?: unknown }).metadata).toMatchObject({
      protocol: 'saml',
      release: { refused: true, approved: [] },
    });
  });

  it('writes nothing under a withdrawal generation that has moved on', async () => {
    const { adapter, db } = createDatabase();
    await withdrawSamlSpReleaseConsent(adapter, { ...KEY, now: 500 });
    await expect(findSamlSpReleaseConsentGeneration(adapter, KEY)).resolves.toBe(1);
    const stale = recordSamlSpReleaseDecision(adapter, {
      ...KEY,
      consentGeneration: 0,
      decision: approval(),
      operationId: 'op-stale',
      now: 1000,
    });
    await expect(stale).rejects.toSatisfy(isSamlSpReleaseConsentChanged);
    expect(
      db
        .prepare(
          `SELECT COUNT(*) AS n
             FROM protocol_release_consents
            WHERE protocol = 'saml' AND status IN ('active', 'refused')`
        )
        .get()
    ).toEqual({
      n: 0,
    });
    // Only the withdrawal's own history entry.
    expect(
      db
        .prepare(
          `SELECT COUNT(*) AS n
             FROM core_audit_events
            WHERE event_category = 'consent' AND event_type <> 'revoked'`
        )
        .get()
    ).toEqual({ n: 0 });
  });

  it('does not read a decision made under another generation', async () => {
    const { adapter } = createDatabase();
    await recordSamlSpReleaseDecision(adapter, {
      ...KEY,
      consentGeneration: 0,
      decision: approval(),
      operationId: 'op-1',
      now: 1000,
    });
    await expect(
      findSamlSpReleaseConsent(adapter, { ...KEY, consentGeneration: 1 })
    ).resolves.toBeNull();
  });

  it('withdraws a decision: the record is gone and the generation moves on', async () => {
    const { adapter } = createDatabase();
    await recordSamlSpReleaseDecision(adapter, {
      ...KEY,
      consentGeneration: 0,
      decision: approval(),
      operationId: 'op-1',
      now: 1000,
    });
    await expect(withdrawSamlSpReleaseConsent(adapter, { ...KEY, now: 2000 })).resolves.toEqual({
      withdrawn: true,
    });
    await expect(findSamlSpReleaseConsentGeneration(adapter, KEY)).resolves.toBe(1);
    await expect(
      findSamlSpReleaseConsent(adapter, { ...KEY, consentGeneration: 1 })
    ).resolves.toBeNull();
    await expect(withdrawSamlSpReleaseConsent(adapter, { ...KEY, now: 3000 })).resolves.toEqual({
      withdrawn: false,
    });
  });

  it('does not read a record it cannot parse as an approval', async () => {
    const { adapter, db } = createDatabase();
    db.exec('PRAGMA ignore_check_constraints = ON');
    await recordSamlSpReleaseDecision(adapter, {
      ...KEY,
      consentGeneration: 0,
      decision: approval(),
      operationId: 'op-1',
      now: 1000,
    });
    db.prepare(
      "UPDATE protocol_release_consents SET approved_json = 'not json' WHERE protocol = 'saml'"
    ).run();
    await expect(
      findSamlSpReleaseConsent(adapter, { ...KEY, consentGeneration: 0 })
    ).resolves.toBeNull();
  });

  it('lists decisions with the SP name, and a trusted SP as approved by its trust', async () => {
    const { adapter, db } = createDatabase();
    await recordSamlSpReleaseDecision(adapter, {
      ...KEY,
      consentGeneration: 0,
      decision: approval(),
      operationId: 'op-1',
      now: 1000,
    });
    db.prepare(
      `INSERT INTO external_identity_providers
         (id, name, provider_type, config_json, created_at, updated_at, tenant_id)
       VALUES ('sp-1', 'Library', 'saml_sp', ?, 1, 1, 'tenant-a')`
    ).run(JSON.stringify({ entityId: KEY.spEntityId }));
    const listed = await listSamlSpReleaseConsentsWithProviders({
      accountCore: adapter,
      tenantMetadata: adapter,
      tenantId: KEY.tenantId,
      userId: KEY.userId,
    });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      spEntityId: KEY.spEntityId,
      spName: 'Library',
      currentBasis: null,
      release: { basis: 'user', refused: false },
    });
    expect(listed[0].release).not.toHaveProperty('labels');
  });

  it('keeps the labels the consent screen showed for the presented items, and lists them', async () => {
    const { adapter, db } = createDatabase();
    const ENTITLEMENT = '["attribute","eduPersonEntitlement",null]';
    const BLANK = '["attribute","blank",null]';
    const many: Array<[string, string]> = Array.from({ length: 101 }, (_, n) => [
      `["attribute","a${n}",null]`,
      `A${n}`,
    ]);
    const storedLabels = () =>
      JSON.parse(
        (
          db
            .prepare("SELECT labels_json FROM protocol_release_consents WHERE protocol = 'saml'")
            .get() as {
            labels_json: string;
          }
        ).labels_json
      ) as Record<string, string>;
    // Not kept: a label of an item that was not presented, one over the length cap, a blank one.
    await recordSamlSpReleaseDecision(adapter, {
      ...KEY,
      consentGeneration: 0,
      decision: approval({
        presented: [NAMEID, MAIL, AFFILIATION, ENTITLEMENT, BLANK],
        labels: {
          [MAIL]: 'Email address',
          [AFFILIATION]: 'Affiliation',
          [NAMEID]: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
          '["attribute","notPresented",null]': 'Dropped',
          [ENTITLEMENT]: 'x'.repeat(201),
          [BLANK]: '   ',
        },
      }),
      operationId: 'op-1',
      now: 1000,
    });
    expect(storedLabels()).toEqual({
      [MAIL]: 'Email address',
      [AFFILIATION]: 'Affiliation',
      [NAMEID]: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
    });

    // Capped at 100 entries: the first ones in key order.
    await recordSamlSpReleaseDecision(adapter, {
      ...KEY,
      consentGeneration: 0,
      decision: approval({
        presented: many.map(([key]) => key),
        labels: Object.fromEntries(many),
      }),
      operationId: 'op-1a',
      now: 1200,
    });
    const capped = storedLabels();
    expect(Object.keys(capped)).toHaveLength(100);
    expect(capped['["attribute","a0",null]']).toBe('A0');
    expect(capped).not.toHaveProperty('["attribute","a99",null]');

    // Within the caps, every presented item's label is kept and listed.
    await recordSamlSpReleaseDecision(adapter, {
      ...KEY,
      consentGeneration: 0,
      decision: approval({
        presented: [NAMEID, MAIL, AFFILIATION, ENTITLEMENT],
        labels: {
          [MAIL]: 'Email address',
          [AFFILIATION]: 'Affiliation',
          [NAMEID]: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
          [ENTITLEMENT]: 'y'.repeat(200),
        },
      }),
      operationId: 'op-1b',
      now: 1500,
    });
    expect(storedLabels()).toEqual({
      [MAIL]: 'Email address',
      [AFFILIATION]: 'Affiliation',
      [NAMEID]: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
      [ENTITLEMENT]: 'y'.repeat(200),
    });
    const listed = await listSamlSpReleaseConsentsWithProviders({
      accountCore: adapter,
      tenantMetadata: adapter,
      tenantId: KEY.tenantId,
      userId: KEY.userId,
    });
    expect(listed[0].release?.labels).toEqual({
      [MAIL]: 'Email address',
      [AFFILIATION]: 'Affiliation',
      [NAMEID]: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
      [ENTITLEMENT]: 'y'.repeat(200),
    });

    // A new decision without labels replaces them; unreadable stored labels are left out.
    await recordSamlSpReleaseDecision(adapter, {
      ...KEY,
      consentGeneration: 0,
      decision: approval(),
      operationId: 'op-2',
      now: 2000,
    });
    expect(
      (
        db
          .prepare("SELECT labels_json FROM protocol_release_consents WHERE protocol = 'saml'")
          .get() as {
          labels_json: string | null;
        }
      ).labels_json
    ).toBeNull();
    db.exec('PRAGMA ignore_check_constraints = ON');
    db.prepare(
      "UPDATE protocol_release_consents SET labels_json = '[1,2]' WHERE protocol = 'saml'"
    ).run();
    const relisted = await listSamlSpReleaseConsentsWithProviders({
      accountCore: adapter,
      tenantMetadata: adapter,
      tenantId: KEY.tenantId,
      userId: KEY.userId,
    });
    expect(relisted[0].release).toMatchObject({ basis: 'user', approved: [MAIL, NAMEID] });
    expect(relisted[0].release).not.toHaveProperty('labels');
  });
});
