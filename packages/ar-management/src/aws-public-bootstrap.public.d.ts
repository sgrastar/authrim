/**
 * The public types of `@authrim/ar-management/aws-public-bootstrap` (the package's `types`
 * export), so a consumer's type-check does not pull the Admin API's sources into its program (see
 * aws-admin-api.public.d.ts for why). `__tests__/aws-public-bootstrap.test.ts` fails to compile if
 * the implementation stops matching these declarations.
 */
import type { Env } from '@authrim/ar-lib-core';

export declare const AWS_PUBLIC_BOOTSTRAP_ROUTES: readonly string[];

export declare function isAwsPublicBootstrapRoute(method: string, pathname: string): boolean;

export declare function fetchAwsPublicBootstrap(
  request: Request,
  env: Env,
  context: ExecutionContext
): Response | Promise<Response>;
