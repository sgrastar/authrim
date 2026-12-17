/**
 * The database connections of a fresh environment's tenant runtime: one per login role, each its
 * own role and its own connection. Never an owner, never the Admin runtime role, never an Admin
 * API writer. Nothing here opens a connection: the adapters are given, and they connect on first
 * use.
 */
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';

export interface AwsTenantRoleConnections {
  /**
   * `<core database>_end_user`: SELECT on the Core manifest tables, and the writes of consuming a
   * passkey enrolment link and of signing in (runtime-role-permissions.ts).
   */
  coreEndUserDb: DatabaseAdapter;
  /** `<admin database>_settings_reader`: SELECT on settings documents and coordination rows. */
  settingsReaderDb: DatabaseAdapter;
  /**
   * `<pii database>_end_user`: SELECT on the account PII record, the identifier tables, the
   * erasure tombstones and a Flow screen's answers, and the writes of those answers. Serves the
   * default PII binding for account reads.
   */
  piiEndUserDb: DatabaseAdapter;
  /**
   * `<core database>_end_user_route`: reads the account, its passkeys and the route rows, and moves
   * an enrolled passkey's route row on. Only the passkey route publication uses it.
   */
  coreEndUserPublicationDb: DatabaseAdapter;
  /**
   * `<lookup database>_end_user_route`: the identifier claim, identifier row and bucket counter
   * writes of that publication, and the reads of the account membership reader.
   */
  lookupEndUserPublicationDb: DatabaseAdapter;
  /**
   * `<admin database>_mapping_reader`: SELECT of the columns the identity mapping reads name
   * (identity-mapping-grant-columns.ts).
   */
  identityMappingReaderDb: DatabaseAdapter;
  /** `<admin database>_mapping_review`: the counts of mapping failures, nothing else. */
  identityMappingReviewWriterDb: DatabaseAdapter;
}

/** The connections in a fixed order: the readiness checks each role over its own. */
export function tenantRoleConnections(input: AwsTenantRoleConnections): DatabaseAdapter[] {
  return [
    input.coreEndUserDb,
    input.settingsReaderDb,
    input.piiEndUserDb,
    input.coreEndUserPublicationDb,
    input.lookupEndUserPublicationDb,
    input.identityMappingReaderDb,
    input.identityMappingReviewWriterDb,
  ];
}

/**
 * Every role over its own connection: one connection serving two of them would hide a role that
 * holds more than the others, and the grant check would read one role's rights for both.
 */
export function distinctTenantRoleConnections(input: AwsTenantRoleConnections): boolean {
  // Only the identity of each connection is looked at: building the runtime touches no adapter.
  const connections = tenantRoleConnections(input);
  return (
    connections.every((db) => typeof db === 'object' && db !== null) &&
    new Set(connections).size === connections.length
  );
}
