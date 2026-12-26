/** Text helpers of `aws init`: blocked codes, phase names, the records table and the setup box. */
import chalk from 'chalk';
import { t } from '../../i18n/index.js';
import {
  guidedAddressMessage,
  guidedBlockedGroup,
  type GuidedAddressMismatch,
  type GuidedRecord,
} from '../../core/aws-guided-steps.js';

export {
  CONSOLE_BUILD_MISSING,
  LOGIN_REQUIRED,
  MFA_INVALID,
  MFA_REQUIRED,
  NOT_CONFIGURED,
  REGION_REQUIRED,
  recordRows,
  type GuidedRecord,
} from '../../core/aws-guided-steps.js';

/** A translated, actionable message for a common blocked code; the raw code for the rest. */
export function blockedMessage(code: string): string {
  const group = guidedBlockedGroup(code);
  if (group === undefined) return t('awsGuided.blocked.generic', { code });
  return group === 'sourceMissing'
    ? t('awsGuided.sourceMissing')
    : t(`awsGuided.blocked.${group}`, { code });
}

/** One line per public address that did not answer as declared, or was still waited for. */
export const addressLines = (addresses: readonly GuidedAddressMismatch[]): string[] =>
  addresses.map(
    (item) =>
      `  ${t(`awsGuided.address.${guidedAddressMessage(item)}`, { url: item.url, status: item.statusCode })}`
  );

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

export function recordsTable(rows: GuidedRecord[]): string[] {
  return formatTable([
    [t('awsGuided.domain.colName'), t('awsGuided.domain.colType'), t('awsGuided.domain.colValue')],
    ...rows.map((row) => [row.name, row.type, row.value]),
  ]);
}

export function box(title: string, lines: string[]): string[] {
  return ['', chalk.bold(`━━━ ${title} ━━━`), '', ...lines, ''];
}
