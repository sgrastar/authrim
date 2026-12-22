/** Regional DynamoDB implementations of the existing AWS authentication state ports. */
import { createHash, randomUUID } from 'node:crypto';
import { trackReplicationStorageOperation } from '@authrim/ar-lib-core/services/deployment-replication/write-effects';
import {
  ACCOUNT_LIFECYCLE_OPERATION_ID,
  adoptCoreLifecycle,
} from '@authrim/ar-lib-core/services/account-lifecycle/adopt';
import {
  DeleteItemCommand,
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
  QueryCommand,
  TransactGetItemsCommand,
  TransactWriteItemsCommand,
  type AttributeValue,
  DynamoDBClient,
  type DynamoDBClientConfig,
} from '@aws-sdk/client-dynamodb';
import type {
  AccountAuthenticationLifecycle,
  AccountAuthenticationSnapshot,
  SAMLRequestData,
} from '@authrim/ar-lib-core';
import type { StoreCodeRequest } from '@authrim/ar-lib-core/durable-objects/AuthorizationCodeStore';
import type {
  AccountAuthStateStore,
  AuthorizationCodeStore,
  CheckRateLimitInput,
  ConsumeChallengeInput,
  CompleteSamlRequestInput,
  CreateSamlRequestInput,
  PersistentNameIDStore,
  PutTransientKeyInput,
  RateLimitStore,
  RecordReplayInput,
  ReplayGuardStore,
  StoreChallengeInput,
  SamlRequestKeyInput,
  StoreSessionInput,
  TransientChallenge,
  UpdateSamlRequestInput,
  UpdateSessionDataInput,
  TransientSession,
  TransientStateStore,
} from './state-ports';
import {
  persistentNameIDIdentity,
  validateSAMLPersistentNameIDRecord,
} from './persistent-nameid-record';

const stateClients = new WeakSet<object>();

/** Mutation retries may reopen consumed continuation state; use one SDK HTTP attempt. */
export function createDynamoStateClient(options: {
  region: string;
  credentials?: DynamoDBClientConfig['credentials'];
  endpoint?: string;
  requestHandler?: DynamoDBClientConfig['requestHandler'];
}): DynamoDBClient {
  if (!/^[a-z]{2}(?:-[a-z]+)+-\d$/u.test(options.region))
    throw new Error('aws_state_configuration_invalid');
  if (options.endpoint !== undefined) {
    const endpoint = new URL(options.endpoint);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname))
      throw new Error('aws_state_endpoint_invalid');
  }
  const client = new DynamoDBClient({
    ...options,
    maxAttempts: 1,
    ignoreConfiguredEndpointUrls: true,
  });
  client.middlewareStack.add(
    (next, context) => async (args) => {
      if (
        ![
          'PutItemCommand',
          'UpdateItemCommand',
          'DeleteItemCommand',
          'BatchWriteItemCommand',
          'TransactWriteItemsCommand',
        ].includes(context.commandName ?? '')
      )
        return next(args);
      return trackReplicationStorageOperation(
        () => next(args),
        (error) => {
          const failure = error as {
            name?: unknown;
            $metadata?: { httpStatusCode?: unknown };
          } | null;
          const status = failure?.$metadata?.httpStatusCode;
          // An explicit service rejection proves no accepted mutation. A lost response, timeout,
          // abort, or 5xx does not; application recovery cannot silently release that writer.
          return (
            typeof status === 'number' &&
            status >= 400 &&
            status < 500 &&
            typeof failure?.name === 'string' &&
            [
              'ConditionalCheckFailedException',
              'TransactionCanceledException',
              'ValidationException',
              'AccessDeniedException',
              'ResourceNotFoundException',
              'ProvisionedThroughputExceededException',
              'RequestLimitExceeded',
              'ThrottlingException',
              'ItemCollectionSizeLimitExceededException',
            ].includes(failure.name)
          );
        }
      );
    },
    { step: 'initialize', name: 'authrimDynamoReplicationWriteObservation', priority: 'high' }
  );
  // Retry only a transport-failed GetItem once. Writes retain one HTTP attempt.
  client.middlewareStack.add(
    (next, context) => async (args) => {
      try {
        return await next(args);
      } catch (error) {
        const failure = error as Error & {
          code?: unknown;
          $metadata?: { httpStatusCode?: unknown };
          $response?: unknown;
        };
        if (
          context.commandName !== 'GetItemCommand' ||
          !(error instanceof Error) ||
          error.name === 'AbortError' ||
          (failure.code !== 'EPIPE' && failure.code !== 'ECONNRESET') ||
          typeof failure.$metadata?.httpStatusCode === 'number' ||
          failure.$response !== undefined
        )
          throw error;
        // Re-enter serialization/signing with the same input and AbortSignal. The
        // second error is final; never replay this command a third time.
        return next(args);
      }
    },
    { step: 'initialize', name: 'authrimDynamoGetTransportRetry' }
  );
  stateClients.add(client);
  return client;
}

export interface DynamoStateOptions {
  client: Pick<DynamoDBClient, 'send'>;
  tableName: string;
  /** A pinned restore generation. Changing it selects another, isolated dataset. */
  namespace: string;
  /** Lambda wall clock; TTL deletion is never the authorization clock. */
  now?: () => number;
}

type Item = Record<string, AttributeValue>;
const S = (value: string): AttributeValue => ({ S: value });
const N = (value: number): AttributeValue => ({ N: String(value) });
const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const TENANT = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;
const LIFECYCLES = new Set(['active', 'suspended', 'locked', 'deleting', 'deleted', 'inactive']);
const MAX_ATTEMPTS = 32;

function identifier(value: string, name = 'identifier', max = 1024): void {
  if (typeof value !== 'string' || !value || value.length > max) {
    throw new Error(`Invalid ${name}`);
  }
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) throw new Error(`Invalid ${name}`);
  }
}
function integer(value: number, name: string, min = 1, max = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new Error(`Invalid ${name}`);
}
function ttl(value: number): void {
  integer(value, 'transient state TTL', 1, 30 * 24 * 60 * 60 * 1000);
}
function text(item: Item, key: string): string {
  const value = item[key]?.S;
  if (value === undefined) throw new Error('aws_state_record_invalid');
  return value;
}
function number(item: Item, key: string): number {
  const raw = item[key]?.N;
  const value = Number(raw);
  if (raw === undefined || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('aws_state_record_invalid');
  }
  return value;
}
function json(value: unknown, max = 64 * 1024): string {
  const result = JSON.stringify(value);
  if (!result || new TextEncoder().encode(result).byteLength > max)
    throw new Error('aws_state_payload_too_large');
  return result;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('aws_state_record_invalid');
  }
  return value as Record<string, unknown>;
}
/** JSONB-style object equality: object key order is irrelevant; array order is not. */
export function canonicalDynamoStateJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalDynamoStateJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalDynamoStateJson(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
function payload(item: Item): Record<string, unknown> {
  return object(JSON.parse(text(item, 'payloadJson')));
}
function conditional(error: unknown): boolean {
  return error instanceof Error && error.name === 'ConditionalCheckFailedException';
}
function transactionConditional(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'TransactionCanceledException') return false;
  const reasons = (error as Error & { CancellationReasons?: { Code?: string }[] })
    .CancellationReasons;
  return (
    !!reasons?.some(
      (r) => r.Code === 'ConditionalCheckFailed' || r.Code === 'TransactionConflict'
    ) &&
    reasons.every(
      (r) => !r.Code || ['None', 'ConditionalCheckFailed', 'TransactionConflict'].includes(r.Code)
    )
  );
}
function accountIdentity(tenantId: string, userId: string, accountId: string): void {
  if (
    !TENANT.test(tenantId) ||
    !/^[a-zA-Z0-9_-][a-zA-Z0-9._:-]{0,255}$/u.test(userId) ||
    accountId !== `account:${userId}`
  ) {
    throw new Error('session_revocation_identity_invalid');
  }
}
function snapshot(item: Item | undefined): AccountAuthenticationSnapshot {
  if (!item)
    return {
      lifecycle: null,
      lifecycleVersionMs: null,
      lifecycleOperationId: null,
      revokedAfterMs: null,
      lastLoginAtMs: null,
    };
  const lifecycle = text(item, 'lifecycle');
  if (!LIFECYCLES.has(lifecycle)) throw new Error('aws_state_record_invalid');
  return {
    lifecycle: lifecycle as AccountAuthenticationLifecycle,
    lifecycleVersionMs: number(item, 'lifecycleVersionMs'),
    lifecycleOperationId: item.lifecycleOperationId ? text(item, 'lifecycleOperationId') : null,
    revokedAfterMs: item.revokedAfterMs ? number(item, 'revokedAfterMs') : null,
    lastLoginAtMs: item.lastLoginAtMs ? number(item, 'lastLoginAtMs') : null,
  };
}

/** Table schema: pk (HASH), sk (RANGE); optional ttl epoch-seconds cleanup attribute. */
export class DynamoStateTable {
  readonly client: DynamoStateOptions['client'];
  readonly tableName: string;
  readonly namespace: string;
  private readonly clock: () => number;
  constructor(options: DynamoStateOptions) {
    if (
      !/^[a-zA-Z0-9_.-]{3,255}$/u.test(options.tableName) ||
      !/^[a-zA-Z0-9_-]{1,128}$/u.test(options.namespace)
    ) {
      throw new Error('aws_state_configuration_invalid');
    }
    if (!stateClients.has(options.client))
      throw new Error('aws_state_single_attempt_client_required');
    this.client = options.client;
    this.tableName = options.tableName;
    this.namespace = options.namespace;
    this.clock = options.now ?? Date.now;
  }
  now(): number {
    const value = this.clock();
    integer(value, 'state clock');
    return value;
  }
  key(tenantId: string, kind: string, identity: string, sort = 'STATE'): Item {
    if (!TENANT.test(tenantId)) throw new Error('Invalid tenant ID');
    // Tenant IDs are hashed too so arbitrarily long valid IDs cannot exceed key limits.
    return {
      pk: S(`${this.namespace}#T#${hash(tenantId)}#${kind}#${hash(identity)}`),
      sk: S(sort),
    };
  }
  accountKey(tenantId: string, userId: string): Item {
    return this.key(tenantId, 'ACCOUNT', userId);
  }
  async get(key: Item): Promise<Item | undefined> {
    const result = await this.client.send(
      new GetItemCommand({ TableName: this.tableName, Key: key, ConsistentRead: true })
    );
    return result.Item;
  }
  live(item: Item | undefined, now = this.now()): item is Item {
    return !!item && !item.consumedAtMs && number(item, 'expiresAtMs') > now;
  }
  transient(key: Item, value: unknown, created: number, expires: number): Item {
    integer(expires, 'state expiry');
    return {
      ...key,
      payloadJson: S(json(value)),
      createdAtMs: N(created),
      expiresAtMs: N(expires),
      ttl: N(Math.ceil(expires / 1000)),
    };
  }
  async consume(
    key: Item,
    extraCondition = '',
    extra: Item = {},
    requireLive = true,
    /** More `name = :value` assignments made in the same write (their values go in `extra`). */
    extraSet = ''
  ): Promise<Item | null> {
    const now = this.now();
    try {
      const result = await this.client.send(
        new UpdateItemCommand({
          TableName: this.tableName,
          Key: key,
          UpdateExpression: `SET consumedAtMs = :now${extraSet}`,
          ConditionExpression: `attribute_exists(pk) AND attribute_not_exists(consumedAtMs)${requireLive ? ' AND expiresAtMs > :now' : ''}${extraCondition}`,
          ExpressionAttributeValues: { ':now': N(now), ...extra },
          ReturnValues: 'ALL_OLD',
        })
      );
      if (!result.Attributes) throw new Error('aws_state_consume_receipt_missing');
      // DynamoDB compares the supplied clock value. A delayed response must not
      // authorize a request that has expired while the write was in flight.
      if (requireLive && !this.live(result.Attributes)) return null;
      return result.Attributes;
    } catch (error) {
      if (conditional(error)) return null;
      throw error;
    }
  }
}

export class DynamoAccountAuthStateStore implements AccountAuthStateStore {
  constructor(private readonly table: DynamoStateTable) {}
  async getAccountStateRpc(
    tenantId: string,
    userId: string,
    accountId: string
  ): Promise<AccountAuthenticationSnapshot> {
    accountIdentity(tenantId, userId, accountId);
    return snapshot(await this.table.get(this.table.accountKey(tenantId, userId)));
  }
  async initializeAccountStateRpc(
    tenantId: string,
    userId: string,
    accountId: string,
    lifecycle: AccountAuthenticationLifecycle,
    sourceVersionMs: number
  ): Promise<AccountAuthenticationSnapshot> {
    accountIdentity(tenantId, userId, accountId);
    if (!LIFECYCLES.has(lifecycle)) throw new Error('account_authentication_lifecycle_invalid');
    integer(sourceVersionMs, 'account auth state timestamp');
    const key = this.table.accountKey(tenantId, userId);
    try {
      await this.table.client.send(
        new PutItemCommand({
          TableName: this.table.tableName,
          Item: {
            ...key,
            lifecycle: S(lifecycle),
            lifecycleVersionMs: N(sourceVersionMs),
            revision: S(randomUUID()),
          },
          ConditionExpression: 'attribute_not_exists(pk)',
        })
      );
    } catch (error) {
      if (!conditional(error)) throw error;
    }
    // A concurrent lifecycle change must be visible; initialization never reactivates an account.
    const result = await this.table.get(key);
    if (!result) throw new Error('account_auth_state_uninitialized');
    return snapshot(result);
  }
  /**
   * The state adopts Core's lifecycle (account-lifecycle/adopt.ts): read, decide, then one write
   * conditional on the item read (its revision, or its absence). A lost race reads again.
   */
  async adoptCoreLifecycleRpc(
    tenantId: string,
    userId: string,
    accountId: string,
    lifecycle: AccountAuthenticationLifecycle,
    coreVersionMs: number,
    operationId: string | null,
    nowMs: number
  ): Promise<{
    state: AccountAuthenticationSnapshot;
    endedSessions: never[];
    changed: boolean;
  }> {
    accountIdentity(tenantId, userId, accountId);
    if (!LIFECYCLES.has(lifecycle)) throw new Error('account_authentication_lifecycle_invalid');
    integer(coreVersionMs, 'account auth state timestamp');
    integer(nowMs, 'state clock');
    if (operationId !== null && !ACCOUNT_LIFECYCLE_OPERATION_ID.test(operationId))
      throw new Error('account_authentication_operation_id_invalid');
    const key = this.table.accountKey(tenantId, userId);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const item = await this.table.get(key);
      const current = snapshot(item);
      const next = adoptCoreLifecycle(current, {
        lifecycle,
        versionMs: coreVersionMs,
        operationId,
      });
      if (next === null) return { state: current, endedSessions: [], changed: false };
      // Every session issued until now (this store keeps no last issue time): one issued after
      // Core's version, before this denial landed, never comes back on a resume.
      if (next.lifecycle !== 'active')
        next.revokedAfterMs = Math.max(next.revokedAfterMs ?? 0, nowMs);
      const written: Item = { ...(item ?? {}), ...key };
      written.lifecycle = S(next.lifecycle as string);
      written.lifecycleVersionMs = N(next.lifecycleVersionMs as number);
      if (next.lifecycleOperationId === null) delete written.lifecycleOperationId;
      else written.lifecycleOperationId = S(next.lifecycleOperationId);
      if (next.revokedAfterMs === null) delete written.revokedAfterMs;
      else written.revokedAfterMs = N(next.revokedAfterMs);
      written.revision = S(randomUUID());
      const revision = (item?.revision as { S?: string } | undefined)?.S;
      try {
        await this.table.client.send(
          new PutItemCommand({
            TableName: this.table.tableName,
            Item: written,
            ConditionExpression: !item
              ? 'attribute_not_exists(pk)'
              : revision
                ? 'revision = :old'
                : 'attribute_not_exists(revision) AND lifecycleVersionMs = :version',
            ...(item
              ? {
                  ExpressionAttributeValues: revision
                    ? { ':old': S(revision) }
                    : { ':version': N(current.lifecycleVersionMs ?? 0) },
                }
              : {}),
          })
        );
        return { state: next, endedSessions: [], changed: true };
      } catch (error) {
        if (!conditional(error)) throw error;
      }
    }
    throw new Error('account_auth_state_contended');
  }
  async advancePasskeyCounterRpc(
    tenantId: string,
    userId: string,
    accountId: string,
    credentialId: string,
    sourceCounter: number,
    newCounter: number,
    observedAtMs: number
  ): Promise<{ counter: number; advanced: boolean }> {
    accountIdentity(tenantId, userId, accountId);
    if (!/^[a-zA-Z0-9_.:-]{1,256}$/u.test(credentialId))
      throw new Error('account_authentication_credential_id_invalid');
    integer(sourceCounter, 'passkey counter', 0);
    integer(newCounter, 'passkey counter', 0);
    integer(observedAtMs, 'passkey counter timestamp');
    if (!(sourceCounter === 0 && newCounter === 0) && newCounter <= sourceCounter)
      throw new Error('passkey_counter_replay');
    const key = {
      ...this.table.accountKey(tenantId, userId),
      sk: S(`COUNTER#${hash(credentialId)}`),
    };
    try {
      await this.table.client.send(
        new TransactWriteItemsCommand({
          TransactItems: [
            {
              ConditionCheck: {
                TableName: this.table.tableName,
                Key: this.table.accountKey(tenantId, userId),
                ConditionExpression: 'lifecycle = :active',
                ExpressionAttributeValues: { ':active': S('active') },
              },
            },
            {
              Update: {
                TableName: this.table.tableName,
                Key: key,
                UpdateExpression: 'SET #counter = :new, updatedAtMs = :at',
                ConditionExpression:
                  newCounter === 0
                    ? 'attribute_not_exists(#counter) OR #counter = :new'
                    : 'attribute_not_exists(#counter) OR #counter < :new',
                ExpressionAttributeNames: { '#counter': 'counter' },
                ExpressionAttributeValues: { ':new': N(newCounter), ':at': N(observedAtMs) },
              },
            },
          ],
        })
      );
      return { counter: newCounter, advanced: newCounter !== 0 };
    } catch (error) {
      if (!transactionConditional(error)) throw error;
      const account = await this.getAccountStateRpc(tenantId, userId, accountId);
      if (!account.lifecycle) throw new Error('account_auth_state_uninitialized');
      if (account.lifecycle !== 'active') throw new Error('account_authentication_not_allowed');
      throw new Error('passkey_counter_replay');
    }
  }
  async deleteCredentialStateRpc(
    tenantId: string,
    userId: string,
    accountId: string,
    method: 'passkey' | 'totp',
    credentialId: string
  ): Promise<boolean> {
    accountIdentity(tenantId, userId, accountId);
    if (method !== 'passkey' && method !== 'totp')
      throw new Error('account_authentication_credential_method_invalid');
    if (!/^[a-zA-Z0-9_.:-]{1,256}$/u.test(credentialId))
      throw new Error('account_authentication_credential_id_invalid');
    if (method !== 'passkey') return false;
    const key = {
      ...this.table.accountKey(tenantId, userId),
      sk: S(`COUNTER#${hash(credentialId)}`),
    };
    const deleted = await this.table.client.send(
      new DeleteItemCommand({
        TableName: this.table.tableName,
        Key: key,
        ReturnValues: 'ALL_OLD',
      })
    );
    return Boolean(deleted.Attributes);
  }
}

export class DynamoTransientStateStore implements TransientStateStore {
  constructor(private readonly table: DynamoStateTable) {}
  private key(tenant: string, kind: string, id: string, max = 1024): Item {
    identifier(id, `${kind} ID`, max);
    return this.table.key(tenant, kind, id);
  }
  async createSession(input: StoreSessionInput): Promise<TransientSession> {
    identifier(input.userId, 'user ID');
    ttl(input.ttlMs);
    const exact = input.exactBoundAtMs;
    if (exact !== undefined) integer(exact, 'session bound');
    const key = this.key(input.tenantId, 'SESSION', input.sessionId);
    const accountKey = this.table.accountKey(input.tenantId, input.userId);
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const account = await this.table.get(accountKey);
      if (!account || snapshot(account).lifecycle !== 'active')
        throw new Error('Session unavailable or ID already exists');
      const revokedAfterMs = snapshot(account).revokedAfterMs;
      // Exact mode: an epoch at or past the bound refuses (the epoch only grows; a write that
      // moves it meanwhile changes the revision this transaction is conditioned on).
      if (exact !== undefined && revokedAfterMs !== null && exact <= revokedAfterMs)
        throw new Error('session_bound_refused');
      const now = this.table.now();
      const revocationBoundAtMs = exact ?? Math.max(now, (revokedAfterMs ?? 0) + 1);
      const item = {
        ...this.table.transient(
          key,
          { userId: input.userId, ...(input.data ? { data: input.data } : {}) },
          now,
          now + input.ttlMs
        ),
        revocationBoundAtMs: N(revocationBoundAtMs),
      };
      try {
        await this.table.client.send(
          new TransactWriteItemsCommand({
            TransactItems: [
              {
                // The account records the highest bound it issued, on the revision it read (an
                // adopt writing meanwhile conflicts, and this retries): a denial's epoch then
                // covers every session issued before it.
                Update: {
                  TableName: this.table.tableName,
                  Key: accountKey,
                  UpdateExpression: 'SET lastLoginAtMs = :issued, revision = :next',
                  ConditionExpression: 'lifecycle = :active AND revision = :revision',
                  ExpressionAttributeValues: {
                    ':active': S('active'),
                    ':revision': S(text(account, 'revision')),
                    ':next': S(randomUUID()),
                    ':issued': N(
                      Math.max(snapshot(account).lastLoginAtMs ?? 0, revocationBoundAtMs)
                    ),
                  },
                },
              },
              {
                Put: {
                  TableName: this.table.tableName,
                  Item: item,
                  ConditionExpression: 'attribute_not_exists(pk)',
                },
              },
            ],
          })
        );
        return this.session(item, input.tenantId, input.sessionId);
      } catch (error) {
        if (!transactionConditional(error)) throw error;
        if (await this.table.get(key)) throw new Error('Session unavailable or ID already exists');
      }
    }
    throw new Error('aws_state_contention');
  }
  private session(item: Item, tenantId: string, sessionId: string): TransientSession {
    const value = payload(item);
    if (typeof value.userId !== 'string' || !value.userId)
      throw new Error('Session storage binding invalid');
    return {
      tenantId,
      sessionId,
      userId: value.userId,
      createdAt: number(item, 'createdAtMs'),
      expiresAt: number(item, 'expiresAtMs'),
      revocationBoundAtMs: number(item, 'revocationBoundAtMs'),
      ...(value.data === undefined ? {} : { data: object(value.data) }),
    };
  }
  async getSession(input: {
    tenantId: string;
    sessionId: string;
  }): Promise<TransientSession | null> {
    const key = this.key(input.tenantId, 'SESSION', input.sessionId);
    const found = await this.table.get(key);
    if (!this.table.live(found)) return null;
    const initial = this.session(found, input.tenantId, input.sessionId);
    // Read both items in a single serializable snapshot after discovering the account key.
    const result = await this.table.client.send(
      new TransactGetItemsCommand({
        TransactItems: [
          { Get: { TableName: this.table.tableName, Key: key } },
          {
            Get: {
              TableName: this.table.tableName,
              Key: this.table.accountKey(input.tenantId, initial.userId),
            },
          },
        ],
      })
    );
    const item = result.Responses?.[0]?.Item;
    const account = snapshot(result.Responses?.[1]?.Item);
    if (!this.table.live(item) || account.lifecycle !== 'active') return null;
    const session = this.session(item, input.tenantId, input.sessionId);
    if (
      session.userId !== initial.userId ||
      session.revocationBoundAtMs <= (account.revokedAfterMs ?? 0)
    )
      return null;
    return session;
  }
  async deleteSession(input: { tenantId: string; sessionId: string }): Promise<boolean> {
    return !!(await this.table.consume(
      this.key(input.tenantId, 'SESSION', input.sessionId),
      '',
      {},
      false
    ));
  }
  async updateSessionData(input: UpdateSessionDataInput): Promise<TransientSession | null> {
    const key = this.key(input.tenantId, 'SESSION', input.sessionId);
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const currentItem = await this.table.get(key);
      if (!this.table.live(currentItem)) return null;
      const current = this.session(currentItem, input.tenantId, input.sessionId);
      const account = snapshot(
        await this.table.get(this.table.accountKey(input.tenantId, current.userId))
      );
      if (
        account.lifecycle !== 'active' ||
        current.revocationBoundAtMs <= (account.revokedAfterMs ?? 0)
      ) {
        return null;
      }
      if (input.onlyIfGuestSession && current.data?.is_guest_session !== true) {
        return current;
      }
      if (
        input.ifDataMatches &&
        !Object.entries(input.ifDataMatches).every(
          ([field, value]) => JSON.stringify(current.data?.[field]) === JSON.stringify(value)
        )
      ) {
        return current;
      }
      const mergedData = Object.fromEntries(
        Object.entries({ ...(current.data ?? {}), ...input.dataUpdates }).filter(
          ([, value]) => value !== undefined
        )
      );
      const nextPayloadJson = json({
        userId: current.userId,
        ...(Object.keys(mergedData).length > 0 ? { data: mergedData } : {}),
      });
      const expectedPayloadJson = text(currentItem, 'payloadJson');
      const now = this.table.now();
      try {
        await this.table.client.send(
          new UpdateItemCommand({
            TableName: this.table.tableName,
            Key: key,
            UpdateExpression: 'SET payloadJson = :next',
            ConditionExpression:
              'attribute_exists(pk) AND attribute_not_exists(consumedAtMs) AND expiresAtMs > :now AND payloadJson = :expected',
            ExpressionAttributeValues: {
              ':next': S(nextPayloadJson),
              ':expected': S(expectedPayloadJson),
              ':now': N(now),
            },
          })
        );
        return this.getSession({ tenantId: input.tenantId, sessionId: input.sessionId });
      } catch (error) {
        if (!conditional(error)) throw error;
      }
    }
    throw new Error('aws_state_contention');
  }
  async storeChallenge(input: StoreChallengeInput): Promise<boolean> {
    return this.writeChallenge(input, input.type === 'step_up_action');
  }
  claimChallenge(input: StoreChallengeInput): Promise<boolean> {
    return this.writeChallenge(input, false);
  }
  private async writeChallenge(
    input: StoreChallengeInput,
    allowStepUpActionUpdate: boolean
  ): Promise<boolean> {
    const key = this.key(input.tenantId, 'CHALLENGE', input.id);
    identifier(input.type, 'challenge type', 128);
    identifier(input.userId, 'user ID');
    identifier(input.challenge, 'challenge value', 4096);
    ttl(input.ttlMs);
    if (input.notAfterMs !== undefined) integer(input.notAfterMs, 'challenge deadline');
    const now = this.table.now();
    const expires = Math.min(now + input.ttlMs, input.notAfterMs ?? Infinity);
    if (expires <= now) return false;
    const stepUpMeta =
      allowStepUpActionUpdate &&
      input.metadata &&
      typeof input.metadata.status === 'string' &&
      ['pending', 'completed', 'failed', 'canceled', 'expired'].includes(input.metadata.status) &&
      typeof input.metadata.attempts_used === 'number' &&
      Number.isSafeInteger(input.metadata.attempts_used) &&
      input.metadata.attempts_used >= 0 &&
      typeof input.metadata.resend_count === 'number' &&
      Number.isSafeInteger(input.metadata.resend_count) &&
      input.metadata.resend_count >= 0
        ? {
            status: input.metadata.status as
              | 'pending'
              | 'completed'
              | 'failed'
              | 'canceled'
              | 'expired',
            attemptsUsed: input.metadata.attempts_used,
            resendCount: input.metadata.resend_count,
          }
        : null;
    const canTransitionLiveStepUp =
      stepUpMeta !== null &&
      !(
        stepUpMeta.status === 'pending' &&
        stepUpMeta.attemptsUsed === 0 &&
        stepUpMeta.resendCount === 0
      );
    const item = {
      ...this.table.transient(
        key,
        {
          type: input.type,
          userId: input.userId,
          challenge: input.challenge,
          ...(input.email ? { email: input.email } : {}),
          ...(input.redirectUri ? { redirectUri: input.redirectUri } : {}),
          ...(input.metadata ? { metadata: input.metadata } : {}),
        },
        now,
        expires
      ),
      itemId: S(input.id),
      challengeType: S(input.type),
      challengeHash: S(hash(input.challenge)),
      ...(stepUpMeta
        ? {
            challengeUserId: S(input.userId),
            stepUpStatus: S(stepUpMeta.status),
            stepUpAttempts: N(stepUpMeta.attemptsUsed),
            stepUpResends: N(stepUpMeta.resendCount),
          }
        : {}),
    };
    let conditionExpression =
      'attribute_not_exists(pk) OR attribute_exists(consumedAtMs) OR expiresAtMs <= :now';
    const candidateValues: Item = { ':now': N(now) };
    if (canTransitionLiveStepUp && stepUpMeta) {
      candidateValues[':stepUpType'] = S('step_up_action');
      candidateValues[':userId'] = S(input.userId);
      candidateValues[':pending'] = S('pending');
      candidateValues[':attempts'] = N(stepUpMeta.attemptsUsed);
      candidateValues[':resends'] = N(stepUpMeta.resendCount);
      if (stepUpMeta.status === 'pending') {
        const clauses: string[] = [];
        if (stepUpMeta.attemptsUsed >= 1) {
          candidateValues[':prevAttempts'] = N(stepUpMeta.attemptsUsed - 1);
          candidateValues[':challengeHash'] = S(hash(input.challenge));
          clauses.push(
            '(stepUpStatus = :pending AND stepUpAttempts = :prevAttempts AND stepUpResends = :resends AND challengeHash = :challengeHash)'
          );
        }
        if (stepUpMeta.resendCount >= 1) {
          candidateValues[':prevResends'] = N(stepUpMeta.resendCount - 1);
          clauses.push(
            '(stepUpStatus = :pending AND stepUpAttempts = :attempts AND stepUpResends = :prevResends)'
          );
        }
        conditionExpression = `attribute_exists(pk) AND attribute_not_exists(consumedAtMs) AND expiresAtMs > :now AND challengeType = :stepUpType AND challengeUserId = :userId AND (${clauses.join(' OR ')})`;
      } else if (stepUpMeta.status === 'failed') {
        if (stepUpMeta.attemptsUsed < 1) return false;
        candidateValues[':prevAttempts'] = N(stepUpMeta.attemptsUsed - 1);
        candidateValues[':challengeHash'] = S(hash(input.challenge));
        conditionExpression =
          'attribute_exists(pk) AND attribute_not_exists(consumedAtMs) AND expiresAtMs > :now AND challengeType = :stepUpType AND challengeUserId = :userId AND stepUpStatus = :pending AND stepUpAttempts = :prevAttempts AND stepUpResends = :resends AND challengeHash = :challengeHash';
      } else if (stepUpMeta.status === 'canceled') {
        candidateValues[':challengeHash'] = S(hash(input.challenge));
        candidateValues[':canceled'] = S('canceled');
        conditionExpression =
          'attribute_exists(pk) AND attribute_not_exists(consumedAtMs) AND expiresAtMs > :now AND challengeType = :stepUpType AND challengeUserId = :userId AND (stepUpStatus = :pending OR stepUpStatus = :canceled) AND stepUpAttempts = :attempts AND stepUpResends = :resends AND challengeHash = :challengeHash';
      } else if (stepUpMeta.status === 'expired') {
        candidateValues[':challengeHash'] = S(hash(input.challenge));
        conditionExpression =
          'attribute_exists(pk) AND attribute_not_exists(consumedAtMs) AND challengeType = :stepUpType AND challengeUserId = :userId AND stepUpStatus = :pending AND stepUpAttempts = :attempts AND stepUpResends = :resends AND challengeHash = :challengeHash';
      } else {
        candidateValues[':challengeHash'] = S(hash(input.challenge));
        conditionExpression =
          'attribute_exists(pk) AND attribute_not_exists(consumedAtMs) AND expiresAtMs > :now AND challengeType = :stepUpType AND challengeUserId = :userId AND stepUpStatus = :pending AND stepUpAttempts = :attempts AND stepUpResends = :resends AND challengeHash = :challengeHash';
      }
    } else if (stepUpMeta) {
      candidateValues[':pending'] = S('pending');
      conditionExpression =
        'attribute_not_exists(pk) OR attribute_exists(consumedAtMs) OR (expiresAtMs <= :now AND (attribute_not_exists(stepUpStatus) OR stepUpStatus = :pending))';
    }
    const referencedKeys = new Set(conditionExpression.match(/:[A-Za-z][A-Za-z0-9]*/gu) ?? []);
    const expressionValues: Item = {};
    for (const keyName of referencedKeys) {
      const attr = candidateValues[keyName];
      if (attr !== undefined) {
        expressionValues[keyName] = attr;
      }
    }
    try {
      await this.table.client.send(
        new PutItemCommand({
          TableName: this.table.tableName,
          Item: item,
          ConditionExpression: conditionExpression,
          ExpressionAttributeValues: expressionValues,
        })
      );
      return true;
    } catch (error) {
      if (conditional(error)) return false;
      throw error;
    }
  }
  private challenge(item: Item, tenantId: string, id: string): TransientChallenge {
    const p = payload(item);
    if (
      typeof p.type !== 'string' ||
      typeof p.userId !== 'string' ||
      typeof p.challenge !== 'string' ||
      text(item, 'itemId') !== id ||
      p.type !== text(item, 'challengeType') ||
      hash(p.challenge) !== text(item, 'challengeHash')
    )
      throw new Error('Challenge storage binding invalid');
    return {
      tenantId,
      id,
      type: p.type,
      userId: p.userId,
      challenge: p.challenge,
      createdAt: number(item, 'createdAtMs'),
      expiresAt: number(item, 'expiresAtMs'),
      ...(typeof p.email === 'string' ? { email: p.email } : {}),
      ...(typeof p.redirectUri === 'string' ? { redirectUri: p.redirectUri } : {}),
      ...(p.metadata === undefined ? {} : { metadata: object(p.metadata) }),
    };
  }
  async consumeChallenge(input: ConsumeChallengeInput): Promise<TransientChallenge | null> {
    identifier(input.type, 'challenge type', 128);
    if (input.challenge !== undefined) identifier(input.challenge, 'challenge value', 4096);
    if (input.operationId !== undefined)
      identifier(input.operationId, 'challenge operation ID', 256);
    // The operation id is kept on the consumed item in the same write (see getConsumedChallenge).
    const item = await this.table.consume(
      this.key(input.tenantId, 'CHALLENGE', input.id),
      ` AND challengeType = :type${input.challenge === undefined ? '' : ' AND challengeHash = :hash'}`,
      {
        ':type': S(input.type),
        ...(input.challenge === undefined ? {} : { ':hash': S(hash(input.challenge)) }),
        ...(input.operationId === undefined ? {} : { ':operation': S(input.operationId) }),
      },
      true,
      input.operationId === undefined ? '' : ', consumedBy = :operation'
    );
    return item ? this.challenge(item, input.tenantId, input.id) : null;
  }
  async getChallenge(input: { tenantId: string; id: string }): Promise<TransientChallenge | null> {
    const item = await this.table.get(this.key(input.tenantId, 'CHALLENGE', input.id));
    return this.table.live(item) ? this.challenge(item, input.tenantId, input.id) : null;
  }
  async getConsumedChallenge(input: {
    tenantId: string;
    id: string;
  }): Promise<TransientChallenge | null> {
    const item = await this.table.get(this.key(input.tenantId, 'CHALLENGE', input.id));
    if (
      !item?.consumedAtMs ||
      number(item, 'expiresAtMs') <= this.table.now() ||
      typeof item.consumedBy?.S !== 'string' ||
      !item.consumedBy.S
    )
      return null;
    return { ...this.challenge(item, input.tenantId, input.id), consumedBy: item.consumedBy.S };
  }
  async isChallengeClaimHeld(input: {
    tenantId: string;
    id: string;
    challenge: string;
    minRemainingMs: number;
  }): Promise<boolean> {
    identifier(input.challenge, 'challenge value', 4096);
    integer(input.minRemainingMs, 'minimum remaining lifetime', 0);
    const row = await this.getChallenge(input);
    const now = this.table.now();
    return (
      !!row &&
      row.challenge === input.challenge &&
      row.expiresAt > now &&
      row.expiresAt - now >= input.minRemainingMs
    );
  }
  async deleteChallenge(input: { tenantId: string; id: string }): Promise<boolean> {
    return !!(await this.table.consume(
      this.key(input.tenantId, 'CHALLENGE', input.id),
      '',
      {},
      false
    ));
  }
  /**
   * Store a new AuthnRequest at revision 1. Any item with this id (waiting, completed, or expired
   * while retained) refuses the write; only an item past `retainUntilMs` that DynamoDB has not yet
   * deleted is replaced. `expiresAtMs` is the request's own expiry; the item TTL is `retainUntil`.
   */
  async createSamlRequest(input: CreateSamlRequestInput): Promise<boolean> {
    identifier(input.spEntityId, 'SP entity ID', 4096);
    const key = this.key(input.tenantId, 'SAML', input.request.requestId);
    const request = input.request;
    if (request.type !== 'authn_request' || request.issuer !== input.spEntityId)
      throw new Error('Invalid SAML request binding');
    integer(request.expiresAt, 'SAML request expiry');
    if (request.retainUntil === undefined) throw new Error('Invalid SAML request retention');
    integer(request.retainUntil, 'SAML request retention');
    const now = this.table.now();
    if (request.expiresAt <= now || request.expiresAt > now + 30 * 60 * 1000)
      throw new Error('SAML request expired or binding conflict');
    if (request.retainUntil < request.expiresAt || request.retainUntil > now + 60 * 60 * 1000)
      throw new Error('Invalid SAML request retention');
    const stored = { ...request, revision: 1, used: false };
    const immutable = hash(
      canonicalDynamoStateJson(
        JSON.parse(
          json({
            requestId: request.requestId,
            issuer: request.issuer,
            destination: request.destination,
            acsUrl: request.acsUrl ?? null,
            binding: request.binding,
            type: request.type,
            relayState: request.relayState ?? null,
            data: request.data ?? null,
          })
        )
      )
    );
    try {
      await this.table.client.send(
        new PutItemCommand({
          TableName: this.table.tableName,
          Item: {
            ...this.table.transient(
              key,
              { spEntityId: input.spEntityId, request: stored },
              now,
              request.expiresAt
            ),
            ttl: N(Math.ceil(request.retainUntil / 1000)),
            retainUntilMs: N(request.retainUntil),
            revision: N(1),
            immutableHash: S(immutable),
            spHash: S(hash(input.spEntityId)),
          },
          ConditionExpression: 'attribute_not_exists(pk) OR retainUntilMs <= :now',
          ExpressionAttributeValues: { ':now': N(now) },
        })
      );
      return true;
    } catch (error) {
      if (conditional(error)) return false;
      throw error;
    }
  }
  private samlRequest(item: Item, input: SamlRequestKeyInput, used: boolean): SAMLRequestData {
    const p = payload(item);
    const request = object(p.request);
    if (
      p.spEntityId !== input.spEntityId ||
      request.requestId !== input.requestId ||
      request.issuer !== input.spEntityId ||
      request.type !== 'authn_request'
    )
      throw new Error('SAML request storage binding invalid');
    return {
      ...request,
      createdAt: number(item, 'createdAtMs'),
      expiresAt: number(item, 'expiresAtMs'),
      revision: number(item, 'revision'),
      used,
    } as unknown as SAMLRequestData;
  }
  /** The item only while it is waiting and bound to this SP. */
  private async waitingSamlItem(input: SamlRequestKeyInput): Promise<Item | null> {
    identifier(input.spEntityId, 'SP entity ID', 4096);
    const item = await this.table.get(this.key(input.tenantId, 'SAML', input.requestId));
    if (!this.table.live(item) || item.spHash?.S !== hash(input.spEntityId)) return null;
    return item;
  }
  async readSamlRequest(input: SamlRequestKeyInput): Promise<SAMLRequestData | null> {
    const item = await this.waitingSamlItem(input);
    return item ? this.samlRequest(item, input, false) : null;
  }
  async updateSamlRequest(input: UpdateSamlRequestInput): Promise<SAMLRequestData | null> {
    integer(input.expectedRevision, 'SAML request revision');
    const item = await this.waitingSamlItem(input);
    if (!item || number(item, 'revision') !== input.expectedRevision) return null;
    const p = payload(item);
    const revision = input.expectedRevision + 1;
    const next = {
      ...p,
      request: { ...object(p.request), context: input.context, revision },
    };
    try {
      const result = await this.table.client.send(
        new UpdateItemCommand({
          TableName: this.table.tableName,
          Key: this.key(input.tenantId, 'SAML', input.requestId),
          UpdateExpression: 'SET payloadJson = :payload, revision = :next',
          ConditionExpression:
            'attribute_exists(pk) AND attribute_not_exists(consumedAtMs) AND expiresAtMs > :now AND spHash = :sp AND revision = :rev',
          ExpressionAttributeValues: {
            ':payload': S(json(next)),
            ':next': N(revision),
            ':rev': N(input.expectedRevision),
            ':sp': S(hash(input.spEntityId)),
            ':now': N(this.table.now()),
          },
          ReturnValues: 'ALL_NEW',
        })
      );
      if (!result.Attributes) throw new Error('aws_state_consume_receipt_missing');
      return this.table.live(result.Attributes)
        ? this.samlRequest(result.Attributes, input, false)
        : null;
    } catch (error) {
      if (conditional(error)) return null;
      throw error;
    }
  }
  async completeSamlRequest(input: CompleteSamlRequestInput): Promise<SAMLRequestData | null> {
    identifier(input.spEntityId, 'SP entity ID', 4096);
    if (input.expectedRevision !== undefined)
      integer(input.expectedRevision, 'SAML request revision');
    if (input.loginNonceHash !== undefined)
      identifier(input.loginNonceHash, 'SAML login nonce hash', 256);
    // A cancel (login nonce hash) without a revision of its own: the hash is inside the stored
    // JSON, so the item is read and completed at the revision read. A context update in between
    // that keeps the hash is read again, as the Durable Object and PostgreSQL complete it too.
    const attempts =
      input.loginNonceHash !== undefined && input.expectedRevision === undefined ? 3 : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      let revision = input.expectedRevision;
      if (input.loginNonceHash !== undefined) {
        const current = await this.waitingSamlItem(input);
        if (!current) return null;
        const context = object(payload(current).request).context;
        const held =
          context && typeof context === 'object' && !Array.isArray(context)
            ? (context as Record<string, unknown>).loginNonceHash
            : undefined;
        if (typeof held !== 'string' || held !== input.loginNonceHash) return null;
        const read = number(current, 'revision');
        if (revision !== undefined && revision !== read) return null;
        revision = read;
      }
      const item = await this.table.consume(
        this.key(input.tenantId, 'SAML', input.requestId),
        ` AND spHash = :sp${revision === undefined ? '' : ' AND revision = :rev'}`,
        {
          ':sp': S(hash(input.spEntityId)),
          ...(revision === undefined ? {} : { ':rev': N(revision) }),
        }
      );
      if (item) return this.samlRequest(item, input, true);
    }
    return null;
  }
  async putKey(input: PutTransientKeyInput): Promise<void> {
    ttl(input.ttlMs);
    const key = this.key(input.tenantId, 'KV', input.key, 4096);
    const now = this.table.now();
    await this.table.client.send(
      new PutItemCommand({
        TableName: this.table.tableName,
        Item: this.table.transient(key, { value: input.value }, now, now + input.ttlMs),
      })
    );
  }
  async getKey(input: { tenantId: string; key: string }): Promise<string | null> {
    const item = await this.table.get(this.key(input.tenantId, 'KV', input.key, 4096));
    if (!this.table.live(item)) return null;
    const p = payload(item);
    if (typeof p.value !== 'string') throw new Error('Transient key payload invalid');
    return p.value;
  }
  async deleteKey(input: { tenantId: string; key: string }): Promise<boolean> {
    return !!(await this.table.consume(
      this.key(input.tenantId, 'KV', input.key, 4096),
      '',
      {},
      false
    ));
  }
}

export class DynamoRateLimitStore implements RateLimitStore {
  constructor(private readonly table: DynamoStateTable) {}
  async check(
    input: CheckRateLimitInput
  ): Promise<{ allowed: boolean; remaining: number; resetAt: number }> {
    if (input.tenantId !== undefined && !TENANT.test(input.tenantId))
      throw new Error('Invalid rate limit tenant');
    if (!input.key || input.key.length > 4096) throw new Error('Invalid rate limit key');
    integer(input.windowSeconds, 'rate limit window', 1, 86400);
    integer(input.maxRequests, 'rate limit maximum', 1, 1000000);
    const key =
      input.tenantId === undefined
        ? { pk: S(`${this.table.namespace}#GLOBAL#RATE#${hash(input.key)}`), sk: S('STATE') }
        : this.table.key(input.tenantId, 'RATE', input.key);
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const current = await this.table.get(key);
      const now = Math.floor(this.table.now() / 1000);
      const reset = !current || number(current, 'resetAt') <= now;
      const count = reset
        ? 1
        : Math.min(number(current, 'requestCount') + 1, input.maxRequests + 1);
      const resetAt = reset ? now + input.windowSeconds : number(current, 'resetAt');
      try {
        await this.table.client.send(
          new PutItemCommand({
            TableName: this.table.tableName,
            Item: {
              ...key,
              requestCount: N(count),
              resetAt: N(resetAt),
              ttl: N(resetAt),
              revision: S(randomUUID()),
            },
            ConditionExpression: current ? 'revision = :old' : 'attribute_not_exists(pk)',
            ...(current
              ? { ExpressionAttributeValues: { ':old': S(text(current, 'revision')) } }
              : {}),
          })
        );
        return {
          allowed: count <= input.maxRequests,
          remaining: Math.max(0, input.maxRequests - count),
          resetAt,
        };
      } catch (error) {
        if (!conditional(error)) throw error;
      }
    }
    throw new Error('aws_state_contention');
  }
}

/**
 * One conditional PutItem per presentation, with no read before it: concurrent Lambda isolates
 * race on the same key and DynamoDB accepts only the first (or one replacing an expired item).
 * DynamoDB TTL deletion lags, so expiry is judged from expiresAtMs, never from the item's absence.
 */
export class DynamoReplayGuardStore implements ReplayGuardStore {
  constructor(private readonly table: DynamoStateTable) {}
  async record(input: RecordReplayInput): Promise<'recorded' | 'replayed'> {
    identifier(input.key, 'replay guard key', 4096);
    integer(input.ttlSeconds, 'replay guard TTL', 1, 30 * 24 * 60 * 60);
    const key = this.table.key(input.tenantId, 'JTI', input.key);
    const now = this.table.now();
    const expiresAtMs = now + input.ttlSeconds * 1000;
    try {
      await this.table.client.send(
        new PutItemCommand({
          TableName: this.table.tableName,
          Item: { ...key, expiresAtMs: N(expiresAtMs), ttl: N(Math.ceil(expiresAtMs / 1000)) },
          ConditionExpression: 'attribute_not_exists(pk) OR expiresAtMs <= :now',
          ExpressionAttributeValues: { ':now': N(now) },
        })
      );
      return 'recorded';
    } catch (error) {
      if (conditional(error)) return 'replayed';
      throw error;
    }
  }
  async isRecorded(input: { tenantId: string; key: string }): Promise<boolean> {
    identifier(input.key, 'replay guard key', 4096);
    const item = await this.table.get(this.table.key(input.tenantId, 'JTI', input.key));
    return !!item && number(item, 'expiresAtMs') > this.table.now();
  }
}

export class DynamoAuthorizationCodeStore implements AuthorizationCodeStore {
  constructor(private readonly table: DynamoStateTable) {}
  async store(request: StoreCodeRequest): Promise<{ success: boolean; expiresAt: number }> {
    const positiveOr = (value: number | undefined, fallback: number) =>
      typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
    const ttlSeconds = positiveOr(request.ttlSeconds, 60);
    const maximum = positiveOr(request.maxCodesPerUser, 100);
    if (
      !TENANT.test(request.tenantId) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
        request.code
      ) ||
      !request.userId ||
      request.userId.length > 256 ||
      !request.clientId ||
      request.clientId.length > 256 ||
      request.redirectUri !== 'https://authrim.local/direct-auth/callback' ||
      request.codeChallengeMethod !== 'S256' ||
      !request.codeChallenge ||
      request.codeChallenge.length > 256 ||
      (request.authorizationServer !== undefined && request.authorizationServer !== 'default') ||
      (request.subjectType !== undefined && request.subjectType !== 'end_user') ||
      // Wallet grants (phase 1B) are not part of the AWS profile: a purpose, a wallet binding or
      // end-user credential digest fields must never be persisted here by accident.
      request.purpose !== undefined ||
      request.walletInstanceKeyThumbprint !== undefined ||
      request.claimsDigest !== undefined ||
      request.claimsDigestKeyGeneration !== undefined ||
      request.policyRevision !== undefined ||
      request.consentId !== undefined ||
      ttlSeconds > 3600 ||
      maximum > 10000
    )
      throw new Error('aws_authorization_code_profile_unsupported');
    const { code: _code, ...details } = request;
    const encoded = json(details);
    const codeHash = hash(request.code);
    const guardKey = this.table.key(request.tenantId, 'CODE_USER', request.userId, 'GUARD');
    const reservationKey = this.table.key(request.tenantId, 'CODE', codeHash);
    const pad = (value: number) => String(value).padStart(16, '0');
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const guard = await this.table.get(guardKey);
      const now = this.table.now();
      const expiresAt = now + ttlSeconds * 1000;
      let count = 0;
      let cursor: Item | undefined;
      do {
        const page = await this.table.client.send(
          new QueryCommand({
            TableName: this.table.tableName,
            ConsistentRead: true,
            Select: 'COUNT',
            Limit: maximum - count,
            KeyConditionExpression: '#pk = :pk AND #sk BETWEEN :start AND :end',
            ExpressionAttributeNames: { '#pk': 'pk', '#sk': 'sk' },
            ExpressionAttributeValues: {
              ':pk': guardKey.pk,
              ':start': S(`CODE#${pad(now + 1)}#`),
              ':end': S('CODE#9999999999999999#~'),
            },
            ...(cursor ? { ExclusiveStartKey: cursor } : {}),
          })
        );
        if (typeof page.Count !== 'number' || !Number.isSafeInteger(page.Count) || page.Count < 0)
          throw new Error('aws_state_query_invalid');
        count += page.Count;
        cursor = page.LastEvaluatedKey;
        if (count >= maximum) throw new Error('aws_authorization_code_unavailable');
      } while (cursor && Object.keys(cursor).length > 0);
      if (this.table.now() >= expiresAt) throw new Error('aws_authorization_code_expiry_invalid');
      try {
        // Guard revision serializes the strong query with every insert for this user.
        // The tenant-wide reservation also rejects reuse of a code for another user.
        // Guard/reservation have no TTL: removing either would introduce an ABA/duplicate hole.
        await this.table.client.send(
          new TransactWriteItemsCommand({
            TransactItems: [
              {
                Put: {
                  TableName: this.table.tableName,
                  Item: { ...guardKey, revision: S(randomUUID()) },
                  ConditionExpression: guard ? 'revision = :old' : 'attribute_not_exists(pk)',
                  ...(guard
                    ? { ExpressionAttributeValues: { ':old': S(text(guard, 'revision')) } }
                    : {}),
                },
              },
              {
                Put: {
                  TableName: this.table.tableName,
                  Item: {
                    ...reservationKey,
                    payloadJson: S(encoded),
                    createdAtMs: N(now),
                    expiresAtMs: N(expiresAt),
                  },
                  ConditionExpression: 'attribute_not_exists(pk)',
                },
              },
              {
                Put: {
                  TableName: this.table.tableName,
                  Item: {
                    pk: guardKey.pk,
                    sk: S(`CODE#${pad(expiresAt)}#${codeHash}`),
                    ttl: N(Math.ceil(expiresAt / 1000)),
                  },
                  ConditionExpression: 'attribute_not_exists(pk)',
                },
              },
            ],
          })
        );
        return { success: true, expiresAt };
      } catch (error) {
        if (!transactionConditional(error)) throw error;
        if (await this.table.get(reservationKey))
          throw new Error('aws_authorization_code_unavailable');
      }
    }
    throw new Error('aws_state_contention');
  }
}

export class DynamoPersistentNameIDRegistry implements PersistentNameIDStore {
  constructor(private readonly table: DynamoStateTable) {}
  async get(input: { tenantId: string; key: string }): Promise<string | null> {
    const bound = persistentNameIDIdentity(input.key);
    if (bound.tenantId !== input.tenantId) throw new Error('aws_persistent_nameid_invalid');
    const item = await this.table.get(this.table.key(input.tenantId, 'NAMEID', input.key));
    if (!item) return null;
    const value = text(item, 'valueJson');
    validateSAMLPersistentNameIDRecord(input.key, value);
    return value;
  }
  async put(input: { tenantId: string; key: string; value: string }): Promise<void> {
    const bound = validateSAMLPersistentNameIDRecord(input.key, input.value);
    if (bound.tenantId !== input.tenantId) throw new Error('aws_persistent_nameid_invalid');
    const decoded = object(JSON.parse(input.value));
    delete decoded.createdAt;
    const semanticHash = hash(canonicalDynamoStateJson(decoded));
    try {
      await this.table.client.send(
        new UpdateItemCommand({
          TableName: this.table.tableName,
          Key: this.table.key(input.tenantId, 'NAMEID', input.key),
          UpdateExpression:
            'SET valueJson = if_not_exists(valueJson, :value), semanticHash = :hash',
          ConditionExpression: 'attribute_not_exists(pk) OR semanticHash = :hash',
          ExpressionAttributeValues: { ':value': S(input.value), ':hash': S(semanticHash) },
        })
      );
    } catch (error) {
      if (conditional(error)) throw new Error('aws_persistent_nameid_conflict');
      throw error;
    }
  }
}
