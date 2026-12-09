/** cf command paths setup uses. Kept apart from `cf-cli.ts` so `timed-execa.ts` can name cf runs. */

/**
 * Command paths setup runs (or will run) through cf. Each must exist in the pinned version; a
 * contract test checks them with `--help`, so a cf upgrade that renames one fails in CI.
 */
export const CF_COMMANDS = [
  ['whoami'],
  ['auth', 'list'],
  ['auth', 'create'],
  ['auth', 'delete'],
  ['accounts', 'list'],
  ['accounts', 'subscriptions', 'get'],
  ['accounts', 'tokens', 'create'],
  ['accounts', 'tokens', 'list'],
  ['accounts', 'tokens', 'permission-groups', 'list'],
  ['accounts', 'tokens', 'delete'],
  ['user', 'tokens', 'verify'],
  ['d1', 'list'],
  ['d1', 'create'],
  ['d1', 'get'],
  ['d1', 'delete'],
  ['d1', 'raw'],
  ['kv', 'namespaces', 'list'],
  ['kv', 'namespaces', 'create'],
  ['kv', 'keys', 'get'],
  ['kv', 'keys', 'put'],
  ['r2', 'buckets', 'list'],
  ['r2', 'buckets', 'create'],
  ['queues', 'list'],
  ['queues', 'create'],
  ['pages', 'list'],
  ['workers', 'list'],
  ['workers', 'delete'],
  ['workers', 'secrets', 'bulk-edit'],
  ['workers', 'versions', 'list'],
  ['workers', 'versions', 'create'],
  ['workers', 'triggers', 'deploy'],
  ['workers', 'deployments', 'list'],
  ['deploy'],
  ['zones', 'list'],
  ['dns', 'records', 'list'],
] as const satisfies readonly (readonly string[])[];

/** The longest known command path at the start of `args`, or null. */
export function cfCommandPath(args: readonly string[]): string | null {
  let best: readonly string[] | null = null;
  for (const command of CF_COMMANDS) {
    if (best && command.length <= best.length) continue;
    if (command.every((word, index) => args[index] === word)) best = command;
  }
  return best ? best.join(' ') : null;
}
