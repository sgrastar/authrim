/**
 * The public types of `@authrim/ar-management/aws-token-management` (the package's `types`
 * export), so a consumer's type-check does not pull the Admin API's sources into its program (see
 * aws-admin-api.public.d.ts for why). `__tests__/aws-token-management.test.ts` fails to compile if
 * the implementation stops matching these declarations.
 */
import type { Env } from '@authrim/ar-lib-core';

export declare const AWS_TOKEN_MANAGEMENT_ROUTES: readonly string[];

export declare function isAwsTokenManagementRoute(method: string, pathname: string): boolean;

export declare function fetchAwsTokenManagement(
  request: Request,
  env: Env,
  context: ExecutionContext
): Promise<Response>;
