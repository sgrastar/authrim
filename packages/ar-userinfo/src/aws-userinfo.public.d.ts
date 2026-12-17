/**
 * The public types of `@authrim/ar-userinfo/aws-userinfo` (the package's `types` export), so a
 * consumer's type-check does not pull the UserInfo endpoint's sources into its program.
 * `__tests__/aws-userinfo.test.ts` fails to compile if the implementation stops matching these
 * declarations.
 */
import type { Env } from '@authrim/ar-lib-core';

export declare const AWS_USERINFO_ROUTES: readonly string[];

export declare function isAwsUserinfoRoute(method: string, pathname: string): boolean;

export declare function fetchAwsUserinfo(
  request: Request,
  env: Env,
  context: ExecutionContext
): Promise<Response>;
