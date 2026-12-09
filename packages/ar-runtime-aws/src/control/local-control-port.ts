import {
  assertControlPlaneRecordIsSecretFree,
  readReleaseMigrationRolloutStatus,
  type ControlReadPort,
  type ControlReleaseRolloutStatus,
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
