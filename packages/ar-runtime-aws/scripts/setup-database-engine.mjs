import { AwsSetupError } from './setup-aws-cli.mjs';

/**
 * The database engine of the full setup. `postgresql` is the single RDS instance and adds no
 * foundation parameter, so its plans stay byte-identical. `aurora-postgresql` is one Aurora
 * cluster with one Serverless v2 writer. Aurora DSQL is named but refused: only its probe exists.
 */
export const SETUP_DATABASE_ENGINES = Object.freeze(['postgresql', 'aurora-postgresql']);
const UNSUPPORTED = ['aurora-dsql'];
/** Cheapest test default: auto-pause at 0 ACUs (Aurora PostgreSQL 17.4+), at most 2 ACUs. */
export const AURORA_CAPACITY_DEFAULTS = Object.freeze({ minCapacity: 0, maxCapacity: 2 });
// CloudFormation's ServerlessV2ScalingConfiguration reference caps MaxCapacity at 128.
const MAX_ACU = 128;
const AURORA_PARAMETERS = ['DatabaseEngine', 'AuroraMinCapacity', 'AuroraMaxCapacity'];
const INSTANCE_PARAMETERS = ['DatabaseInstanceClass', 'AllocatedStorageGiB'];

const unsupported = (engine) => {
  throw new AwsSetupError(`aws_setup_database_engine_unsupported:${engine}`);
};
const capacityInvalid = () => {
  throw new AwsSetupError('aws_setup_database_capacity_invalid');
};

/** Half-step ACU values in [low, MAX_ACU], written as the plan stores them ('0', '0.5', '2'). */
function capacity(value, low) {
  if (typeof value !== 'number' || !Number.isFinite(value)) capacityInvalid();
  if (value < low || value > MAX_ACU || !Number.isInteger(value * 2)) capacityInvalid();
  return String(value);
}
function capacityRange(min, max) {
  const range = { min: capacity(min, 0), max: capacity(max, 1) };
  if (max < min) capacityInvalid();
  return range;
}

/** The foundation parameters a setup input's engine selection adds (none for `postgresql`). */
export function databaseEngineInputParameters(database, aurora, invalid) {
  if (UNSUPPORTED.includes(database)) unsupported(database);
  if (!SETUP_DATABASE_ENGINES.includes(database)) invalid();
  if (database === 'postgresql') {
    if (aurora !== undefined) invalid();
    return {};
  }
  if (aurora === undefined) aurora = {};
  if (
    !aurora ||
    Object.getPrototypeOf(aurora) !== Object.prototype ||
    Object.keys(aurora).some((key) => !['minCapacity', 'maxCapacity'].includes(key))
  )
    capacityInvalid();
  const { min, max } = capacityRange(
    aurora.minCapacity ?? AURORA_CAPACITY_DEFAULTS.minCapacity,
    aurora.maxCapacity ?? AURORA_CAPACITY_DEFAULTS.maxCapacity
  );
  return { DatabaseEngine: database, AuroraMinCapacity: min, AuroraMaxCapacity: max };
}

/** Checks a plan's foundation engine parameters; returns the engine. */
export function normalizeDatabaseEngineParameters(parameters = {}, invalid) {
  const engine = parameters.DatabaseEngine;
  if (engine === undefined) {
    if (AURORA_PARAMETERS.some((key) => Object.hasOwn(parameters, key))) invalid();
    return 'postgresql';
  }
  if (UNSUPPORTED.includes(engine)) unsupported(engine);
  // `postgresql` is spelled by absence, so that its plans keep their bytes.
  if (engine !== 'aurora-postgresql') invalid();
  // Instance-only parameters would be silently ignored by the Aurora variant.
  if (INSTANCE_PARAMETERS.some((key) => Object.hasOwn(parameters, key))) invalid();
  const number = (text) =>
    typeof text === 'string' && /^(?:0|[1-9][0-9]{0,2})(?:\.5)?$/u.test(text)
      ? Number(text)
      : capacityInvalid();
  const min = number(parameters.AuroraMinCapacity);
  const max = number(parameters.AuroraMaxCapacity);
  capacityRange(min, max);
  return engine;
}
