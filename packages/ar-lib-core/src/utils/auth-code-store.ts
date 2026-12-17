/**
 * Selection of the authorization code store (shard and stub) for issuing and for redeeming a
 * code. Only the selection lives here; storing and consuming the code stay with the endpoints.
 */

import type { DurableObjectStub } from '@cloudflare/workers-types';
import type { Env } from '../types/env';
import type { AuthorizationCodeStore } from '../durable-objects/AuthorizationCodeStore';
import {
  buildAuthCodeShardInstanceName,
  buildDOInstanceName,
  createShardedAuthCode,
  getAuthCodeShardIndex,
  parseShardedAuthCode,
  remapShardIndex,
} from './tenant-context';
import { parseShardedSessionId } from './session-helper';
import { requirePort } from './runtime-ports';

export interface IssueCodeStoreTarget {
  code: string;
  instanceName: string;
  shardIndex: number | null;
  stub: DurableObjectStub<AuthorizationCodeStore>;
}

/**
 * Where a new authorization code is stored. With sharding on, the code goes to its session's
 * shard (locality) or else a hash of the user and client; with sharding off, to the tenant's
 * single instance and the code stays unprefixed.
 */
export function selectAuthCodeStoreForIssue(
  env: Env,
  input: {
    tenantId: string;
    sessionId?: string;
    sub: string;
    clientId: string;
    randomCode: string;
    shardCount: number;
  }
): IssueCodeStoreTarget {
  const namespace = requirePort(env.AUTH_CODE_STORE, 'auth_code_store');
  if (input.shardCount > 0) {
    // Prefer session-based shard routing for locality.
    const parsedSession = input.sessionId ? parseShardedSessionId(input.sessionId) : null;
    const shardIndex = parsedSession
      ? parsedSession.shardIndex % input.shardCount
      : getAuthCodeShardIndex(input.sub, input.clientId, input.shardCount);
    const instanceName = buildAuthCodeShardInstanceName(shardIndex, input.tenantId);
    return {
      code: createShardedAuthCode(shardIndex, input.randomCode),
      instanceName,
      shardIndex,
      stub: namespace.get(namespace.idFromName(instanceName)),
    };
  }
  const instanceName = buildDOInstanceName('auth-code', input.tenantId);
  return {
    code: input.randomCode,
    instanceName,
    shardIndex: null,
    stub: namespace.get(namespace.idFromName(instanceName)),
  };
}

/**
 * Where an authorization code is redeemed: the shard its prefix names, remapped when the shard
 * count was reduced since it was issued, or the tenant's legacy instance for an unprefixed code.
 * `currentShardCount` is required for a prefixed code (the caller reads it from configuration).
 */
export function resolveAuthCodeStoreForCode(
  env: Env,
  input: { tenantId: string; code: string; currentShardCount?: number }
): {
  instanceName: string;
  actualShardIndex?: number;
  stub: DurableObjectStub<AuthorizationCodeStore>;
} {
  const namespace = requirePort(env.AUTH_CODE_STORE, 'auth_code_store');
  const shardInfo = parseShardedAuthCode(input.code);
  if (shardInfo) {
    if (input.currentShardCount === undefined) {
      throw new TypeError('currentShardCount is required for a sharded authorization code');
    }
    const actualShardIndex = remapShardIndex(shardInfo.shardIndex, input.currentShardCount);
    const instanceName = buildAuthCodeShardInstanceName(actualShardIndex, input.tenantId);
    return {
      instanceName,
      actualShardIndex,
      stub: namespace.get(namespace.idFromName(instanceName)),
    };
  }
  const instanceName = buildDOInstanceName('auth-code', input.tenantId);
  return { instanceName, stub: namespace.get(namespace.idFromName(instanceName)) };
}
