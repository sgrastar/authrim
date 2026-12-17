/**
 * The Admin tables the tenant runtime's settings reader (`<admin database>_settings_reader`) may
 * SELECT: the settings documents, and the coordination rows that hold the tenant runtime's
 * preparation state. Nothing else.
 *
 * No imports: the maintenance bundle (grants) and the serving bundle (readiness) both use it.
 */
export const ADMIN_SETTINGS_READER_TABLES = [
  'admin_coordination_state',
  'settings_documents',
] as const;

/**
 * The PII tables the tenant runtime's PII end-user role (`<pii database>_end_user`) may SELECT:
 * the account's PII record and the two tables that tie an account to its sign-in identifiers.
 * Nothing else of the PII database (no audit, outbox, tombstone, operation or screen-response
 * table), and no write.
 */
export const PII_END_USER_TABLES = [
  'account_pii_records',
  'linked_identities',
  'subject_identifiers',
] as const;
