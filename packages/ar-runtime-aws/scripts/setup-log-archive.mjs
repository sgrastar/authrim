import { AwsSetupError } from './setup-aws-cli.mjs';
import { ADMIN_TASK_ROLES_STACK } from './setup-database-engine.mjs';

/**
 * Opt-in S3 Iceberg cold log archive for a fresh AWS environment (`config.logArchive = {}`).
 *
 * Uses a private encrypted S3 bucket (`<foundation>-<account>-<region>-logs`) reached over the
 * existing free S3 Gateway VPC endpoint (`0` USD fixed hourly cost), keeping the serving
 * `RuntimeRole` strictly read-only while `AdminTaskRole` exports encrypted Parquet batches, commits
 * Iceberg snapshots via PostgreSQL CAS, deletes verified hot rows past `dbRetentionDays`, and runs
 * TTL retention / snapshot GC / GDPR subject erasure.
 */
export function normalizeSetupLogArchive(config) {
  const archive = config?.logArchive;
  if (archive === undefined) return undefined;
  if (config.mode !== 'new-environment') {
    throw new AwsSetupError('aws_setup_log_archive_requires_new_environment');
  }
  if (
    !archive ||
    Object.getPrototypeOf(archive) !== Object.prototype ||
    Object.keys(archive).length !== 0
  ) {
    throw new AwsSetupError('aws_setup_log_archive_invalid');
  }
  if (
    config.adminDatabase === undefined ||
    config.adminAudit === undefined ||
    config.controlDatabase === undefined
  ) {
    throw new AwsSetupError('aws_setup_log_archive_prerequisites_missing');
  }
  if (['bootstrap', 'foundation'].some((name) => config.stacks?.[name]?.disposition !== 'create')) {
    throw new AwsSetupError('aws_setup_log_archive_requires_created_foundation');
  }
  return {};
}

export function isLogArchiveEnabled(config) {
  return normalizeSetupLogArchive(config) !== undefined;
}

export function logArchiveAdminTaskRolesParameters(
  config,
  { foundationStackName, foundationCfnServiceRoleName, runtimePermissionsBoundaryArn }
) {
  if (!isLogArchiveEnabled(config)) return {};
  return {
    FoundationStackName: foundationStackName,
    FoundationCfnServiceRoleName: foundationCfnServiceRoleName,
    RuntimePermissionsBoundaryArn: runtimePermissionsBoundaryArn,
  };
}

export function logArchiveFoundationParameters(config) {
  return isLogArchiveEnabled(config) ? { LogArchiveBucket: 'enabled' } : {};
}

export function logArchiveWorkloadParameters(config, logArchiveBucketName) {
  return isLogArchiveEnabled(config) ? { LogArchiveBucketName: logArchiveBucketName() } : {};
}
