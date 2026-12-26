/** What the serving runtime of the job's own environment can do, as far as the job is told. */
import type { AwsAdminApiConfig } from '../admin/admin-api-config';
import { awsSignInCapabilities, type AwsSignInCapabilities } from '../startup/sign-in-capabilities';
import type { AdminDatabaseProfile } from './database';

/**
 * The Admin API's route profile that goes with each Admin database profile: setup refuses any other
 * pair (scripts/setup-admin-api.mjs). `read_write` is deployed with none.
 */
const ROUTE_PROFILES = {
  read_only: 'm0',
  read_write: undefined,
  setup: 'm0_setup',
  settings: 'm1_settings',
  administration: 'm2_admin',
  directory: 'm3_directory',
  clients: 'm4_clients',
  users: 'm5_users',
  tenants: 'm6_tenants',
} as const satisfies Record<AdminDatabaseProfile, AwsAdminApiConfig['profile'] | undefined>;

export function servingRouteProfile(
  profile: AdminDatabaseProfile | undefined
): AwsAdminApiConfig['profile'] | undefined {
  return profile === undefined ? undefined : ROUTE_PROFILES[profile];
}

export function servingSignInCapabilities(config: {
  adminDatabaseProfile?: AdminDatabaseProfile;
  egressRelay?: true;
}): AwsSignInCapabilities {
  const profile = servingRouteProfile(config.adminDatabaseProfile);
  return profile === undefined
    ? { provisionsAccounts: false, reachesExternalProviders: false }
    : awsSignInCapabilities({ profile, egressRelay: config.egressRelay === true });
}
