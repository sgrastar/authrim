/** Text helpers of `aws init`: blocked codes, phase names, the records table and the setup box. */
import chalk from 'chalk';
import { t } from '../../i18n/index.js';
import { ENGINE_PROCESS_FAILED, ENGINE_SOURCE_MISSING } from './aws-guided-engine.js';

export const MFA_REQUIRED = 'aws_setup_operator_mfa_required';
export const MFA_INVALID = 'aws_setup_operator_mfa_invalid';
export const LOGIN_REQUIRED = 'aws_setup_login_required';
export const NOT_CONFIGURED = 'aws_setup_guided_not_configured';
export const REGION_REQUIRED = 'aws_setup_guided_region_required';
export const CONSOLE_BUILD_MISSING = 'aws_setup_guided_console_build_missing';

const BLOCKED_MESSAGES: Record<string, string[]> = {
  login: [LOGIN_REQUIRED, 'aws_setup_credential_cache_access_denied'],
  access: ['aws_setup_access_denied'],
  mfa: [MFA_REQUIRED, MFA_INVALID],
  timeout: ['aws_setup_guided_run_timeout'],
  inputs: [
    'aws_setup_plan_inputs_changed',
    'aws_setup_guided_inputs_changed',
    'aws_setup_guided_finalize_inputs_changed',
    'aws_setup_guided_config_changed',
  ],
  consoleBuild: [CONSOLE_BUILD_MISSING, 'aws_setup_guided_console_start_missing'],
  dnsConflict: ['aws_setup_guided_domain_record_conflict'],
  cli: ['aws_setup_cli_missing'],
  answers: ['aws_setup_guided_answers_changed'],
  locked: ['aws_setup_locked'],
  staleLock: ['aws_setup_stale_lock_requires_review', 'aws_setup_guided_interrupted_forced'],
  cliHistory: ['aws_setup_cli_history_enabled', 'aws_setup_cli_history_unknown'],
  interrupted: ['aws_setup_guided_interrupted'],
  zoneAmbiguous: [
    'aws_setup_guided_domain_zone_ambiguous',
    'aws_setup_guided_domain_zone_lookup_incomplete',
  ],
  processFailed: [ENGINE_PROCESS_FAILED],
  sourceMissing: [ENGINE_SOURCE_MISSING],
};

/** A translated, actionable message for a common blocked code; the raw code for the rest. */
export function blockedMessage(code: string): string {
  for (const [key, codes] of Object.entries(BLOCKED_MESSAGES))
    if (codes.includes(code))
      return key === 'sourceMissing' ? t('awsGuided.sourceMissing') : t(`awsGuided.blocked.${key}`);
  return t('awsGuided.blocked.generic', { code });
}

/** The translated phase for an engine stage, or the stage name when it has no translation. */
export function phaseName(stage: string): string {
  const key = `awsGuided.phase.${stage}`;
  const text = t(key);
  return text === key ? stage : text;
}

export function formatTable(rows: string[][]): string[] {
  const widths = rows[0]?.map((_, column) =>
    Math.max(...rows.map((row) => row[column]?.length ?? 0))
  );
  return rows.map((row) =>
    `  ${row.map((cell, column) => cell.padEnd(widths?.[column] ?? 0)).join('  ')}`.trimEnd()
  );
}

export interface GuidedRecord {
  name: string;
  type: string;
  value: string;
}

/** The records the engine lists, as table rows (an alias target is shown as its value). */
export function recordRows(records: unknown): GuidedRecord[] {
  if (!Array.isArray(records)) return [];
  const rows: GuidedRecord[] = [];
  for (const item of records as Record<string, unknown>[]) {
    const value = typeof item.value === 'string' ? item.value : item.alias;
    if (typeof item.name === 'string' && typeof item.type === 'string' && typeof value === 'string')
      rows.push({ name: item.name, type: item.type, value });
  }
  return rows;
}

export function recordsTable(rows: GuidedRecord[]): string[] {
  return formatTable([
    [t('awsGuided.domain.colName'), t('awsGuided.domain.colType'), t('awsGuided.domain.colValue')],
    ...rows.map((row) => [row.name, row.type, row.value]),
  ]);
}

export function box(title: string, lines: string[]): string[] {
  return ['', chalk.bold(`━━━ ${title} ━━━`), '', ...lines, ''];
}
