/** Public OpenID4VP authorization request object fetched by wallet request_uri. */

import { isConfiguredShard, ShardConfigUnavailableError } from '../../utils/configured-shard';
import type { Context } from 'hono';
import {
  AR_ERROR_CODES,
  createErrorResponse,
  getLogger,
  getTenantIdFromContext,
} from '@authrim/ar-lib-core';
import type { Env, VPRequestState } from '../../types';
import { getVPRequestStoreById } from '../../utils/vp-request-sharding';

export async function vpRequestObjectRoute(c: Context<{ Bindings: Env }>): Promise<Response> {
  const log = getLogger(c).module('VC-VERIFIER');
  try {
    const requestId = c.req.param('id');
    if (!requestId) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'id' },
      });
    }
    const tenantId = getTenantIdFromContext(c);
    const { stub, resolution } = getVPRequestStoreById(c.env, requestId, tenantId);
    if (!(await isConfiguredShard(c.env, tenantId, resolution))) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }
    const response = await stub.fetch(
      new Request(
        `https://internal/get?id=${encodeURIComponent(requestId)}&tenant_id=${encodeURIComponent(tenantId)}`
      )
    );
    if (!response.ok) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    const request = (await response.json()) as VPRequestState;
    if (request.status !== 'pending' || request.expiresAt <= Date.now()) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');

    if (request.signedRequestObject) {
      let token = request.signedRequestObject;
      // OID4VP 1.0 §5.10: POST request_uri_method may supply wallet_nonce, which must be echoed
      // inside the signed Request Object JWT.
      if (c.req.method === 'POST' && request.requestObjectPayload) {
        const formData: Record<string, unknown> = await c.req.parseBody().catch(() => ({}));
        const walletNonce =
          typeof formData['wallet_nonce'] === 'string' && formData['wallet_nonce'].length > 0
            ? formData['wallet_nonce']
            : undefined;
        if (walletNonce) {
          const km = c.env.KEY_MANAGER.get(
            c.env.KEY_MANAGER.idFromName(`${tenantId}-v3`)
          ) as unknown as {
            signHaipLoginRequestRpc(payload: Record<string, unknown>): Promise<{ token: string }>;
          };
          const reSigned = await km.signHaipLoginRequestRpc({
            ...request.requestObjectPayload,
            wallet_nonce: walletNonce,
          });
          token = reSigned.token;
        }
      }
      return c.text(token, 200, {
        'Content-Type': 'application/oauth-authz-req+jwt',
      });
    }

    return c.json({
      response_type: 'vp_token',
      client_id: request.clientId,
      client_id_scheme: 'pre-registered',
      response_mode: request.responseMode,
      response_uri: request.responseUri,
      nonce: request.nonce,
      state: request.id,
      ...(request.presentationDefinition
        ? { presentation_definition: request.presentationDefinition }
        : {}),
      ...(request.dcqlQuery ? { dcql_query: request.dcqlQuery } : {}),
    });
  } catch (error) {
    log.error('VP request object retrieval failed', {}, error as Error);
    if (error instanceof ShardConfigUnavailableError) {
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
  }
}
