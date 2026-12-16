/**
 * Narrow compatibility for backups taken before core migration 010 (end-user credential issuance).
 *
 * Everything else stays an exact match against the installed schema and dataset registry. Only the
 * columns and the dataset listed here may be absent from an older backup, and each gets a fixed
 * legacy value. This mirrors COLUMNS_ADDED_LATER in the AWS PostgreSQL restore.
 */

/** Datasets an older backup may lack; they restore as empty (a table the migration created). */
export const LEGACY_ABSENT_DATASET_IDS: readonly string[] = [
  'core.credential_issuance_settings',
  'admin.admin_coordination_state.users',
];

const ISSUANCE_SETTINGS_DATASET_ID = 'core.credential_issuance_settings';
/**
 * The identifier write ban of deleted accounts (develop #1257). Only rows written by an account
 * deletion ever exist in it and the migration that allows its namespace backfills nothing, so an
 * empty dataset equals an in-place upgrade of a database whose deletions predate the feature.
 */
const IDENTIFIER_BAN_DATASET_ID = 'admin.admin_coordination_state.users';

/**
 * The installed datasets a backup written before core migration 010 may lack, in registry order.
 * - Settings dataset alone: a backup from after the identifier-ban dataset existed.
 * - Both together: a backup from before it existed. The ban dataset is never absent on its own
 *   (that would drop deleted-account protection from a current backup), and it is not accepted
 *   when the settings dataset is outside the selection, as then the generation is unprovable.
 */
export function legacyAbsentDatasetIds(
  installedIds: readonly string[],
  writtenIds: ReadonlySet<string>
): string[] {
  const settingsAbsent =
    installedIds.includes(ISSUANCE_SETTINGS_DATASET_ID) &&
    !writtenIds.has(ISSUANCE_SETTINGS_DATASET_ID);
  return installedIds.filter((id) => {
    if (writtenIds.has(id)) return false;
    if (id === ISSUANCE_SETTINGS_DATASET_ID) return true;
    return id === IDENTIFIER_BAN_DATASET_ID && settingsAbsent;
  });
}

type TaggedValue = readonly [string, string | null];

interface AddedColumnGroup {
  datasetId: string;
  /** Present together or absent together: a partial set is a schema mismatch, not a legacy row. */
  columns: readonly { column: string; legacy: TaggedValue }[];
}

const NULL_VALUE: TaggedValue = ['null', null];

export const SQLITE_COLUMNS_ADDED_LATER: readonly AddedColumnGroup[] = [
  {
    // Core migration 010: how an issued credential was issued (legacy rows say nothing).
    datasetId: 'core.issued_credentials',
    columns: [
      'credential_configuration_id',
      'wallet_client_id',
      'wallet_instance_key_thumbprint',
      'wallet_label',
      'included_claims',
      'claims_digest',
      'claims_digest_key_generation',
      'policy_revision',
      'consent_id',
      'account_lifecycle_version',
      'reevaluate_at',
      'issuance_mode',
    ].map((column) => ({ column, legacy: NULL_VALUE })),
  },
  {
    // Core migration 010: a list from an older backup may hold HAIP credentials, so keep x5c (1).
    datasetId: 'core.status_lists',
    columns: [{ column: 'haip_signing_required', legacy: ['integer', '1'] }],
  },
];

/** Administrator credentials are what migrations 010 and 011 mark a status list for. */
export const ADMIN_CREDENTIAL_TYPE = 'https://authrim.com/credentials/admin/v1';

export type LegacySchemaEra = 'legacy' | 'current' | 'partial';

/**
 * Which schema a source row was written under, for datasets with added columns (undefined for any
 * other dataset). The decision is made once per dataset by the caller: a dataset mixing both is
 * rejected, and a row with only some of a group's columns is never a legacy row.
 */
export function legacySchemaEra(datasetId: string, rowJson: string): LegacySchemaEra | undefined {
  const group = SQLITE_COLUMNS_ADDED_LATER.find((entry) => entry.datasetId === datasetId);
  if (!group) return undefined;
  let row: unknown;
  try {
    row = JSON.parse(rowJson);
  } catch {
    return undefined;
  }
  if (!row || typeof row !== 'object' || Array.isArray(row)) return undefined;
  const present = group.columns.filter(({ column }) => Object.hasOwn(row, column)).length;
  return present === 0 ? 'legacy' : present === group.columns.length ? 'current' : 'partial';
}

/**
 * Give a source row from before the migration its legacy values. A row that carries any of the
 * listed columns is returned unchanged (and still has to match the installed columns exactly), so
 * a backup can never use this to supply or alter a value; it only fills in what it lacks.
 */
export function upgradeLegacySqliteRowJson(datasetId: string, rowJson: string): string {
  const group = SQLITE_COLUMNS_ADDED_LATER.find((entry) => entry.datasetId === datasetId);
  if (!group) return rowJson;
  let row: unknown;
  try {
    row = JSON.parse(rowJson);
  } catch {
    return rowJson;
  }
  if (!row || typeof row !== 'object' || Array.isArray(row)) return rowJson;
  if (group.columns.some(({ column }) => Object.hasOwn(row, column))) return rowJson;
  const upgraded: Record<string, unknown> = { ...(row as Record<string, unknown>) };
  for (const { column, legacy } of group.columns) upgraded[column] = [...legacy];
  return JSON.stringify(upgraded);
}
