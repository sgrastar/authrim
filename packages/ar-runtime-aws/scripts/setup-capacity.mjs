/**
 * The capacity a guided new environment gets from its RDS PostgreSQL class: how many requests the
 * serving function runs at once, the API throttle and the concurrency of the two UI functions.
 * The database's connection limit is what bounds all of them, so they are derived from one choice.
 *
 * Aurora (`aurora-postgresql`) is not covered: its limit follows its ACU range, not an instance
 * class, so a guided Aurora environment writes none of these parameters and keeps the template
 * defaults.
 */
import { AwsSetupError } from './setup-aws-cli.mjs';

const GIB = 1024 ** 3;

/** Supported classes with their nominal memory in bytes. */
export const DATABASE_CLASS_MEMORY = Object.freeze({
  'db.t4g.micro': GIB,
  'db.t4g.small': 2 * GIB,
  'db.t4g.medium': 4 * GIB,
  'db.t4g.large': 8 * GIB,
});
export const DEFAULT_DATABASE_CLASS = 'db.t4g.small';

/** Connections one serving instance holds at most (the runtime's per-instance budget). */
export const SERVING_INSTANCE_CONNECTIONS = 8;
/** The scheduled admin task, one instance. */
export const ADMIN_TASK_CONNECTIONS = 12;
/** The database job function, one instance. */
export const DATABASE_JOB_CONNECTIONS = 11;
/** Left free for an operator session and the service's own maintenance. */
export const CONNECTION_HEADROOM = 10;
/**
 * The share of the nominal `memory / 9531392` connection limit planned for. The service takes its
 * own overhead out of the memory figure, and on the smallest class memory runs out before the
 * connection count does.
 */
export const USABLE_CONNECTION_SHARE = 0.55;

/** The formula RDS uses for PostgreSQL's default `max_connections`. */
const BYTES_PER_CONNECTION = 9_531_392;
/** The workload template's MaxValue for ReservedConcurrency. */
const MAX_SERVING_CONCURRENCY = 100;

export function capacityFor(databaseClass) {
  if (!Object.hasOwn(DATABASE_CLASS_MEMORY, databaseClass))
    throw new AwsSetupError('aws_setup_database_class_unsupported');
  const reserved = ADMIN_TASK_CONNECTIONS + DATABASE_JOB_CONNECTIONS + CONNECTION_HEADROOM;
  const nominalMaxConnections = Math.floor(
    DATABASE_CLASS_MEMORY[databaseClass] / BYTES_PER_CONNECTION
  );
  const plannedConnections = Math.floor(USABLE_CONNECTION_SHARE * nominalMaxConnections);
  const servingConcurrency = Math.min(
    MAX_SERVING_CONCURRENCY,
    Math.max(1, Math.floor((plannedConnections - reserved) / SERVING_INSTANCE_CONNECTIONS))
  );
  return {
    databaseClass,
    nominalMaxConnections,
    plannedConnections,
    servingConcurrency,
    apiRateLimit: 2 * servingConcurrency,
    // A console page load sends about ten requests at once.
    apiBurstLimit: Math.max(10, 2 * servingConcurrency),
    // The UI functions open no database connections; 20 is their templates' default.
    uiConcurrency: Math.min(20, Math.max(5, 2 * servingConcurrency)),
    worstCaseConnections: SERVING_INSTANCE_CONNECTIONS * servingConcurrency + reserved,
  };
}
