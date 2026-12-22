/**
 * Public types of `@authrim/ar-management/aws-account-self-service`.
 */
import type { Env } from '@authrim/ar-lib-core';

export declare const AWS_ACCOUNT_SELF_SERVICE_ROUTES: readonly string[];
export declare const AWS_ACCOUNT_SELF_SERVICE_DIRECTORY_BUDGET_MS: number;
export declare const AWS_ACCOUNT_SELF_SERVICE_OVERLAY_KEY: 'AWS_ACCOUNT_SELF_SERVICE_OVERLAY';

export interface AwsAccountSelfServiceOverlay {
  getSelfServiceEnv(tenantEnv: Env): Env;
  getDirectoryEnv?(tenantEnv: Env): Env;
}

export declare function isAwsAccountSelfServiceRoute(method: string, pathname: string): boolean;

export declare function fetchAwsAccountSelfService(
  request: Request,
  env: Env,
  context: ExecutionContext
): Promise<Response>;
