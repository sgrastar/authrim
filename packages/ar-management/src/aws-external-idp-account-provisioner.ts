import type { Env } from '@authrim/ar-lib-core';
import {
  createInProcessDirectoryResolver,
  type AwsAccountProvisionerInput,
} from './aws-account-provisioner';
import {
  runGetExternalIdpAccountProvisioningStatus,
  runGetExternalIdpRouteRemovalStatus,
  runListExternalIdpPiiSourceShards,
  runProvisionExternalIdpAccount,
  runPublishExternalIdpRoute,
  runRemoveExternalIdpRoute,
} from './external-idp-account-provisioning-core';

export type AwsExternalIdpAccountProvisioner = NonNullable<Env['EXTERNAL_IDP_ACCOUNT_PROVISIONER']>;

/**
 * The account authority of external IdP sign-in in process: the same operations the Workers
 * entrypoint serves over RPC, over the writer-backed Env and the in-process account directory.
 */
export function createAwsExternalIdpAccountProvisioner(
  input: AwsAccountProvisionerInput
): AwsExternalIdpAccountProvisioner {
  const resolveDirectory = createInProcessDirectoryResolver(input);
  return {
    provisionExternalIdpAccount: (request) =>
      runProvisionExternalIdpAccount(input.getEnv(), resolveDirectory, request),
    getExternalIdpAccountProvisioningStatus: (request) =>
      runGetExternalIdpAccountProvisioningStatus(input.getEnv(), request),
    publishExternalIdpRoute: (request) =>
      runPublishExternalIdpRoute(input.getEnv(), resolveDirectory, request),
    removeExternalIdpRoute: (request) => runRemoveExternalIdpRoute(input.getEnv(), request),
    getExternalIdpRouteRemovalStatus: (request) =>
      runGetExternalIdpRouteRemovalStatus(input.getEnv(), request),
    listExternalIdpPiiSourceShards: (request) =>
      runListExternalIdpPiiSourceShards(input.getEnv(), request),
  };
}
