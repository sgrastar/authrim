import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Env, StepUpOtpDeliverer, VerifiedStepUpActorSession } from '@authrim/ar-lib-core';
import {
  CanonicalRuntimeUserStore,
  cancelStepUpAction,
  completeStepUpAction,
  createAccountAuthContextFromHono,
  createPIIContextFromHono,
  createStepUpErrorResponse,
  getStepUpActionStatus,
  getTenantIdFromContext,
  isAccountReauthFresh,
  isAllowedOrigin,
  parseAllowedOrigins,
  produceNotificationDelivery,
  requiredIdempotencyMiddleware,
  resendStepUpAction,
  resolveAccountDataContextFromHono,
  resolveAccountReauthTtlSeconds,
  startStepUpAction,
  StepUpFlowError,
  StepUpPolicyError,
  type StepUpPreferredMethod,
} from '@authrim/ar-lib-core';
import { requireAccountSession } from '../account-page';

const STEP_UP_BODY_MAX_BYTES = 64 * 1024;
const STEP_UP_ACTION_ID_PATTERN = /^sua_[A-Za-z0-9_-]{16,}$/;

type StepUpContext = Context<{ Bindings: Env }>;

export interface StepUpRouterOptions {
  deliverOtp?: (c: StepUpContext) => StepUpOtpDeliverer | undefined;
}

function validateActionIdMiddleware(): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    const actionId = c.req.param('actionId') ?? '';
    if (!STEP_UP_ACTION_ID_PATTERN.test(actionId)) {
      c.header('Cache-Control', 'no-store');
      c.header('Pragma', 'no-cache');
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'action_id is malformed',
        },
        400
      );
    }
    return next();
  };
}

function hasValidStepUpOrigin(c: StepUpContext): boolean {
  const requestOrigin = new URL(c.req.url).origin;
  const allowedOrigins = parseAllowedOrigins(c.env.ALLOWED_ORIGINS);
  const originAllowed = (candidate: string): boolean =>
    candidate === requestOrigin ||
    (allowedOrigins.length > 0 && isAllowedOrigin(candidate, allowedOrigins));

  const origin = c.req.header('Origin');
  if (origin) {
    return originAllowed(origin);
  }
  const referer = c.req.header('Referer');
  if (referer) {
    try {
      return originAllowed(new URL(referer).origin);
    } catch {
      return false;
    }
  }
  return false;
}

async function resolveVerifiedSessionForReauth(
  c: StepUpContext,
  tenantId: string
): Promise<VerifiedStepUpActorSession | Response | null> {
  if (!hasValidStepUpOrigin(c)) {
    return new Response(
      JSON.stringify({
        error: 'access_denied',
        error_description: 'Valid same-origin Origin or Referer header is required for reauth',
      }),
      {
        status: 403,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          Pragma: 'no-cache',
        },
      }
    );
  }

  const accountSession = await requireAccountSession(c);
  if (accountSession instanceof Response) {
    if (accountSession.status >= 500) {
      return accountSession;
    }
    return null;
  }

  const reauthTtlSeconds = await resolveAccountReauthTtlSeconds(c.env, tenantId);
  if (!isAccountReauthFresh(accountSession.authTime, undefined, reauthTtlSeconds)) {
    return null;
  }

  return {
    actorId: accountSession.userId,
    tenantId,
    sessionId: accountSession.sessionId,
    authenticatedAt: accountSession.authTime * 1000,
  };
}

function isNotificationProviderUnavailableError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return (
    error.message === 'notification_delivery_provider_order_unavailable' ||
    error.message === 'notification_delivery_producer_configuration_invalid' ||
    error.message === 'notification_delivery_encryption_key_unavailable'
  );
}

function defaultDeliverOtpFactory(c: StepUpContext): StepUpOtpDeliverer {
  return async (otpInput) => {
    const portAvailable = c.env.NOTIFICATION_DELIVERY_PORT
      ? otpInput.method === 'email_otp' &&
        (await c.env.NOTIFICATION_DELIVERY_PORT.isAvailable({
          owner: 'tenant',
          tenantId: otpInput.tenantId,
        }).catch(() => false))
      : false;
    if (
      !portAvailable &&
      (!c.env.PLUGIN_RUNNER ||
        !c.env.NOTIFICATION_INTENT_HMAC_KEY ||
        !c.env.AUTHRIM_ENVIRONMENT_NAME)
    ) {
      throw new StepUpFlowError({
        error: 'preferred_method_unavailable',
        message: 'Out-of-band step-up delivery is not configured',
        httpStatus: 403,
        detailCode: 'preferred_method_unavailable',
      });
    }

    if (otpInput.method !== 'email_otp' && otpInput.method !== 'sms_otp') {
      throw new StepUpFlowError({
        error: 'preferred_method_unavailable',
        message: 'Requested step-up delivery method is not available',
        httpStatus: 403,
        detailCode: 'preferred_method_unavailable',
      });
    }

    let recipient: string | undefined =
      otpInput.method === 'sms_otp'
        ? otpInput.verificationTargets?.phone_number
        : otpInput.verificationTargets?.email;
    if (!recipient) {
      try {
        await resolveAccountDataContextFromHono(c, otpInput.actorId);
        const authCtx = createAccountAuthContextFromHono(c, otpInput.tenantId);
        const piiCtx = createPIIContextFromHono(c, otpInput.tenantId);
        const runtimeUsers = new CanonicalRuntimeUserStore({
          coreAdapter: authCtx.coreAdapter,
          piiAdapter: piiCtx.defaultPiiAdapter,
          tenantId: otpInput.tenantId,
        });
        const user = await runtimeUsers.findById(otpInput.actorId);
        if (otpInput.method === 'sms_otp') {
          if (user?.phone_number && Boolean(user.phone_number_verified)) {
            recipient = user.phone_number.trim();
          }
        } else if (user?.email && Boolean(user.email_verified)) {
          recipient = user.email.trim().toLowerCase();
        }
      } catch {
        recipient = undefined;
      }
    }

    if (!recipient) {
      throw new StepUpFlowError({
        error: 'preferred_method_unavailable',
        message:
          otpInput.method === 'sms_otp'
            ? 'No verified phone number is available for step-up verification'
            : 'No verified email address is available for step-up verification',
        httpStatus: 403,
        detailCode: 'preferred_method_unavailable',
      });
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const expiresAtSec = Math.max(nowSec + 60, Math.floor(otpInput.expiresAt / 1000));
    const channel = otpInput.method === 'sms_otp' ? 'sms' : 'email';
    const attemptTag = `attempt-${otpInput.attempt}`;
    const deliveryKey = `step-up-${channel}-otp:${otpInput.actionId}:${attemptTag}`;
    let delivery;
    try {
      delivery = await produceNotificationDelivery(c.env, {
        owner: { owner: 'tenant', tenantId: otpInput.tenantId },
        intentId: deliveryKey,
        outboxId: `notification:${otpInput.actionId}:${attemptTag}`,
        notificationKind: otpInput.method === 'sms_otp' ? 'step_up.sms_otp' : 'step_up.email_otp',
        idempotencyKey: deliveryKey,
        expiresAt: expiresAtSec,
        accountId: otpInput.actorId,
        payload:
          channel === 'sms'
            ? {
                channel: 'sms',
                to: recipient,
                body: `Your verification code is ${otpInput.code}.`,
              }
            : {
                channel: 'email',
                to: recipient,
                from: c.env.EMAIL_FROM || 'noreply@authrim.dev',
                subject: 'Your verification code',
                body: `Your verification code is ${otpInput.code}.`,
              },
      });
    } catch (error) {
      if (isNotificationProviderUnavailableError(error)) {
        throw new StepUpFlowError({
          error: 'preferred_method_unavailable',
          message:
            channel === 'sms'
              ? 'SMS step-up delivery is unavailable'
              : 'Email step-up delivery is unavailable',
          httpStatus: 403,
          detailCode: 'preferred_method_unavailable',
        });
      }
      throw error;
    }
    if (delivery.delivery === 'permanent_failure') {
      throw new StepUpFlowError({
        error: 'preferred_method_unavailable',
        message:
          channel === 'sms'
            ? 'SMS step-up delivery is unavailable'
            : 'Email step-up delivery is unavailable',
        httpStatus: 403,
        detailCode: 'preferred_method_unavailable',
      });
    }
  };
}

function withNoStore(c: { header: (name: string, value: string) => void }): void {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
}

function jsonNoStore(
  c: StepUpContext,
  body: unknown,
  status: 200 | 400 | 404 | 500 = 200
): Response {
  withNoStore(c);
  return c.json(body, status);
}

async function readJson(c: StepUpContext): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePreferredMethod(value: unknown): StepUpPreferredMethod | Response | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isObject(value)) {
    return new Response(
      JSON.stringify({
        error: 'invalid_request',
        error_description: 'preferred_method must be an object',
      }),
      {
        status: 400,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          Pragma: 'no-cache',
        },
      }
    );
  }
  const category = typeof value.category === 'string' ? value.category.trim() : undefined;
  const method = typeof value.method === 'string' ? value.method.trim() : undefined;
  if (!category && !method) {
    return new Response(
      JSON.stringify({
        error: 'invalid_request',
        error_description: 'preferred_method must include category or method',
      }),
      {
        status: 400,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          Pragma: 'no-cache',
        },
      }
    );
  }
  return {
    ...(category ? { category } : {}),
    ...(method ? { method } : {}),
  };
}

function stepUpFlowErrorToResponse(error: StepUpFlowError): Response {
  const headers: Record<string, string> = {};
  if (error.retryAfterSeconds) {
    headers['Retry-After'] = String(error.retryAfterSeconds);
  }

  if (!error.detailCode) {
    return new Response(
      JSON.stringify({
        error: error.error,
        error_description: error.message,
      }),
      {
        status: error.httpStatus,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          Pragma: 'no-cache',
          ...headers,
        },
      }
    );
  }

  const response = createStepUpErrorResponse(
    {
      error: error.error,
      error_description: error.message,
      code: error.detailCode,
      ...(error.stepUp ? { step_up: error.stepUp } : {}),
      ...(error.statusObject ? { status: error.statusObject } : {}),
      ...(error.inputState ? { input_state: error.inputState } : {}),
      ...(error.nextAction ? { next_action: error.nextAction } : {}),
    },
    error.httpStatus === 404 ? 400 : error.httpStatus
  );
  for (const [name, value] of Object.entries(headers)) {
    response.headers.set(name, value);
  }
  return response;
}

function unknownErrorToResponse(error: unknown): Response {
  if (error instanceof StepUpFlowError) {
    return stepUpFlowErrorToResponse(error);
  }
  const description =
    error instanceof StepUpPolicyError ? error.message : 'Step-up request could not be processed';
  return new Response(
    JSON.stringify({
      error: 'server_error',
      error_description: description,
    }),
    {
      status: 500,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        Pragma: 'no-cache',
      },
    }
  );
}

export function createStepUpRouter(options: StepUpRouterOptions = {}) {
  const stepUpRouter = new Hono<{ Bindings: Env }>();
  const resolveDeliverOtp = options.deliverOtp ?? defaultDeliverOtpFactory;

  stepUpRouter.use('*', (c, next) =>
    bodyLimit({
      maxSize: STEP_UP_BODY_MAX_BYTES,
      onError: (ctx) =>
        ctx.json(
          {
            error: 'payload_too_large',
            error_description: 'Request body exceeds maximum allowed size',
          },
          413
        ),
    })(c, next)
  );

  stepUpRouter.post('/start', async (c) => {
    try {
      const body = await readJson(c);
      if (!isObject(body) || typeof body.step_up_token !== 'string') {
        return jsonNoStore(
          c,
          {
            error: 'invalid_request',
            error_description: 'step_up_token is required',
          },
          400
        );
      }

      const preferredMethod = parsePreferredMethod(body.preferred_method);
      if (preferredMethod instanceof Response) {
        return preferredMethod;
      }

      const response = await startStepUpAction(c.env, {
        stepUpToken: body.step_up_token,
        tenantId: getTenantIdFromContext(c),
        preferredMethod,
        deliverOtp: resolveDeliverOtp(c),
      });
      return jsonNoStore(c, response);
    } catch (error) {
      return unknownErrorToResponse(error);
    }
  });

  stepUpRouter.get('/actions/:actionId', async (c) => {
    try {
      const response = await getStepUpActionStatus(
        c.env,
        c.req.param('actionId'),
        getTenantIdFromContext(c)
      );
      return jsonNoStore(c, response);
    } catch (error) {
      return unknownErrorToResponse(error);
    }
  });

  stepUpRouter.post(
    '/actions/:actionId/complete',
    validateActionIdMiddleware(),
    requiredIdempotencyMiddleware({ ttlSeconds: 300 }),
    async (c) => {
      try {
        const body = await readJson(c);
        if (!isObject(body) || typeof body.method !== 'string') {
          return jsonNoStore(
            c,
            {
              error: 'invalid_request',
              error_description: 'method is required',
            },
            400
          );
        }
        if (!Object.prototype.hasOwnProperty.call(body, 'input')) {
          return jsonNoStore(
            c,
            {
              error: 'invalid_request',
              error_description: 'input is required',
            },
            400
          );
        }

        const tenantId = getTenantIdFromContext(c);
        let verifiedSession: VerifiedStepUpActorSession | null = null;
        if (body.method === 'reauth') {
          const resolved = await resolveVerifiedSessionForReauth(c, tenantId);
          if (resolved instanceof Response) {
            return resolved;
          }
          verifiedSession = resolved;
        }

        const response = await completeStepUpAction(c.env, {
          actionId: c.req.param('actionId'),
          tenantId,
          method: body.method,
          input: body.input,
          verifiedSession,
        });
        return jsonNoStore(c, response);
      } catch (error) {
        return unknownErrorToResponse(error);
      }
    }
  );

  stepUpRouter.post(
    '/actions/:actionId/resend',
    validateActionIdMiddleware(),
    requiredIdempotencyMiddleware({ ttlSeconds: 300 }),
    async (c) => {
      try {
        const response = await resendStepUpAction(c.env, {
          actionId: c.req.param('actionId'),
          tenantId: getTenantIdFromContext(c),
          deliverOtp: resolveDeliverOtp(c),
        });
        return jsonNoStore(c, response);
      } catch (error) {
        return unknownErrorToResponse(error);
      }
    }
  );

  stepUpRouter.delete('/actions/:actionId', async (c) => {
    try {
      const response = await cancelStepUpAction(
        c.env,
        c.req.param('actionId'),
        getTenantIdFromContext(c)
      );
      return jsonNoStore(c, response);
    } catch (error) {
      return unknownErrorToResponse(error);
    }
  });

  return stepUpRouter;
}

export const stepUpRouter = createStepUpRouter();
