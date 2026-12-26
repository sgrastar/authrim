import type { AuthAccountProvisioningServiceBinding, Env } from '@authrim/ar-lib-core';
import { createInProcessAccountDirectory } from './account-directory-service';
import {
  runGetAuthAccountProvisioningStatus,
  runPrepareAuthPasskeyRoute,
  runProvisionAuthAccount,
  runPublishAuthDidRoute,
  runPublishAuthDirectoryRoute,
  runPublishAuthPasskeyRoute,
  runVerifyAuthAccountEmail,
} from './auth-account-provisioning-core';
import type { PasskeyRouteOutboxInput } from './passkey-route-publication';

export interface AwsAccountProvisionerInput {
  /** Resolves the writer-backed Env used by account provisioning operations. */
  getEnv(): Env;
  /**
   * Resolves the directory Env (over its dedicated Core connection so timed-out publications
   * never contend with the authoritative Core connection). Defaults to `getEnv()`.
   */
  getDirectoryEnv?: () => Env;
  /** Per-call deadline budget (milliseconds) for in-process Lookup directory publication. */
  directoryBudgetMs: number;
  nowMs?: () => number;
}

export type AwsAccountProvisioner = AuthAccountProvisioningServiceBinding & {
  prepareAuthPasskeyRoute(input: unknown): Promise<PasskeyRouteOutboxInput>;
};

/** The in-process account directory of one call, with that call's deadline. */
export function createInProcessDirectoryResolver(
  input: AwsAccountProvisionerInput
): () => NonNullable<Env['ACCOUNT_DIRECTORY']> {
  if (!Number.isSafeInteger(input.directoryBudgetMs) || input.directoryBudgetMs < 1) {
    throw new Error('aws_account_provisioner_invalid');
  }
  const nowMs = input.nowMs ?? Date.now;
  return () => {
    const directoryEnv = (input.getDirectoryEnv ?? input.getEnv)();
    if (!directoryEnv.ACCOUNT_STORES) {
      throw new Error('auth_account_provisioning_directory_unavailable');
    }
    return createInProcessAccountDirectory(
      { env: directoryEnv, resolver: directoryEnv.ACCOUNT_STORES },
      { deadlineMs: nowMs() + input.directoryBudgetMs }
    );
  };
}

export function createAwsAccountProvisioner(
  input: AwsAccountProvisionerInput
): AwsAccountProvisioner {
  const resolveDirectory = createInProcessDirectoryResolver(input);
  return {
    provisionAuthAccount: (request) =>
      runProvisionAuthAccount(input.getEnv(), resolveDirectory, request),
    getAuthAccountProvisioningStatus: (request) =>
      runGetAuthAccountProvisioningStatus(input.getEnv(), request),
    prepareAuthPasskeyRoute: (request) => runPrepareAuthPasskeyRoute(input.getEnv(), request),
    publishAuthPasskeyRoute: (request) =>
      runPublishAuthPasskeyRoute(input.getEnv(), resolveDirectory, request),
    publishAuthDirectoryRoute: (request) =>
      runPublishAuthDirectoryRoute(input.getEnv(), resolveDirectory, request),
    publishAuthDidRoute: (request) =>
      runPublishAuthDidRoute(input.getEnv(), resolveDirectory, request),
    verifyAuthAccountEmail: (request) =>
      runVerifyAuthAccountEmail(input.getEnv(), resolveDirectory, request),
  };
}
