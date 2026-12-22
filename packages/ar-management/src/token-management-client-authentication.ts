import type { Context } from 'hono';
import type { ClientMetadata, Env } from '@authrim/ar-lib-core';
import {
  AR_ERROR_CODES,
  clientAuthenticationSurfaceRefusal,
  createAuthContextFromHono,
  createErrorResponse,
  getClientCached,
  getLogger,
  getTenantIdFromContext,
  parseOAuthClientAuthenticationParams,
  validateClientAssertion,
  validateClientId,
  validateRegisteredClientAuthenticationMethod,
  verifyClientSecretHash,
} from '@authrim/ar-lib-core';
import { getRequestAwareIssuerUrl } from './request-issuer';

const JWT_BEARER = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

/**
 * Client authentication at the token management endpoints (revocation, batch revocation,
 * introspection), the same way the token endpoint authenticates a client:
 *
 * - the client must exist and be enabled;
 * - one method only, and the one the client is registered with (a secret left on a
 *   `private_key_jwt` client does not authenticate it; a `client_secret_basic` client cannot send
 *   its secret in the body; `client_secret_jwt` never authenticates, because only a hash of the
 *   secret is stored);
 * - a client whose authentication needs something the runtime's declared surface does not mount
 *   (mutual TLS, keys at a `jwks_uri`) is refused by that name before any credential is checked
 *   (no refusal where no surface is declared);
 * - a wallet client is authenticated by its attestation, which these endpoints do not verify;
 * - a public client is accepted only where the endpoint allows public callers, and only when it
 *   presents no credential.
 *
 * What differs by runtime is only how a store that cannot answer is reported. On a runtime with
 * ports a client, or an assertion replay state, that cannot be read is answered 503: an
 * unreadable store is never taken as a bad credential, nor as a good one. Elsewhere a client read
 * failure propagates as before and a replay state failure refuses the assertion.
 */
export type TokenManagementClientAuthentication =
  | { ok: true; clientId: string; client: ClientMetadata; isPublicClient: boolean }
  | { ok: false; response: Response | Promise<Response> };

export interface TokenManagementClientAuthenticationInput {
  /** The form parameters (none for a JSON body: the credentials are then in the header only). */
  form: Record<string, string | undefined>;
  /** This endpoint's path, the audience a client assertion is made for. */
  endpointPath: string;
  /** Whether a public client may call the endpoint. */
  allowPublicClient: boolean;
}

/** A store that could not answer: retryable, never a verdict on the client. */
export function portStoreUnavailable(c: Context<{ Bindings: Env }>, description: string): Response {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  return c.json({ error: 'temporarily_unavailable', error_description: description }, 503);
}

/** The token endpoint's `invalid_client` answer: 401 with a `WWW-Authenticate` challenge. */
export function portInvalidClient(c: Context<{ Bindings: Env }>, description: string): Response {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  const escaped = description.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  c.header('WWW-Authenticate', `Bearer error="invalid_client", error_description="${escaped}"`);
  return c.json({ error: 'invalid_client', error_description: description }, 401);
}

/**
 * Pre-body-parse header check for JSON endpoints on a runtime with ports: refuses missing,
 * non-Basic (such as Bearer) or malformed Basic headers with 401 before buffering the JSON body
 * and without touching the client database.
 */
export function verifyPortJsonBasicHeaderSyntax(c: Context<{ Bindings: Env }>): Response | null {
  const parsed = parseOAuthClientAuthenticationParams({
    authorizationHeader: c.req.header('Authorization'),
  });
  if (!parsed.ok) return portInvalidClient(c, parsed.errorDescription);
  const { clientId, presentation } = parsed.credentials;
  if (!presentation.basic || !clientId || !validateClientId(clientId).valid) {
    return portInvalidClient(c, 'Client authentication failed');
  }
  return null;
}

/**
 * Whether a client is public. With ports only a client registered as `none` is; elsewhere a
 * record that predates explicit methods and holds no secret is too, as it always has been there.
 */
function isPublicClient(client: ClientMetadata, ports: boolean): boolean {
  const method = client.token_endpoint_auth_method;
  if (method === 'none') return true;
  return !ports && method === undefined && !client.client_secret_hash;
}

export async function authenticateTokenManagementClient(
  c: Context<{ Bindings: Env }>,
  input: TokenManagementClientAuthenticationInput
): Promise<TokenManagementClientAuthentication> {
  const ports = Boolean(c.env.AUTH_RUNTIME_PORTS);
  const fail = (description: string) => ({
    ok: false as const,
    response: ports
      ? portInvalidClient(c, description)
      : createErrorResponse(c, AR_ERROR_CODES.CLIENT_AUTH_FAILED),
  });
  const unavailable = () => ({
    ok: false as const,
    response: portStoreUnavailable(c, 'Client state is unavailable'),
  });

  const parsed = parseOAuthClientAuthenticationParams({
    clientId: input.form.client_id,
    clientSecret: input.form.client_secret,
    clientAssertion: input.form.client_assertion,
    clientAssertionType: input.form.client_assertion_type,
    authorizationHeader: c.req.header('Authorization'),
  });
  if (!parsed.ok) return fail(parsed.errorDescription);
  const credentials = parsed.credentials;
  const clientId = credentials.clientId;
  if (!clientId || !validateClientId(clientId).valid) {
    return fail('Client authentication failed');
  }

  const tenantId = getTenantIdFromContext(c);
  let client: ClientMetadata | null;
  if (ports) {
    try {
      // A disabled client is not returned: it is refused as an unknown one.
      client = await getClientCached(c, c.env, clientId);
    } catch (error) {
      getLogger(c)
        .module('TOKEN_MANAGEMENT')
        .error('Failed to read the client', { action: 'client_authentication' }, error as Error);
      return unavailable();
    }
  } else {
    const record = await createAuthContextFromHono(c, tenantId).repositories.client.findByClientId(
      clientId
    );
    client = record as unknown as ClientMetadata | null;
  }
  if (!client || client.enabled === false) return fail('Client authentication failed');

  const surfaceRefusal = clientAuthenticationSurfaceRefusal(c.env, client);
  if (surfaceRefusal) return fail(surfaceRefusal);
  if (client.token_endpoint_auth_method === 'attest_jwt_client_auth') {
    return fail('Client authentication failed');
  }

  const method = validateRegisteredClientAuthenticationMethod(client, credentials.presentation);
  if (!method.valid) return fail(method.errorDescription);

  const presentedNothing =
    !credentials.presentation.basic &&
    !credentials.presentation.clientSecretPost &&
    !credentials.presentation.clientAssertion;
  if (isPublicClient(client, ports) && presentedNothing) {
    if (!input.allowPublicClient) return fail('Client authentication failed');
    return { ok: true, clientId: client.client_id, client, isPublicClient: true };
  }
  if (client.token_endpoint_auth_method === 'none') return fail('Client authentication failed');

  if (credentials.clientAssertion !== undefined) {
    if (credentials.clientAssertionType !== JWT_BEARER) {
      return fail('Client authentication failed');
    }
    const assertion = await validateClientAssertion(
      credentials.clientAssertion,
      `${getRequestAwareIssuerUrl(c, tenantId)}${input.endpointPath}`,
      client,
      { replayProtection: { env: c.env, tenantId } }
    );
    if (!assertion.valid) {
      return ports && assertion.error === 'server_error'
        ? unavailable()
        : fail('Client assertion validation failed');
    }
    return { ok: true, clientId: client.client_id, client, isPublicClient: false };
  }

  const storedHash = client.client_secret_hash;
  if (
    storedHash &&
    credentials.clientSecret &&
    (await verifyClientSecretHash(credentials.clientSecret, storedHash))
  ) {
    return { ok: true, clientId: client.client_id, client, isPublicClient: false };
  }
  return fail('Client authentication failed');
}
