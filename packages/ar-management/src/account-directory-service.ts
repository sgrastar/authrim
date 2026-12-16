import {
  ensureDatabaseAdapter,
  resolveAuthCorePersistenceAdapterFromEnv,
  createLogger,
  validateAccountDirectoryPublication,
  validateAccountDirectoryRemovalPublication,
  type AccountDirectoryPublication,
  type AccountDirectoryPublishResult,
  type AccountDirectoryRemovalPublication,
  type AccountDirectoryServiceBinding,
  type AccountStoreResolver,
  type DatabaseSource,
  type Env,
  runTenantBackupCoveredEffect,
} from '@authrim/ar-lib-core';
import { AccountDirectoryCoordinator } from './account-directory-coordinator';
import { activatePublishedAccountAuthenticationState } from './account-authentication-activation';
import { AccountDirectoryRemovalCoordinator } from './account-directory-removal';
import { AccountCreationOperationRepository } from './account-creation-operation';
import { processAccountLifecycleEventForOperation } from './directory-scheduled';
import { accountStoreByBindingRef, lookupWriteRouteFromEnv } from './account-store-resolver';
import { ACCOUNT_DIRECTORY_PUBLISH_DEADLINE } from './account-directory-errors';

/**
 * The account directory's publish and remove, one implementation for every runtime: the Workers
 * entrypoint (AccountDirectoryEntrypoint) calls these after its RPC caller check, and a runtime
 * without service bindings calls them in process.
 */
export interface AccountDirectoryServiceDeps {
  resolver: AccountStoreResolver;
  env: Env;
  /** The caller check of an RPC entrypoint; runs first, inside the error mapping. */
  authorize?: () => void;
}

function tenantCoreStore(
  resolver: AccountStoreResolver,
  publication: Pick<AccountDirectoryPublication, 'routeProjection'>
): DatabaseSource {
  const targets = publication.routeProjection.targets.filter(
    (target) => target.dataRole === 'tenant_core/users'
  );
  if (targets.length !== 1) throw new Error('account_directory_source_route_invalid');
  return accountStoreByBindingRef(
    resolver,
    targets[0].bindingRef,
    'account_directory_source_binding_unavailable'
  );
}

const EXPOSED_ERROR =
  /^(backup_mutation_unavailable|account_directory_(rpc_caller_unauthorized|source_route_invalid|source_binding_unavailable)|directory_[a-z0-9_]+|invalid_[a-z0-9_]+|lookup_registry_[a-z0-9_]+|control_plane_sensitive_[a-z0-9_:.$-]+)$/u;
const SAFE_DIAGNOSTIC_ERROR =
  /^(account_creation_[a-z0-9_]+|account_directory_[a-z0-9_]+|directory_[a-z0-9_]+|invalid_[a-z0-9_]+|lookup_registry_[a-z0-9_]+|control_plane_sensitive_[a-z0-9_:.$-]+)$/u;

function logDirectoryFailure(
  action: 'publish' | 'remove' | 'lifecycle_event',
  error: unknown
): void {
  const errorCode =
    error instanceof Error && SAFE_DIAGNOSTIC_ERROR.test(error.message)
      ? error.message
      : 'account_directory_internal_error';
  createLogger().module('ACCOUNT-DIRECTORY').error('Account directory operation failed', {
    action,
    errorCode,
  });
}

/** The signed runtime registry the Workers Lookup route needs; not checked when a port is set. */
function requireLookupRegistry(env: Env): void {
  if (env.ACCOUNT_STORES) return;
  if (!env.TENANT_RUNTIME_REGISTRY) {
    throw new Error('lookup_registry_snapshot_unavailable');
  }
  if (!env.TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS) {
    throw new Error('lookup_registry_public_jwks_unavailable');
  }
}

export async function runAccountDirectoryPublication(
  deps: AccountDirectoryServiceDeps,
  input: unknown
): Promise<AccountDirectoryPublishResult> {
  const { env, resolver } = deps;
  try {
    deps.authorize?.();
    const publication = await validateAccountDirectoryPublication(
      input as AccountDirectoryPublication
    );
    return await runTenantBackupCoveredEffect(env, { tenantId: publication.tenantId }, async () => {
      requireLookupRegistry(env);
      // As before: the Lookup write route first, then the Core binding.
      const lookupForBucket = await lookupWriteRouteFromEnv(env, resolver);
      const tenantCore = tenantCoreStore(resolver, publication);
      const coordinator = new AccountDirectoryCoordinator({
        tenantCore,
        lookupForBucket,
        now: () => Math.floor(Date.now() / 1000),
        onAccountActivated: async (activatedPublication, now) => {
          await activatePublishedAccountAuthenticationState(
            env,
            tenantCore,
            activatedPublication,
            now
          );
          const operationRepository = new AccountCreationOperationRepository(
            await resolveAuthCorePersistenceAdapterFromEnv(env, 'account-directory-operation', {
              tenantId: activatedPublication.tenantId,
            })
          );
          await operationRepository.recordDirectoryOutcome({
            publication: activatedPublication,
            outcome: 'succeeded',
            now,
            lifecycleEventAdapter: ensureDatabaseAdapter(
              tenantCore,
              'account-directory-lifecycle-events'
            ),
          });
          await processAccountLifecycleEventForOperation(env, tenantCore, {
            tenantId: activatedPublication.tenantId,
            operationId: activatedPublication.operationId,
            now,
          }).catch((error) => {
            logDirectoryFailure('lifecycle_event', error);
            return false;
          });
        },
      });
      return coordinator.publish(publication);
    });
  } catch (error) {
    logDirectoryFailure('publish', error);
    if (error instanceof Error && EXPOSED_ERROR.test(error.message)) {
      throw new Error(error.message);
    }
    throw new Error('account_directory_internal_error');
  }
}

export async function runAccountDirectoryRemoval(
  deps: AccountDirectoryServiceDeps,
  input: unknown
): Promise<AccountDirectoryPublishResult> {
  const { env, resolver } = deps;
  try {
    deps.authorize?.();
    const publication = await validateAccountDirectoryRemovalPublication(
      input as AccountDirectoryRemovalPublication
    );
    return await runTenantBackupCoveredEffect(env, { tenantId: publication.tenantId }, async () => {
      requireLookupRegistry(env);
      // As before: the Core binding first, then the Lookup write route.
      const tenantCore = tenantCoreStore(resolver, publication);
      const lookupForBucket = await lookupWriteRouteFromEnv(env, resolver);
      const coordinator = new AccountDirectoryRemovalCoordinator({
        tenantCore,
        lookupForBucket,
        now: () => Math.floor(Date.now() / 1000),
      });
      return coordinator.remove(publication);
    });
  } catch (error) {
    logDirectoryFailure('remove', error);
    if (error instanceof Error && EXPOSED_ERROR.test(error.message)) {
      throw new Error(error.message);
    }
    throw new Error('account_directory_internal_error');
  }
}

/** Less than this left before the deadline: a publication or removal is not started at all. */
export const IN_PROCESS_DIRECTORY_MIN_REMAINING_MS = 4_000;

export interface InProcessAccountDirectoryOptions {
  /** Epoch milliseconds after which the request may no longer wait for the directory. */
  deadlineMs: number;
  /** Test seam; `Date.now` otherwise. */
  nowMs?: () => number;
}

/**
 * Runs one directory call within the deadline (createInProcessAccountDirectory): not started with
 * less than IN_PROCESS_DIRECTORY_MIN_REMAINING_MS left; otherwise raced against the deadline.
 */
export async function runWithinAccountDirectoryDeadline(
  work: () => Promise<AccountDirectoryPublishResult>,
  options: InProcessAccountDirectoryOptions
): Promise<AccountDirectoryPublishResult> {
  const remaining = options.deadlineMs - (options.nowMs ?? Date.now)();
  if (remaining < IN_PROCESS_DIRECTORY_MIN_REMAINING_MS) {
    throw new Error(ACCOUNT_DIRECTORY_PUBLISH_DEADLINE);
  }
  const running = work();
  // An abandoned run's own failure is logged by the service; nothing waits for it here.
  running.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      running,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(ACCOUNT_DIRECTORY_PUBLISH_DEADLINE)), remaining);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * The account directory binding of a runtime without service bindings (the AWS Admin API), built
 * per request: the same publish and remove as the Workers entrypoint, run in process and bounded
 * by the request's deadline (runWithinAccountDirectoryDeadline). When the deadline wins, the call
 * throws ACCOUNT_DIRECTORY_PUBLISH_DEADLINE while the work goes on, on its own connections, until
 * it ends; its routing outbox row is the durable retry either way.
 */
export function createInProcessAccountDirectory(
  deps: AccountDirectoryServiceDeps,
  options: InProcessAccountDirectoryOptions
): AccountDirectoryServiceBinding {
  if (!Number.isSafeInteger(options.deadlineMs)) {
    throw new Error('account_directory_deadline_invalid');
  }
  return {
    publishAccountDirectory: (input) =>
      runWithinAccountDirectoryDeadline(() => runAccountDirectoryPublication(deps, input), options),
    removeAccountDirectory: (input) =>
      runWithinAccountDirectoryDeadline(() => runAccountDirectoryRemoval(deps, input), options),
  };
}
