/**
 * The end user's side of a passkey enrolment link: an administrator issued a single-use link for
 * an existing user, who opens it on the login UI and registers a passkey with it.
 *
 *   POST /api/v1/auth/passkey-enrolment/options  {userId, token}
 *   POST /api/v1/auth/passkey-enrolment/verify   {userId, token, challengeId, credential}
 *   POST /api/v1/auth/passkey-enrolment/status   {userId, token}
 *
 * The link is the only credential: no session is read or created. Every answer that does not
 * prove the token (an unknown user, no link, an unreadable link, a wrong token) is the same 404,
 * and the token is always hashed, so neither the answer nor its timing tells which it was. A
 * link's state (used, expired, revoked) is told only to the holder of its token.
 *
 * The token, its hash and the link URL are never logged nor put in an error description.
 */
import type { Hono, Next } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  type RegistrationResponseJSON,
  type VerifiedRegistrationResponse,
} from '@simplewebauthn/server';
import {
  consumeEnrolmentLink,
  createAccountAuthContextFromHono,
  csrfProtectionMiddleware,
  deriveEnrolmentPasskeyId,
  getChallengeStoreByChallengeId,
  getLogger,
  getRateLimitProfileAsync,
  getTenantIdFromContext,
  passkeyRouteOutboxId,
  rateLimitMiddleware,
  type Env,
} from '@authrim/ar-lib-core';
import type {
  PasskeyEnrolmentPublication,
  PasskeyEnrolmentRouteInput,
} from './passkey-enrolment-publication';
import {
  assertBound,
  assertUsable,
  assertLinkUsable,
  credentialIdOf,
  displayNames,
  errorCode,
  invalid,
  limitLink,
  loginOriginOf,
  openLink,
  presentedOrigin,
  publicationFor,
  readBody,
  Refusal,
  REFUSALS,
  registeredCredential,
  unavailable,
  type C,
} from './passkey-enrolment-support';

export const PASSKEY_ENROLMENT_PATH = '/api/v1/auth/passkey-enrolment';
const BODY_MAX_BYTES = 64 * 1024;
const RP_NAME = 'Authrim';
const CHALLENGE_TTL_SECONDS = 300;
const CHALLENGE_TYPE = 'end_user_passkey_enrolment';
const DEVICE_NAME = 'Enrolment link passkey';
const CHALLENGE_ID = /^[0-9a-f-]{36}$/u;

// ---------------------------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------------------------

async function optionsHandler(c: C): Promise<Response> {
  const body = await readBody(c, ['userId', 'token'] as const);
  const userId = body.userId as string;
  const loginOrigin = await loginOriginOf(c);
  publicationFor(c);
  const opened = await openLink(c, userId, body.token as string);
  await limitLink(c, opened);
  assertUsable(opened, Date.now());
  const { link, account, tenantId } = opened;
  const presented = presentedOrigin(c);
  if (
    link.value.loginOrigin !== loginOrigin ||
    presented.kind !== 'present' ||
    presented.origin !== loginOrigin
  )
    throw REFUSALS.origin();

  const passkeys = await createAccountAuthContextFromHono(
    c,
    tenantId
  ).repositories.passkey.findByUserId(userId);
  if (!link.value.allowAdditional && passkeys.length > 0) throw REFUSALS.hasPasskey();
  const names = await displayNames(c, tenantId, userId);
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: link.value.rpId,
    userID: Uint8Array.from(new TextEncoder().encode(userId)),
    userName: names.userName,
    userDisplayName: names.displayName,
    excludeCredentials: passkeys.flatMap((passkey) => {
      const id = credentialIdOf(passkey.credential_id);
      return id
        ? [
            {
              id,
              transports: passkey.transports.length > 0 ? passkey.transports : undefined,
            },
          ]
        : [];
    }),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    attestationType: 'none',
  });

  const challengeId = crypto.randomUUID();
  const store = await challengeStore(c, challengeId, tenantId);
  await store.storeChallengeRpc({
    id: `${CHALLENGE_TYPE}:${challengeId}`,
    tenantId,
    type: CHALLENGE_TYPE,
    userId,
    challenge: options.challenge,
    ttl: CHALLENGE_TTL_SECONDS,
    metadata: {
      tenantId,
      userId,
      accountId: account.accountId,
      linkVersion: link.version,
      tokenSha256: link.value.tokenSha256,
      origin: loginOrigin,
      rpId: link.value.rpId,
      accountMetadataJson: account.metadataJson,
      accountRouteGeneration: account.accountRouteGeneration,
    },
  });
  return c.json({
    challengeId,
    options: {
      rp: options.rp,
      user: options.user,
      challenge: options.challenge,
      pubKeyCredParams: options.pubKeyCredParams,
      timeout: options.timeout,
      excludeCredentials: options.excludeCredentials,
      authenticatorSelection: options.authenticatorSelection,
      attestation: options.attestation,
      extensions: options.extensions,
    },
  });
}

/** The two challenge store calls these endpoints make. */
interface EnrolmentChallengeStore {
  storeChallengeRpc(request: {
    id: string;
    tenantId: string;
    type: typeof CHALLENGE_TYPE;
    userId: string;
    challenge: string;
    ttl: number;
    metadata: Record<string, unknown>;
  }): Promise<unknown>;
  consumeChallengeRpc(request: {
    id: string;
    tenantId: string;
    type: typeof CHALLENGE_TYPE;
  }): Promise<unknown>;
}

async function challengeStore(
  c: C,
  challengeId: string,
  tenantId: string
): Promise<EnrolmentChallengeStore> {
  return (await getChallengeStoreByChallengeId(
    c.env,
    challengeId,
    tenantId
  )) as EnrolmentChallengeStore;
}

interface ChallengeMetadata {
  tenantId?: unknown;
  userId?: unknown;
  accountId?: unknown;
  linkVersion?: unknown;
  tokenSha256?: unknown;
  origin?: unknown;
  rpId?: unknown;
  accountMetadataJson?: unknown;
  accountRouteGeneration?: unknown;
}

async function verifyHandler(c: C): Promise<Response> {
  const body = await readBody(c, ['userId', 'token', 'challengeId', 'credential'] as const);
  const userId = body.userId as string;
  const token = body.token as string;
  const credential = body.credential as RegistrationResponseJSON;
  if (
    typeof body.challengeId !== 'string' ||
    !credential ||
    typeof credential !== 'object' ||
    Array.isArray(credential)
  )
    throw REFUSALS.badRequest();
  const challengeId = body.challengeId;
  const loginOrigin = await loginOriginOf(c);
  const tenantId = getTenantIdFromContext(c);
  // Checked before the challenge is consumed: without it, nothing could be registered.
  const publication = publicationFor(c);

  if (!CHALLENGE_ID.test(challengeId)) throw REFUSALS.challenge();
  // The link is opened (and its attempt charged) before the challenge is consumed, so a refused
  // attempt leaves the ceremony able to finish.
  const opened = await openLink(c, userId, token);
  await limitLink(c, opened);
  let challenge: { challenge: string; userId?: string; metadata?: ChallengeMetadata };
  try {
    const store = await challengeStore(c, challengeId, tenantId);
    challenge = (await store.consumeChallengeRpc({
      id: `${CHALLENGE_TYPE}:${challengeId}`,
      tenantId,
      type: CHALLENGE_TYPE,
    })) as typeof challenge;
  } catch {
    throw REFUSALS.challenge();
  }
  const metadata = challenge.metadata ?? {};
  if (
    challenge.userId !== userId ||
    metadata.userId !== userId ||
    metadata.tenantId !== tenantId ||
    typeof metadata.tokenSha256 !== 'string'
  )
    throw REFUSALS.challenge();

  const { link, account } = opened;
  // The ceremony started for this very link: a link re-issued since has another token.
  if (metadata.tokenSha256 !== link.value.tokenSha256) throw invalid();
  const now = Date.now();
  assertUsable(opened, now);
  if (metadata.linkVersion !== link.version) throw REFUSALS.busy();
  if (
    metadata.accountId !== account.accountId ||
    metadata.accountMetadataJson !== account.metadataJson ||
    metadata.accountRouteGeneration !== account.accountRouteGeneration
  )
    throw REFUSALS.busy();
  const presented = presentedOrigin(c);
  if (
    metadata.origin !== loginOrigin ||
    link.value.loginOrigin !== loginOrigin ||
    presented.kind !== 'present' ||
    presented.origin !== loginOrigin ||
    metadata.rpId !== link.value.rpId
  )
    throw REFUSALS.origin();

  let verification: VerifiedRegistrationResponse;
  try {
    verification = await verifyRegistrationResponse({
      response: credential,
      expectedChallenge: challenge.challenge,
      expectedOrigin: loginOrigin,
      expectedRPID: link.value.rpId,
      requireUserVerification: true,
    });
  } catch {
    throw REFUSALS.verification();
  }
  const registered = registeredCredential(verification);
  if (!registered) throw REFUSALS.verification();

  const operationId = crypto.randomUUID();
  const passkeyId = await deriveEnrolmentPasskeyId(tenantId, userId, operationId);
  const route: PasskeyEnrolmentRouteInput = {
    tenantId,
    accountId: account.accountId,
    userId,
    passkeyId,
    credentialId: registered.credentialId,
    rpId: link.value.rpId,
  };
  let outbox;
  try {
    outbox = await publication.prepare(route);
  } catch (error) {
    getLogger(c)
      .module('PASSKEY-ENROLMENT')
      .warn('Passkey route preparation failed', { errorCode: errorCode(error) });
    throw unavailable();
  }

  let consumed;
  try {
    consumed = await consumeEnrolmentLink(opened.core, {
      tenantId,
      userId,
      operationId,
      token,
      now,
      minIssuedAtMs: opened.minIssuedAtMs,
      observed: { account, link },
      passkey: {
        credentialId: registered.credentialId,
        publicKey: registered.publicKey,
        counter: registered.counter,
        transports: Array.isArray(credential.response?.transports)
          ? credential.response.transports
          : [],
        deviceName: DEVICE_NAME,
        aaguid: registered.aaguid,
      },
      outbox,
    });
  } catch (error) {
    getLogger(c)
      .module('PASSKEY-ENROLMENT')
      .warn('Enrolment link consumption failed', { errorCode: errorCode(error) });
    throw unavailable();
  }
  if (!consumed.ok) throw consumeRefusal(consumed.reason);

  const status = await publishOnce(c, publication, route);
  return status === 'published'
    ? c.json({ status: 'ready' }, 201)
    : c.json({ status: 'pending' }, 202);
}

async function statusHandler(c: C): Promise<Response> {
  const body = await readBody(c, ['userId', 'token'] as const);
  const opened = await openLink(c, body.userId as string, body.token as string);
  const { link, tenantId, userId } = opened;
  if (link.status === 'issued') {
    assertLinkUsable(opened, Date.now());
    assertBound(opened);
    return c.json({ status: 'issued' });
  }
  if (link.status === 'revoked') throw REFUSALS.revoked();
  // Consumed: ready once the passkey's route is published; otherwise publish it once more.
  if (!link.correlationId) return c.json({ status: 'pending' });
  const passkeyId = await deriveEnrolmentPasskeyId(tenantId, userId, link.correlationId);
  const row = await opened.core.queryOne<{ status: string }>(
    'SELECT status FROM core_event_outbox WHERE id = ? AND tenant_id = ?',
    [passkeyRouteOutboxId(passkeyId), tenantId],
    { consistencyClass: 'primary_required' }
  );
  if (row?.status === 'succeeded') return c.json({ status: 'ready' });
  const passkey = await opened.core.queryOne<{ credential_id: string; rp_id: string | null }>(
    'SELECT credential_id, rp_id FROM passkeys WHERE id = ? AND tenant_id = ? AND user_id = ?',
    [passkeyId, tenantId, userId],
    { consistencyClass: 'primary_required' }
  );
  let publication: PasskeyEnrolmentPublication | null = null;
  try {
    publication = publicationFor(c);
  } catch {
    publication = null;
  }
  if (!passkey || !publication) return c.json({ status: 'pending' });
  const status = await publishOnce(c, publication, {
    tenantId,
    accountId: opened.account.accountId,
    userId,
    passkeyId,
    credentialId: passkey.credential_id,
    rpId: passkey.rp_id ?? link.value.rpId,
  });
  return c.json({ status: status === 'published' ? 'ready' : 'pending' });
}

/** One publication attempt; a failure leaves the row to the recovery job. */
async function publishOnce(
  c: C,
  publication: PasskeyEnrolmentPublication,
  route: PasskeyEnrolmentRouteInput
): Promise<'published' | 'pending'> {
  try {
    return await publication.publish(route);
  } catch (error) {
    getLogger(c)
      .module('PASSKEY-ENROLMENT')
      .warn('Passkey route publication deferred', { errorCode: errorCode(error) });
    return 'pending';
  }
}

function consumeRefusal(reason: string): Refusal {
  switch (reason) {
    case 'credential_already_registered':
      return REFUSALS.registered();
    case 'enrolment_link_used':
      return REFUSALS.used();
    case 'enrolment_link_expired':
    case 'enrolment_link_fenced':
      return REFUSALS.expired();
    case 'enrolment_link_revoked':
      return REFUSALS.revoked();
    case 'user_already_has_passkey':
      return REFUSALS.hasPasskey();
    case 'account_not_active':
      return REFUSALS.notActive();
    case 'account_busy':
      return REFUSALS.busy();
    default:
      return invalid();
  }
}

// ---------------------------------------------------------------------------------------------
// Mounting
// ---------------------------------------------------------------------------------------------

function respond(handler: (c: C) => Promise<Response>) {
  return async (c: C): Promise<Response> => {
    try {
      return await handler(c);
    } catch (error) {
      if (error instanceof Refusal)
        return c.json({ error: error.code, error_description: error.description }, error.status);
      getLogger(c)
        .module('PASSKEY-ENROLMENT')
        .error('Passkey enrolment failed', { errorCode: errorCode(error) });
      const refusal = unavailable();
      return c.json({ error: refusal.code, error_description: refusal.description }, 503);
    }
  };
}

/**
 * Registers the three routes and their middleware: `no-store` on every answer (the global secure
 * headers set `Referrer-Policy: no-referrer` for these paths), a 64 KiB body limit, the CSRF check
 * against the login UI's origin alone, and an atomic rate limit.
 */
export function mountPasskeyEnrolmentRoutes(app: Hono<{ Bindings: Env }>): void {
  const all = `${PASSKEY_ENROLMENT_PATH}/*`;
  app.use(all, async (c: C, next: Next) => {
    await next();
    c.res.headers.set('Cache-Control', 'no-store');
    c.res.headers.set('Referrer-Policy', 'no-referrer');
  });
  app.use(
    all,
    bodyLimit({
      maxSize: BODY_MAX_BYTES,
      onError: (ctx) =>
        ctx.json(
          { error: 'invalid_request', error_description: 'The request body is too large.' },
          413
        ),
    })
  );
  app.use(all, async (c: C, next: Next) => {
    let loginOrigin: string;
    try {
      loginOrigin = await loginOriginOf(c);
    } catch {
      return c.json(
        { error: 'enrolment_unavailable', error_description: 'Passkey enrolment is unavailable.' },
        503
      );
    }
    return csrfProtectionMiddleware({
      resolveAllowedOrigins: () => [loginOrigin],
      isAdditionalAllowedOrigin: async () => false,
      skipForBearerToken: false,
      presentedOrigin,
    })(c, next);
  });
  // `status` only reads, and the page asks it repeatedly while a registration is being finished,
  // so it gets the moderate limit; the two calls that start and complete a ceremony stay strict.
  app.use(all, async (c: C, next: Next) => {
    const reads = c.req.path === `${PASSKEY_ENROLMENT_PATH}/status`;
    const profile = await getRateLimitProfileAsync(c.env, reads ? 'moderate' : 'strict');
    return rateLimitMiddleware({
      ...profile,
      endpoints: [all],
      endpointClass: reads ? 'auth_passkey_enrolment_status' : 'auth_passkey_enrolment',
      requireAtomic: true,
    })(c, next);
  });
  app.post('/api/v1/auth/passkey-enrolment/options', respond(optionsHandler));
  app.post('/api/v1/auth/passkey-enrolment/verify', respond(verifyHandler));
  app.post('/api/v1/auth/passkey-enrolment/status', respond(statusHandler));
}
