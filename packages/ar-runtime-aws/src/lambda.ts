import {
  createAwsSdkAssetReader,
  loadAwsFreshEnvironmentDeployment,
  loadAwsSamlDeployment,
} from './startup/aws-assets';
import {
  parseAwsEgressRelayFunctionArn,
  parseAwsFreshEnvironmentLocation,
  parseAwsSamlDeploymentLocation,
} from './startup/deployment-config';
import { createEgressRelayInvoker, createEgressRelayLambdaClient } from './egress/relay-invoker';
import { withRequestDeadline } from './egress/request-deadline';
import { createLazyAwsSamlLambdaHandler } from './startup/lazy-lambda-handler';
import { loadAwsFreshEnvironment } from './startup/load-fresh-environment';
import {
  createAwsAdminTaskDatabase,
  createAwsAdminTaskHandler,
  createAwsAdminTaskStateDb,
  createAwsLambdaEntry,
} from './admin/admin-task';
import { parseAwsLogArchiveConfigFromEnv } from './logging/aws-log-archive';
import { applyServingApplicationLogLevel } from './logging/application-log-level';
import { withAwsRequestLog } from './logging/request-log';
import {
  createReplicatedAwsSamlLambdaHandler,
  hasReplicationDiscoveryConfiguration,
} from './startup/replicated-lambda-handler';

const reader = createAwsSdkAssetReader(process.env.AWS_REGION);

/** The API function's handler (API Gateway HTTP API v2 events only). */
function apiHandler() {
  // The function's own log filter admits the request line's level, so the application logger is
  // held at its level here. The admin task function keeps the logger's default.
  applyServingApplicationLogLevel({ LOG_LEVEL: process.env.LOG_LEVEL });
  // AUTHRIM_AWS_DEPLOYMENT_KIND set: a fresh environment (the console, and the tenant runtime when
  // its manifest has the `oidc` block). Any value other than
  // `fresh_environment`, an issuer origin or a replication configuration beside it is refused when
  // the first request loads the deployment; the restored-tenant parser refuses the variable too.
  const lambda =
    process.env.AUTHRIM_AWS_DEPLOYMENT_KIND !== undefined
      ? createLazyAwsSamlLambdaHandler({
          async loadTenants() {
            if (hasReplicationDiscoveryConfiguration(process.env))
              throw new Error('aws_deployment_config_invalid');
            const location = parseAwsFreshEnvironmentLocation(process.env);
            const logArchive = parseAwsLogArchiveConfigFromEnv(process.env, {
              accountId: location.bucketOwner,
              region: location.region,
            });
            const relayArn = parseAwsEgressRelayFunctionArn(process.env, location);
            const loaded = await loadAwsFreshEnvironmentDeployment({
              location,
              reader,
              ...(logArchive ? { logArchive } : {}),
              ...(relayArn === undefined
                ? {}
                : {
                    loadEnvironment: (input) =>
                      loadAwsFreshEnvironment(input, {
                        externalIdpRelay: createEgressRelayInvoker(
                          relayArn,
                          createEgressRelayLambdaClient(location.region)
                        ),
                      }),
                  }),
            });
            return {
              tenants: loaded.tenant ? [loaded.tenant] : [],
              platformAdmin: loaded.platformAdmin,
              ...(loaded.freshIngress ? { freshIngress: loaded.freshIngress } : {}),
              close: () => loaded.close(),
            };
          },
        })
      : hasReplicationDiscoveryConfiguration(process.env)
        ? createReplicatedAwsSamlLambdaHandler({ environment: process.env, reader })
        : createLazyAwsSamlLambdaHandler({
            async loadTenants() {
              const loaded = await loadAwsSamlDeployment({
                location: parseAwsSamlDeploymentLocation(process.env),
                reader,
                startupReadiness: 'serving',
              });
              return { tenants: [loaded.runtime], close: () => loaded.close() };
            },
          });
  return withAwsRequestLog(withRequestDeadline(lambda.handler));
}

/**
 * The admin task function's handler: the fresh environment's deployment is loaded for each tick,
 * every connection bounded per statement, and closed after it.
 */
function adminTaskHandler() {
  return createAwsAdminTaskHandler({
    deploymentKind: process.env.AUTHRIM_AWS_DEPLOYMENT_KIND,
    async load() {
      if (hasReplicationDiscoveryConfiguration(process.env))
        throw new Error('aws_deployment_config_invalid');
      const location = parseAwsFreshEnvironmentLocation(process.env);
      const logArchive = parseAwsLogArchiveConfigFromEnv(process.env, {
        accountId: location.bucketOwner,
        region: location.region,
      });
      const loaded = await loadAwsFreshEnvironmentDeployment({
        location,
        reader,
        ...(logArchive ? { logArchive } : {}),
        maintenanceTaskMode: true,
        loadEnvironment: (input) =>
          loadAwsFreshEnvironment(input, {
            createDatabase: createAwsAdminTaskDatabase,
            createStateDb: createAwsAdminTaskStateDb,
            // The admin task serves no tenant request.
            withoutTenant: true,
          }),
      });
      if (!loaded.transientState) {
        await loaded.close();
        throw new Error('aws_admin_task_state_unavailable');
      }
      return {
        tenantId: loaded.platformAdmin.tenantId,
        admin: loaded.platformAdmin.admin,
        state: loaded.transientState,
        ...(loaded.stateSweep ? { stateSweep: loaded.stateSweep } : {}),
        ...(loaded.platformMaintenance ? { platformMaintenance: loaded.platformMaintenance } : {}),
        close: () => loaded.close(),
      };
    },
  });
}

/**
 * API Gateway HTTP API v2 entrypoint (no migrations, imports, or Cloudflare calls), or, where
 * `AUTHRIM_AWS_TASK_FUNCTION=admin-task`, the admin task function's (the schedule's one event).
 */
export const handler = createAwsLambdaEntry({
  taskFunction: process.env.AUTHRIM_AWS_TASK_FUNCTION,
  api: apiHandler,
  task: adminTaskHandler,
});
