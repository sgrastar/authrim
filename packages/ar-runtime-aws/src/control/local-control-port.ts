import {
  assertControlPlaneRecordIsSecretFree,
  readReleaseMigrationRolloutStatus,
  resolveAdminApiMode,
  type ControlReadPort,
  type ControlReleaseRolloutStatus,
  type Env,
} from '@authrim/ar-lib-core';

/** The environment id pattern Control's RPC entry accepts from its callers. */
const ENVIRONMENT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;

export interface LocalControlReadPort {
  getReleaseMigrationRolloutStatus(): Promise<ControlReleaseRolloutStatus>;
}

/**
 * The in-process Control read surface for an AWS composition root, which will pass it where the
 * Cloudflare runtime binds `env.CONTROL`. It is never exposed over HTTP and issues no writes.
 */
export function createLocalControlReadPort(options: {
  database: ControlReadPort;
  environmentId: string;
}): LocalControlReadPort {
  const { database, environmentId } = options;
  if (typeof environmentId !== 'string' || !ENVIRONMENT_ID_PATTERN.test(environmentId)) {
    throw new Error('local_control_environment_id_invalid');
  }
  return {
    async getReleaseMigrationRolloutStatus() {
      const result = await readReleaseMigrationRolloutStatus(database, environmentId);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    },
  };
}

/** A Control database with no rollout recorded: every read finds nothing. */
const EMPTY_CONTROL_DATABASE: ControlReadPort = {
  queryOne: () => Promise.resolve(null),
  query: () => Promise.resolve([]),
};

/**
 * The Control read surface for a deployment that has no Control database yet. It answers what the
 * shared read answers for empty rollout tables: no release is being rolled out.
 *
 * That answer lets administrative writes through the release rollout fence, so it is only safe
 * where the Admin API takes no writes at all. It can therefore only be built for a read-only
 * deployment (`ADMIN_API_MODE=read_only`); anywhere else it throws, and the composition must use
 * `createLocalControlReadPort` over a real Control database.
 */
export function createNoRolloutControlReadPort(options: {
  env: Pick<Env, 'ADMIN_API_MODE'>;
}): LocalControlReadPort {
  if (resolveAdminApiMode(options.env) !== 'read_only') {
    throw new Error('local_control_no_rollout_requires_read_only_admin_api');
  }
  return {
    // The environment id only selects rows, and there are none to select.
    getReleaseMigrationRolloutStatus: () =>
      readReleaseMigrationRolloutStatus(EMPTY_CONTROL_DATABASE, 'no-control-database'),
  };
}
