import {
  createAwsSdkAssetReader,
  loadAwsFreshEnvironmentDeployment,
  loadAwsSamlDeployment,
} from './startup/aws-assets';
import {
  parseAwsFreshEnvironmentLocation,
  parseAwsSamlDeploymentLocation,
} from './startup/deployment-config';
import { createLazyAwsSamlLambdaHandler } from './startup/lazy-lambda-handler';
import {
  createReplicatedAwsSamlLambdaHandler,
  hasReplicationDiscoveryConfiguration,
} from './startup/replicated-lambda-handler';

const reader = createAwsSdkAssetReader(process.env.AWS_REGION);
// AUTHRIM_AWS_DEPLOYMENT_KIND set: a fresh environment (console only). Any value other than
// `fresh_environment`, an issuer origin or a replication configuration beside it is refused when
// the first request loads the deployment; the restored-tenant parser refuses the variable too.
const lambda =
  process.env.AUTHRIM_AWS_DEPLOYMENT_KIND !== undefined
    ? createLazyAwsSamlLambdaHandler({
        async loadTenants() {
          if (hasReplicationDiscoveryConfiguration(process.env))
            throw new Error('aws_deployment_config_invalid');
          const loaded = await loadAwsFreshEnvironmentDeployment({
            location: parseAwsFreshEnvironmentLocation(process.env),
            reader,
          });
          return { tenants: [], platformAdmin: loaded.platformAdmin, close: () => loaded.close() };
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

/** API Gateway HTTP API v2 entrypoint; no migrations, imports, or Cloudflare calls. */
export const handler = lambda.handler;
