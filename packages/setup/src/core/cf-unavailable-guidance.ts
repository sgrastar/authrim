/**
 * What to show when Setup cannot start because the cf CLI cannot run here: the cause in one line,
 * then the two ways forward with the commands to type. The raw `cf_cli_not_installed` error names
 * the cause but leaves the operator to work out the commands.
 */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CF_NODE_RANGE, CLOUDFLARE_CLI_FLAG, nodeSupportsCf } from './cf-cli.js';

const CF_NOT_INSTALLED_CODE = 'cf_cli_not_installed';

export interface CfUnavailableGuidanceInput {
  /** The sign-in failure. Guidance is written only for `cf_cli_not_installed`. */
  error: unknown;
  locale: string;
  nodeVersion?: string;
  env?: NodeJS.ProcessEnv;
  /** Node.js versions installed under nvm (without the leading `v`). */
  installedNodeVersions?: readonly string[];
  /** The working directory and the arguments after the script (defaults: this process's). */
  cwd?: string;
  args?: readonly string[];
}

/** Node.js versions nvm has installed, newest first. Empty without nvm. */
export function nvmInstalledNodeVersions(env: NodeJS.ProcessEnv = process.env): string[] {
  const nvmDir = env.NVM_DIR?.trim();
  if (!nvmDir) return [];
  const versionsDir = join(nvmDir, 'versions', 'node');
  if (!existsSync(versionsDir)) return [];
  let names: string[];
  try {
    names = readdirSync(versionsDir);
  } catch {
    return [];
  }
  return names
    .map((name) => /^v(\d+)\.(\d+)\.(\d+)$/u.exec(name))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => [Number(match[1]), Number(match[2]), Number(match[3])] as const)
    .sort((a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2])
    .map((parts) => parts.join('.'));
}

function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The command that started this run, when it can be typed again as it is: a `setup` script of the
 * checkout started from the checkout itself, with its arguments. Null otherwise (the npx launcher
 * runs the script in a checkout it downloaded, which is not the operator's directory).
 */
function rerunCommand(env: NodeJS.ProcessEnv, cwd: string, args: readonly string[]): string | null {
  const script = env.npm_lifecycle_event;
  if (!script || !/^setup(?::[\w-]+)?$/u.test(script)) return null;
  if (env.INIT_CWD && env.INIT_CWD !== cwd) return null;
  // The aliases (`setup:status`, …) put their subcommand in the arguments, so `setup` plus the
  // arguments is the same run for all of them.
  return ['pnpm', 'run', 'setup', ...args.map(shellQuote)].join(' ');
}

/**
 * Guidance for a `cf_cli_not_installed` failure, or null for any other error (the caller then
 * prints the error as it is).
 */
export function cfUnavailableGuidance(input: CfUnavailableGuidanceInput): string | null {
  const message = input.error instanceof Error ? input.error.message : String(input.error);
  if (!message.startsWith(`${CF_NOT_INSTALLED_CODE}:`)) return null;

  const env = input.env ?? process.env;
  const nodeVersion = input.nodeVersion ?? process.versions.node;
  const ja = input.locale === 'ja';
  const cwd = input.cwd ?? process.cwd();
  const rerun = rerunCommand(env, cwd, input.args ?? process.argv.slice(2));
  const sameCommand = ja ? '（同じコマンドをもう一度実行）' : '(run the same command again)';
  const wranglerLines = rerun
    ? [`     ${CLOUDFLARE_CLI_FLAG}=wrangler ${rerun}`]
    : [`     export ${CLOUDFLARE_CLI_FLAG}=wrangler`, `     ${sameCommand}`];
  // Only a checkout has dependencies to install again. Its directory is named when the run did
  // not start there.
  const againLines = [
    ...(env.npm_lifecycle_event
      ? [`     ${rerun ? 'pnpm install' : `pnpm --dir ${shellQuote(cwd)} install`}`]
      : []),
    `     ${rerun ?? sameCommand}`,
  ];

  if (nodeSupportsCf(nodeVersion)) {
    return (
      ja
        ? [
            'Cloudflare にサインインできません: cf CLI がインストールされていません。',
            '',
            '次のどちらかで進めてください。',
            '',
            '  1. 依存関係を入れ直して、もう一度実行する（おすすめ）',
            ...againLines,
            '',
            '  2. Wrangler でサインインして進める',
            ...wranglerLines,
          ]
        : [
            'Cannot sign in to Cloudflare: the cf CLI is not installed.',
            '',
            'Continue in one of these ways.',
            '',
            '  1. Reinstall the dependencies and run Setup again (recommended)',
            ...againLines,
            '',
            '  2. Sign in with Wrangler instead',
            ...wranglerLines,
          ]
    ).join('\n');
  }

  const installed = input.installedNodeVersions ?? nvmInstalledNodeVersions(env);
  const usable = installed.find((version) => nodeSupportsCf(version));
  const hasNvm = Boolean(env.NVM_DIR?.trim());
  // The dependencies were installed on this Node.js, where package managers skip cf, so they are
  // installed again after the switch.
  const switchLines = usable
    ? [`     nvm use ${usable}`, ...againLines]
    : hasNvm
      ? ['     nvm install 22', '     nvm use 22', ...againLines]
      : againLines;

  return (
    ja
      ? [
          `Cloudflare にサインインできません: この Node.js (${nodeVersion}) では cf CLI が動きません。`,
          `cf CLI が対応する Node.js: ${CF_NODE_RANGE}`,
          '',
          '次のどちらかで進めてください。',
          '',
          usable || hasNvm
            ? '  1. 対応する Node.js に切り替えて、もう一度実行する（おすすめ）'
            : '  1. 対応する Node.js をインストールして切り替え、もう一度実行する（おすすめ）',
          ...switchLines,
          '',
          '  2. この Node.js のまま、Wrangler でサインインして進める',
          '     ログ保存用の一時トークンは、手動で作成することになります。',
          ...wranglerLines,
        ]
      : [
          `Cannot sign in to Cloudflare: the cf CLI does not run on this Node.js (${nodeVersion}).`,
          `Node.js versions the cf CLI supports: ${CF_NODE_RANGE}`,
          '',
          'Continue in one of these ways.',
          '',
          usable || hasNvm
            ? '  1. Switch to a supported Node.js and run Setup again (recommended)'
            : '  1. Install a supported Node.js, switch to it, and run Setup again (recommended)',
          ...switchLines,
          '',
          '  2. Keep this Node.js and sign in with Wrangler instead',
          '     You then create the one-time token for log storage by hand.',
          ...wranglerLines,
        ]
  ).join('\n');
}
