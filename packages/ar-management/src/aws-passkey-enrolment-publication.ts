/**
 * The route publication of a passkey registered through an enrolment link, for a runtime that
 * publishes in process (no account provisioner service). Read by `@authrim/ar-auth` as its
 * `PASSKEY_ENROLMENT_PUBLICATION`: prepare builds the `prepared` route row the registration's batch
 * writes with the passkey; publish takes that row over, reserves the identifier on Lookup and
 * publishes the directory route. The same steps, keys and errors as the account provisioner's
 * prepareAuthPasskeyRoute and publishAuthPasskeyRoute.
 *
 * The account is resolved through the runtime's own data ports (`env`, read-only). The route row
 * is read and moved on, and the Lookup rows written, only over the connections given here, so the
 * runtime decides which roles those are.
 */
import {
  resolveAccountDataContext,
  type AccountStoreResolver,
  type DatabaseAdapter,
  type EnrolmentRouteOutboxInput,
  type Env,
  type LookupHmacKeyProvider,
} from '@authrim/ar-lib-core';
import { createInProcessAccountDirectory } from './account-directory-service';
import {
  buildPasskeyRouteOutboxInput,
  passkeyRouteOperationIdFor,
  publishPasskeyRoute,
} from './passkey-route-publication';

/** The passkey whose route is published (as `@authrim/ar-auth` names it). */
export interface AwsPasskeyEnrolmentRouteInput {
  tenantId: string;
  accountId: string;
  userId: string;
  passkeyId: string;
  credentialId: string;
  rpId: string;
}

export interface AwsPasskeyEnrolmentPublication {
  prepare(input: AwsPasskeyEnrolmentRouteInput): Promise<EnrolmentRouteOutboxInput>;
  publish(input: AwsPasskeyEnrolmentRouteInput): Promise<'published' | 'pending'>;
}

export interface AwsPasskeyEnrolmentPublicationInput {
  /** The tenant's Env: its data ports resolve the account (reads only). */
  env: Env;
  /**
   * The Core connection that reads the route row, the account and the passkey, and moves the
   * route row on. Also the resolver's Core store.
   */
  tenantCoreUsers: DatabaseAdapter;
  /** The account stores of the directory publication (its Lookup write route included). */
  accountStores: AccountStoreResolver;
  /** The Lookup HMAC keys the identifier's blind indexes are computed with. */
  lookupHmacKeys: LookupHmacKeyProvider;
  /** How long a publication may wait for the directory, from its start. */
  directoryBudgetMs: number;
  /** Test seam; `Date.now` otherwise. */
  nowMs?: () => number;
}

/** Sorted keys, no whitespace: the idempotency key's input, as `@authrim/ar-auth` hashes it. */
function stableRequest(input: AwsPasskeyEnrolmentRouteInput): string {
  const request: Record<string, string | number> = {
    schemaVersion: 1,
    tenantId: input.tenantId,
    accountId: input.accountId,
    userId: input.userId,
    passkeyId: input.passkeyId,
    credentialId: input.credentialId,
    rpId: input.rpId,
  };
  return `{${Object.keys(request)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${JSON.stringify(request[key])}`)
    .join(',')}}`;
}

async function idempotencyKeyOf(input: AwsPasskeyEnrolmentRouteInput): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(stableRequest(input))
  );
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
    ''
  );
  return `auth-passkey-route:${hex}`;
}

function validInput(input: AwsPasskeyEnrolmentRouteInput): boolean {
  return [
    input.tenantId,
    input.accountId,
    input.userId,
    input.passkeyId,
    input.credentialId,
    input.rpId,
  ].every((value) => typeof value === 'string' && value.length > 0 && value.length <= 1024);
}

export function createAwsPasskeyEnrolmentPublication(
  input: AwsPasskeyEnrolmentPublicationInput
): AwsPasskeyEnrolmentPublication {
  if (!Number.isSafeInteger(input.directoryBudgetMs) || input.directoryBudgetMs < 1)
    throw new Error('aws_passkey_enrolment_publication_invalid');
  const nowMs = input.nowMs ?? Date.now;
  // The publication's own Env: the Lookup keys and the account stores, never anything else.
  const env = {
    ...input.env,
    LOOKUP_HMAC_KEYS: input.lookupHmacKeys,
    ACCOUNT_STORES: input.accountStores,
  } as Env;

  /** The account's route, read through the data ports; the user must be the account's. */
  async function accountRoute(route: AwsPasskeyEnrolmentRouteInput) {
    if (!validInput(route)) throw new Error('auth_passkey_route_input_invalid');
    const context = await resolveAccountDataContext(input.env, {
      tenantId: route.tenantId,
      accountId: route.accountId,
    });
    if (context.accountId !== route.accountId || context.legacyUserId !== route.userId)
      throw new Error('auth_passkey_route_account_mismatch');
    return context;
  }

  return {
    async prepare(route) {
      const context = await accountRoute(route);
      return buildPasskeyRouteOutboxInput(
        env,
        {
          tenantId: route.tenantId,
          accountId: route.accountId,
          userId: route.userId,
          passkeyId: route.passkeyId,
          credentialId: route.credentialId,
          rpId: route.rpId,
          idempotencyKey: await idempotencyKeyOf(route),
          routeProjection: context.membership.routeProjection,
          accountRouteGeneration: context.accountRouteGeneration,
          now: nowMs(),
        },
        input.tenantCoreUsers
      );
    },
    async publish(route) {
      const startedAt = nowMs();
      const context = await accountRoute(route);
      const result = await publishPasskeyRoute(
        env,
        {
          operationId: passkeyRouteOperationIdFor(route.passkeyId),
          idempotencyKey: await idempotencyKeyOf(route),
          tenantId: route.tenantId,
          accountId: route.accountId,
          userId: route.userId,
          passkeyId: route.passkeyId,
          credentialId: route.credentialId,
          rpId: route.rpId,
          routeProjection: context.membership.routeProjection,
        },
        {
          tenantCoreUsers: input.tenantCoreUsers,
          lookupForBucket: (virtualBucket) => input.accountStores.lookupForBucket(virtualBucket),
          // A directory failure leaves the row `pending` (202) for the routing job.
          directory: createInProcessAccountDirectory(
            { resolver: input.accountStores, env },
            { deadlineMs: startedAt + input.directoryBudgetMs, nowMs }
          ),
        }
      );
      if (result.accountId !== route.accountId)
        throw new Error('passkey_route_publication_result_invalid');
      return result.status === 201 ? 'published' : 'pending';
    },
  };
}
