/**
 * Issuer CRL Endpoint
 *
 * GET /vci/crl
 *
 * Serves an X.509 v2 Certificate Revocation List (RFC 5280) signed by the
 * configured VC issuing CA. Required by ISO/IEC 18013-5 Table B.3 for mdoc
 * Document Signer certificate revocation checking.
 */

import type { Context } from 'hono';
import { createErrorResponse, AR_ERROR_CODES } from '@authrim/ar-lib-core';
import type { Env } from '../../types';
import { buildIssuerCrlDer } from '../services/issuer-ca';

export async function issuerCrlRoute(c: Context<{ Bindings: Env }>): Promise<Response> {
  const crlDer = await buildIssuerCrlDer(c.env);
  if (!crlDer) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
  }
  return new Response(new Uint8Array(crlDer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pkix-crl',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}
