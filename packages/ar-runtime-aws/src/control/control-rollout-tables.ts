/**
 * The Control tables the release rollout fence reads (`readReleaseMigrationRolloutStatus` in
 * ar-lib-core, behind `createLocalControlReadPort`): its first statement joins
 * control_operations with control_release_migration_rollouts; the follow-up statements read
 * control_operation_targets and control_release_migration_targets. Nothing else.
 *
 * No imports: the maintenance bundle (grants) and the serving bundle (readiness) both use it.
 */
export const CONTROL_ROLLOUT_READER_TABLES = [
  'control_operation_targets',
  'control_operations',
  'control_release_migration_rollouts',
  'control_release_migration_targets',
] as const;
