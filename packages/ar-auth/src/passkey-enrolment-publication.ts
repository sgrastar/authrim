/**
 * The route publication of a passkey registered through an enrolment link. The passkey and its
 * route row (`prepared`) are written in one batch with the link's consumption; the row is built
 * before that batch (prepare) by the service that owns the account directory, and published
 * after it (publish). A row the publication never reached is published by that service's
 * recovery job, so the registration never depends on the publication answering.
 *
 * A runtime may supply its own implementation (`PASSKEY_ENROLMENT_PUBLICATION`); otherwise the
 * account provisioner's service binding is used. Without either, links cannot be used here.
 */
import type { Context } from 'hono';
import type { EnrolmentRouteOutboxInput, Env } from '@authrim/ar-lib-core';
import { canonicalJson, sha256Hex } from './account-provisioning';

export interface PasskeyEnrolmentRouteInput {
  tenantId: string;
  /** The canonical account id (`account:<userId>`). */
  accountId: string;
  userId: string;
  passkeyId: string;
  /** Unpadded base64url, as the passkey row stores it. */
  credentialId: string;
  rpId: string;
}

export interface PasskeyEnrolmentPublication {
  /** The route row to write with the passkey (read-only: nothing is written). */
  prepare(input: PasskeyEnrolmentRouteInput): Promise<EnrolmentRouteOutboxInput>;
  /** Publishes the row the batch wrote: `pending` leaves it to the routing job. */
  publish(input: PasskeyEnrolmentRouteInput): Promise<'published' | 'pending'>;
}

export type PasskeyEnrolmentEnv = Env & {
  PASSKEY_ENROLMENT_PUBLICATION?: PasskeyEnrolmentPublication;
};

/** The account provisioner RPCs the Cloudflare implementation calls. */
interface PasskeyRouteProvisioner {
  prepareAuthPasskeyRoute(input: PasskeyRouteRpcInput): Promise<EnrolmentRouteOutboxInput>;
  publishAuthPasskeyRoute(
    input: PasskeyRouteRpcInput
  ): Promise<{ status: number; operationId: string; accountId: string }>;
}

interface PasskeyRouteRpcInput extends PasskeyEnrolmentRouteInput {
  schemaVersion: 1;
  operationId: string;
  idempotencyKey: string;
}

/** The request publishTenantD1PasskeyRoute sends for the same passkey (same idempotency key). */
async function rpcInput(input: PasskeyEnrolmentRouteInput): Promise<PasskeyRouteRpcInput> {
  const stableRequest = canonicalJson({
    schemaVersion: 1,
    tenantId: input.tenantId,
    accountId: input.accountId,
    userId: input.userId,
    passkeyId: input.passkeyId,
    credentialId: input.credentialId,
    rpId: input.rpId,
  });
  return {
    schemaVersion: 1,
    operationId: `passkey-route-${input.passkeyId}`,
    idempotencyKey: `auth-passkey-route:${await sha256Hex(stableRequest)}`,
    tenantId: input.tenantId,
    accountId: input.accountId,
    userId: input.userId,
    passkeyId: input.passkeyId,
    credentialId: input.credentialId,
    rpId: input.rpId,
  };
}

function isProvisioner(value: unknown): value is PasskeyRouteProvisioner {
  const candidate = value as Partial<PasskeyRouteProvisioner> | null | undefined;
  return (
    typeof candidate?.prepareAuthPasskeyRoute === 'function' &&
    typeof candidate.publishAuthPasskeyRoute === 'function'
  );
}

export function accountProvisionerPublication(
  provisioner: PasskeyRouteProvisioner
): PasskeyEnrolmentPublication {
  return {
    async prepare(input) {
      return provisioner.prepareAuthPasskeyRoute(await rpcInput(input));
    },
    async publish(input) {
      const request = await rpcInput(input);
      const result = await provisioner.publishAuthPasskeyRoute(request);
      if (
        result.operationId !== request.operationId ||
        result.accountId !== request.accountId ||
        (result.status !== 201 && result.status !== 202)
      )
        throw new Error('passkey_route_publication_result_invalid');
      return result.status === 201 ? 'published' : 'pending';
    },
  };
}

/** The runtime's publication, else the account provisioner's; null when neither is attached. */
export function resolvePasskeyEnrolmentPublication(
  c: Context<{ Bindings: Env }>
): PasskeyEnrolmentPublication | null {
  const env = c.env as PasskeyEnrolmentEnv;
  if (env.PASSKEY_ENROLMENT_PUBLICATION) return env.PASSKEY_ENROLMENT_PUBLICATION;
  const provisioner: unknown = env.ACCOUNT_PROVISIONER;
  return isProvisioner(provisioner) ? accountProvisionerPublication(provisioner) : null;
}
