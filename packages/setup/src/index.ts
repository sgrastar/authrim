#!/usr/bin/env node
import { cloudflareLoginCommand } from './core/cloudflare-login.js';
/**
 * @authrim/setup - CLI tool for setting up Authrim OIDC Provider
 *
 * Usage (via npx):
 *   npx @authrim/setup           # Start Web UI (default)
 *   npx @authrim/setup --cli     # Start CLI mode
 *   npx @authrim/setup --config ./authrim-config.json  # Load existing config
 *
 * Usage (from source repository):
 *   pnpm setup                   # Start Web UI (default)
 *   pnpm setup:manage            # Manage existing environments
 *   pnpm setup:deploy            # Deploy to Cloudflare
 *   pnpm setup:status            # Show deployment status
 *   pnpm setup:info              # Display resource information
 */

import { timedCommand } from './cli/timed-command.js';
import { Command } from 'commander';
import { createRequire } from 'node:module';
import type { AuthrimConfig } from './core/config.js';
import { initCommand } from './cli/commands/init.js';
import { deployCommand, statusCommand } from './cli/commands/deploy.js';
import { updateCommand } from './cli/commands/update.js';
import { configCommand } from './cli/commands/config.js';
import { deleteCommand } from './cli/commands/delete.js';
import { infoCommand } from './cli/commands/info.js';
import { r2ProvisionCommand } from './cli/commands/r2-provision.js';
import {
  rotateRuntimeRegistrySigningKeyCommand,
  rotateSmokeRpcSigningKeyCommand,
} from './cli/commands/signing-key-rotate.js';
import { rotateLookupHmacKeyCommand } from './cli/commands/lookup-hmac-rotate.js';
import { vcCaInitCommand } from './cli/commands/vc-ca-init.js';
import { adminRecoverSecondFactorCommand } from './cli/commands/admin-recover-second-factor.js';
import { controlProvisionCommand } from './cli/commands/control-provision.js';
import { registerLocalCommands } from './cli/commands/local.js';
import { registerAwsCommands } from './cli/commands/aws.js';
import { registerReplicationCommands } from './cli/commands/replication.js';
import { recoverInitialD1Command } from './cli/commands/recover-initial-d1.js';
import { recoverAbsentQueueCommand } from './cli/commands/recover-absent-queue.js';
import { workerDeployToolCommand } from './cli/commands/worker-deploy-tool.js';
import {
  resolveApiBaseUrlCandidates,
  resolveAdminUiEntryUrl,
  resolveIssuerUrl,
  resolveLoginUiEntryUrl,
  resolveLoginUiExecutionOrigin,
} from './core/url-config.js';
import { formatFatalError } from './core/fatal-error.js';
import { detectSystemLocale, getLocale, initI18n } from './i18n/index.js';

// Read version from package.json
const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version: string };

// Handle Ctrl+C from @inquirer prompts gracefully.
// @inquirer throws ExitPromptError on SIGINT inside prompt handlers.
// Without these handlers the error surfaces as an unhandled rejection,
// printing a stack trace and exiting with code 1.
const isExitPromptError = (reason: unknown): boolean =>
  reason instanceof Error && reason.name === 'ExitPromptError';

process.on('unhandledRejection', (reason) => {
  if (isExitPromptError(reason)) {
    process.exit(0);
  }
  // Re-throw so Node.js prints the error and exits with failure
  throw reason;
});

process.on('uncaughtException', (error) => {
  if (isExitPromptError(error)) {
    process.exit(0);
  }
  // Avoid object inspection here: malformed third-party errors must not hide the original failure.
  process.stderr.write(`${formatFatalError(error)}\n`);
  process.exit(1);
});

const program = new Command();

program
  .name('authrim-setup')
  .description('CLI tool for setting up Authrim OIDC Provider on Cloudflare Workers')
  .version(pkg.version);

program
  .command('init', { isDefault: true })
  .description('Initialize a new Authrim setup')
  .option('--cli', 'Use CLI mode instead of Web UI')
  .option('--config <path>', 'Load existing configuration file')
  .option('--yes', 'Run setup from --config without interactive prompts')
  .option(
    '--dry-run',
    'Print the resource plan from --config without changing Cloudflare or local files'
  )
  .option('--keep <path>', 'Keep source files at specified path')
  .option('--env <name>', 'Environment name (prod, staging, dev)', 'prod')
  .option(
    '--tenant-placement <mode>',
    'Initial tenant placement policy (tenant_exclusive or shared_pool)'
  )
  .option('--no-cold-archive', 'Do not enable the cold log archive for a new Pipelines environment')
  .option('--lang <code>', 'Language (en, ja, zh-CN, etc.)')
  .action(timedCommand('init', initCommand));

program
  .command('deploy')
  .description('Deploy Authrim to Cloudflare')
  .option('--env <name>', 'Environment name')
  .option('--config <path>', 'Configuration file path')
  .option('--source <path>', 'Authrim source directory (containing packages/)')
  .option('--component <name>', 'Deploy a single component')
  .option('--placement <mode>', 'Test-only component placement override (off or smart)')
  .option(
    '--test-endpoints <mode>',
    'Test-only ar-management endpoint override (enabled or disabled)'
  )
  .option('--dry-run', 'Show what would be deployed without actually deploying')
  .option('--skip-secrets', 'Skip uploading secrets')
  .option('--skip-build', 'Skip building packages')
  .option('--skip-ui', 'Skip UI deployment to Cloudflare Workers')
  .option('--skip-migrations', 'Skip D1 database migrations')
  .option(
    '--external-schema-ready',
    'Confirm required external database migrations were applied with operator-managed tooling'
  )
  .option('--keys-dir <path>', 'Keys directory')
  .option(
    '--cloudflare-bootstrap-token-file <path>',
    'Read and delete a one-time Cloudflare bootstrap token from a mode 0600 regular file'
  )
  .option(
    '--adopt-legacy-queue-identities',
    'Explicitly replace historical Queue id==name sentinels with verified Cloudflare Queue IDs'
  )
  .option(
    '--recover-legacy-worker-deployments',
    'Recover exact Worker ownership after an interrupted initial deployment'
  )
  .option('-y, --yes', 'Skip confirmation prompts')
  .action(timedCommand('deploy', deployCommand));

program
  .command('recover-initial-d1')
  .description('Verify and recover one D1 database left by an interrupted initial create')
  .requiredOption('--env <name>', 'Environment name')
  .requiredOption('--binding <name>', 'Expected initial tenant shard binding')
  .requiredOption('--database-id <uuid>', 'Immutable D1 database ID shown by Cloudflare')
  .action(recoverInitialD1Command);

program
  .command('recover-absent-queue')
  .description('Verify a Queue is absent before retrying an interrupted initial create')
  .requiredOption('--env <name>', 'Environment name')
  .requiredOption('--binding <name>', 'Queue binding recorded by the provisioning attempt')
  .action(recoverAbsentQueueCommand);

program
  .command('worker-deploy-tool')
  .description('Show or choose the CLI (wrangler or cf) that deploys the Workers of an environment')
  .requiredOption('--env <name>', 'Environment name')
  .option('--use <tool>', 'Record "cf" or "wrangler"; nothing is deployed')
  .action(workerDeployToolCommand);

program
  .command('update')
  .description('Update Authrim schema and workers for an existing environment')
  .option('--env <name>', 'Environment name (required)')
  .option('--all', 'Update all workers regardless of version')
  .option('--dry-run', 'Show what would be updated without deploying')
  .option('--skip-build', 'Skip building packages')
  .option('--allow-draft-manifest', 'Allow a development draft migration manifest')
  .option(
    '--database-only',
    'Apply the schema update without deploying Workers when the manifest explicitly allows it'
  )
  .option(
    '--external-schema-ready',
    'Confirm required external database migrations were applied with operator-managed tooling'
  )
  .option('-y, --yes', 'Skip confirmation prompts')
  .action(timedCommand('update', updateCommand));

program
  .command('control-provision')
  .description('Execute a pending canonical Control provisioning operation with Wrangler OAuth')
  .option('--env <name>', 'Environment name', 'prod')
  .option('--operation-id <id>', 'Specific pending Control operation ID')
  .option(
    '--capacity-profile <profile>',
    'Create capacity operations: minimum, recommended, or extra_headroom'
  )
  .option('--scope <scope>', 'Capacity scope: shared_pool or tenant_exclusive', 'shared_pool')
  .option('--tenant-id <id>', 'Tenant ID for tenant_exclusive capacity')
  .option('--keys-dir <path>', 'Setup machine key directory')
  .option('--dry-run', 'Show the server-owned operation without claiming it')
  .option('-y, --yes', 'Skip confirmation prompts')
  .action(timedCommand('control-provision', controlProvisionCommand));

program
  .command('r2-provision')
  .description('Create dedicated R2 buckets for an existing environment and deploy bindings')
  .option('--env <name>', 'Environment name', 'prod')
  .option(
    '--adopt-legacy-r2-ownership',
    'Only adopt all existing lock-recorded legacy R2 buckets with exact ownership markers'
  )
  .option('--dry-run', 'Show what would be created without changing Cloudflare or local files')
  .option('-y, --yes', 'Skip confirmation prompts')
  .action(r2ProvisionCommand);

program
  .command('rotate-runtime-registry-key')
  .description('Rotate the Control Worker Runtime Registry signing key')
  .option('--env <name>', 'Environment name', 'prod')
  .option('--source <path>', 'Authrim source directory')
  .option('--keys-dir <path>', 'Keys directory')
  .option('--skip-build', 'Skip building packages during Worker redeployments')
  .option('--dry-run', 'Show the rotation target set without changing key state')
  .option('-y, --yes', 'Skip confirmation prompts')
  .action(rotateRuntimeRegistrySigningKeyCommand);

program
  .command('rotate-smoke-rpc-key')
  .description('Rotate the Control Worker runtime smoke RPC signing key')
  .option('--env <name>', 'Environment name', 'prod')
  .option('--source <path>', 'Authrim source directory')
  .option('--keys-dir <path>', 'Keys directory')
  .option('--skip-build', 'Skip building packages during Worker redeployments')
  .option('--dry-run', 'Show the rotation target set without changing key state')
  .option('-y, --yes', 'Skip confirmation prompts')
  .action(rotateSmokeRpcSigningKeyCommand);

program
  .command('rotate-lookup-hmac-key')
  .description('Rotate the Lookup blind-index HMAC key and start resumable reindexing')
  .option('--env <name>', 'Environment name', 'prod')
  .option('--source <path>', 'Authrim source directory')
  .option('--keys-dir <path>', 'Keys directory')
  .option('--skip-build', 'Skip building packages during Worker redeployments')
  .option('--dry-run', 'Validate the environment without changing key state')
  .option('-y, --yes', 'Skip confirmation prompts')
  .action(rotateLookupHmacKeyCommand);

program
  .command('vc-ca-init')
  .description(
    'Create the Authrim CA for HAIP x5c: a root CA (keep offline) and an issuing CA for the credential issuer'
  )
  .option('--env <name>', 'Environment name', 'prod')
  .option('--keys-dir <path>', 'Keys directory')
  .option('--root-key <file>', 'Issue a new issuing CA under this existing root private key (PEM)')
  .option(
    '--root-certificate <file>',
    'Certificate of that root (default: vc_root_ca_certificate.pem in the keys directory)'
  )
  .option('--root-key-out <file>', 'Where to write a newly created root private key')
  .option('--organization <name>', 'Organization name in the CA certificates', 'Authrim')
  .option('--root-ca-years <n>', 'Root CA lifetime in years (default 20)')
  .option('--issuing-ca-years <n>', 'Issuing CA lifetime in years (default 5)')
  .option('--force', 'Replace an existing issuing CA (old files are kept as .bak)')
  .option('--dry-run', 'Show what would be written without writing')
  .option('-y, --yes', 'Skip the confirmation prompt')
  .action(vcCaInitCommand);

const adminProgram = program.command('admin').description('Administrator account operations');

adminProgram
  .command('recover-second-factor')
  .description(
    'Last-resort recovery: revoke an admin’s step-up second factors with Cloudflare access and open a short re-enrolment window'
  )
  .requiredOption('--env <name>', 'Environment name')
  .requiredOption('--admin <email>', 'Email of the admin whose second factors are reset')
  .option('--tenant <id>', 'The admin’s tenant, when admins of several tenants share the email')
  .option('--reason <text>', 'Reason recorded in the audit log')
  .option('--keys-dir <path>', 'Keys directory')
  .option('-y, --yes', 'Skip the confirmation prompt')
  .action(adminRecoverSecondFactorCommand);

program
  .command('upgrade')
  .description('Upgrade individual component (worker or UI)')
  .requiredOption('--env <name>', 'Environment name')
  .requiredOption('--component <name>', 'Component name (e.g., ar-admin-ui, ar-login-ui, ar-auth)')
  .option('--skip-build', 'Skip building packages')
  .option('--dry-run', 'Show what would be upgraded without deploying')
  .option('-y, --yes', 'Skip confirmation prompts')
  .action(async (options) => {
    const chalk = await import('chalk').then((m) => m.default);
    const ora = await import('ora').then((m) => m.default);
    const { confirm } = await import('@inquirer/prompts');
    const { resolve } = await import('node:path');
    const { existsSync } = await import('node:fs');
    const { readFile } = await import('node:fs/promises');

    const { isWranglerInstalled, checkAuth, getWorkersSubdomain, listD1Databases } =
      await import('./core/cloudflare.js');
    const { assertFixedD1ResourceIdentities } = await import('./core/fixed-d1-identity.js');
    const { WORKER_COMPONENTS } = await import('./core/naming.js');
    const {
      deployAll,
      deployUiWorkerComponent,
      deployUiWorkerBindingTargets,
      resolveMissingUiWorkerBindingTargets,
      resolveExistingWorkerComponents,
      buildApiPackages,
      loadDeploySecretsFromKeys,
      updateLockWithDeployments,
      UI_WORKER_COMPONENTS,
    } = await import('./core/deploy.js');
    const {
      acquireDeployConfigLock,
      acquireEnvironmentOperationForEnvironment,
      loadLockFileAuto,
      saveLockFile,
      clearProvisionalWorkerScriptOwnership,
    } = await import('./core/lock.js');
    const {
      buildWorkerHttpReadinessTargets,
      waitForRouterWorkerReady,
      waitForWorkerDeploymentsReady,
      waitForWorkerHttpReady,
    } = await import('./core/worker-readiness.js');
    const { findAuthrimBaseDir, getEnvironmentPaths, resolvePaths, findKeysDirectory } =
      await import('./core/paths.js');
    const { resolveUiDeploymentSettings, resolveUiPackageDir } =
      await import('./core/ui-deployment.js');
    const { mergeAndSaveUiEnv } = await import('./core/ui-env.js');
    const { getPackageVersion, getRootProductVersion } = await import('./core/version.js');
    const { evaluateReleaseDeploymentGuard, releaseDeploymentGuardMessage } =
      await import('./core/release-deployment-guard.js');
    const { ensureSupplementalKeyFiles } = await import('./core/keys.js');
    const { prepareAdminUiBffDeployment } = await import('./core/admin-ui-bff-deployment.js');

    console.log(chalk.bold('\n🔧 Authrim Component Upgrade\n'));

    const { env, component: componentName, skipBuild, dryRun, yes } = options;

    // Validate component name
    const isUiWorkerComponent = (UI_WORKER_COMPONENTS as readonly string[]).includes(componentName);
    const isWorkerComponent = (WORKER_COMPONENTS as readonly string[]).includes(componentName);

    if (!isUiWorkerComponent && !isWorkerComponent) {
      console.error(chalk.red(`Unknown component: ${componentName}`));
      console.log(chalk.yellow('\nAvailable components:'));
      console.log(chalk.cyan('\n  Workers:'));
      for (const w of WORKER_COMPONENTS) {
        console.log(chalk.gray(`    • ${w}`));
      }
      console.log(chalk.cyan('\n  UI Workers:'));
      for (const p of UI_WORKER_COMPONENTS) {
        console.log(chalk.gray(`    • ${p}`));
      }
      process.exit(1);
    }

    // Check prerequisites
    const spinner = ora('Checking prerequisites...').start();

    if (!(await isWranglerInstalled())) {
      spinner.fail('Wrangler is not installed');
      console.log(chalk.yellow('\nInstall wrangler: npm install -g wrangler'));
      process.exit(1);
    }

    const auth = await checkAuth();
    if (!auth.isLoggedIn) {
      spinner.fail('Not logged in to Cloudflare');
      console.log(chalk.yellow(`\nLogin with: ${cloudflareLoginCommand()}`));
      process.exit(1);
    }

    spinner.succeed(`Logged in as ${auth.email || 'unknown'}`);

    const baseDir = findAuthrimBaseDir(process.cwd());
    const componentType = isUiWorkerComponent ? 'UI Worker' : 'Worker';
    let { lock: upgradeLock, path: upgradeLockPath } = await loadLockFileAuto(baseDir, env);
    if (!upgradeLock) {
      spinner.fail(`Environment "${env}" does not have a lock file`);
      process.exit(1);
    }
    const targetProductVersion = await getRootProductVersion(baseDir);
    const deploymentGuard = evaluateReleaseDeploymentGuard(
      upgradeLock,
      targetProductVersion,
      'worker_redeploy'
    );
    if (!deploymentGuard.allowed) {
      spinner.fail(releaseDeploymentGuardMessage(deploymentGuard, targetProductVersion));
      process.exit(1);
    }

    console.log(chalk.cyan(`\nComponent:   ${componentName}`));
    console.log(chalk.cyan(`Type:        ${componentType}`));
    console.log(chalk.cyan(`Environment: ${env}`));

    // Confirm upgrade
    if (!yes) {
      const confirmed = await confirm({
        message: dryRun
          ? 'Show what would be upgraded?'
          : `Upgrade ${componentName} to environment ${env}?`,
        default: true,
      });

      if (!confirmed) {
        console.log(chalk.yellow('\nUpgrade cancelled.'));
        return;
      }
    }

    let operationLock:
      | Awaited<ReturnType<typeof acquireEnvironmentOperationForEnvironment>>
      | undefined;
    let deployConfigLock: Awaited<ReturnType<typeof acquireDeployConfigLock>> | undefined;
    let lockedAdminDatabaseIdentifier: string | undefined;
    const requireLockedAdminDatabaseIdentifier = (): string => {
      if (!lockedAdminDatabaseIdentifier) {
        throw new Error('admin_database_required_for_upgrade');
      }
      return lockedAdminDatabaseIdentifier;
    };
    try {
      if (!dryRun) {
        operationLock = await acquireEnvironmentOperationForEnvironment({
          baseDir,
          env,
          operation: `upgrade:${componentName}`,
          requireExisting: true,
        });
        deployConfigLock = await acquireDeployConfigLock({
          baseDir,
          env,
          operation: `upgrade:${componentName}`,
        });
        upgradeLock = operationLock.lock;
        upgradeLockPath = operationLock.lockFilePath;
        if (!upgradeLock) {
          throw new Error('environment_disappeared_while_acquiring_upgrade_lock');
        }
        const lockedDeploymentGuard = evaluateReleaseDeploymentGuard(
          upgradeLock,
          targetProductVersion,
          'worker_redeploy'
        );
        if (!lockedDeploymentGuard.allowed) {
          throw new Error(
            releaseDeploymentGuardMessage(lockedDeploymentGuard, targetProductVersion)
          );
        }
        assertFixedD1ResourceIdentities({
          environment: env,
          lock: upgradeLock,
          databases: await listD1Databases(),
        });
        lockedAdminDatabaseIdentifier = upgradeLock.d1.DB_ADMIN?.id;
        if (!lockedAdminDatabaseIdentifier) {
          throw new Error('admin_database_required_for_upgrade');
        }
      }

      // Load config for API URL (needed for UI Worker deployment)
      const resolved = resolvePaths({ baseDir, env });
      let cfg: AuthrimConfig | null = null;
      try {
        const configPath =
          resolved.type === 'new'
            ? (resolved.paths as { config: string }).config
            : (resolved.paths as { config: string }).config;
        if (existsSync(configPath)) {
          const configContent = await readFile(configPath, 'utf-8');
          const { AuthrimConfigSchema } = await import('./core/config.js');
          cfg = AuthrimConfigSchema.parse(JSON.parse(configContent));
        }
      } catch {
        // Config is optional for worker deployment
      }

      if (isUiWorkerComponent && skipBuild && !dryRun) {
        throw new Error(
          'UI builds contain environment-specific configuration and cannot be reused across environments.'
        );
      }

      if (isUiWorkerComponent) {
        // Deploy UI Worker component.
        if (!dryRun) {
          const buildSpinner = ora(`Preparing ${componentName}...`).start();
          const adminUiVariant = cfg?.components?.adminUiVariant;
          const uiDir = resolveUiPackageDir(
            baseDir,
            componentName as 'ar-admin-ui' | 'ar-login-ui',
            adminUiVariant
          );

          if (!existsSync(uiDir)) {
            buildSpinner.fail(`Package not found: ${componentName}`);
            throw new Error(`ui_package_not_found:${componentName}`);
          }

          // Get API base URL
          if (!cfg) {
            buildSpinner.fail('Environment config is required for UI deployment');
            throw new Error('environment_config_required_for_ui_deployment');
          }
          const apiBaseUrl = resolveIssuerUrl(cfg, { env });
          const foundUiKeys = findKeysDirectory({
            env,
            sourceDir: baseDir,
            keysBaseDir: process.cwd(),
          });
          const uiKeysDir = foundUiKeys
            ? foundUiKeys.path
            : getEnvironmentPaths({ baseDir, env, keysBaseDir: process.cwd() }).keys;
          await ensureSupplementalKeyFiles(uiKeysDir);

          let loginUiClientId: string | undefined;
          if (componentName === 'ar-login-ui' && resolved.type === 'new' && !dryRun) {
            const loginUiUrl = resolveLoginUiExecutionOrigin(cfg, { env });
            const keysDir = uiKeysDir;

            const { waitForRouterWorkerReady } = await import('./core/worker-readiness.js');
            const readinessResult = await waitForRouterWorkerReady({
              apiBaseUrl,
              onProgress: (msg) => {
                buildSpinner.text = msg;
              },
            });
            if (!readinessResult.ready) {
              buildSpinner.fail(
                `API router did not become reachable at ${readinessResult.checkedUrl}: ${readinessResult.error || 'unknown readiness error'}`
              );
              throw new Error(
                `api_router_not_ready:${readinessResult.error || readinessResult.checkedUrl}`
              );
            }

            const { runEphemeralSetupMachineAccess } =
              await import('./core/setup-machine-access-lifecycle.js');
            try {
              loginUiClientId = await runEphemeralSetupMachineAccess({
                env,
                config: cfg as AuthrimConfig,
                keysDir,
                databaseIdentifier: requireLockedAdminDatabaseIdentifier(),
                onProgress: (msg) => {
                  buildSpinner.text = msg;
                },
                action: async () => {
                  const { ensureLoginUiClient } = await import('./core/login-ui-client.js');
                  const clientResult = await ensureLoginUiClient({
                    apiBaseUrl,
                    apiBaseUrls: resolveApiBaseUrlCandidates(cfg as AuthrimConfig, {
                      env,
                      purpose: 'tenant-scoped-admin',
                    }),
                    loginUiUrl,
                    keysDir,
                    tenantId: (cfg as AuthrimConfig | null)?.tenant?.name,
                    onProgress: (msg) => {
                      buildSpinner.text = msg;
                    },
                  });

                  if (!clientResult.success || !clientResult.clientId) {
                    throw new Error(
                      `Login UI client creation failed: ${clientResult.error || 'unknown error'}`
                    );
                  }
                  return clientResult.clientId;
                },
              });
            } catch (error) {
              buildSpinner.fail(error instanceof Error ? error.message : 'Login UI setup failed');
              throw error;
            }
          }

          buildSpinner.succeed(`${componentName} ready for deployment`);

          const deploySpinner = ora(`Deploying ${componentName}...`).start();
          const uiSettings = resolveUiDeploymentSettings({
            component: componentName as 'ar-admin-ui' | 'ar-login-ui',
            config: cfg as AuthrimConfig,
            apiBaseUrl,
            loginUiClientId,
          });
          if (componentName === 'ar-login-ui' && resolved.type === 'new' && loginUiClientId) {
            await mergeAndSaveUiEnv((resolved.paths as { uiEnv: string }).uiEnv, uiSettings.uiEnv);
          }

          const adminUiBffSecrets =
            componentName === 'ar-admin-ui'
              ? await prepareAdminUiBffDeployment({
                  env,
                  config: cfg,
                  keysDir: uiKeysDir,
                  databaseIdentifier: requireLockedAdminDatabaseIdentifier(),
                  onProgress: (message) => {
                    buildSpinner.text = message;
                  },
                })
              : undefined;

          const result = await deployUiWorkerComponent(
            componentName as 'ar-admin-ui' | 'ar-login-ui',
            {
              env,
              rootDir: resolve(baseDir),
              dryRun: dryRun || false,
              apiBaseUrl: uiSettings.apiBaseUrl,
              runtimeApiBackendUrl: uiSettings.runtimeApiBackendUrl,
              uiEnvConfig: uiSettings.uiEnv,
              serviceBindingName: uiSettings.serviceBindingName,
              workersDev: uiSettings.workersDev,
              routes: uiSettings.routes,
              sourcePackage: uiSettings.sourcePackage,
              adminUiBffSecrets,
              skipBuild,
              deployConfigLockProof: deployConfigLock?.proof,
              onProgress: (msg) => {
                deploySpinner.text = msg;
              },
            }
          );

          if (result.success) {
            if (!dryRun) {
              if (
                !result.deployedAt ||
                !result.cloudflareVersionId ||
                !result.cloudflareScriptTag ||
                !upgradeLock ||
                !upgradeLockPath
              ) {
                throw new Error(`ui_worker_deployment_exact_identity_unavailable:${componentName}`);
              }
              const visibility = await waitForWorkerDeploymentsReady({
                targets: [
                  {
                    workerName: result.projectName,
                    deployedAt: result.deployedAt,
                    expectedVersionId: result.cloudflareVersionId,
                  },
                ],
              });
              if (!visibility.ready) {
                throw new Error(
                  `UI Worker deployment did not become visible: ${visibility.error ?? 'unknown'}`
                );
              }
              const workersSubdomain = await getWorkersSubdomain();
              const entryUrl =
                componentName === 'ar-login-ui'
                  ? resolveLoginUiEntryUrl(cfg, { env, workersSubdomain })
                  : resolveAdminUiEntryUrl(cfg, { env, workersSubdomain });
              const httpReadiness = await waitForWorkerHttpReady({
                targets: [
                  { workerName: result.projectName, url: entryUrl, allowRedirectResponse: true },
                ],
              });
              if (!httpReadiness.ready) {
                throw new Error(
                  `UI Worker HTTP readiness failed: ${httpReadiness.error ?? 'unknown'}`
                );
              }
              upgradeLock = clearProvisionalWorkerScriptOwnership(
                {
                  ...upgradeLock,
                  workers: {
                    ...upgradeLock.workers,
                    [componentName]: {
                      name: result.projectName,
                      deployedAt: result.deployedAt,
                      version: (await getPackageVersion(uiDir)) ?? undefined,
                      cloudflareVersionId: result.cloudflareVersionId,
                      cloudflareScriptTag: result.cloudflareScriptTag,
                    },
                  },
                  updatedAt: new Date().toISOString(),
                },
                [componentName]
              );
              await saveLockFile(upgradeLock, upgradeLockPath);

              const controlDatabaseId = upgradeLock.d1.CONTROL_DB?.id;
              if (!controlDatabaseId) {
                throw new Error('control_database_required_for_ui_worker_inventory');
              }
              const { registerUiWorkerInventoryFromArtifacts } =
                await import('./core/control-worker-inventory.js');
              await registerUiWorkerInventoryFromArtifacts({
                baseDir,
                environmentId: env,
                environmentName: env,
                controlDatabaseName: controlDatabaseId,
                components: [componentName as 'ar-admin-ui' | 'ar-login-ui'],
                environmentBootstrap: {
                  defaultResidencyPolicyId: cfg.profiles.defaults.residency,
                  automaticProvisioning: cfg.controlPlane?.automaticProvisioning === true,
                },
                registeredBy: 'setup:upgrade-ui',
                disableMissing: false,
                adminUiVariant,
              });
            }
            deploySpinner.succeed(`${componentName} deployed successfully`);
            console.log(chalk.green(`\n✓ ${componentName} upgraded to ${env}`));
            console.log(chalk.gray(`  Project: ${result.projectName}`));
            console.log(chalk.gray(`  Deployed at: ${result.deployedAt}`));
          } else {
            deploySpinner.fail(`${componentName} deployment failed`);
            console.error(chalk.red(`\nError: ${result.error}`));
            throw new Error(result.error || `ui_worker_deployment_failed:${componentName}`);
          }
        } else if (dryRun) {
          console.log(chalk.bold('\n[DRY RUN] Would upgrade:'));
          console.log(`  • ${componentName} (${componentType})`);
          console.log(chalk.gray('\nNo changes made.'));
        }
      } else {
        // Deploy Worker component
        if (!dryRun) {
          if (!cfg) {
            spinner.fail('A valid environment config is required for Worker deployment');
            throw new Error('environment_config_required_for_worker_deployment');
          }
          const artifactSpinner = ora('Refreshing generated Worker configuration...').start();
          try {
            const { refreshWorkerDeploymentArtifacts } =
              await import('./core/worker-deployment-artifacts.js');
            const refreshed = await refreshWorkerDeploymentArtifacts({
              baseDir,
              env,
              config: cfg,
              lock: upgradeLock,
              lockPath: upgradeLockPath,
              components: [componentName as (typeof WORKER_COMPONENTS)[number]],
              registeredBy: 'setup:upgrade',
              onProgress: (message) => {
                artifactSpinner.text = message;
              },
            });
            upgradeLock = refreshed.lock;
            artifactSpinner.succeed(`Refreshed ${componentName} Worker configuration`);
          } catch (error) {
            artifactSpinner.fail('Worker configuration refresh failed');
            console.error(chalk.red(error instanceof Error ? error.message : String(error)));
            throw error;
          }
        }

        if (!skipBuild && !dryRun) {
          const buildSpinner = ora('Building packages...').start();

          const buildResult = await buildApiPackages({
            rootDir: resolve(baseDir),
            onProgress: (msg) => {
              buildSpinner.text = msg;
            },
          });

          if (!buildResult.success) {
            buildSpinner.fail('Build failed');
            console.error(chalk.red(`\nError: ${buildResult.error}`));
            throw new Error(buildResult.error || 'worker_build_failed');
          }

          buildSpinner.succeed('Build complete');
        }

        if (!dryRun) {
          const deploySpinner = ora(`Deploying ${componentName}...`).start();
          const workerComponent = componentName as (typeof WORKER_COMPONENTS)[number];
          const keysDirectory = findKeysDirectory({
            env,
            sourceDir: baseDir,
            keysBaseDir: process.cwd(),
          });
          if (keysDirectory) {
            await ensureSupplementalKeyFiles(keysDirectory.path);
          }
          const secrets = keysDirectory
            ? await loadDeploySecretsFromKeys(keysDirectory.path, [workerComponent], {
                rootDir: resolve(baseDir),
                env,
                replicationWriter: cfg?.features.replicationWriter !== undefined,
              })
            : {};
          const { resolveDeployLookupHmacState } =
            await import('./core/control-generated-state.js');
          const { lookupHmacDeployOptions } = await import('./core/deploy.js');
          const deployOptions = {
            env,
            rootDir: resolve(baseDir),
            deploymentStrategy: 'auto' as const,
            ...lookupHmacDeployOptions(
              upgradeLock
                ? await resolveDeployLookupHmacState({ lock: upgradeLock, environmentId: env })
                : undefined
            ),
            existingComponents: WORKER_COMPONENTS.filter(
              (component) => upgradeLock?.workers?.[component] !== undefined
            ),
            expectedWorkerVersionIds: Object.fromEntries(
              Object.entries(upgradeLock?.workers ?? {}).map(([component, worker]) => [
                component,
                worker.cloudflareVersionId,
              ])
            ),
            secrets,
            replicationWriter: cfg?.features.replicationWriter !== undefined,
            cleanupLegacyStaticSecrets: true,
            deployConfigLockProof: deployConfigLock?.proof,
            concurrency: 2,
            onProgress: (msg: string) => {
              deploySpinner.text = msg;
            },
          };
          deployOptions.existingComponents = await resolveExistingWorkerComponents(
            deployOptions,
            WORKER_COMPONENTS
          );

          if (workerComponent === 'ar-router') {
            const missingUiBindingTargets = await resolveMissingUiWorkerBindingTargets(
              {
                ...deployOptions,
              },
              {
                loginUi: (cfg as AuthrimConfig | null)?.components?.loginUi ?? true,
                adminUi: (cfg as AuthrimConfig | null)?.components?.adminUi ?? true,
              }
            );
            if (missingUiBindingTargets.loginUi || missingUiBindingTargets.adminUi) {
              const placeholder = await deployUiWorkerBindingTargets(
                {
                  env,
                  rootDir: resolve(baseDir),
                  apiBaseUrl: resolveIssuerUrl(cfg, { env }),
                  deployConfigLockProof: deployConfigLock?.proof,
                  onProgress: (msg) => {
                    deploySpinner.text = msg;
                  },
                },
                missingUiBindingTargets
              );
              if (placeholder.failedCount > 0) {
                deploySpinner.fail('UI Worker binding-target deployment failed');
                throw new Error('ui_worker_binding_target_deployment_failed');
              }
            }
          }

          const summary = await deployAll(deployOptions, [workerComponent]);
          const result = summary.results.find(
            (candidate) => candidate.component === workerComponent
          );

          if (summary.failedCount === 0 && result?.success) {
            if (
              !result.deployedAt ||
              !result.cloudflareVersionId ||
              !result.cloudflareScriptTag ||
              !upgradeLockPath
            ) {
              throw new Error(`worker_deployment_exact_identity_unavailable:${componentName}`);
            }
            const visibility = await waitForWorkerDeploymentsReady({
              targets: [
                {
                  workerName: result.workerName,
                  deployedAt: result.deployedAt,
                  expectedVersionId: result.cloudflareVersionId,
                },
              ],
            });
            if (!visibility.ready) {
              throw new Error(
                `Worker deployment did not become visible: ${visibility.error ?? 'unknown'}`
              );
            }
            const workersSubdomain = await getWorkersSubdomain();
            const httpTargets = buildWorkerHttpReadinessTargets([result], workersSubdomain, {
              workersDevEnabled: !(cfg as AuthrimConfig).urls?.api?.custom,
            });
            if (httpTargets.length > 0) {
              const httpReadiness = await waitForWorkerHttpReady({ targets: httpTargets });
              if (!httpReadiness.ready) {
                throw new Error(
                  `Worker HTTP readiness failed: ${httpReadiness.error ?? 'unknown'}`
                );
              }
            }
            if (workerComponent === 'ar-router') {
              const routerReadiness = await waitForRouterWorkerReady({
                apiBaseUrl: resolveIssuerUrl(cfg, { env }),
              });
              if (!routerReadiness.ready) {
                throw new Error(
                  `Router readiness failed: ${routerReadiness.error ?? routerReadiness.checkedUrl}`
                );
              }
            }
            const latestLockState = await loadLockFileAuto(baseDir, env);
            if (!latestLockState.lock) {
              throw new Error('worker_deployment_lock_unavailable');
            }
            upgradeLock = updateLockWithDeployments(latestLockState.lock, summary.results);
            await saveLockFile(upgradeLock, upgradeLockPath);
            console.log(chalk.gray(`  Lock file updated after identity and health checks`));

            deploySpinner.succeed(`${componentName} deployed successfully`);

            console.log(chalk.green(`\n✓ ${componentName} upgraded to ${env}`));
            console.log(chalk.gray(`  Worker: ${result.workerName}`));
            console.log(chalk.gray(`  Version: ${result.version || 'unknown'}`));
            console.log(chalk.gray(`  Deployed at: ${result.deployedAt}`));
          } else {
            deploySpinner.fail(`${componentName} deployment failed`);
            console.error(chalk.red(`\nError: ${result?.error || 'dependency deployment failed'}`));
            throw new Error(result?.error || `worker_deployment_failed:${componentName}`);
          }
        } else {
          console.log(chalk.bold('\n[DRY RUN] Would upgrade:'));
          console.log(`  • ${componentName} (${componentType})`);
          console.log(chalk.gray('\nNo changes made.'));
        }
      }

      console.log('');
    } finally {
      try {
        await deployConfigLock?.release();
      } finally {
        await operationLock?.release();
      }
    }
  });

program
  .command('status')
  .description('Show deployment status')
  .option('--config <path>', 'Configuration file path')
  .option('--env <name>', 'Environment name')
  .action(statusCommand);

program
  .command('secrets')
  .description('Upload secrets to Cloudflare')
  .option('--env <name>', 'Environment name')
  .option('--config <path>', 'Configuration file path')
  .option('--keys-dir <path>', 'Keys directory')
  .action(async (options) => {
    const { deployCommand: deploy } = await import('./cli/commands/deploy.js');
    await deploy({ ...options, skipUi: true });
  });

program
  .command('config')
  .description('Manage Authrim configuration')
  .option('--show', 'Show current configuration')
  .option('--validate', 'Validate configuration file')
  .option('--json', 'Output in JSON format for scripting')
  .option('--config <path>', 'Configuration file path')
  .option('--env <name>', 'Environment name (auto-detects config path)')
  .action(configCommand);

program
  .command('manage')
  .description('Manage existing Authrim environments (view, delete)')
  .option('--port <number>', 'Web UI port', '3456')
  .option('--no-browser', 'Do not open browser automatically')
  .action(async (options) => {
    const chalk = await import('chalk').then((m) => m.default);
    const { isWranglerInstalled, checkAuth } = await import('./core/cloudflare.js');
    const { startWebServer } = await import('./web/server.js');

    console.log(chalk.bold('\n🔐 Authrim Environment Manager\n'));

    // Check prerequisites
    const wranglerOk = await isWranglerInstalled();
    if (!wranglerOk) {
      console.log(chalk.red('❌ Wrangler is not installed'));
      console.log('');
      console.log(chalk.yellow('  Run the following command to install:'));
      console.log('');
      console.log(chalk.cyan('    npm install -g wrangler'));
      console.log('');
      process.exitCode = 1;
      return;
    }

    const auth = await checkAuth();
    if (!auth.isLoggedIn) {
      console.log(chalk.red('❌ Not logged in to Cloudflare'));
      console.log('');
      console.log(chalk.yellow('  Run the following command to authenticate:'));
      console.log('');
      console.log(chalk.cyan(`    ${cloudflareLoginCommand()}`));
      console.log('');
      process.exitCode = 1;
      return;
    }

    console.log(chalk.green(`✓ Logged in as ${auth.email || 'Unknown'}`));
    console.log('');

    // Start Web UI in manage-only mode
    await startWebServer({
      port: parseInt(options.port, 10),
      openBrowser: options.browser !== false,
      manageOnly: true,
    });
  });

program
  .command('download')
  .description('Download Authrim source code')
  .option('-o, --output <path>', 'Output directory', './authrim')
  .option('--repo <repository>', 'GitHub repository', 'sgrastar/authrim')
  .option('--ref <gitRef>', 'Git tag or branch (default: latest release)')
  .option('--force', 'Overwrite existing directory')
  .action(async (options) => {
    const chalk = await import('chalk').then((m) => m.default);
    const ora = await import('ora').then((m) => m.default);
    const { downloadSource, verifySourceStructure } = await import('./core/source.js');

    console.log(chalk.bold('\n📦 Authrim Source Download\n'));

    const spinner = ora('Downloading source...').start();

    try {
      const result = await downloadSource({
        targetDir: options.output,
        repository: options.repo,
        gitRef: options.ref,
        force: options.force,
        onProgress: (msg) => {
          spinner.text = msg;
        },
      });

      spinner.succeed('Source downloaded successfully');

      console.log(chalk.bold('\nSource Information:'));
      console.log(`  Repository: ${chalk.cyan(result.repository)}`);
      console.log(`  Ref:        ${chalk.cyan(result.gitRef)}`);
      if (result.commitHash) {
        console.log(`  Commit:     ${chalk.gray(result.commitHash.slice(0, 8))}`);
      }
      console.log(`  Method:     ${chalk.gray(result.method)}`);
      console.log(`  Location:   ${chalk.cyan(options.output)}`);

      // Verify structure
      const verification = await verifySourceStructure(options.output);
      if (!verification.valid) {
        console.log(chalk.yellow('\n⚠️  Source verification warnings:'));
        for (const error of verification.errors) {
          console.log(chalk.yellow(`  • ${error}`));
        }
      } else {
        console.log(chalk.green('\n✓ Source structure verified'));
      }

      console.log(chalk.bold('\nNext steps:'));
      console.log(`  cd ${options.output}`);
      console.log('  pnpm install');
      console.log('  pnpm setup');
      console.log('');
    } catch (error) {
      spinner.fail('Download failed');
      console.error(chalk.red(`\nError: ${error}`));
      process.exitCode = 1;
    }
  });

program
  .command('delete')
  .description('Delete an Authrim environment and its resources')
  .option('--env <name>', 'Environment name to delete')
  .option('-y, --yes', 'Skip confirmation prompts (for CI)')
  .option('--no-workers', 'Keep Workers')
  .option('--no-d1', 'Keep D1 databases')
  .option('--no-kv', 'Keep KV namespaces')
  .option('--no-queues', 'Keep Queues')
  .option('--no-r2', 'Keep R2 buckets')
  .option(
    '--adopt-r2-ownership',
    'Adopt unrecorded R2 buckets verified by Setup ownership markers before deletion'
  )
  .option('--no-pages', 'Keep legacy Pages projects')
  .option('--all', 'Delete all resource types (default)')
  .action(deleteCommand);

program
  .command('info')
  .description('Display detailed information about Authrim resources')
  .option('--env <name>', 'Environment name')
  .option('--json', 'Output in JSON format (for scripting/CI)')
  .option('--d1', 'Show only D1 database information')
  .option('--workers', 'Show only Worker information')
  .action(infoCommand);

registerLocalCommands(program);
registerAwsCommands(program);
registerReplicationCommands(program);

function normalizePnpmScriptArgv(argv: string[]): string[] {
  const [, , commandName, firstCommandArg] = argv;
  if (!commandName || firstCommandArg !== '--') {
    return argv;
  }

  const commandExists = program.commands.some((command) => command.name() === commandName);
  if (!commandExists) {
    return argv;
  }

  return [...argv.slice(0, 3), ...argv.slice(4)];
}

// Every subcommand may render translated prompts. Init performs its own
// interactive locale selection, but deploy/update/status are commonly invoked
// in a fresh process and previously reached `t()` before any translations were
// loaded, causing raw keys such as `deploy.confirmStart` to be displayed.
await initI18n(process.env.AUTHRIM_LANG ?? detectSystemLocale());
// AUTHRIM_CLOUDFLARE_CLI=cf: mint the setup session token before a command and delete it after,
// also when the command ends with process.exit or an uncaught error (a synchronous delete on the
// process's exit; a run killed outright leaves it to expire and the next run cleans it up). The
// Web UI keeps it until the server shuts down. Nothing happens outside cf mode.
// Commands that never reach Cloudflare (local config, source download, local dev, AWS, the
// --dry-run plan of init) get no session, so they also run without a cf sign-in.
program.hook('preAction', async (_program, actionCommand) => {
  const { ensureCfSession, CfSessionError, commandUsesCloudflare, registerCfSessionExitRelease } =
    await import('./core/cf-session.js');
  const path: string[] = [];
  for (let command = actionCommand; command.parent; command = command.parent) {
    path.unshift(command.name());
  }
  if (!commandUsesCloudflare(path, actionCommand.opts())) return;
  // Before the mint: a refresh or a later mint is covered too, and it does nothing without one.
  registerCfSessionExitRelease();
  try {
    await ensureCfSession();
  } catch (error) {
    const { cfUnavailableGuidance } = await import('./core/cf-unavailable-guidance.js');
    const guidance = cfUnavailableGuidance({ error, locale: getLocale() });
    if (guidance) {
      console.error(`\n${guidance}\n`);
    } else {
      const message = error instanceof CfSessionError ? error.message : String(error);
      console.error(`Cloudflare sign-in (cf) failed: ${message}`);
    }
    process.exit(1);
  }
});
program.hook('postAction', async () => {
  const { releaseCfSession } = await import('./core/cf-session.js');
  await releaseCfSession();
});

program.parse(normalizePnpmScriptArgv(process.argv));
