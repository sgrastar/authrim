import chalk from 'chalk';
import { switchWorkerDeployTool, workerDeployToolOfLock } from '../../core/cf-worker-deploy.js';
import { loadLockFileAuto } from '../../core/lock.js';
import { findAuthrimBaseDir } from '../../core/paths.js';

/** Show, or with `--use` record, the CLI that deploys an environment's core Workers. */
export async function workerDeployToolCommand(options: {
  env: string;
  use?: string;
}): Promise<void> {
  const baseDir = findAuthrimBaseDir(process.cwd());
  if (options.use === undefined) {
    const { lock } = await loadLockFileAuto(baseDir, options.env);
    if (!lock) throw new Error(`environment_not_found:${options.env}`);
    console.log(`${options.env}: core Workers deploy with ${workerDeployToolOfLock(lock)}.`);
    return;
  }
  if (options.use !== 'cf' && options.use !== 'wrangler') {
    throw new Error('--use must be "cf" or "wrangler"');
  }
  const result = await switchWorkerDeployTool({ baseDir, env: options.env, tool: options.use });
  console.log(
    result.changed
      ? `${options.env}: core Workers now deploy with ${result.current} (was ${result.previous}).`
      : `${options.env}: core Workers already deploy with ${result.current}.`
  );
  if (result.current === 'cf') {
    console.log('Nothing was deployed. The next deploy or update uses cf for the core Workers.');
    console.log(
      chalk.yellow(
        'After cf has deployed a Worker with Durable Objects, Cloudflare refuses a Wrangler deployment of it: this cannot be undone for that Worker.'
      )
    );
    if (result.notReady.length > 0) {
      console.log(
        'cf settings are not ready for these Workers yet. The next deploy or update generates them, and stops before deploying a Worker whose settings cf cannot express:'
      );
      for (const entry of result.notReady) console.log(`  ${entry.component}: ${entry.reason}`);
    }
  } else if (result.changed) {
    console.log(
      chalk.yellow(
        'Cloudflare refuses a Wrangler deployment of a Worker with Durable Objects that cf has already deployed.'
      )
    );
  }
}
