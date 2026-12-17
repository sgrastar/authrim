/**
 * The passkey enrolment link cases, run against a real migrated Core database on each engine
 * (`*.real-sql.test.ts` on SQLite behind the D1 adapter, `*.postgres.test.ts` on PostgreSQL).
 * Each case uses its own tenant, so the engines can share one database per file.
 *
 * After every refused or failed operation the five tables the operations touch are compared with
 * a snapshot taken just before it: nothing may have changed. That includes `identity_accounts`
 * whole, `updated_at` too: the hold statement sets `updated_at = updated_at`, which leaves the
 * value as it was.
 */
import { describe, expect, it } from 'vitest';
import type { DatabaseAdapter, PreparedStatement } from '../../../db/adapter';
import { hooked } from '../../../repositories/__tests__/helpers/two-connection-stores';
import {
  consumeEnrolmentLink,
  deriveEnrolmentPasskeyId,
  enrolmentLinkBoundToAccount,
  generateEnrolmentToken,
  hashEnrolmentToken,
  issueEnrolmentLink,
  passkeyRouteOperationId,
  passkeyRouteOutboxId,
  readAccountGateSnapshot,
  readEnrolmentLink,
  revokeEnrolmentLink,
  type ConsumeEnrolmentLinkInput,
  type EnrolmentCoCommit,
  type EnrolmentObservation,
  type IssueEnrolmentLinkInput,
} from '..';

export interface EnrolmentWorld {
  /** Two independent connections to the same database. */
  a: DatabaseAdapter;
  b: DatabaseAdapter;
}

const NOW = 1_800_000_000_000;
const TTL_SECONDS = 3600;

interface Ctx {
  tenantId: string;
  userId: string;
  accountId: string;
}

function newCtx(): Ctx {
  const id = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  return { tenantId: `tenant-${id}`, userId: `user-${id}`, accountId: `account-${id}` };
}

async function seedAccount(
  db: DatabaseAdapter,
  ctx: Ctx,
  options: { lifecycle?: string; publication?: string; metadata?: string | null } = {}
): Promise<void> {
  await db.execute(
    `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id,
       metadata_json, created_at, updated_at, directory_publication_state, account_route_generation)
     VALUES (?, ?, 'user', ?, ?, ?, 1, 1, ?, 3)`,
    [
      ctx.accountId,
      ctx.tenantId,
      options.lifecycle ?? 'active',
      ctx.userId,
      options.metadata === undefined
        ? '{"status":"active","lifecycle_version":1}'
        : options.metadata,
      options.publication ?? 'active',
    ]
  );
}

async function seedPasskey(
  db: DatabaseAdapter,
  ctx: Ctx,
  credentialId: string,
  userId = ctx.userId
) {
  await db.execute(
    `INSERT INTO passkeys (id, tenant_id, user_id, credential_id, public_key, counter, created_at)
     VALUES (?, ?, ?, ?, 'pk', 0, 1)`,
    [`existing-${crypto.randomUUID()}`, ctx.tenantId, userId, credentialId]
  );
}

async function observe(db: DatabaseAdapter, ctx: Ctx): Promise<EnrolmentObservation> {
  const account = await readAccountGateSnapshot(db, ctx.tenantId, ctx.userId);
  if (!account) throw new Error('test account missing');
  return { account, link: await readEnrolmentLink(db, ctx.tenantId, ctx.userId) };
}

/** A co-committed marker (as the administrator's audit marker would be), one per operation. */
function marker(ctx: Ctx, id: string): EnrolmentCoCommit {
  return (gate) => ({
    sql: `INSERT INTO core_audit_events (id, tenant_id, event_category, event_type, payload_json, created_at)
          SELECT CAST(? AS TEXT), CAST(? AS TEXT), 'admin', 'marker', '{}', CAST(? AS BIGINT)
            FROM ${gate.table} WHERE ${gate.where}`,
    params: [id, ctx.tenantId, NOW, ...gate.params],
  });
}

async function issueInput(
  ctx: Ctx,
  observed: EnrolmentObservation,
  overrides: Partial<IssueEnrolmentLinkInput> & { token?: string } = {}
): Promise<IssueEnrolmentLinkInput & { token: string }> {
  const token = overrides.token ?? generateEnrolmentToken();
  return {
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    operationId: `issue-${crypto.randomUUID()}`,
    now: NOW,
    ttlSeconds: TTL_SECONDS,
    tokenSha256: await hashEnrolmentToken(token),
    issuedBy: 'admin-1',
    issuerEnvironmentId: 'env-1',
    allowAdditional: false,
    loginOrigin: 'https://login.example.test',
    rpId: 'example.test',
    observed,
    ...overrides,
    token,
  };
}

async function issue(
  db: DatabaseAdapter,
  ctx: Ctx,
  overrides: Partial<IssueEnrolmentLinkInput> = {}
): Promise<{ token: string; version: number }> {
  const input = await issueInput(ctx, await observe(db, ctx), overrides);
  const result = await issueEnrolmentLink(db, input);
  if (!result.ok) throw new Error(`issue refused: ${result.reason}`);
  return { token: input.token, version: result.version };
}

async function consumeInput(
  ctx: Ctx,
  observed: EnrolmentObservation,
  token: string,
  overrides: Partial<ConsumeEnrolmentLinkInput> = {}
): Promise<ConsumeEnrolmentLinkInput> {
  const operationId = overrides.operationId ?? `consume-${crypto.randomUUID()}`;
  const passkeyId = await deriveEnrolmentPasskeyId(ctx.tenantId, ctx.userId, operationId);
  return {
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    operationId,
    token,
    now: NOW + 1000,
    minIssuedAtMs: 0,
    observed,
    passkey: {
      credentialId: `cred-${crypto.randomUUID()}`,
      publicKey: 'public-key',
      counter: 0,
      transports: ['internal', 'hybrid'],
      deviceName: 'Laptop',
      aaguid: 'aaguid-1',
    },
    outbox: {
      id: passkeyRouteOutboxId(passkeyId),
      operationId: passkeyRouteOperationId(passkeyId),
      routeGeneration: observed.account.accountRouteGeneration,
      routeSchemaVersion: 1,
      hmacKeyGeneration: 1,
      payloadJson: JSON.stringify({ passkeyId }),
      createdAtSeconds: Math.floor(NOW / 1000),
      updatedAtSeconds: Math.floor(NOW / 1000),
    },
    ...overrides,
  };
}

const TABLES: ReadonlyArray<[string, string, string]> = [
  ['identity_accounts', 'tenant_id', 'id'],
  ['core_coordination_state', 'scope_id', 'state_key'],
  ['passkeys', 'tenant_id', 'id'],
  ['core_event_outbox', 'tenant_id', 'id'],
  ['core_audit_events', 'tenant_id', 'id'],
];

async function snapshot(db: DatabaseAdapter, ctx: Ctx): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const [table, scope, order] of TABLES)
    out[table] = await db.query(`SELECT * FROM ${table} WHERE ${scope} = ? ORDER BY ${order}`, [
      ctx.tenantId,
    ]);
  return out;
}

async function count(db: DatabaseAdapter, table: string, ctx: Ctx): Promise<number> {
  const scope = table === 'core_coordination_state' ? 'scope_id' : 'tenant_id';
  const row = await db.queryOne<{ n: number | string }>(
    `SELECT COUNT(*) AS n FROM ${table} WHERE ${scope} = ?`,
    [ctx.tenantId]
  );
  return Number(row?.n ?? 0);
}

const isConsumeBatch = (statements: readonly PreparedStatement[]) =>
  statements.some((statement) => statement.sql.includes("SET status = 'consumed'"));
const isIssueBatch = (statements: readonly PreparedStatement[]) =>
  statements.some(
    (statement) =>
      statement.sql.includes("SET status = 'issued'") ||
      statement.sql.includes('INSERT INTO core_coordination_state')
  );

async function suspend(db: DatabaseAdapter, ctx: Ctx, state: string, metadata: string) {
  await db.execute(
    'UPDATE identity_accounts SET lifecycle_state = ?, metadata_json = ? WHERE id = ?',
    [state, metadata, ctx.accountId]
  );
}

export function defineEnrolmentScenarios(label: string, world: () => EnrolmentWorld): void {
  describe(`passkey enrolment link (${label})`, () => {
    describe('issue', () => {
      it('creates the link row, stores only the token hash and co-commits the marker', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const input = await issueInput(ctx, await observe(a, ctx), {
          coCommit: [marker(ctx, `marker-${ctx.userId}`)],
          reasonHash: 'r'.repeat(64),
        });
        const result = await issueEnrolmentLink(a, input);
        expect(result).toEqual({ ok: true, version: 1, expiresAtMs: NOW + TTL_SECONDS * 1000 });
        const link = await readEnrolmentLink(a, ctx.tenantId, ctx.userId);
        expect(link).toMatchObject({
          status: 'issued',
          version: 1,
          correlationId: input.operationId,
          expiresAtMs: NOW + TTL_SECONDS * 1000,
          issuedAtMs: NOW,
        });
        expect(link?.value).toMatchObject({
          v: 1,
          tokenSha256: input.tokenSha256,
          accountId: ctx.accountId,
          allowAdditional: false,
          accountMetadataAtIssue: '{"status":"active","lifecycle_version":1}',
          lifecycleStateAtIssue: 'active',
          revokedAfterMsAtIssue: null,
          reasonHash: 'r'.repeat(64),
        });
        const raw = await a.queryOne<{ value_json: string }>(
          'SELECT value_json FROM core_coordination_state WHERE scope_id = ?',
          [ctx.tenantId]
        );
        expect(raw?.value_json).not.toContain(input.token);
        expect(await count(a, 'core_audit_events', ctx)).toBe(1);
      });

      it('replaces an issued link with a new version and token', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const first = await issue(a, ctx);
        const second = await issue(a, ctx);
        expect(second.version).toBe(2);
        const link = await readEnrolmentLink(a, ctx.tenantId, ctx.userId);
        expect(link?.value?.tokenSha256).toBe(await hashEnrolmentToken(second.token));
        expect(link?.value?.tokenSha256).not.toBe(await hashEnrolmentToken(first.token));
      });

      it('refuses a stale link version (another issue landed after the read)', async () => {
        const { a, b } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const stale = await observe(a, ctx);
        await issue(b, ctx);
        const before = await snapshot(a, ctx);
        const input = await issueInput(ctx, stale, { coCommit: [marker(ctx, 'stale-marker')] });
        expect(await issueEnrolmentLink(a, input)).toEqual({ ok: false, reason: 'account_busy' });
        expect(await snapshot(a, ctx)).toEqual(before);
      });

      it.each([['suspended'], ['locked'], ['deleting']])('refuses a %s account', async (state) => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx, { lifecycle: state });
        const before = await snapshot(a, ctx);
        const input = await issueInput(ctx, await observe(a, ctx), {
          coCommit: [marker(ctx, `m-${state}`)],
        });
        expect(await issueEnrolmentLink(a, input)).toEqual({
          ok: false,
          reason: 'account_not_active',
        });
        expect(await snapshot(a, ctx)).toEqual(before);
      });

      it('refuses when the metadata changed between the read and the batch', async () => {
        const { a, b } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const observed = await observe(a, ctx);
        await b.execute('UPDATE identity_accounts SET metadata_json = ? WHERE id = ?', [
          '{"status":"active","lifecycle_version":2}',
          ctx.accountId,
        ]);
        const before = await snapshot(a, ctx);
        const input = await issueInput(ctx, observed);
        expect(await issueEnrolmentLink(a, input)).toEqual({ ok: false, reason: 'account_busy' });
        expect(await snapshot(a, ctx)).toEqual(before);
      });

      it('refuses a user who already has a passkey unless another is allowed', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        await seedPasskey(a, ctx, 'cred-existing');
        const before = await snapshot(a, ctx);
        const refused = await issueInput(ctx, await observe(a, ctx), {
          coCommit: [marker(ctx, 'm-passkey')],
        });
        expect(await issueEnrolmentLink(a, refused)).toEqual({
          ok: false,
          reason: 'user_already_has_passkey',
        });
        expect(await snapshot(a, ctx)).toEqual(before);
        const allowed = await issueInput(ctx, await observe(a, ctx), { allowAdditional: true });
        expect(await issueEnrolmentLink(a, allowed)).toMatchObject({ ok: true, version: 1 });
      });

      it('refuses an absent account', async () => {
        const { a, b } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const observed = await observe(a, ctx);
        await b.execute('DELETE FROM identity_accounts WHERE id = ?', [ctx.accountId]);
        const before = await snapshot(a, ctx);
        expect(await issueEnrolmentLink(a, await issueInput(ctx, observed))).toEqual({
          ok: false,
          reason: 'not_found',
        });
        expect(await snapshot(a, ctx)).toEqual(before);
      });

      it('waits for the previous consumption to be published before replacing it', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx);
        const consumed = await consumeEnrolmentLink(
          a,
          await consumeInput(ctx, await observe(a, ctx), token)
        );
        expect(consumed.ok).toBe(true);
        if (!consumed.ok) return;
        const outboxId = passkeyRouteOutboxId(consumed.passkeyId);

        // prepared: refused
        let before = await snapshot(a, ctx);
        let input = await issueInput(ctx, await observe(a, ctx), {
          allowAdditional: true,
          coCommit: [marker(ctx, 'm-prepared')],
        });
        expect(await issueEnrolmentLink(a, input)).toEqual({
          ok: false,
          reason: 'enrolment_publication_pending',
        });
        expect(await snapshot(a, ctx)).toEqual(before);

        // missing: refused
        await a.execute('DELETE FROM core_event_outbox WHERE id = ?', [outboxId]);
        before = await snapshot(a, ctx);
        input = await issueInput(ctx, await observe(a, ctx), { allowAdditional: true });
        expect(await issueEnrolmentLink(a, input)).toEqual({
          ok: false,
          reason: 'enrolment_publication_pending',
        });
        expect(await snapshot(a, ctx)).toEqual(before);

        // missing and the passkey removed as well: nothing is left to publish, so allowed
        await a.execute('DELETE FROM passkeys WHERE id = ?', [consumed.passkeyId]);
        input = await issueInput(ctx, await observe(a, ctx));
        expect(await issueEnrolmentLink(a, input)).toMatchObject({ ok: true, version: 3 });
      });

      it('replaces a consumed link once its publication is under way', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx);
        const consumed = await consumeEnrolmentLink(
          a,
          await consumeInput(ctx, await observe(a, ctx), token)
        );
        expect(consumed.ok).toBe(true);
        if (!consumed.ok) return;
        const outboxId = passkeyRouteOutboxId(consumed.passkeyId);
        await a.execute('DELETE FROM core_event_outbox WHERE id = ?', [outboxId]);
        let input = await issueInput(ctx, await observe(a, ctx), { allowAdditional: true });
        await a.execute(
          `INSERT INTO core_event_outbox (id, tenant_id, outbox_kind, topic, event_type, status,
             payload_json, created_at, updated_at)
           VALUES (?, ?, 'account_routing', 'account.routing', 'identifier_added', 'pending', '{}', 1, 1)`,
          [outboxId, ctx.tenantId]
        );
        input = await issueInput(ctx, await observe(a, ctx), { allowAdditional: true });
        expect(await issueEnrolmentLink(a, input)).toMatchObject({ ok: true, version: 3 });
      });

      it('reports a committed issue whose answer was lost as issued', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const lossy = hooked(a);
        lossy.on({ when: isIssueBatch, mode: 'lose_ack' });
        const input = await issueInput(ctx, await observe(a, ctx), {
          coCommit: [marker(ctx, 'm-lost')],
        });
        expect(await issueEnrolmentLink(lossy.adapter, input)).toMatchObject({
          ok: true,
          version: 1,
        });
        expect(await count(a, 'core_audit_events', ctx)).toBe(1);
      });
    });

    describe('revoke', () => {
      it('revokes an issued link with its co-committed marker', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        await issue(a, ctx);
        const result = await revokeEnrolmentLink(a, {
          tenantId: ctx.tenantId,
          userId: ctx.userId,
          operationId: 'revoke-1',
          now: NOW + 1,
          expectedVersion: 1,
          coCommit: [marker(ctx, 'm-revoke')],
        });
        expect(result).toEqual({ ok: true, version: 2 });
        expect(await readEnrolmentLink(a, ctx.tenantId, ctx.userId)).toMatchObject({
          status: 'revoked',
          version: 2,
          correlationId: 'revoke-1',
        });
        expect(await count(a, 'core_audit_events', ctx)).toBe(1);
      });

      it('answers revoked, used, absent and moved links without a write', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const revoke = (operationId: string, expectedVersion?: number) =>
          revokeEnrolmentLink(a, {
            tenantId: ctx.tenantId,
            userId: ctx.userId,
            operationId,
            now: NOW + 1,
            expectedVersion,
            coCommit: [marker(ctx, `m-${operationId}`)],
          });
        let before = await snapshot(a, ctx);
        expect(await revoke('r-absent')).toEqual({ ok: false, reason: 'not_found' });
        expect(await snapshot(a, ctx)).toEqual(before);

        await issue(a, ctx);
        before = await snapshot(a, ctx);
        expect(await revoke('r-moved', 7)).toEqual({ ok: false, reason: 'account_busy' });
        expect(await snapshot(a, ctx)).toEqual(before);

        expect((await revoke('r-1')).ok).toBe(true);
        before = await snapshot(a, ctx);
        expect(await revoke('r-2')).toEqual({ ok: false, reason: 'already_revoked' });
        expect(await snapshot(a, ctx)).toEqual(before);

        const { token } = await issue(a, ctx);
        expect(
          (await consumeEnrolmentLink(a, await consumeInput(ctx, await observe(a, ctx), token))).ok
        ).toBe(true);
        before = await snapshot(a, ctx);
        expect(await revoke('r-3')).toEqual({ ok: false, reason: 'enrolment_link_used' });
        expect(await snapshot(a, ctx)).toEqual(before);
      });

      it('reports a committed revocation whose answer was lost as revoked', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        await issue(a, ctx);
        const lossy = hooked(a);
        lossy.on({
          when: (statements) => statements.some((s) => s.sql.includes("SET status = 'revoked'")),
          mode: 'lose_ack',
        });
        expect(
          await revokeEnrolmentLink(lossy.adapter, {
            tenantId: ctx.tenantId,
            userId: ctx.userId,
            operationId: 'revoke-lost',
            now: NOW + 1,
          })
        ).toEqual({ ok: true, version: 2 });
      });
    });

    describe('consume', () => {
      it('consumes the link and writes the passkey, its route publication and the audit event', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx);
        const input = await consumeInput(ctx, await observe(a, ctx), token, {
          auditEventId: `audit-${ctx.userId}`,
        });
        const result = await consumeEnrolmentLink(a, input);
        const passkeyId = await deriveEnrolmentPasskeyId(
          ctx.tenantId,
          ctx.userId,
          input.operationId
        );
        expect(result).toEqual({ ok: true, passkeyId });
        expect(passkeyId).toMatch(/^enrol-[0-9a-f]{32}$/u);
        expect(await readEnrolmentLink(a, ctx.tenantId, ctx.userId)).toMatchObject({
          status: 'consumed',
          version: 2,
          correlationId: input.operationId,
        });
        const passkey = await a.queryOne<Record<string, unknown>>(
          'SELECT * FROM passkeys WHERE id = ?',
          [passkeyId]
        );
        expect(passkey).toMatchObject({
          tenant_id: ctx.tenantId,
          user_id: ctx.userId,
          credential_id: input.passkey.credentialId,
          rp_id: 'example.test',
          public_key: 'public-key',
          transports: '["internal","hybrid"]',
          device_name: 'Laptop',
          aaguid: 'aaguid-1',
          last_used_at: null,
        });
        expect(Number(passkey?.counter)).toBe(0);
        expect(Number(passkey?.created_at)).toBe(NOW + 1000);
        const outbox = await a.queryOne<Record<string, unknown>>(
          'SELECT * FROM core_event_outbox WHERE id = ?',
          [input.outbox.id]
        );
        expect(outbox).toMatchObject({
          tenant_id: ctx.tenantId,
          outbox_kind: 'account_routing',
          topic: 'account.routing',
          event_type: 'identifier_added',
          subject_type: 'account',
          subject_id: ctx.accountId,
          operation_id: `passkey-route-${passkeyId}`,
          payload_json: input.outbox.payloadJson,
          status: 'prepared',
        });
        expect(Number(outbox?.route_generation)).toBe(3);
        expect(Number(outbox?.created_at)).toBe(Math.floor(NOW / 1000));
        const audit = await a.queryOne<Record<string, unknown>>(
          'SELECT * FROM core_audit_events WHERE id = ?',
          [`audit-${ctx.userId}`]
        );
        expect(audit).toMatchObject({
          event_category: 'credential',
          event_type: 'user.passkey_enrolment.consumed',
          result: 'success',
          actor_type: 'user',
          actor_id: ctx.userId,
          account_id: ctx.accountId,
          subject_id: ctx.userId,
          subject_type: 'user',
          resource_type: 'passkey',
          resource_id: passkeyId,
        });
        const hash = await hashEnrolmentToken(token);
        expect(JSON.parse(String(audit?.payload_json))).toEqual({
          linkVersion: 1,
          tokenHashPrefix: hash.slice(0, 8),
          passkeyId,
          allowAdditional: false,
        });
        expect(String(audit?.payload_json)).not.toContain(hash);
        expect(String(audit?.payload_json)).not.toContain(token);
      });

      it('answers a wrong token as no link, without a write', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        await issue(a, ctx);
        const before = await snapshot(a, ctx);
        const input = await consumeInput(ctx, await observe(a, ctx), generateEnrolmentToken());
        expect(await consumeEnrolmentLink(a, input)).toEqual({ ok: false, reason: 'not_found' });
        expect(await snapshot(a, ctx)).toEqual(before);
      });

      const refusals: ReadonlyArray<
        [string, string, (input: ConsumeEnrolmentLinkInput) => Partial<ConsumeEnrolmentLinkInput>]
      > = [
        ['an expired link', 'enrolment_link_expired', () => ({ now: NOW + TTL_SECONDS * 1000 })],
        [
          'a link issued before the fence',
          'enrolment_link_fenced',
          () => ({ minIssuedAtMs: NOW + 1 }),
        ],
      ];
      it.each(refusals)('refuses %s', async (_label, reason, override) => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx);
        const base = await consumeInput(ctx, await observe(a, ctx), token);
        const before = await snapshot(a, ctx);
        expect(await consumeEnrolmentLink(a, { ...base, ...override(base) })).toEqual({
          ok: false,
          reason,
        });
        expect(await snapshot(a, ctx)).toEqual(before);
      });

      it('refuses a revoked link', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx);
        const observed = await observe(a, ctx);
        await revokeEnrolmentLink(a, {
          tenantId: ctx.tenantId,
          userId: ctx.userId,
          operationId: 'revoke',
          now: NOW + 1,
        });
        const before = await snapshot(a, ctx);
        expect(await consumeEnrolmentLink(a, await consumeInput(ctx, observed, token))).toEqual({
          ok: false,
          reason: 'enrolment_link_revoked',
        });
        expect(await snapshot(a, ctx)).toEqual(before);
      });

      it('refuses a link that was already used', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx);
        const observed = await observe(a, ctx);
        expect((await consumeEnrolmentLink(a, await consumeInput(ctx, observed, token))).ok).toBe(
          true
        );
        const before = await snapshot(a, ctx);
        expect(await consumeEnrolmentLink(a, await consumeInput(ctx, observed, token))).toEqual({
          ok: false,
          reason: 'enrolment_link_used',
        });
        expect(await snapshot(a, ctx)).toEqual(before);
      });

      it('refuses when a passkey appeared after the read, unless the link allows another', async () => {
        const { a, b } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx);
        const observed = await observe(a, ctx);
        await seedPasskey(b, ctx, 'cred-meanwhile');
        const before = await snapshot(a, ctx);
        expect(await consumeEnrolmentLink(a, await consumeInput(ctx, observed, token))).toEqual({
          ok: false,
          reason: 'user_already_has_passkey',
        });
        expect(await snapshot(a, ctx)).toEqual(before);

        const allowed = await issue(a, ctx, { allowAdditional: true });
        const result = await consumeEnrolmentLink(
          a,
          await consumeInput(ctx, await observe(a, ctx), allowed.token)
        );
        expect(result.ok).toBe(true);
        expect(await count(a, 'passkeys', ctx)).toBe(2);
      });

      it.each([['suspended'], ['locked'], ['deleting']])(
        'refuses when the account became %s after the read',
        async (state) => {
          const { a, b } = world();
          const ctx = newCtx();
          await seedAccount(a, ctx);
          const { token } = await issue(a, ctx);
          const observed = await observe(a, ctx);
          await suspend(b, ctx, state, `{"status":"${state}","lifecycle_version":2}`);
          const before = await snapshot(a, ctx);
          expect(await consumeEnrolmentLink(a, await consumeInput(ctx, observed, token))).toEqual({
            ok: false,
            reason: 'account_not_active',
          });
          expect(await snapshot(a, ctx)).toEqual(before);
        }
      );

      it('refuses after a suspension and re-activation between the read and the batch', async () => {
        const { a, b } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx);
        const observed = await observe(a, ctx);
        const racing = hooked(a);
        let before: Record<string, unknown[]> = {};
        racing.on({
          when: isConsumeBatch,
          before: async () => {
            await suspend(b, ctx, 'suspended', '{"status":"suspended","lifecycle_version":2}');
            await suspend(b, ctx, 'active', '{"status":"active","lifecycle_version":3}');
            before = await snapshot(b, ctx);
          },
        });
        expect(
          await consumeEnrolmentLink(racing.adapter, await consumeInput(ctx, observed, token))
        ).toEqual({ ok: false, reason: 'enrolment_link_revoked' });
        expect(await snapshot(a, ctx)).toEqual(before);
      });

      it('refuses a link issued before a suspension and re-activation, even read afterwards', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx);
        await suspend(a, ctx, 'suspended', '{"status":"suspended","lifecycle_version":2}');
        await suspend(a, ctx, 'active', '{"status":"active","lifecycle_version":3}');
        const observed = await observe(a, ctx);
        expect(observed.link && enrolmentLinkBoundToAccount(observed.link, observed.account)).toBe(
          false
        );
        const before = await snapshot(a, ctx);
        expect(await consumeEnrolmentLink(a, await consumeInput(ctx, observed, token))).toEqual({
          ok: false,
          reason: 'enrolment_link_revoked',
        });
        expect(await snapshot(a, ctx)).toEqual(before);

        // A new link issued after the transition is bound to the account as it now stands.
        const reissued = await issue(a, ctx);
        const result = await consumeEnrolmentLink(
          a,
          await consumeInput(ctx, await observe(a, ctx), reissued.token)
        );
        expect(result.ok).toBe(true);
      });

      it('keeps the link usable after a write that leaves the metadata alone', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx);
        await a.execute(
          'UPDATE identity_accounts SET last_login_at = ?, updated_at = ? WHERE id = ?',
          [NOW, NOW, ctx.accountId]
        );
        const observed = await observe(a, ctx);
        expect(observed.link && enrolmentLinkBoundToAccount(observed.link, observed.account)).toBe(
          true
        );
        const result = await consumeEnrolmentLink(a, await consumeInput(ctx, observed, token));
        expect(result.ok).toBe(true);
      });

      it('is not refused by a write that leaves the lifecycle and the metadata alone', async () => {
        const { a, b } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx);
        const observed = await observe(a, ctx);
        const racing = hooked(a);
        racing.on({
          when: isConsumeBatch,
          before: async () => {
            await b.execute(
              'UPDATE identity_accounts SET last_login_at = ?, updated_at = ? WHERE id = ?',
              [NOW, NOW, ctx.accountId]
            );
          },
        });
        const result = await consumeEnrolmentLink(
          racing.adapter,
          await consumeInput(ctx, observed, token)
        );
        expect(result.ok).toBe(true);
      });

      it('refuses a credential id already registered in the tenant', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx, { allowAdditional: true });
        await seedPasskey(a, ctx, 'cred-taken', 'another-user');
        const before = await snapshot(a, ctx);
        const input = await consumeInput(ctx, await observe(a, ctx), token);
        input.passkey = { ...input.passkey, credentialId: 'cred-taken' };
        expect(await consumeEnrolmentLink(a, input)).toEqual({
          ok: false,
          reason: 'credential_already_registered',
        });
        expect(await snapshot(a, ctx)).toEqual(before);
      });

      it('rolls everything back when the audit event cannot be written', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx);
        const auditId = `taken-${ctx.userId}`;
        await a.execute(
          `INSERT INTO core_audit_events (id, tenant_id, event_category, event_type, payload_json, created_at)
           VALUES (?, ?, 'other', 'other', '{}', 1)`,
          [auditId, ctx.tenantId]
        );
        const before = await snapshot(a, ctx);
        const input = await consumeInput(ctx, await observe(a, ctx), token, {
          auditEventId: auditId,
        });
        await expect(consumeEnrolmentLink(a, input)).rejects.toThrow();
        expect(await snapshot(a, ctx)).toEqual(before);
      });

      it('rolls everything back when the route publication id already exists', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx);
        const input = await consumeInput(ctx, await observe(a, ctx), token);
        await a.execute(
          `INSERT INTO core_event_outbox (id, tenant_id, outbox_kind, topic, event_type, status,
             payload_json, created_at, updated_at)
           VALUES (?, ?, 'account_routing', 'account.routing', 'identifier_added', 'succeeded', '{}', 1, 1)`,
          [input.outbox.id, ctx.tenantId]
        );
        const before = await snapshot(a, ctx);
        await expect(consumeEnrolmentLink(a, input)).rejects.toThrow();
        expect(await snapshot(a, ctx)).toEqual(before);
      });

      it('lets exactly one of two concurrent consumptions win', async () => {
        const { a, b } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx);
        const observed = await observe(a, ctx);
        const results = await Promise.all([
          consumeEnrolmentLink(a, await consumeInput(ctx, observed, token)),
          consumeEnrolmentLink(b, await consumeInput(ctx, observed, token)),
        ]);
        expect(results.filter((result) => result.ok)).toHaveLength(1);
        expect(results.filter((result) => !result.ok)).toEqual([
          { ok: false, reason: 'enrolment_link_used' },
        ]);
        expect(await count(a, 'passkeys', ctx)).toBe(1);
        expect(await count(a, 'core_event_outbox', ctx)).toBe(1);
        expect(await count(a, 'core_audit_events', ctx)).toBe(1);
      });

      it('lets exactly one win when the second starts inside the first', async () => {
        const { a, b } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx);
        const observed = await observe(a, ctx);
        const racing = hooked(a);
        let inner: Awaited<ReturnType<typeof consumeEnrolmentLink>> | undefined;
        racing.on({
          when: isConsumeBatch,
          before: async () => {
            inner = await consumeEnrolmentLink(b, await consumeInput(ctx, observed, token));
          },
        });
        const outer = await consumeEnrolmentLink(
          racing.adapter,
          await consumeInput(ctx, observed, token)
        );
        expect(inner?.ok).toBe(true);
        expect(outer).toEqual({ ok: false, reason: 'enrolment_link_used' });
        expect(await count(a, 'passkeys', ctx)).toBe(1);
        expect(await count(a, 'core_event_outbox', ctx)).toBe(1);
        expect(await count(a, 'core_audit_events', ctx)).toBe(1);
      });

      it('refuses a consumption overtaken by a re-issue, keeping the new link', async () => {
        const { a, b } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx);
        const observed = await observe(a, ctx);
        const racing = hooked(a);
        let before: Record<string, unknown[]> = {};
        racing.on({
          when: isConsumeBatch,
          before: async () => {
            await issue(b, ctx);
            before = await snapshot(b, ctx);
          },
        });
        expect(
          await consumeEnrolmentLink(racing.adapter, await consumeInput(ctx, observed, token))
        ).toEqual({ ok: false, reason: 'enrolment_link_revoked' });
        expect(await snapshot(a, ctx)).toEqual(before);
        expect(await readEnrolmentLink(a, ctx.tenantId, ctx.userId)).toMatchObject({
          status: 'issued',
          version: 2,
        });
      });

      it('refuses a re-issue overtaken by a consumption', async () => {
        const { a, b } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx);
        const observed = await observe(a, ctx);
        const racing = hooked(a);
        let before: Record<string, unknown[]> = {};
        racing.on({
          when: isIssueBatch,
          before: async () => {
            const consumed = await consumeEnrolmentLink(
              b,
              await consumeInput(ctx, observed, token)
            );
            expect(consumed.ok).toBe(true);
            before = await snapshot(b, ctx);
          },
        });
        const input = await issueInput(ctx, observed, { allowAdditional: true });
        expect(await issueEnrolmentLink(racing.adapter, input)).toEqual({
          ok: false,
          reason: 'account_busy',
        });
        expect(await snapshot(a, ctx)).toEqual(before);
      });

      it('reports a committed consumption whose answer was lost as consumed', async () => {
        const { a } = world();
        const ctx = newCtx();
        await seedAccount(a, ctx);
        const { token } = await issue(a, ctx);
        const lossy = hooked(a);
        lossy.on({ when: isConsumeBatch, mode: 'lose_ack' });
        const input = await consumeInput(ctx, await observe(a, ctx), token);
        const result = await consumeEnrolmentLink(lossy.adapter, input);
        expect(result).toEqual({
          ok: true,
          passkeyId: await deriveEnrolmentPasskeyId(ctx.tenantId, ctx.userId, input.operationId),
        });
        expect(await count(a, 'passkeys', ctx)).toBe(1);
      });
    });
  });
}
