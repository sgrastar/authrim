/**
 * The egress relay of a new environment (deploy/egress-relay.yaml): one small function outside the
 * VPC that sends the serving function's requests to external identity providers, and the private
 * Lambda endpoint it is called through. Every new environment has it; there is no switch.
 *
 * Its stack is created by the bootstrap administrator, so that no deployment role can change the
 * one function that has internet access.
 */

/** The stack's key in a config's `stacks` and a plan's `templates`; its stage is `relay`. */
export const EGRESS_RELAY_STACK = 'egressRelay';
export const EGRESS_RELAY_STAGE = 'relay';
export const EGRESS_RELAY_TEMPLATE = 'egress-relay.yaml';
export const EGRESS_RELAY_FUNCTION_OUTPUT = 'EgressRelayFunctionArn';
export const EGRESS_RELAY_ENDPOINT_OUTPUT = 'LambdaEndpointSecurityGroupId';

/** An environment configured before the relay existed: no update path (new environments only). */
export const ENVIRONMENT_PREDATES_EGRESS_RELAY = 'aws_setup_environment_predates_egress_relay';

/** The workload template's default, for an environment whose configuration names no concurrency. */
const DEFAULT_SERVING_CONCURRENCY = 2;
/** Room for a few sign-ins at once in the smallest environments; idle concurrency costs nothing. */
const MIN_RELAY_CONCURRENCY = 5;

/** Whether the configured environment has a relay; false only for one older than the relay. */
export const hasEgressRelay = (config) => config.stacks?.[EGRESS_RELAY_STACK] !== undefined;

/**
 * A serving instance handles one request at a time and waits for each relayed one, so a relay with
 * the serving function's concurrency never refuses a call for lack of it.
 */
export function egressRelayConcurrency(config) {
  const serving = Number(
    config.stacks.workload.parameters?.ReservedConcurrency ?? DEFAULT_SERVING_CONCURRENCY
  );
  return String(Math.max(MIN_RELAY_CONCURRENCY, serving));
}

/** Database bootstrap stack parameters: the job may enable a tenant with external providers. */
export const egressRelayDatabaseParameters = (config) =>
  hasEgressRelay(config) ? { EgressRelay: 'enabled' } : {};

/** The maintenance function's resulting environment, as the template sets it. */
export const egressRelayJobEnvironment = (config) =>
  hasEgressRelay(config) ? { AUTHRIM_AWS_EGRESS_RELAY: 'enabled' } : {};

/**
 * Parameters of both the roles stack at `runtime-bind` and the workload stack: the function the
 * serving role may invoke and the endpoint group it is reached through. `output` reads one of the
 * relay stack's outputs; it is called only when the environment has a relay.
 */
export const egressRelayServingParameters = (config, output) =>
  hasEgressRelay(config)
    ? {
        EgressRelayFunctionArn: output(EGRESS_RELAY_FUNCTION_OUTPUT),
        LambdaEndpointSecurityGroupId: output(EGRESS_RELAY_ENDPOINT_OUTPUT),
      }
    : {};
