/** External identity providers on the tenant side: the Env their sign-in runs with, and the list. */
import type { DatabaseAdapter, Env, ExternalIdpHttpPort } from '@authrim/ar-lib-core';
import type { AwsExternalIdpOverlay } from '@authrim/ar-bridge/aws-external-idp';
import { emailDomainHashSecretOf, readExternalIdpTokenKey } from '../keys/external-idp-token-key';

export type { AwsExternalIdpOverlay };

/** The bridge entry's own key (`AWS_EXTERNAL_IDP_OVERLAY_KEY`), without loading the bridge. */
export const AWS_EXTERNAL_IDP_OVERLAY_KEY = 'AWS_EXTERNAL_IDP_OVERLAY';

export function createAwsExternalIdpOverlay(input: {
  /** The tenant's Env over the writer connections: sign-in creates accounts and links. */
  writerEnv(tenantEnv: Env): Env;
  provisioner: NonNullable<Env['EXTERNAL_IDP_ACCOUNT_PROVISIONER']>;
  http: ExternalIdpHttpPort;
}): AwsExternalIdpOverlay {
  return {
    async getExternalIdpEnv(tenantEnv) {
      const keys = tenantEnv.KEY_RUNTIME_PORTS;
      const tenantId = tenantEnv.DEFAULT_TENANT_ID;
      const key = keys && tenantId ? await readExternalIdpTokenKey(keys, tenantId) : undefined;
      return {
        ...input.writerEnv(tenantEnv),
        EXTERNAL_IDP_ACCOUNT_PROVISIONER: input.provisioner,
        EXTERNAL_IDP_HTTP_PORT: input.http,
        RP_TOKEN_ENCRYPTION_KEY: key,
        ...(key ? { EMAIL_DOMAIN_HASH_SECRET: emailDomainHashSecretOf(key) } : {}),
      };
    },
  };
}

/**
 * The tenant's provider list as `EXTERNAL_IDP`, which the login flow and the sign-in methods ask.
 * The bridge is loaded with the first question, not at start-up.
 */
export function createAwsExternalIdpListingFetcher(
  getEnv: () => Env,
  tenantId: string
): NonNullable<Env['EXTERNAL_IDP']> {
  let listing: Promise<NonNullable<Env['EXTERNAL_IDP']>> | undefined;
  return {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      listing ??= import('@authrim/ar-bridge/aws-external-idp').then((bridge) =>
        bridge.createAwsExternalIdpListing(getEnv, tenantId)
      );
      return (await listing).fetch(input, init);
    },
  } as unknown as NonNullable<Env['EXTERNAL_IDP']>;
}

/** One maintenance page; the next tick takes the rest. */
const STATE_PRUNE_LIMIT = 1_000;
/** A consumed state is kept this long, as the bridge's own clean-up keeps it. */
const CONSUMED_STATE_RETENTION_MS = 60 * 60 * 1_000;

/** Removes external sign-in states that expired or were consumed long enough ago; how many. */
export async function pruneExternalSignInStates(
  core: DatabaseAdapter,
  nowMs: number
): Promise<number> {
  const result = await core.execute(
    `DELETE FROM external_idp_auth_states
      WHERE id IN (
        SELECT id FROM external_idp_auth_states
         WHERE expires_at < ? OR (consumed_at IS NOT NULL AND consumed_at < ?)
         LIMIT ?
      )`,
    [nowMs, nowMs - CONSUMED_STATE_RETENTION_MS, STATE_PRUNE_LIMIT]
  );
  return result.rowsAffected;
}
