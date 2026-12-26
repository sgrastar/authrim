import { runSamlDrCoveredOperation } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { WorkerEntrypoint } from 'cloudflare:workers';
import type {
  AuthAccountProvisioningResult,
  AuthAccountProvisioningStatusResult,
  AuthPasskeyRoutePublicationResult,
  AuthDirectoryRoutePublicationResult,
  AuthDidRoutePublicationResult,
  AuthAccountEmailVerificationResult,
  ExternalIdpRoutePublicationResult,
  ExternalIdpRouteRemovalResult,
  ExternalIdpPiiSourceShard,
  Env,
} from '@authrim/ar-lib-core';
import type { AccountDirectoryRpcProps } from './account-directory-entrypoint';
import type { PasskeyRouteOutboxInput } from './passkey-route-publication';
import {
  runGetAuthAccountProvisioningStatus,
  runPrepareAuthPasskeyRoute,
  runProvisionAuthAccount,
  runPublishAuthDidRoute,
  runPublishAuthDirectoryRoute,
  runPublishAuthPasskeyRoute,
  runVerifyAuthAccountEmail,
  writeExternalIdentityAuthority,
} from './auth-account-provisioning-core';
import {
  runGetExternalIdpAccountProvisioningStatus,
  runGetExternalIdpRouteRemovalStatus,
  runListExternalIdpPiiSourceShards,
  runProvisionExternalIdpAccount,
  runPublishExternalIdpRoute,
  runRemoveExternalIdpRoute,
} from './external-idp-account-provisioning-core';

export { writeExternalIdentityAuthority };

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;

export interface AuthAccountProvisioningRpcProps {
  caller: 'ar-auth';
  environmentId: string;
  audience: 'authrim-auth-account-provisioning-v1';
}

export interface ExternalIdpAccountProvisioningRpcProps {
  caller: 'ar-bridge';
  environmentId: string;
  audience: 'authrim-external-idp-account-provisioning-v1';
}

export interface SamlAccountProvisioningRpcProps {
  caller: 'ar-saml';
  environmentId: string;
  audience: 'authrim-saml-account-provisioning-v1';
}

interface ManagementInternalExports {
  AccountDirectoryEntrypoint(options: {
    props: AccountDirectoryRpcProps;
  }): NonNullable<Env['ACCOUNT_DIRECTORY']>;
}

function authorized(
  props:
    | AuthAccountProvisioningRpcProps
    | ExternalIdpAccountProvisioningRpcProps
    | SamlAccountProvisioningRpcProps,
  env: Env,
  options: { authOnly?: boolean } = {}
): string {
  const environmentId = env.AUTHRIM_ENVIRONMENT_NAME;
  if (
    !(
      (props?.caller === 'ar-auth' && props.audience === 'authrim-auth-account-provisioning-v1') ||
      (!options.authOnly &&
        props?.caller === 'ar-saml' &&
        props.audience === 'authrim-saml-account-provisioning-v1')
    ) ||
    typeof environmentId !== 'string' ||
    !SAFE_ID.test(environmentId) ||
    props.environmentId !== environmentId
  ) {
    throw new Error('auth_account_provisioning_rpc_caller_unauthorized');
  }
  return environmentId;
}

function authorizedExternalIdp(
  props:
    | AuthAccountProvisioningRpcProps
    | ExternalIdpAccountProvisioningRpcProps
    | SamlAccountProvisioningRpcProps,
  env: Env
): string {
  const environmentId = env.AUTHRIM_ENVIRONMENT_NAME;
  if (
    !(
      (props?.caller === 'ar-bridge' &&
        props.audience === 'authrim-external-idp-account-provisioning-v1') ||
      (props?.caller === 'ar-saml' && props.audience === 'authrim-saml-account-provisioning-v1')
    ) ||
    typeof environmentId !== 'string' ||
    !SAFE_ID.test(environmentId) ||
    props.environmentId !== environmentId
  ) {
    throw new Error('external_idp_account_provisioning_rpc_caller_unauthorized');
  }
  return environmentId;
}

function internalDirectoryBinding(
  context: { exports?: Partial<ManagementInternalExports> },
  environmentId: string
): NonNullable<Env['ACCOUNT_DIRECTORY']> {
  const exports = context.exports;
  if (typeof exports?.AccountDirectoryEntrypoint !== 'function') {
    throw new Error('auth_account_provisioning_directory_unavailable');
  }
  return exports.AccountDirectoryEntrypoint({
    props: {
      caller: 'ar-management',
      environmentId,
      audience: 'authrim-account-directory-v1',
    },
  });
}

export class AuthAccountProvisioningEntrypoint extends WorkerEntrypoint<
  Env,
  | AuthAccountProvisioningRpcProps
  | ExternalIdpAccountProvisioningRpcProps
  | SamlAccountProvisioningRpcProps
> {
  async listExternalIdpPiiSourceShards(input: unknown): Promise<ExternalIdpPiiSourceShard[]> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#listExternalIdpPiiSourceShards(input, env)
    );
  }

  async #listExternalIdpPiiSourceShards(
    input: unknown,
    env: Env
  ): Promise<ExternalIdpPiiSourceShard[]> {
    return runListExternalIdpPiiSourceShards(env, input, () => {
      authorizedExternalIdp(this.ctx.props, env);
    });
  }

  async getExternalIdpRouteRemovalStatus(input: unknown): Promise<ExternalIdpRouteRemovalResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#getExternalIdpRouteRemovalStatus(input, env)
    );
  }

  async #getExternalIdpRouteRemovalStatus(
    input: unknown,
    env: Env
  ): Promise<ExternalIdpRouteRemovalResult> {
    return runGetExternalIdpRouteRemovalStatus(env, input, () => {
      authorizedExternalIdp(this.ctx.props, env);
    });
  }

  async removeExternalIdpRoute(input: unknown): Promise<ExternalIdpRouteRemovalResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#removeExternalIdpRoute(input, env)
    );
  }

  async #removeExternalIdpRoute(input: unknown, env: Env): Promise<ExternalIdpRouteRemovalResult> {
    return runRemoveExternalIdpRoute(env, input, () => {
      authorizedExternalIdp(this.ctx.props, env);
    });
  }

  async publishExternalIdpRoute(input: unknown): Promise<ExternalIdpRoutePublicationResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#publishExternalIdpRoute(input, env)
    );
  }

  async #publishExternalIdpRoute(
    input: unknown,
    env: Env
  ): Promise<ExternalIdpRoutePublicationResult> {
    let environmentId = '';
    return runPublishExternalIdpRoute(
      env,
      () => internalDirectoryBinding(this.ctx, environmentId),
      input,
      () => {
        environmentId = authorizedExternalIdp(this.ctx.props, env);
      }
    );
  }

  async publishAuthPasskeyRoute(input: unknown): Promise<AuthPasskeyRoutePublicationResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#publishAuthPasskeyRoute(input, env)
    );
  }

  async #publishAuthPasskeyRoute(
    input: unknown,
    env: Env
  ): Promise<AuthPasskeyRoutePublicationResult> {
    let environmentId = '';
    return runPublishAuthPasskeyRoute(
      env,
      () => internalDirectoryBinding(this.ctx, environmentId),
      input,
      () => {
        environmentId = authorized(this.ctx.props, env);
      }
    );
  }

  async prepareAuthPasskeyRoute(input: unknown): Promise<PasskeyRouteOutboxInput> {
    return runPrepareAuthPasskeyRoute(this.env, input, () => {
      authorized(this.ctx.props, this.env);
    });
  }

  async publishAuthDirectoryRoute(input: unknown): Promise<AuthDirectoryRoutePublicationResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#publishAuthDirectoryRoute(input, env)
    );
  }

  async #publishAuthDirectoryRoute(
    input: unknown,
    env: Env
  ): Promise<AuthDirectoryRoutePublicationResult> {
    let environmentId = '';
    return runPublishAuthDirectoryRoute(
      env,
      () => internalDirectoryBinding(this.ctx, environmentId),
      input,
      () => {
        environmentId = authorized(this.ctx.props, env);
      }
    );
  }

  async publishAuthDidRoute(input: unknown): Promise<AuthDidRoutePublicationResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#publishAuthDidRoute(input, env)
    );
  }

  async #publishAuthDidRoute(input: unknown, env: Env): Promise<AuthDidRoutePublicationResult> {
    let environmentId = '';
    return runPublishAuthDidRoute(
      env,
      () => internalDirectoryBinding(this.ctx, environmentId),
      input,
      () => {
        environmentId = authorized(this.ctx.props, env, { authOnly: true });
      }
    );
  }

  async verifyAuthAccountEmail(input: unknown): Promise<AuthAccountEmailVerificationResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#verifyAuthAccountEmail(input, env)
    );
  }

  async #verifyAuthAccountEmail(
    input: unknown,
    env: Env
  ): Promise<AuthAccountEmailVerificationResult> {
    let environmentId = '';
    return runVerifyAuthAccountEmail(
      env,
      () => internalDirectoryBinding(this.ctx, environmentId),
      input,
      () => {
        environmentId = authorized(this.ctx.props, env, { authOnly: true });
      }
    );
  }

  async getAuthAccountProvisioningStatus(
    input: unknown
  ): Promise<AuthAccountProvisioningStatusResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#getAuthAccountProvisioningStatus(input, env)
    );
  }

  async #getAuthAccountProvisioningStatus(
    input: unknown,
    env: Env
  ): Promise<AuthAccountProvisioningStatusResult> {
    return runGetAuthAccountProvisioningStatus(env, input, () => {
      authorized(this.ctx.props, env);
    });
  }

  async provisionAuthAccount(input: unknown): Promise<AuthAccountProvisioningResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#provisionAuthAccount(input, env)
    );
  }

  async #provisionAuthAccount(input: unknown, env: Env): Promise<AuthAccountProvisioningResult> {
    let environmentId = '';
    return runProvisionAuthAccount(
      env,
      () => internalDirectoryBinding(this.ctx, environmentId),
      input,
      () => {
        environmentId = authorized(this.ctx.props, env);
      }
    );
  }

  async provisionExternalIdpAccount(input: unknown): Promise<AuthAccountProvisioningResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#provisionExternalIdpAccount(input, env)
    );
  }

  async #provisionExternalIdpAccount(
    input: unknown,
    env: Env
  ): Promise<AuthAccountProvisioningResult> {
    let environmentId = '';
    return runProvisionExternalIdpAccount(
      env,
      () => internalDirectoryBinding(this.ctx, environmentId),
      input,
      () => {
        environmentId = authorizedExternalIdp(this.ctx.props, env);
      }
    );
  }

  async getExternalIdpAccountProvisioningStatus(
    input: unknown
  ): Promise<AuthAccountProvisioningStatusResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#getExternalIdpAccountProvisioningStatus(input, env)
    );
  }

  async #getExternalIdpAccountProvisioningStatus(
    input: unknown,
    env: Env
  ): Promise<AuthAccountProvisioningStatusResult> {
    return runGetExternalIdpAccountProvisioningStatus(env, input, () => {
      authorizedExternalIdp(this.ctx.props, env);
    });
  }
}
