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
