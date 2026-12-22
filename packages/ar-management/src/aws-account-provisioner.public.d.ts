/**
 * Public types of `@authrim/ar-management/aws-account-provisioner`.
 */
import type {
  AuthAccountProvisioningServiceBinding,
  EnrolmentRouteOutboxInput,
  Env,
} from '@authrim/ar-lib-core';

export interface AwsAccountProvisionerInput {
  getEnv(): Env;
  getDirectoryEnv?: () => Env;
  directoryBudgetMs: number;
  nowMs?: () => number;
}

export type AwsAccountProvisioner = AuthAccountProvisioningServiceBinding & {
  prepareAuthPasskeyRoute(input: unknown): Promise<EnrolmentRouteOutboxInput>;
};

export declare function createAwsAccountProvisioner(
  input: AwsAccountProvisionerInput
): AwsAccountProvisioner;
