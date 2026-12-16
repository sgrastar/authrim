import { runSamlDrCoveredOperation } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { type AccountDirectoryPublishResult, type Env } from '@authrim/ar-lib-core';
import {
  runAccountDirectoryPublication,
  runAccountDirectoryRemoval,
} from './account-directory-service';
import { accountStoreResolverFromEnv } from './account-store-resolver';

export interface AccountDirectoryRpcProps {
  caller: 'ar-management';
  environmentId: string;
  audience: 'authrim-account-directory-v1';
}

function authorized(props: AccountDirectoryRpcProps, env: Env): string {
  const environmentId = env.AUTHRIM_ENVIRONMENT_NAME;
  if (
    props?.caller !== 'ar-management' ||
    props.audience !== 'authrim-account-directory-v1' ||
    typeof environmentId !== 'string' ||
    props.environmentId !== environmentId ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(environmentId)
  ) {
    throw new Error('account_directory_rpc_caller_unauthorized');
  }
  return environmentId;
}

export class AccountDirectoryEntrypoint extends WorkerEntrypoint<Env, AccountDirectoryRpcProps> {
  async publishAccountDirectory(input: unknown): Promise<AccountDirectoryPublishResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      runAccountDirectoryPublication(
        {
          env,
          resolver: accountStoreResolverFromEnv(env),
          authorize: () => authorized(this.ctx.props, env),
        },
        input
      )
    );
  }

  async removeAccountDirectory(input: unknown): Promise<AccountDirectoryPublishResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      runAccountDirectoryRemoval(
        {
          env,
          resolver: accountStoreResolverFromEnv(env),
          authorize: () => authorized(this.ctx.props, env),
        },
        input
      )
    );
  }
}
