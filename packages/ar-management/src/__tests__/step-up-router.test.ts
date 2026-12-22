import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { exportJWK, generateKeyPair } from 'jose';
import type {
  Challenge,
  ConsumeChallengeRequest,
  Env,
  StoreChallengeRequest,
  TenantRuntimeRegistrySnapshot,
} from '@authrim/ar-lib-core';
import {
  clearTenantDatabaseResolverMemoryCache,
  consumeStepUpReceipt,
  issueStepUpToken,
  signTenantRuntimeRegistrySnapshot,
} from '@authrim/ar-lib-core';
import { createStepUpRouter, stepUpRouter, type StepUpRouterOptions } from '../routes/step-up';
import { DatabaseSync, type SQLInputValue } from './test-sqlite';

class InMemoryChallengeStore {
  readonly challenges = new Map<string, Challenge>();

  async storeChallengeRpc(request: StoreChallengeRequest): Promise<{ success: boolean }> {
    const now = Date.now();
    this.challenges.set(request.id, {
      id: request.id,
      tenantId: request.tenantId,
      type: request.type,
      userId: request.userId,
      challenge: request.challenge,
      email: request.email,
      redirectUri: request.redirectUri,
      metadata: request.metadata,
      createdAt: now,
      expiresAt: now + request.ttl * 1000,
      consumed: false,
    });
    return { success: true };
  }

  async getChallengeRpc(id: string): Promise<Challenge | null> {
    const challenge = this.challenges.get(id);
    if (!challenge || challenge.expiresAt <= Date.now()) {
      return null;
    }
    return challenge;
  }

  async consumeChallengeRpc(request: ConsumeChallengeRequest) {
    const challenge = await this.getChallengeRpc(request.id);
    if (!challenge || challenge.consumed) {
      throw new Error('Challenge not found or already consumed');
    }
    if (challenge.type !== request.type) {
      throw new Error('Challenge type mismatch');
    }
    if (challenge.tenantId !== request.tenantId) {
      throw new Error('Challenge tenant mismatch');
    }
    if (request.challenge && challenge.challenge !== request.challenge) {
      throw new Error('Challenge value mismatch');
    }
    challenge.consumed = true;
    this.challenges.set(request.id, challenge);
    return {
      challenge: challenge.challenge,
      userId: challenge.userId,
      email: challenge.email,
      redirectUri: challenge.redirectUri,
      metadata: challenge.metadata,
    };
  }
}

function createMockKV(data: Record<string, string> = {}): KVNamespace {
  const store = new Map(Object.entries(data));
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async ({ prefix }: { prefix?: string }) => ({
      keys: Array.from(store.keys())
        .filter((name) => !prefix || name.startsWith(prefix))
        .map((name) => ({ name })),
    }),
  } as unknown as KVNamespace;
}

function createIdempotencyD1(): D1Database {
  const entries = new Map<string, Record<string, unknown>>();
  return {
    prepare: (sql: string) => {
      let params: unknown[] = [];
      const statement = {
        bind: (...bound: unknown[]) => {
          params = bound;
          return statement;
        },
        first: async () => {
          if (sql.includes('FROM idempotency_keys')) {
            const id = String(params[0]);
            const now = Number(params[1]);
            const entry = entries.get(id);
            if (entry && Number(entry.expires_at) > now) {
              return entry;
            }
          }
          return null;
        },
        all: async () => ({ results: [] }),
        run: async () => {
          if (sql.trim().startsWith('UPDATE idempotency_keys')) {
            const id = String(params[3]);
            const entry = entries.get(id);
            if (!entry) {
              return { success: true, meta: { changes: 0 } };
            }
            entries.set(id, {
              ...entry,
              response_status: params[0],
              response_body: params[1],
              expires_at: params[2],
            });
            return { success: true, meta: { changes: 1 } };
          }
          if (sql.trim().startsWith('INSERT INTO idempotency_keys')) {
            const id = String(params[0]);
            if (entries.has(id)) {
              throw new Error('UNIQUE constraint failed: idempotency_keys.id');
            }
            entries.set(id, {
              id: params[0],
              tenant_id: params[1],
              actor_id: params[2],
              method: params[3],
              path: params[4],
              resource_id: params[5],
              idempotency_key: params[6],
              body_hash: params[7],
              response_status: params[8],
              response_body: params[9],
              created_at: params[10],
              expires_at: params[11],
            });
            return { success: true, meta: { changes: 1 } };
          }
          return { success: true, meta: { changes: 0 } };
        },
      };
      return statement;
    },
    batch: async () => [],
  } as unknown as D1Database;
}

function createEnv(settings: Record<string, string> = {}) {
  const challengeStore = new InMemoryChallengeStore();
  const env = {
    DEFAULT_TENANT_ID: 'default',
    DB: createIdempotencyD1(),
    AUTHRIM_CONFIG: createMockKV(settings),
    SETTINGS: createMockKV(),
    CHALLENGE_STORE: {
      idFromName: (name: string) => name,
      get: () => challengeStore,
    },
  } as unknown as Env;
  return { env, challengeStore };
}

function createApp(options?: StepUpRouterOptions) {
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    const context = c as unknown as { set: (key: string, value: unknown) => void };
    context.set('tenantId', 'tenant-a');
    context.set('tenantMetadataContext', {
      tenantId: 'tenant-a',
      coreDb: c.env.DB,
      route: {},
    });
    await next();
  });
  app.route('/auth/step-up', options ? createStepUpRouter(options) : stepUpRouter);
  return app;
}

const binding = {
  tenantId: 'tenant-a',
  actorId: 'actor-1',
  subjectId: 'user-1',
  operationHash: 'op-hash-1',
  idempotencyKey: 'delegated-write-key-1',
};

describe('/auth/step-up router', () => {
  it('rejects an empty preferred_method shape with no-store headers', async () => {
    const { env } = createEnv();
    const requirement = await issueStepUpToken(env, {
      ...binding,
      acceptableMethods: { methods: ['portal_confirm'] },
    });

    const response = await createApp().request(
      '/auth/step-up/start',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          step_up_token: requirement.step_up_token,
          preferred_method: {},
        }),
      },
      env
    );
    const payload = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(400);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(payload).toMatchObject({
      error: 'invalid_request',
      error_description: 'preferred_method must include category or method',
    });
  });

  it('returns preferred_method_unavailable with the latest step_up object', async () => {
    const { env } = createEnv();
    const requirement = await issueStepUpToken(env, {
      ...binding,
      acceptableMethods: { methods: ['portal_confirm'] },
    });

    const response = await createApp().request(
      '/auth/step-up/start',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          step_up_token: requirement.step_up_token,
          preferred_method: { method: 'email_otp' },
        }),
      },
      env
    );
    const payload = (await response.json()) as {
      error: string;
      error_details?: { code?: string };
      step_up?: { step_up_token?: string };
    };

    expect(response.status).toBe(403);
    expect(payload.error).toBe('preferred_method_unavailable');
    expect(payload.error_details?.code).toBe('preferred_method_unavailable');
    expect(payload.step_up?.step_up_token).toBe(requirement.step_up_token);
    expect('error_uri' in payload).toBe(false);
  });

  it('requires Idempotency-Key on complete', async () => {
    const { env } = createEnv();
    const requirement = await issueStepUpToken(env, {
      ...binding,
      acceptableMethods: { methods: ['portal_confirm'] },
    });
    const start = await createApp().request(
      '/auth/step-up/start',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ step_up_token: requirement.step_up_token }),
      },
      env
    );
    const startPayload = (await start.json()) as { action_id: string };

    const response = await createApp().request(
      `/auth/step-up/actions/${startPayload.action_id}/complete`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          method: 'portal_confirm',
          input: { confirmed: true },
        }),
      },
      env
    );
    const payload = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(400);
    expect(payload.error).toBe('invalid_request');
    expect(payload.error_description).toBe('Idempotency-Key header is required');
  });

  it('returns a single-use receipt after successful completion', async () => {
    const { env } = createEnv();
    const requirement = await issueStepUpToken(env, {
      ...binding,
      acceptableMethods: { methods: ['portal_confirm'] },
    });
    const start = await createApp().request(
      '/auth/step-up/start',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ step_up_token: requirement.step_up_token }),
      },
      env
    );
    const startPayload = (await start.json()) as { action_id: string };

    const response = await createApp().request(
      `/auth/step-up/actions/${startPayload.action_id}/complete`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'complete-key-1',
        },
        body: JSON.stringify({
          method: 'portal_confirm',
          input: { confirmed: true },
        }),
      },
      env
    );
    const payload = (await response.json()) as {
      step_up_receipt?: string;
      next_action?: unknown;
    };

    expect(response.status).toBe(200);
    expect(payload.step_up_receipt).toMatch(/^sur_/);
    expect(payload.next_action).toBeUndefined();
    await expect(
      consumeStepUpReceipt(env, {
        ...binding,
        receipt: payload.step_up_receipt!,
      })
    ).resolves.toMatchObject({
      action_id: startPayload.action_id,
    });
    await expect(
      consumeStepUpReceipt(env, {
        ...binding,
        receipt: payload.step_up_receipt!,
      })
    ).rejects.toMatchObject({
      error: 'step_up_required',
    });
  });

  it('returns Retry-After for resend cooldown', async () => {
    const { env } = createEnv({
      'settings:tenant:tenant-a:step-up': JSON.stringify({
        step_up_resend_cooldown_seconds: 60,
      }),
    });
    const requirement = await issueStepUpToken(env, {
      ...binding,
      acceptableMethods: { methods: ['email_otp'] },
    });
    const appWithOtp = createApp({
      deliverOtp: () => async () => {},
    });
    const start = await appWithOtp.request(
      '/auth/step-up/start',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          step_up_token: requirement.step_up_token,
          preferred_method: { method: 'email_otp' },
        }),
      },
      env
    );
    const startPayload = (await start.json()) as { action_id: string };

    const first = await appWithOtp.request(
      `/auth/step-up/actions/${startPayload.action_id}/resend`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': 'resend-key-1' },
      },
      env
    );
    const second = await appWithOtp.request(
      `/auth/step-up/actions/${startPayload.action_id}/resend`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': 'resend-key-2' },
      },
      env
    );
    const payload = (await second.json()) as {
      error: string;
      error_details?: { code?: string };
      input_state?: { retry_after_seconds?: number };
    };

    expect(first.status).toBe(200);
    expect(second.status).toBe(429);
    expect(second.headers.get('Retry-After')).toBe('60');
    expect(payload.error).toBe('resend_limit_exceeded');
    expect(payload.error_details?.code).toBe('resend_limit_exceeded');
    expect(payload.input_state?.retry_after_seconds).toBe(60);
  });

  it('rejects malformed action_id before idempotency persistence and requires same-origin verified session for reauth', async () => {
    const { env } = createEnv();
    const malformed = await createApp().request(
      '/auth/step-up/actions/not_an_action_id/complete',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'malformed-action-key',
        },
        body: JSON.stringify({ method: 'reauth', input: {} }),
      },
      env
    );
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: 'invalid_request' });

    const requirement = await issueStepUpToken(env, binding);
    expect(requirement.acceptable_methods).toEqual({ methods: ['reauth', 'email_otp'] });

    const start = await createApp().request(
      '/auth/step-up/start',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ step_up_token: requirement.step_up_token }),
      },
      env
    );
    const { action_id } = await start.json<{ action_id: string }>();

    // Missing Origin/Referer on reauth -> 403
    const noOrigin = await createApp().request(
      `/auth/step-up/actions/${action_id}/complete`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'reauth-no-origin',
        },
        body: JSON.stringify({ method: 'reauth', input: { confirmed: true } }),
      },
      env
    );
    expect(noOrigin.status).toBe(403);

    // Same-origin but no authrim_session cookie -> 400 invalid_step_up_input (never completes on JSON alone)
    const noSession = await createApp().request(
      `http://localhost/auth/step-up/actions/${action_id}/complete`,
      {
        method: 'POST',
        headers: {
          Origin: 'http://localhost',
          'Content-Type': 'application/json',
          'Idempotency-Key': 'reauth-no-cookie',
        },
        body: JSON.stringify({ method: 'reauth', input: { confirmed: true } }),
      },
      env
    );
    expect(noSession.status).toBe(400);
  });

  it('invokes deliverOtp on email_otp start and resend and records verified_targets on the receipt', async () => {
    const { env } = createEnv();
    const delivered: Array<{ code: string; email?: string }> = [];
    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      const context = c as unknown as { set: (key: string, value: unknown) => void };
      context.set('tenantId', 'tenant-a');
      context.set('tenantMetadataContext', {
        tenantId: 'tenant-a',
        coreDb: c.env.DB,
        route: {},
      });
      await next();
    });
    app.route(
      '/auth/step-up',
      createStepUpRouter({
        deliverOtp: () => async (otp) => {
          delivered.push({ code: otp.code, email: otp.verificationTargets?.email });
        },
      })
    );

    const requirement = await issueStepUpToken(env, {
      ...binding,
      acceptableMethods: { methods: ['email_otp'] },
      verificationTargets: { email: 'NewOwner@Example.com' },
    });
    const startRes = await app.request(
      '/auth/step-up/start',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ step_up_token: requirement.step_up_token }),
      },
      env
    );
    expect(startRes.status).toBe(200);
    expect(delivered).toHaveLength(1);
    const firstDelivery = delivered[0] ?? { code: '', email: '' };
    expect(firstDelivery.code).toMatch(/^\d{6}$/);
    expect(firstDelivery.email).toBe('newowner@example.com');

    const { action_id } = await startRes.json<{ action_id: string }>();
    const completeRes = await app.request(
      `/auth/step-up/actions/${action_id}/complete`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'otp-complete-1',
        },
        body: JSON.stringify({
          method: 'email_otp',
          input: { code: firstDelivery.code },
        }),
      },
      env
    );
    expect(completeRes.status).toBe(200);
    const { step_up_receipt } = await completeRes.json<{ step_up_receipt: string }>();
    const consumed = await consumeStepUpReceipt(env, {
      ...binding,
      receipt: step_up_receipt,
    });
    expect(consumed.verified_targets).toEqual({ email: 'newowner@example.com' });
  });

  it('rejects OTP start and resend with 403 when notification delivery bindings are absent without storing or rotating challenges', async () => {
    const { env, challengeStore } = createEnv();
    const requirement = await issueStepUpToken(env, {
      ...binding,
      acceptableMethods: { methods: ['email_otp', 'reauth'] },
      verificationTargets: { email: 'target@example.com' },
    });

    const startWithoutProvider = await createApp().request(
      '/auth/step-up/start',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          step_up_token: requirement.step_up_token,
          preferred_method: { method: 'email_otp' },
        }),
      },
      env
    );
    expect(startWithoutProvider.status).toBe(403);
    expect(await startWithoutProvider.json()).toMatchObject({
      error: 'preferred_method_unavailable',
      step_up: { step_up_token: requirement.step_up_token },
    });
    // Only the step_up_token exists; no uncompletable sua_* action was stored.
    expect(
      [...challengeStore.challenges.keys()].filter((id) => id.startsWith('sua_'))
    ).toHaveLength(0);

    // Start an action when delivery IS available, then confirm resend without bindings fails
    // before rotating the active code.
    let initialCode = '';
    const appWithOtp = createApp({
      deliverOtp: () => async (otp) => {
        initialCode = otp.code;
      },
    });
    const started = await appWithOtp.request(
      '/auth/step-up/start',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          step_up_token: requirement.step_up_token,
          preferred_method: { method: 'email_otp' },
        }),
      },
      env
    );
    expect(started.status).toBe(200);
    const { action_id } = await started.json<{ action_id: string }>();

    const resendWithoutProvider = await createApp().request(
      `/auth/step-up/actions/${action_id}/resend`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': 'resend-no-provider' },
      },
      env
    );
    expect(resendWithoutProvider.status).toBe(403);
    expect(challengeStore.challenges.get(action_id)?.challenge).toBe(initialCode);
  });

  it('delivers email_otp and sms_otp through the real notification producer and avoids same-second resend ID collisions', async () => {
    const migrationSql = readFileSync(
      resolve(__dirname, '../../../../migrations/core/d1/008_consolidate_core_schema.sql'),
      'utf8'
    );
    const extractTable = (tableName: string): string => {
      const match = new RegExp(`CREATE TABLE ${tableName} \\([\\s\\S]*?\\n\\);`, 'u').exec(
        migrationSql
      );
      if (!match?.[0]) {
        throw new Error(`Missing DDL for ${tableName}`);
      }
      return match[0];
    };

    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec('PRAGMA foreign_keys = ON;');
    sqlite.exec(extractTable('notification_delivery_intents'));
    sqlite.exec(extractTable('core_event_outbox'));
    sqlite.exec(extractTable('idempotency_records'));

    const normalizeParam = (value: unknown): SQLInputValue => {
      if (
        value === null ||
        typeof value === 'number' ||
        typeof value === 'bigint' ||
        typeof value === 'string' ||
        value instanceof Uint8Array
      ) {
        return value;
      }
      if (value === undefined) return null;
      if (typeof value === 'boolean') return value ? 1 : 0;
      return JSON.stringify(value);
    };

    type BoundStmt = {
      sql: string;
      bound: SQLInputValue[];
      bind: (...args: unknown[]) => BoundStmt;
      first: <T>() => Promise<T | null>;
      all: <T>() => Promise<{ results: T[] }>;
      run: () => Promise<{ success: boolean; meta: { changes: number; last_row_id: number } }>;
    };

    const realD1 = {
      withSession: () => realD1,
      prepare: (sql: string): BoundStmt => {
        const stmt: BoundStmt = {
          sql,
          bound: [],
          bind: (...args: unknown[]) => {
            stmt.bound = args.map(normalizeParam);
            return stmt;
          },
          first: async <T>() => (sqlite.prepare(sql).get(...stmt.bound) as T | undefined) ?? null,
          all: async <T>() => ({ results: sqlite.prepare(sql).all(...stmt.bound) as T[] }),
          run: async () => {
            const res = sqlite.prepare(sql).run(...stmt.bound);
            return {
              success: true,
              meta: {
                changes: Number(res.changes),
                last_row_id: Number(res.lastInsertRowid ?? 0),
              },
            };
          },
        };
        return stmt;
      },
      batch: async (stmts: BoundStmt[]) => {
        sqlite.exec('BEGIN IMMEDIATE');
        try {
          const out = [];
          for (const s of stmts) {
            out.push(await s.run());
          }
          sqlite.exec('COMMIT');
          return out;
        } catch (err) {
          sqlite.exec('ROLLBACK');
          throw err;
        }
      },
    } as unknown as D1Database;

    const capturedPayloads: Array<{ channel: string; to: string; body: string }> = [];
    clearTenantDatabaseResolverMemoryCache();
    const { privateKey, publicKey } = await generateKeyPair('EdDSA', {
      crv: 'Ed25519',
      extractable: true,
    });
    const privateJwk = {
      ...(await exportJWK(privateKey)),
      kid: 'runtime-registry-key-1',
      alg: 'EdDSA',
      use: 'sig',
    };
    const publicJwk = {
      ...(await exportJWK(publicKey)),
      kid: 'runtime-registry-key-1',
      alg: 'EdDSA',
      use: 'sig',
    };

    const unsignedSnapshot: TenantRuntimeRegistrySnapshot = {
      version: 4,
      tenantId: 'tenant-a',
      snapshotScope: 'tenant',
      deploymentTarget: 'edge-a',
      runtimeGeneration: 8,
      routeStatus: 'active',
      quarantineDenyGeneration: 0,
      backend: { provider: 'd1', resolver: 'control-plane' },
      placement: { isolationPolicy: 'tenant_exclusive', policyGeneration: 1 },
      publishedAt: '2026-05-16T00:00:00.000Z',
      expiresAt: '2099-05-16T00:30:00.000Z',
      stores: [
        {
          tenantId: 'tenant-a',
          role: 'tenant_core',
          dataRole: 'tenant_core/default',
          residencyPolicyId: 'builtin:residency:default',
          residencyPartition: 'default',
          shardId: 'shard-core-default',
          assignmentGeneration: 1,
          bindingRouteGeneration: 3,
          placementPolicyGeneration: 1,
          allocationScope: 'tenant_exclusive',
          ownerTenantId: 'tenant-a',
          generation: 3,
          runtimeGeneration: 8,
          schemaVersion: 2,
          shardGroup: 'default',
          shardIndex: 0,
          shardCount: 1,
          shardKeyStrategy: 'none',
          provider: 'd1',
          driver: 'd1',
          bindingRef: 'TEST_TDB_TENANT_A_SNAPSHOT_CORE',
          connectionRef: null,
          deploymentTarget: 'edge-a',
          status: 'active',
          healthStatus: 'active',
          databaseId: 'snapshot-db-id',
          databaseName: 'authrim-dev-tenant-a-core',
          regionHint: null,
          jurisdiction: null,
        },
      ],
      metadata: {
        storeCount: 1,
        roles: ['tenant_core'],
        signature: null,
        signatureKeyId: null,
        signatureAlgorithm: null,
        signedAt: null,
      },
    };
    const signedSnapshot = await signTenantRuntimeRegistrySnapshot(
      unsignedSnapshot,
      { privateJwk, keyId: 'runtime-registry-key-1' },
      '2026-05-16T00:00:00.000Z'
    );
    const runtimeRegistry = {
      get: vi.fn(async (key: string) =>
        key.includes(':runtime-registry:generation:')
          ? JSON.stringify({
              runtimeGeneration: 8,
              routeStatus: 'active',
              quarantineDenyGeneration: 0,
              publishedAt: '2026-05-16T00:00:00.000Z',
              expiresAt: '2099-05-23T00:00:00.000Z',
            })
          : JSON.stringify(signedSnapshot)
      ),
    };

    const { env: baseEnv } = createEnv();
    const env = {
      ...baseEnv,
      DB: realD1,
      TEST_TDB_TENANT_A_SNAPSHOT_CORE: realD1,
      TENANT_RUNTIME_REGISTRY: runtimeRegistry,
      TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: JSON.stringify({ keys: [publicJwk] }),
      AUTHRIM_DEPLOYMENT_TARGET: 'edge-a',
      AUTHRIM_ENVIRONMENT_NAME: 'test-env',
      NOTIFICATION_INTENT_HMAC_KEY: 'step-up-hmac-secret-key-for-producer-tests',
      PLUGIN_RUNNER: {
        resolveNotificationProviderOrder: vi.fn(
          async ({ tenantId, channel }: { tenantId: string; channel: 'email' | 'sms' }) => ({
            tenantId,
            channel,
            state: 'enabled' as const,
            configVersion: 1,
            installationIds: [`inst-${channel}`],
          })
        ),
        encryptNotificationPayload: vi.fn(
          async ({ payload }: { payload: { channel: string; to: string; body: string } }) => {
            capturedPayloads.push(payload);
            return {
              activeKeyId: 'notif-key-1',
              envelope: JSON.stringify({
                version: 1,
                algorithm: 'RSA-OAEP-256+A256GCM',
                keyId: 'notif-key-1',
                wrappedKey: 'w',
                iv: 'i',
                ciphertext: 'c',
              }),
            };
          }
        ),
        deliverNotification: vi.fn(async () => 'delivered' as const),
      },
    } as unknown as Env;

    const dateNowSpy = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.parse('2026-05-16T00:05:00.500Z'));
    try {
      // 1. email_otp start + immediate resend within the exact same millisecond
      const emailReq = await issueStepUpToken(env, {
        ...binding,
        idempotencyKey: 'email-producer-test',
        acceptableMethods: { methods: ['email_otp'] },
        verificationTargets: { email: 'verified@example.com' },
      });
      const emailStart = await createApp().request(
        '/auth/step-up/start',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ step_up_token: emailReq.step_up_token }),
        },
        env
      );
      expect(emailStart.status).toBe(200);
      const { action_id: emailActionId } = await emailStart.json<{ action_id: string }>();

      const emailResend = await createApp().request(
        `/auth/step-up/actions/${emailActionId}/resend`,
        {
          method: 'POST',
          headers: { 'Idempotency-Key': 'same-second-resend-1' },
        },
        env
      );
      expect(emailResend.status).toBe(200);
      expect(capturedPayloads).toHaveLength(2);
      const resentCode = /\b(\d{6})\b/u.exec(capturedPayloads[1]?.body ?? '')?.[1] ?? '';
      expect(resentCode).toMatch(/^\d{6}$/);

      const emailComplete = await createApp().request(
        `/auth/step-up/actions/${emailActionId}/complete`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'same-second-complete-1',
          },
          body: JSON.stringify({ method: 'email_otp', input: { code: resentCode } }),
        },
        env
      );
      expect(emailComplete.status).toBe(200);

      // 2. sms_otp start + complete -> verified_targets.phone_number
      const smsReq = await issueStepUpToken(env, {
        ...binding,
        idempotencyKey: 'sms-producer-test',
        acceptableMethods: { methods: ['sms_otp'] },
        verificationTargets: { phone_number: '+819099998888' },
      });
      const smsStart = await createApp().request(
        '/auth/step-up/start',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ step_up_token: smsReq.step_up_token }),
        },
        env
      );
      expect(smsStart.status).toBe(200);
      expect(capturedPayloads[2]).toMatchObject({
        channel: 'sms',
        to: '+819099998888',
      });
      const smsCode = /\b(\d{6})\b/u.exec(capturedPayloads[2]?.body ?? '')?.[1] ?? '';
      const { action_id: smsActionId } = await smsStart.json<{ action_id: string }>();

      const smsComplete = await createApp().request(
        `/auth/step-up/actions/${smsActionId}/complete`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'sms-complete-1',
          },
          body: JSON.stringify({ method: 'sms_otp', input: { code: smsCode } }),
        },
        env
      );
      expect(smsComplete.status).toBe(200);
      const { step_up_receipt: smsReceipt } = await smsComplete.json<{ step_up_receipt: string }>();
      const consumedSms = await consumeStepUpReceipt(env, {
        ...binding,
        idempotencyKey: 'sms-producer-test',
        receipt: smsReceipt,
      });
      expect(consumedSms.verified_targets).toEqual({ phone_number: '+819099998888' });
    } finally {
      dateNowSpy.mockRestore();
      sqlite.close();
    }
  });
});
