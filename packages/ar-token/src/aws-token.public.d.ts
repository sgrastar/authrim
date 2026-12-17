/**
 * The public types of `@authrim/ar-token/aws-token` (the package's `types` export), so a consumer's
 * type-check does not pull the token endpoint's sources into its program.
 * `__tests__/aws-token.test.ts` fails to compile if the implementation stops matching these
 * declarations.
 */
import type { Env } from '@authrim/ar-lib-core';

export declare const AWS_TOKEN_ROUTES: readonly string[];

export declare const AWS_TOKEN_GRANT_TYPES: readonly string[];

export declare function isAwsTokenRoute(method: string, pathname: string): boolean;

export declare function fetchAwsToken(
  request: Request,
  env: Env,
  context: ExecutionContext
): Promise<Response>;
