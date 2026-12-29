// What an administrator does to end a user's sign-ins, over the HTTP runtime of a fresh
// environment, for the SQLite and the PostgreSQL test of it: every session at once, the refresh
// tokens, a consent to a client and an agreement to a consent statement. Its own SQL runs on both
// engines. Not a test file itself.
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import {
  ensureAccountAuthenticationState,
  findCanonicalAccountAuthenticationState,
  tier2CodeBound,
} from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import {
  createRefreshTokenFamily,
  refreshFamilyRpcByJti,
} from '@authrim/ar-lib-core/services/refresh-token-family-store';
import type { AuthRuntimePorts } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import { admitCodeBound, codeBoundPlan } from '../../../ar-token/src/grant-bound';

const TENANT = 'default';

export interface UserSignInEndsContext {
  /** Sends a request as the signed-in administrator. */
  send(
    path: string,
    init?: { method?: string; body?: unknown }
  ): Promise<{ status: number; body: Record<string, unknown> }>;
  /** Creates an active user and answers its ID. */
  createUser(): Promise<string>;
  /** The Core database as its owner. */
  core: DatabaseAdapter;
  /** The ports of a tenant runtime over the same state as the Admin API's. */
  auth: AuthRuntimePorts;
}

export function testEndingUserSignIns(
  context: () => UserSignInEndsContext,
  /**
   * Whether `createUser` leaves the user with a sign-in state already (the Admin API's own create
   * does; a user seeded into Core alone has none).
   */
  options: { createdUsersHaveState: boolean }
): void {
  const env = () => ({ AUTH_RUNTIME_PORTS: context().auth }) as unknown as Env;

  async function ok(path: string, init?: { method?: string; body?: unknown }) {
    const response = await context().send(path, init);
    expect(response.status, `${path}: ${JSON.stringify(response.body)}`).toBe(200);
    return response.body;
  }
  async function newUser(): Promise<string> {
    const userId = await context().createUser();
    await context()
      .auth.sessionRevocation.forAccount({ tenantId: TENANT, userId })
      .initializeAccountStateRpc(TENANT, userId, `account:${userId}`, 'active', Date.now());
    return userId;
  }
  async function signIn(userId: string) {
    const { sessions } = context().auth;
    const sessionId = await sessions.newSessionId({ tenantId: TENANT });
    const rpc = sessions.forSession({ tenantId: TENANT, sessionId });
    await rpc.createSessionRpc(sessionId, userId, 3600, undefined, TENANT);
    return { sessionId, read: () => rpc.getSessionRpc(sessionId) };
  }
  /** What the token endpoint decides for a code of this bound, over the tenant runtime's ports. */
  async function redeem(userId: string, issued: Awaited<ReturnType<typeof tier2CodeBound>>) {
    const { core } = context();
    const tenantEnv = {
      ...env(),
      RUNTIME_DATA_PORTS: { resolveAccountCoreForLifecycleGate: async () => core },
    } as unknown as Env;
    await ensureAccountAuthenticationState(tenantEnv, TENANT, userId, () =>
      findCanonicalAccountAuthenticationState(core, TENANT, userId)
    );
    // As the code store hands back a bound its producer supplied.
    const bound = { ...issued, source: 'supplied' };
    return admitCodeBound(tenantEnv, { tenantId: TENANT, userId }, codeBoundPlan({ bound }));
  }
  async function refreshFamily(userId: string, clientId: string) {
    const { jti } = await createRefreshTokenFamily(env(), {
      tenantId: TENANT,
      userId,
      clientId,
      scope: 'openid',
      ttl: 3600,
    });
    return () => refreshFamilyRpcByJti(env(), clientId, jti, TENANT).getFamilyRpc(userId);
  }
  const consentTo = (userId: string, clientId: string) =>
    context().core.execute(
      `INSERT INTO protocol_release_consents
         (id, tenant_id, protocol, user_id, target_id, status, scope, granted_at, created_at, updated_at)
       VALUES (?, ?, 'oauth2', ?, ?, 'active', 'openid profile', ?, ?, ?)`,
      [randomUUID(), TENANT, userId, clientId, Date.now(), Date.now(), Date.now()]
    );

  it('ends every session of a user, and not one started afterwards', async () => {
    const userId = await newUser();
    const [indexed, other] = [await signIn(userId), await signIn(userId)];
    await context().core.execute(
      'INSERT INTO sessions (id, user_id, expires_at, created_at, tenant_id) VALUES (?, ?, ?, ?, ?)',
      [indexed.sessionId, userId, Date.now() + 3_600_000, Date.now(), TENANT]
    );
    expect(await other.read()).toMatchObject({ userId });

    expect(await ok(`/api/admin/users/${userId}/sessions`, { method: 'DELETE' })).toMatchObject({
      success: true,
      userId,
      revokedCount: 1,
      storeRevokedCount: 1,
    });
    expect(await indexed.read()).toBeNull();
    expect(await other.read()).toBeNull();
    expect(
      await context().core.query('SELECT id FROM sessions WHERE user_id = ?', [userId])
    ).toEqual([]);

    const after = await signIn(userId);
    expect(await after.read()).toMatchObject({ userId });
  });

  // Registered only where it can start from no state: a skipped test fails the PostgreSQL job.
  const itFromNoState = options.createdUsersHaveState ? undefined : it;
  itFromNoState?.('refuses a code issued before the user had any sign-in state', async () => {
    const [ended, kept] = [await context().createUser(), await context().createUser()];
    const stateOf = (userId: string) =>
      context()
        .auth.sessionRevocation.forAccount({ tenantId: TENANT, userId })
        .getAccountStateRpc(TENANT, userId, `account:${userId}`);
    expect((await stateOf(ended)).lifecycle).toBeNull();
    // As an external sign-in without SSO issues it: no session, the bound of an absent epoch.
    const bound = await tier2CodeBound(env(), { tenantId: TENANT, userId: ended });
    expect(bound).toEqual({ kind: 'bound', ms: 1 });

    await ok(`/api/admin/users/${ended}/sessions`, { method: 'DELETE' });
    expect(await stateOf(ended)).toMatchObject({
      lifecycle: 'active',
      revokedAfterMs: expect.any(Number) as number,
    });
    expect(await redeem(ended, bound)).toEqual({ outcome: 'deny', reason: 'grant_revoked' });
    // The same code of a user nothing was ended for is redeemed, and a later one of this user.
    expect(await redeem(kept, bound)).toMatchObject({ outcome: 'allow' });
    const later = await tier2CodeBound(env(), { tenantId: TENANT, userId: ended });
    expect(await redeem(ended, later)).toMatchObject({ outcome: 'allow' });
  });

  it('answers 404 for the sessions of a user that does not exist', async () => {
    const { status } = await context().send('/api/admin/users/no-such-user/sessions', {
      method: 'DELETE',
    });
    expect(status).toBe(404);
  });

  it('revokes the refresh tokens of a user, of one client or of all', async () => {
    const userId = await newUser();
    const one = await refreshFamily(userId, 'client-one');
    const two = await refreshFamily(userId, 'client-two');
    const path = `/api/admin/users/${userId}/refresh-tokens`;

    expect(await ok(`${path}?clientId=client-one`, { method: 'DELETE' })).toMatchObject({
      revoked: 1,
    });
    expect(await one()).toBeNull();
    expect(await two()).not.toBeNull();
    expect(await ok(path, { method: 'DELETE' })).toMatchObject({ revoked: 1 });
    expect(await two()).toBeNull();
    expect(await ok(path, { method: 'DELETE' })).toMatchObject({ revoked: 0 });
  });

  it('lists a consent to a client and withdraws it with the refresh tokens under it', async () => {
    const userId = await newUser();
    const kept = await refreshFamily(userId, 'client-kept');
    const ended = await refreshFamily(userId, 'client-ended');
    await consentTo(userId, 'client-kept');
    await consentTo(userId, 'client-ended');
    const path = `/api/admin/users/${userId}/consents`;
    expect(await ok(path)).toMatchObject({ userId, total: 2 });

    await ok(`${path}/client-ended`, { method: 'DELETE' });
    expect(await ended()).toBeNull();
    expect(await kept()).not.toBeNull();
    expect(await ok(path)).toMatchObject({ total: 1, consents: [{ clientId: 'client-kept' }] });
    expect(
      await context().core.query(
        `SELECT event_category, event_type, client_id FROM core_audit_events
          WHERE tenant_id = ? AND subject_id = ?`,
        [TENANT, userId]
      )
    ).toEqual([{ event_category: 'consent', event_type: 'revoked', client_id: 'client-ended' }]);
  });

  it('lists an agreement to a consent statement and withdraws it, with its history', async () => {
    const userId = await newUser();
    const statementId = randomUUID();
    const versionId = randomUUID();
    const now = Date.now();
    await context().core.execute(
      `INSERT INTO consent_statements (id, tenant_id, slug, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
      [statementId, TENANT, `news-${statementId}`, now, now]
    );
    await context().core.execute(
      `INSERT INTO consent_statement_versions
         (id, tenant_id, statement_id, version, effective_at, is_current, status, created_at, updated_at)
       VALUES (?, ?, ?, '20260101', ?, 1, 'active', ?, ?)`,
      [versionId, TENANT, statementId, now, now, now]
    );
    await context().core.execute(
      `INSERT INTO user_consent_records
         (id, tenant_id, user_id, statement_id, version_id, version, status, granted_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '20260101', 'granted', ?, ?, ?)`,
      [randomUUID(), TENANT, userId, statementId, versionId, now, now, now]
    );
    const path = `/api/admin/users/${userId}/consent-records`;
    expect(await ok(path)).toMatchObject({
      records: [{ statement_id: statementId, slug: `news-${statementId}`, status: 'granted' }],
    });

    await ok(`${path}/${statementId}/withdraw`, { method: 'POST', body: {} });
    expect(await ok(path)).toMatchObject({
      records: [{ statement_id: statementId, status: 'withdrawn' }],
    });
    expect(await ok(`${path}/${statementId}/history`)).toMatchObject({
      history: [
        {
          action: 'withdrawn',
          status_before: 'granted',
          status_after: 'withdrawn',
          user_id: userId,
        },
      ],
    });
    const again = await context().send(`${path}/${statementId}/withdraw`, {
      method: 'POST',
      body: {},
    });
    expect(again.status).toBe(400);
  });
}
