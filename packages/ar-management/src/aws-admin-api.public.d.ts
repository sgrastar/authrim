/**
 * The public types of `@authrim/ar-management/aws-admin-api` (the package's `types` export).
 *
 * A consumer's type-check reads this file instead of the implementation, so it does not pull the
 * whole Admin API's sources into its own program. The AWS runtime's program includes the DOM
 * library, under which sources written for the Workers types do not check. Types only: bundlers
 * and tests resolve `./aws-admin-api.ts`. `__tests__/aws-admin-api.test.ts` fails to compile if
 * the implementation stops matching these declarations.
 */
import type { Env } from '@authrim/ar-lib-core';

export type AwsAdminApiProfileName =
  | 'm0'
  | 'm1_settings'
  | 'm2_admin'
  | 'm3_directory'
  | 'm4_clients'
  | 'm5_users';

export declare const DEFAULT_AWS_ADMIN_API_PROFILE: AwsAdminApiProfileName;

export declare function isAwsAdminApiRoute(
  method: string,
  pathname: string,
  profileName?: AwsAdminApiProfileName
): boolean;

export declare const AWS_ADMIN_ACCOUNT_DIRECTORY_BUDGET_MS: number;

export interface AwsAdminApiRequestOptions {
  accountDirectoryEnv?: Env;
  startedAtMs?: number;
  nowMs?: () => number;
}

export declare function fetchAwsAdminApi(
  request: Request,
  env: Env,
  context: ExecutionContext,
  profileName?: AwsAdminApiProfileName,
  options?: AwsAdminApiRequestOptions
): Response | Promise<Response>;
