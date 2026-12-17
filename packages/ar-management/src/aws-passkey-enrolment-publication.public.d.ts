/**
 * The public types of `@authrim/ar-management/aws-passkey-enrolment-publication` (the package's
 * `types` export), so a consumer's type-check does not pull the Admin API's sources into its
 * program (see aws-admin-api.public.d.ts for why).
 * `__tests__/aws-passkey-enrolment-publication.test.ts` fails to compile if the implementation
 * stops matching these declarations.
 */
import type {
  AccountStoreResolver,
  DatabaseAdapter,
  EnrolmentRouteOutboxInput,
  Env,
  LookupHmacKeyProvider,
} from '@authrim/ar-lib-core';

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
  env: Env;
  tenantCoreUsers: DatabaseAdapter;
  accountStores: AccountStoreResolver;
  lookupHmacKeys: LookupHmacKeyProvider;
  directoryBudgetMs: number;
  nowMs?: () => number;
}

export declare function createAwsPasskeyEnrolmentPublication(
  input: AwsPasskeyEnrolmentPublicationInput
): AwsPasskeyEnrolmentPublication;
