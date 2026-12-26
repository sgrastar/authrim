/**
 * Public types of `@authrim/ar-management/aws-external-idp-account-provisioner`.
 */
import type { Env } from '@authrim/ar-lib-core';
import type { AwsAccountProvisionerInput } from './aws-account-provisioner.public';

export type AwsExternalIdpAccountProvisioner = NonNullable<Env['EXTERNAL_IDP_ACCOUNT_PROVISIONER']>;

export declare function createAwsExternalIdpAccountProvisioner(
  input: AwsAccountProvisionerInput
): AwsExternalIdpAccountProvisioner;
