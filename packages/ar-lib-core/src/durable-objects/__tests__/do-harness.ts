/**
 * Durable Object harness for the grant-authority tests (PR A0, step 5). Extends the in-memory
 * storage of store-test-support.ts with what the authority needs to be tested against:
 *
 * - `transaction()` with `txn.getAlarm` / `txn.setAlarm` / `txn.deleteAlarm` / `txn.rollback`,
 *   all or nothing (values and alarm), plus callback re-run injection (the platform may run a
 *   callback again), and detection of external calls made inside a callback;
 * - one persisted alarm (`setAlarm` overrides), eviction and cold start, `deliverDueAlarms()`
 *   (cold: constructor, then `alarm()`), duplicate, delayed and withheld delivery;
 * - failure injection: synchronous and asynchronous `setAlarm` failures inside and outside
 *   transactions, `put` failures, scan (`list`) failures;
 * - a simulated clock (vitest fake timers);
 * - a revocation world with legacy (overwrite, no `semantics`) or monotonic objects, `isRevoked`
 *   sampling, and a deployment switch (immediate: every object at one instant; deferred: per
 *   object after up to 300 s);
 * - old and new rotator, session-revocation, SessionStore and code-store stubs (old ones drop
 *   unknown fields and arguments, answer unversioned success, and lack new methods);
 * - old `/token`, admin-agent, producer and refresh Worker drivers that use only the legacy
 *   entrypoints and write their own short markers.
 *
 * Workerd-native behaviour (the real transaction API, the real "method not implemented" error)
 * is not reproduced here; see AuthorizationCodeStore.workerd.test.ts.
 */
import { vi } from 'vitest';
import type { DurableObjectState } from '@cloudflare/workers-types';
import { MemoryStorage } from './store-test-support';

// ---------------------------------------------------------------------------------------------
// Errors and clock
// ---------------------------------------------------------------------------------------------

/** The runtime's error for an RPC method the deployed class lacks (see do-capability.ts). */
export function rpcMethodNotImplemented(method: string): Error {
  return new Error(`The RPC receiver does not implement the method "${method}".`);
}

/** A simulated clock over vitest fake timers. Call `restore()` in `afterEach`. */
export class SimClock {
  constructor(startMs: number) {
    vi.useFakeTimers();
    vi.setSystemTime(startMs);
  }
  now(): number {
    return Date.now();
  }
  /** Moves the clock, running timers that fall due (settlement budgets, intervals). */
  async advance(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
  }
  set(ms: number): void {
    vi.setSystemTime(ms);
  }
  restore(): void {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
}

// ---------------------------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------------------------

type FailureMode = 'sync' | 'async';
type FailingOp = 'put' | 'setAlarm' | 'list';

interface InjectedFailure {
  op: FailingOp;
  mode: FailureMode;
  /** Only inside (true) or outside (false) a transaction; either when absent. */
  inTransaction?: boolean;
  key?: string;
}

export interface HarnessTransaction {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string | Record<string, unknown>, value?: unknown): Promise<void>;
  delete(keys: string | string[]): Promise<boolean | number>;
  list<T>(options?: { prefix?: string }): Promise<Map<string, T>>;
  getAlarm(): Promise<number | null>;
  setAlarm(timestamp: number): Promise<void>;
  deleteAlarm(): Promise<void>;
  rollback(): void;
}

export class HarnessStorage extends MemoryStorage {
  /** The one persisted alarm of the object. */
  alarmAt: number | null = null;
  /** Number of callback runs per transaction (2 when a re-run was injected). */
  readonly transactionRuns: number[] = [];
  /** External calls observed while a transaction callback was running (must stay empty). */
  readonly externalCallsInTransaction: string[] = [];
  private failures: InjectedFailure[] = [];
  private rerunsPending = 0;
  private transactionDepth = 0;

  get inTransaction(): boolean {
    return this.transactionDepth > 0;
  }

  /** The next matching operation fails, synchronously (throws) or asynchronously (rejects). */
  failNext(
    op: FailingOp,
    mode: FailureMode = 'async',
    options: Omit<InjectedFailure, 'op' | 'mode'> = {}
  ) {
    this.failures.push({ op, mode, ...options });
  }

  /** The next `count` transactions run their callback, are rolled back, and run it again. */
  injectCallbackRerun(count = 1): void {
    this.rerunsPending += count;
  }

  /** Stubs of other objects call this; a call made inside a transaction callback is recorded. */
  noteExternalCall(label: string): void {
    if (this.inTransaction) this.externalCallsInTransaction.push(label);
  }

  private takeFailure(op: FailingOp, key?: string): InjectedFailure | undefined {
    const index = this.failures.findIndex(
      (failure) =>
        failure.op === op &&
        (failure.inTransaction === undefined || failure.inTransaction === this.inTransaction) &&
        (failure.key === undefined || failure.key === key)
    );
    if (index < 0) return undefined;
    return this.failures.splice(index, 1)[0];
  }

  private fail(failure: InjectedFailure, label: string): Promise<never> {
    const error = new Error(`injected ${label} failure`);
    if (failure.mode === 'sync') throw error;
    return Promise.reject(error);
  }

  override put(key: string | Record<string, unknown>, value?: unknown): Promise<void> {
    const failure = this.takeFailure('put', typeof key === 'string' ? key : undefined);
    if (failure) return this.fail(failure, 'put');
    return super.put(key, value);
  }

  override list<T>(options?: {
    prefix?: string;
    limit?: number;
    startAfter?: string;
  }): Promise<Map<string, T>> {
    const failure = this.takeFailure('list');
    if (failure) return this.fail(failure, 'list');
    return super.list<T>(options);
  }

  override setAlarm(timestamp: number): Promise<void> {
    const failure = this.takeFailure('setAlarm');
    if (failure) return this.fail(failure, 'setAlarm');
    this.alarmAt = timestamp;
    this.alarms.push(timestamp);
    return Promise.resolve();
  }

  override async getAlarm(): Promise<number | null> {
    return this.alarmAt;
  }

  async deleteAlarm(): Promise<void> {
    this.alarmAt = null;
  }

  /**
   * Durable Storage's explicit transaction: every write and the alarm commit together or not at
   * all (a throw or `rollback()` undoes both). With a re-run injected, the callback runs, its
   * effects are discarded, and it runs again: anything it did outside storage happens twice.
   */
  override async transaction<T>(callback: (txn: HarnessTransaction) => Promise<T>): Promise<T> {
    const snapshot = () => ({ values: new Map(this.values), alarmAt: this.alarmAt });
    const restore = (saved: { values: Map<string, unknown>; alarmAt: number | null }) => {
      this.values.clear();
      for (const [key, value] of saved.values) this.values.set(key, value);
      this.alarmAt = saved.alarmAt;
    };
    const before = snapshot();
    const runs = this.rerunsPending > 0 ? 2 : 1;
    if (runs === 2) this.rerunsPending -= 1;
    this.transactionRuns.push(runs);
    this.transactionDepth += 1;
    try {
      let result!: T;
      for (let run = 0; run < runs; run += 1) {
        if (run > 0) restore(before);
        let rolledBack = false;
        const txn: HarnessTransaction = {
          get: (key) => this.get(key) as never,
          put: (key, value) => this.put(key, value),
          delete: (keys) => this.delete(keys),
          list: (options) => this.list(options),
          getAlarm: () => this.getAlarm(),
          setAlarm: (timestamp) => this.setAlarm(timestamp),
          deleteAlarm: () => this.deleteAlarm(),
          rollback: () => {
            rolledBack = true;
          },
        };
        result = await callback(txn);
        if (rolledBack) restore(before);
      }
      return result;
    } catch (error) {
      restore(before);
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Object lifecycle and alarms
// ---------------------------------------------------------------------------------------------

export type AlarmDelivery =
  | { kind: 'normal' }
  | { kind: 'withheld' }
  | { kind: 'delayed'; ms: number };

interface AlarmCapable {
  alarm?: () => Promise<void>;
}

/**
 * One Durable Object identity: its storage survives eviction; its instance (memory) does not.
 * `instance()` constructs it on first use after an eviction (cold start).
 */
export class DoHarness<T extends object> {
  readonly storage: HarnessStorage;
  delivery: AlarmDelivery = { kind: 'normal' };
  /** Instances constructed so far (cold starts). */
  constructions = 0;
  private current: T | null = null;
  private initialization: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly factory: (state: DurableObjectState, env: unknown) => T,
    readonly env: unknown,
    storage = new HarnessStorage()
  ) {
    this.storage = storage;
  }

  private state(): DurableObjectState {
    return {
      id: { toString: () => 'harness-object', name: 'harness-object' },
      storage: this.storage,
      blockConcurrencyWhile: <R>(callback: () => Promise<R>) => {
        const result = callback();
        this.initialization = result;
        return result;
      },
      waitUntil: () => undefined,
    } as unknown as DurableObjectState;
  }

  instance(): T {
    if (!this.current) {
      this.constructions += 1;
      this.current = this.factory(this.state(), this.env);
    }
    return this.current;
  }

  /** Waits for the constructor's blocked initialization. */
  async ready(): Promise<T> {
    const object = this.instance();
    await this.initialization;
    return object;
  }

  /** Drops the instance (memory, timers' target); storage and the alarm stay. */
  evict(): void {
    this.current = null;
  }

  get isResident(): boolean {
    return this.current !== null;
  }

  /**
   * Delivers the alarm when due (taking the delivery mode into account): the runtime clears the
   * alarm, constructs the object if it is not resident, then calls `alarm()`. With `duplicate`,
   * the handler runs twice (at-least-once delivery). Returns the number of handler runs.
   */
  async deliverDueAlarms(options: { duplicate?: boolean } = {}): Promise<number> {
    const due = this.storage.alarmAt;
    if (due === null || this.delivery.kind === 'withheld') return 0;
    const deliverAt = due + (this.delivery.kind === 'delayed' ? this.delivery.ms : 0);
    if (deliverAt > Date.now()) return 0;
    this.storage.alarmAt = null;
    const object = (await this.ready()) as AlarmCapable;
    if (typeof object.alarm !== 'function') return 0;
    const runs = options.duplicate ? 2 : 1;
    for (let run = 0; run < runs; run += 1) await object.alarm();
    return runs;
  }
}

// ---------------------------------------------------------------------------------------------
// Durable Object namespace fake
// ---------------------------------------------------------------------------------------------

export interface FakeNamespace<S> {
  idFromName(name: string): { name: string; toString(): string };
  get(id: { name: string }): S;
  jurisdiction(name: string): FakeNamespace<S>;
  readonly names: string[];
}

export function fakeNamespace<S>(stubFor: (name: string) => S): FakeNamespace<S> {
  const names: string[] = [];
  const namespace: FakeNamespace<S> = {
    names,
    idFromName: (name) => ({ name, toString: () => name }),
    get: (id) => {
      names.push(id.name);
      return stubFor(id.name);
    },
    jurisdiction: () => namespace,
  };
  return namespace;
}

// ---------------------------------------------------------------------------------------------
// Revocation world (TokenRevocationStore objects)
// ---------------------------------------------------------------------------------------------

export type RevocationCode = 'legacy' | 'monotonic';

export interface RevocationWrite {
  object: string;
  jti: string;
  ttlSeconds: number;
  at: number;
  code: RevocationCode;
  source: string;
}

/**
 * The revocation objects of one deployment. Each object runs legacy code (overwrite, answers
 * `{success:true}`) or monotonic code (max, answers `semantics` and `expiresAt`) depending on the
 * deployment switch and the clock. Markers are kept per JTI (a JTI routes to one object).
 */
export class RevocationWorld {
  readonly markers = new Map<string, { expiresAt: number; revokedAt: number }>();
  readonly writes: RevocationWrite[] = [];
  private initialCode: RevocationCode;
  private switchAt: number | null = null;
  private deferredDelay: (object: string) => number = () => 0;
  private unavailableCalls = 0;
  private hanging = false;
  private observers: HarnessStorage[] = [];

  constructor(initialCode: RevocationCode = 'monotonic') {
    this.initialCode = initialCode;
  }

  /**
   * Deploys monotonic code at `atMs`: immediate mode switches every object at that instant;
   * deferred mode switches each object after `delayFor(object)` (at most 300 s).
   */
  deploy(
    strategy: 'immediate' | 'deferred',
    atMs: number,
    delayFor: (object: string) => number = () => 300_000
  ): void {
    this.switchAt = atMs;
    this.deferredDelay =
      strategy === 'immediate' ? () => 0 : (object) => Math.min(300_000, delayFor(object));
  }

  codeOf(object: string, atMs = Date.now()): RevocationCode {
    if (this.switchAt === null) return this.initialCode;
    return atMs >= this.switchAt + this.deferredDelay(object) ? 'monotonic' : this.initialCode;
  }

  /** The next `count` revocation calls fail with a 503 (store unavailable). */
  failNext(count = 1): void {
    this.unavailableCalls += count;
  }

  /** Revocation calls never answer while set (withheld responses). */
  hang(on = true): void {
    this.hanging = on;
  }

  /** Records calls made while a transaction of any of these storages is running. */
  observeTransactionsOf(...storages: HarnessStorage[]): void {
    this.observers.push(...storages);
  }

  isRevoked(jti: string, atMs: number): boolean {
    const marker = this.markers.get(jti);
    return marker !== undefined && marker.expiresAt > atMs;
  }

  /** `isRevoked` every `stepMs` from `fromMs` to `toMs` (inclusive), against the stored marker. */
  sample(jti: string, fromMs: number, toMs: number, stepMs = 1_000): boolean[] {
    const samples: boolean[] = [];
    for (let at = fromMs; at <= toMs; at += stepMs) samples.push(this.isRevoked(jti, at));
    return samples;
  }

  private write(object: string, jti: string, ttlSeconds: number, source: string): number {
    const now = Date.now();
    const code = this.codeOf(object, now);
    this.writes.push({ object, jti, ttlSeconds, at: now, code, source });
    const requested = now + ttlSeconds * 1000;
    const existing = this.markers.get(jti);
    if (code === 'legacy' || !existing || existing.expiresAt <= now) {
      this.markers.set(jti, { expiresAt: requested, revokedAt: now });
    } else if (requested > existing.expiresAt) {
      this.markers.set(jti, { ...existing, expiresAt: requested });
    }
    return this.markers.get(jti)!.expiresAt;
  }

  /** What an old Worker writes on its own (revokeToken through the shard of the JTI). */
  legacyWrite(jti: string, ttlSeconds: number, source = 'old-worker'): void {
    this.write(`shard-of:${jti}`, jti, ttlSeconds, source);
  }

  namespace(): FakeNamespace<{ fetch: (url: string, init?: RequestInit) => Promise<Response> }> {
    return fakeNamespace((object) => ({
      fetch: async (url: string, init?: RequestInit) => {
        for (const storage of this.observers) storage.noteExternalCall(`revocation:${url}`);
        if (this.hanging) return new Promise<Response>(() => undefined);
        if (this.unavailableCalls > 0) {
          this.unavailableCalls -= 1;
          return new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 });
        }
        const path = new URL(url).pathname;
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
          jti?: string;
          jtis?: string[];
          ttl?: number;
        };
        const code = this.codeOf(object);
        if (path === '/revoke' && body.jti && body.ttl) {
          const expiresAt = this.write(object, body.jti, body.ttl, 'authority');
          const answer =
            code === 'monotonic'
              ? { success: true, semantics: 'max-expiry-v1', expiresAt }
              : { success: true };
          return new Response(JSON.stringify(answer), { status: 201 });
        }
        if (path === '/bulk-revoke' && body.jtis && body.ttl) {
          const expiresAt: Record<string, number> = {};
          for (const jti of body.jtis) expiresAt[jti] = this.write(object, jti, body.ttl, 'bulk');
          const answer =
            code === 'monotonic'
              ? { success: true, revoked: body.jtis.length, semantics: 'max-expiry-v1', expiresAt }
              : { success: true, revoked: body.jtis.length };
          return new Response(JSON.stringify(answer), { status: 201 });
        }
        return new Response('Not Found', { status: 404 });
      },
    }));
  }
}

// ---------------------------------------------------------------------------------------------
// Account epoch (SessionRevocationStore) stubs
// ---------------------------------------------------------------------------------------------

/**
 * The authentication state per account: the epoch the Tier-2 bound reads, with old (no
 * `reserveGrantBoundRpc`) or new code, and read-failure injection.
 */
export class AccountEpochWorld {
  readonly epochs = new Map<string, number | null>();
  code: 'old' | 'new' = 'new';
  failReads = false;
  readonly reads: string[] = [];

  setEpoch(tenantId: string, userId: string, revokedAfterMs: number | null): void {
    this.epochs.set(`${tenantId}:${userId}`, revokedAfterMs);
  }

  namespace(): FakeNamespace<Record<string, (...args: never[]) => Promise<unknown>>> {
    return fakeNamespace((name) => {
      const stub: Record<string, (...args: never[]) => Promise<unknown>> = {
        getAccountStateRpc: async (tenantId: string, userId: string) => {
          this.reads.push(name);
          if (this.failReads) throw new Error('session revocation store unavailable');
          const revokedAfterMs = this.epochs.get(`${tenantId}:${userId}`) ?? null;
          return {
            revokedAfterMs,
            lastLoginAtMs: null,
            lifecycle: revokedAfterMs === null ? null : 'active',
            lifecycleVersionMs: null,
            lifecycleOperationId: null,
          };
        },
        reserveGrantBoundRpc: async (tenantId: string, userId: string, provenAtMs: number) => {
          if (this.code === 'old') throw rpcMethodNotImplemented('reserveGrantBoundRpc');
          const epoch = this.epochs.get(`${tenantId}:${userId}`) ?? null;
          return { v: 1, boundAtMs: Math.max(provenAtMs, (epoch ?? 0) + 1) };
        },
      };
      return stub;
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Rotator and SessionStore stubs (old and new code)
// ---------------------------------------------------------------------------------------------

export interface FamilyRecord {
  firstJti?: string;
  lastJti: string;
  version: number;
  revoked: boolean;
  revocationBoundAtMs?: number;
  boundSource?: string;
}

/**
 * A refresh-token rotator. Old code drops the bound argument, answers without echo, and lacks
 * the A0 methods (the runtime's not-implemented error).
 */
export function rotatorStub(code: 'old' | 'new', families = new Map<string, FamilyRecord>()) {
  return {
    families,
    async createFamilyRpc(input: {
      userId: string;
      jti: string;
      bound?: { kind: 'bound'; ms: number };
    }): Promise<Record<string, unknown>> {
      const record: FamilyRecord = {
        firstJti: input.jti,
        lastJti: input.jti,
        version: 1,
        revoked: false,
      };
      if (code === 'new' && input.bound) {
        record.revocationBoundAtMs = input.bound.ms;
        record.boundSource = 'supplied';
      }
      families.set(input.userId, record);
      return code === 'new'
        ? {
            success: true,
            revocationBoundAtMs: record.revocationBoundAtMs ?? null,
            boundSource: record.boundSource ?? null,
          }
        : { success: true };
    },
    async settleFamilyObligationRpc(input: { firstJti: string; ownerHint?: string }) {
      if (code === 'old') throw rpcMethodNotImplemented('settleFamilyObligationRpc');
      for (const record of families.values()) {
        if (record.firstJti === input.firstJti) {
          if (record.revoked) return { v: 1, outcome: 'replaced' };
          record.revoked = true;
          return { v: 1, outcome: 'revoked' };
        }
      }
      return { v: 1, outcome: 'absent' };
    },
  };
}

/** A SessionStore: old code ignores the bound argument and answers without `boundContract`. */
export function sessionStoreStub(code: 'old' | 'new', nowBound = () => Date.now()) {
  const invalidated: string[] = [];
  return {
    invalidated,
    async createSessionRpc(
      userId: string,
      _ttl: number,
      _data?: unknown,
      bound?: { kind: 'derived'; boundMs: number } | { kind: 'unchanged' }
    ): Promise<Record<string, unknown>> {
      const id = `session-${userId}-${invalidated.length}`;
      if (code === 'old') return { id, userId, revocationBoundAtMs: nowBound() };
      const revocationBoundAtMs = bound?.kind === 'derived' ? bound.boundMs : nowBound();
      return { id, userId, revocationBoundAtMs, boundContract: 'v1' };
    },
    async invalidateSessionRpc(id: string): Promise<boolean> {
      invalidated.push(id);
      return true;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Old code-store code (pre-A0 semantics over the same storage)
// ---------------------------------------------------------------------------------------------

interface LegacyCodeRecord {
  tenantId: string;
  clientId: string;
  userId: string;
  used: boolean;
  expiresAt: number;
  issuedAccessTokenJti?: string;
  issuedRefreshTokenJti?: string;
  replayDetectedBeforeTokenRegistration?: boolean;
  [field: string]: unknown;
}

/**
 * The pre-A0 AuthorizationCodeStore semantics (consume, register, store) over a storage, as old
 * code runs them after a rollback or before the object upgrades. It reads and writes only the
 * legacy fields and copies the rest of the record as it is (old code spreads the stored entry).
 * It has none of the A0 methods.
 */
export class LegacyCodeStore {
  constructor(private readonly storage: MemoryStorage) {}

  async storeCodeRpc(request: {
    code: string;
    tenantId: string;
    clientId: string;
    userId: string;
    ttlSeconds?: number;
    [field: string]: unknown;
  }): Promise<{ success: boolean; expiresAt: number }> {
    const now = Date.now();
    const { bound: _dropped, ...fields } = request;
    const record = {
      ...fields,
      used: false,
      createdAt: now,
      expiresAt: now + (request.ttlSeconds ?? 60) * 1000,
    };
    await this.storage.put(`code:${request.code}`, record);
    return { success: true, expiresAt: record.expiresAt };
  }

  async consumeCodeRpc(request: {
    code: string;
    tenantId: string;
    clientId: string;
    accessTokenJti?: string;
    refreshTokenJti?: string;
  }): Promise<{
    userId: string;
    replayAttack?: { accessTokenJti?: string; refreshTokenJti?: string };
  }> {
    let stored = (await this.storage.get<LegacyCodeRecord>(`code:${request.code}`)) as
      | LegacyCodeRecord
      | undefined;
    if (!stored) throw new Error('invalid_grant: Authorization code not found or expired');
    if (stored.expiresAt <= Date.now()) {
      await this.storage.delete(`code:${request.code}`);
      throw new Error('invalid_grant: Authorization code expired');
    }
    if (stored.clientId !== request.clientId) throw new Error('invalid_grant: Client ID mismatch');
    if (stored.used) {
      if (!stored.issuedAccessTokenJti && !stored.issuedRefreshTokenJti) {
        if (!stored.replayDetectedBeforeTokenRegistration) {
          stored = { ...stored, replayDetectedBeforeTokenRegistration: true };
          await this.storage.put(`code:${request.code}`, stored);
        }
      }
      return {
        userId: stored.userId,
        replayAttack: {
          accessTokenJti: stored.issuedAccessTokenJti,
          refreshTokenJti: stored.issuedRefreshTokenJti,
        },
      };
    }
    await this.storage.put(`code:${request.code}`, {
      ...stored,
      used: true,
      ...(request.accessTokenJti ? { issuedAccessTokenJti: request.accessTokenJti } : {}),
      ...(request.refreshTokenJti ? { issuedRefreshTokenJti: request.refreshTokenJti } : {}),
    });
    return { userId: stored.userId };
  }

  async registerIssuedTokensRpc(
    code: string,
    accessTokenJti: string,
    refreshTokenJti?: string
  ): Promise<boolean> {
    const stored = (await this.storage.get<LegacyCodeRecord>(`code:${code}`)) as
      | LegacyCodeRecord
      | undefined;
    if (!stored) return false;
    const replayDetected = stored.replayDetectedBeforeTokenRegistration === true;
    await this.storage.put(`code:${code}`, {
      ...stored,
      issuedAccessTokenJti: accessTokenJti,
      ...(refreshTokenJti ? { issuedRefreshTokenJti: refreshTokenJti } : {}),
    });
    return !replayDetected;
  }

  /** An A0 method called on old code. */
  async authorityInfoRpc(): Promise<never> {
    throw rpcMethodNotImplemented('authorityInfoRpc');
  }
}

// ---------------------------------------------------------------------------------------------
// Old Worker drivers
// ---------------------------------------------------------------------------------------------

/** The legacy code-store surface old Workers call. */
/** The fields every code store request carries. */
export type LegacyStoreRequest = {
  code: string;
  tenantId: string;
  clientId: string;
  redirectUri: string;
  userId: string;
  scope: string;
};

export interface LegacyCodeStoreSurface {
  storeCodeRpc(request: LegacyStoreRequest): Promise<unknown>;
  consumeCodeRpc(request: {
    code: string;
    tenantId: string;
    clientId: string;
    accessTokenJti?: string;
    refreshTokenJti?: string;
    expectedAuthorizationServer?: 'default' | 'admin_agent';
    expectedSubjectType?: 'end_user' | 'admin_user';
  }): Promise<{ replayAttack?: { accessTokenJti?: string; refreshTokenJti?: string } }>;
  registerIssuedTokensRpc(code: string, at: string, rt?: string): Promise<boolean>;
}

export type OldRedeemResult =
  | { kind: 'issued'; accessTokenJti: string; refreshTokenJti?: string }
  | { kind: 'replay'; revoked: string[] }
  | { kind: 'register_refused'; revoked: string[] };

/**
 * An old `/token` Worker: consume without a redemption id, then register. On a replay result it
 * writes a 3,600 s access marker and a 30-day refresh marker itself; on a refused registration it
 * writes the minted tokens' own lifetimes.
 */
export function oldTokenWorker(
  store: LegacyCodeStoreSurface,
  revocation: RevocationWorld,
  options: { tenantId: string; clientId: string; accessTtlSeconds?: number }
) {
  return {
    async redeem(
      code: string,
      mint: { accessTokenJti: string; refreshTokenJti?: string }
    ): Promise<OldRedeemResult> {
      const consumed = await store.consumeCodeRpc({
        code,
        tenantId: options.tenantId,
        clientId: options.clientId,
      });
      if (consumed.replayAttack) {
        const revoked: string[] = [];
        if (consumed.replayAttack.accessTokenJti) {
          revocation.legacyWrite(consumed.replayAttack.accessTokenJti, 3_600, 'old-token-replay');
          revoked.push(consumed.replayAttack.accessTokenJti);
        }
        if (consumed.replayAttack.refreshTokenJti) {
          revocation.legacyWrite(
            consumed.replayAttack.refreshTokenJti,
            30 * 86_400,
            'old-token-replay'
          );
          revoked.push(consumed.replayAttack.refreshTokenJti);
        }
        return { kind: 'replay', revoked };
      }
      const registered = await store.registerIssuedTokensRpc(
        code,
        mint.accessTokenJti,
        mint.refreshTokenJti
      );
      if (!registered) {
        revocation.legacyWrite(
          mint.accessTokenJti,
          options.accessTtlSeconds ?? 3_600,
          'old-token-register'
        );
        const revoked = [mint.accessTokenJti];
        if (mint.refreshTokenJti) {
          revocation.legacyWrite(mint.refreshTokenJti, 30 * 86_400, 'old-token-register');
          revoked.push(mint.refreshTokenJti);
        }
        return { kind: 'register_refused', revoked };
      }
      return { kind: 'issued', ...mint };
    },
  };
}

/**
 * An old admin-agent Worker: consume with a provisional access JTI, register (at, rt). On a
 * replay it writes the current agent TTL (60–900 s), read at the time of the replay.
 */
export function oldAdminAgentWorker(
  store: LegacyCodeStoreSurface,
  revocation: RevocationWorld,
  options: { tenantId: string; clientId: string; currentTtlSeconds: () => number }
) {
  return {
    async redeem(
      code: string,
      mint: { accessTokenJti: string; refreshTokenJti: string }
    ): Promise<OldRedeemResult> {
      const consumed = await store.consumeCodeRpc({
        code,
        tenantId: options.tenantId,
        clientId: options.clientId,
        accessTokenJti: mint.accessTokenJti,
        expectedAuthorizationServer: 'admin_agent',
        expectedSubjectType: 'admin_user',
      });
      if (consumed.replayAttack) {
        const revoked: string[] = [];
        if (consumed.replayAttack.accessTokenJti) {
          revocation.legacyWrite(
            consumed.replayAttack.accessTokenJti,
            options.currentTtlSeconds(),
            'old-agent-replay'
          );
          revoked.push(consumed.replayAttack.accessTokenJti);
        }
        return { kind: 'replay', revoked };
      }
      const registered = await store.registerIssuedTokensRpc(
        code,
        mint.accessTokenJti,
        mint.refreshTokenJti
      );
      if (!registered) {
        revocation.legacyWrite(
          mint.accessTokenJti,
          options.currentTtlSeconds(),
          'old-agent-register'
        );
        return { kind: 'register_refused', revoked: [mint.accessTokenJti] };
      }
      return { kind: 'issued', ...mint };
    },
  };
}

/** An old producer Worker (`/authorize`, Direct Auth): stores a code without a bound. */
export function oldProducerWorker(store: LegacyCodeStoreSurface) {
  return {
    async storeCode(request: LegacyStoreRequest & { bound?: unknown }): Promise<unknown> {
      const { bound: _dropped, ...withoutBound } = request;
      return store.storeCodeRpc(withoutBound);
    },
  };
}

/**
 * Old token-minting Workers (Native SSO, device/CIBA, refresh): the token they mint carries no
 * `authrim_gb`/`authrim_own` header and no bound claim; the family they create has no bound.
 */
export function oldMintingWorker() {
  return {
    mintAccessToken(input: { jti: string; sub: string; iat: number }) {
      return {
        header: { alg: 'RS256', kid: 'k1', typ: 'at+jwt' },
        payload: { jti: input.jti, sub: input.sub, iat: input.iat },
      };
    },
    async createFamily(
      rotator: ReturnType<typeof rotatorStub>,
      input: { userId: string; jti: string }
    ): Promise<Record<string, unknown>> {
      return rotator.createFamilyRpc({ userId: input.userId, jti: input.jti });
    },
  };
}
