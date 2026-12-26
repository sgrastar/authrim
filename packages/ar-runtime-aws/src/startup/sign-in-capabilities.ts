/** What the tenant runtime's sign-in can do beyond passkeys, by the deployment it runs in. */
import {
  AWS_ADMIN_API_PROFILE_WRITES_PII,
  type AwsAdminApiConfig,
} from '../admin/admin-api-config';

export interface AwsSignInCapabilities {
  /** It creates accounts (`ACCOUNT_PROVISIONER`): Email OTP and registration need that. */
  provisionsAccounts: boolean;
  /** It signs in with external identity providers (`EXTERNAL_IDP`). */
  reachesExternalProviders: boolean;
}

/**
 * The one rule for the serving runtime, which composes the ports, and the maintenance job, which
 * judges the same tenant's readiness without them. Accounts are created through the Admin side's
 * PII writer; a provider needs that, for a person's first sign-in, and the egress relay.
 */
export function awsSignInCapabilities(input: {
  profile: AwsAdminApiConfig['profile'];
  egressRelay: boolean;
}): AwsSignInCapabilities {
  const provisionsAccounts = AWS_ADMIN_API_PROFILE_WRITES_PII[input.profile];
  return { provisionsAccounts, reachesExternalProviders: provisionsAccounts && input.egressRelay };
}
