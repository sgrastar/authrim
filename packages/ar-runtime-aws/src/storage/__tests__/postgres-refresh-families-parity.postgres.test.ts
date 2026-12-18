/**
 * The same scenarios against the Cloudflare rotator (the real class over an in-memory storage)
 * and the PostgreSQL family store: every answer and every refusal class must agree. Where the
 * stores differ by design the scenario says so: a revoked family is kept (marked) here and deleted
 * there, so a second settlement proves `replaced` instead of `absent` (both settle).
 */
import { describe, expect, it } from 'vitest';
import { RefreshTokenRotator } from '@authrim/ar-lib-core/durable-objects/RefreshTokenRotator';
import { PostgresRefreshFamilyStore } from '../postgres-refresh-families';
import type { PostgresQueryClient } from '../postgres-transient-state';
import { databaseUrl, withFamilyTables } from './refresh-family-pg-fixture';

const T = 'tenant-a';
const C = 'rp-client';
const U = 'user-a';

interface Driver {
  create(jti: string, scope: string): Promise<unknown>;
  rotate(request: {
    incomingVersion: number;
    incomingJti: string;
    requestedScope?: string;
  }): Promise<{ newJti: string; newVersion: number; allowedScope: string }>;
  validate(version: number, jti: string): Promise<boolean>;
  getFamily(): Promise<boolean>;
  revokeIfCurrent(lastJti: string, version: number): Promise<string>;
  revokeIfFirstJti(firstJti: string): Promise<boolean>;
  settle(firstJti: string): Promise<string>;
  revokeByJti(jti: string): Promise<boolean>;
  clamp(lastJti: string, version: number): Promise<string>;
}

function memoryStorage() {
  const values = new Map<string, unknown>();
  const clone = <V>(value: V): V => structuredClone(value);
  return {
    async get(key: string) {
      return clone(values.get(key));
    },
    async put(key: string | Record<string, unknown>, value?: unknown) {
      if (typeof key === 'string') values.set(key, clone(value));
      else for (const [name, entry] of Object.entries(key)) values.set(name, clone(entry));
    },
    async delete(key: string) {
      return values.delete(key);
    },
    async list(options: { prefix?: string } = {}) {
      return new Map(
        [...values]
          .filter(([key]) => key.startsWith(options.prefix ?? ''))
          .map(([k, v]) => [k, clone(v)])
      );
    },
  };
}

async function rotatorDriver(): Promise<Driver> {
  const ctx = {
    storage: memoryStorage(),
    blockConcurrencyWhile: async <R>(callback: () => Promise<R>) => callback(),
    waitUntil: () => undefined,
  };
  const env = { AUDIT_RUNTIME_PORTS: { append: async () => undefined } };
  const rotator = new RefreshTokenRotator(ctx as never, env as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  return {
    create: (jti, scope) =>
      rotator.createFamilyRpc({
        jti,
        userId: U,
        clientId: C,
        scope,
        ttl: 86_400,
        tenantId: T,
        bound: { kind: 'bound', ms: 1 },
      }),
    rotate: (request) => rotator.rotateRpc({ ...request, userId: U, clientId: C, tenantId: T }),
    validate: async (version, jti) => (await rotator.validateRpc(U, version, C, jti)).valid,
    getFamily: async () => (await rotator.getFamilyRpc(U)) !== null,
    revokeIfCurrent: async (lastJti, version) =>
      (await rotator.revokeFamilyIfCurrentRpc(U, lastJti, version)).outcome,
    revokeIfFirstJti: (firstJti) => rotator.revokeFamilyIfFirstJtiRpc(U, firstJti),
    settle: async (firstJti) => (await rotator.settleFamilyObligationRpc({ firstJti })).outcome,
    revokeByJti: (jti) => rotator.revokeByJtiRpc(jti),
    clamp: async (lastJti, version) =>
      (await rotator.clampLegacyFamilyBoundRpc({ userId: U, lastJti, version, boundMs: 7 }))
        .outcome,
  };
}

function postgresDriver(db: PostgresQueryClient): Driver {
  const family = new PostgresRefreshFamilyStore(db).forFamily({
    tenantId: T,
    clientId: C,
    jti: 'x',
  });
  return {
    create: (jti, scope) =>
      family.createFamilyRpc({
        jti,
        userId: U,
        clientId: C,
        scope,
        ttl: 86_400,
        tenantId: T,
        bound: { kind: 'bound', ms: 1 },
      }),
    rotate: (request) => family.rotateRpc({ ...request, userId: U, clientId: C, tenantId: T }),
    validate: async (version, jti) => (await family.validateRpc(U, version, C, jti)).valid,
    getFamily: async () => (await family.getFamilyRpc(U)) !== null,
    revokeIfCurrent: async (lastJti, version) =>
      (await family.revokeFamilyIfCurrentRpc(U, lastJti, version)).outcome,
    revokeIfFirstJti: (firstJti) => family.revokeFamilyIfFirstJtiRpc(U, firstJti),
    settle: async (firstJti) => (await family.settleFamilyObligationRpc({ firstJti })).outcome,
    revokeByJti: (jti) => family.revokeByJtiRpc(jti),
    clamp: async (lastJti, version) =>
      (await family.clampLegacyFamilyBoundRpc({ userId: U, lastJti, version, boundMs: 7 })).outcome,
  };
}

type Token = { jti: string; version: number };

/** A refusal's class: a replay, or the error's kind (the descriptions may differ). */
function refusal(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('theft')) return 'theft';
  return message.split(':')[0];
}

async function outcome(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return await run();
  } catch (error) {
    return `refused:${refusal(error)}`;
  }
}

/** Each scenario returns the answers it saw, in order, with the tokens' JWT IDs left out. */
type Scenario = (driver: Driver) => Promise<unknown[]>;

const rotated = async (driver: Driver, token: Token, scope?: string) => {
  const result = await driver.rotate({
    incomingVersion: token.version,
    incomingJti: token.jti,
    ...(scope ? { requestedScope: scope } : {}),
  });
  return { jti: result.newJti, version: result.newVersion };
};

const SCENARIOS: Record<string, Scenario> = {
  'a rotated token presented again is a replay that revokes the family': async (d) => {
    await d.create('rt-a', 'openid');
    const a = { jti: 'rt-a', version: 1 };
    const b = await rotated(d, a);
    return [
      await outcome(() => rotated(d, a)),
      await d.validate(b.version, b.jti),
      await outcome(() => rotated(d, b)),
      await d.getFamily(),
    ];
  },
  'another JWT ID at the current version is a replay': async (d) => {
    await d.create('rt-a', 'openid');
    return [
      await outcome(() => rotated(d, { jti: 'forged', version: 1 })),
      await d.validate(1, 'rt-a'),
    ];
  },
  'a higher version is refused and leaves the family': async (d) => {
    await d.create('rt-a', 'openid');
    return [
      await outcome(() => rotated(d, { jti: 'rt-a', version: 2 })),
      await d.validate(1, 'rt-a'),
    ];
  },
  'scopes narrow but never widen': async (d) => {
    await d.create('rt-a', 'openid profile');
    const b = await rotated(d, { jti: 'rt-a', version: 1 }, 'openid');
    return [
      b.version,
      await outcome(() => rotated(d, b, 'openid admin')),
      await d.validate(b.version, b.jti),
    ];
  },
  'revocation while current': async (d) => {
    await d.create('rt-a', 'openid');
    const b = await rotated(d, { jti: 'rt-a', version: 1 });
    return [
      await d.revokeIfCurrent('rt-a', 1),
      await d.revokeIfCurrent(b.jti, b.version),
      await d.revokeIfCurrent(b.jti, b.version),
      await d.validate(b.version, b.jti),
    ];
  },
  'revocation by the first JWT ID': async (d) => {
    await d.create('rt-a', 'openid');
    const b = await rotated(d, { jti: 'rt-a', version: 1 });
    return [
      await d.revokeIfFirstJti('other'),
      await d.revokeIfFirstJti('rt-a'),
      await d.validate(b.version, b.jti),
      await d.revokeIfFirstJti('rt-a'),
    ];
  },
  'a code replay settles the family': async (d) => {
    await d.create('rt-a', 'openid');
    const settled = (answer: string) =>
      answer === 'absent' || answer === 'replaced' ? 'gone' : answer;
    return [
      await d.settle('rt-a'),
      settled(await d.settle('rt-a')),
      await d.settle('never-issued'),
      await d.getFamily(),
    ];
  },
  'RFC 7009 revocation of the latest token': async (d) => {
    await d.create('rt-a', 'openid');
    const b = await rotated(d, { jti: 'rt-a', version: 1 });
    return [
      await d.revokeByJti(b.jti),
      await d.validate(b.version, b.jti),
      await d.revokeByJti(b.jti),
    ];
  },
  'a new grant replaces the family; an old token without fid is a replay': async (d) => {
    await d.create('rt-a', 'openid');
    await d.create('rt-c', 'openid');
    return [
      await d.validate(1, 'rt-a'),
      await d.validate(1, 'rt-c'),
      await outcome(() => rotated(d, { jti: 'rt-a', version: 1 })),
      await d.validate(1, 'rt-c'),
    ];
  },
  'a bounded family is not clamped': async (d) => {
    await d.create('rt-a', 'openid');
    return [await d.clamp('rt-a', 1), await d.clamp('rt-a', 2)];
  },
};

describe.skipIf(!databaseUrl)('refresh families: the rotator and PostgreSQL answer alike', () => {
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    it(name, async () => {
      const expected = await scenario(await rotatorDriver());
      await withFamilyTables(async (tables) => {
        expect(await scenario(postgresDriver(tables.one))).toEqual(expected);
      });
    });
  }
});
