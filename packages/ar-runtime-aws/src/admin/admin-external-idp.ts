/** Provider administration (`EXTERNAL_IDP_ADMIN_LOCAL`): the bridge's admin handlers, in-process. */
import type {
  DatabaseAdapter,
  ExternalIdpAdminLocalPort,
  ExternalIdpHttpPort,
} from '@authrim/ar-lib-core';
import type { KeyStateDataKeyPort } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import { ensureExternalIdpTokenKey } from '../keys/external-idp-token-key';
import { logRequestFailure } from '../logging/diagnostics';

/** What seals or opens a provider's secret. */
const NEEDS_KEY: ReadonlySet<string> = new Set(['POST', 'PUT']);

export function createAwsExternalIdpAdmin(input: {
  core: DatabaseAdapter;
  dataKeys: KeyStateDataKeyPort;
  http: ExternalIdpHttpPort;
}): ExternalIdpAdminLocalPort {
  return {
    async handle(request, { env, tenantId, adminAuth }) {
      let key: string | undefined;
      if (NEEDS_KEY.has(request.method)) {
        try {
          key = await ensureExternalIdpTokenKey({
            core: input.core,
            dataKeys: input.dataKeys,
            tenantId,
          });
        } catch (error) {
          logRequestFailure(
            'authrim.aws_admin_request_failure',
            'external_idp_key',
            tenantId,
            error
          );
          // The answer a deployment without the bridge gives: the cause is in the log only.
          return Response.json(
            {
              error: 'service_unavailable',
              message: 'The key that protects provider secrets could not be read.',
            },
            { status: 503 }
          );
        }
      }
      const { fetchAwsExternalIdpAdmin } =
        await import('@authrim/ar-bridge/aws-external-idp-admin');
      return fetchAwsExternalIdpAdmin(request, {
        env: { ...env, EXTERNAL_IDP_HTTP_PORT: input.http, RP_TOKEN_ENCRYPTION_KEY: key },
        tenantId,
        adminAuth,
      });
    },
  };
}
