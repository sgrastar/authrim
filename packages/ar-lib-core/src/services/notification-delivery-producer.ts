import type {
  ImmediateNotificationDeliveryResult,
  NotificationDeliveryPort,
  PluginRunnerServiceBinding,
} from '../types/env';
import { encryptValue } from '../utils/pii-encryption';
import {
  createNotificationDeliveryIntent,
  type NotificationDeliveryIntentReference,
  type NotificationDeliveryPayload,
} from './notification-delivery-intent';
import {
  resolveNotificationIntentTarget,
  type NotificationIntentOwner,
  type NotificationIntentRoutingEnv,
} from './notification-intent-routing';
import { consumeEmailQuota, type EmailQuotaEnv } from './notification-email-quota';

const SAFE_ENVIRONMENT = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;

export interface NotificationDeliveryProducerEnv
  extends NotificationIntentRoutingEnv, EmailQuotaEnv {
  NOTIFICATION_DELIVERY_PORT?: NotificationDeliveryPort;
  DEFAULT_TENANT_ID?: string;
  PLUGIN_RUNNER?: Pick<
    PluginRunnerServiceBinding,
    'deliverNotification' | 'encryptNotificationPayload' | 'resolveNotificationProviderOrder'
  >;
  AUTHRIM_ENVIRONMENT_NAME?: string;
  NOTIFICATION_PAYLOAD_ENCRYPTION_PUBLIC_JWKS?: string;
  NOTIFICATION_PAYLOAD_ENCRYPTION_ACTIVE_KID?: string;
  NOTIFICATION_INTENT_HMAC_KEY?: string;
  PII_ENCRYPTION_KEY?: string;
  PII_ENCRYPTION_KEY_VERSION?: string;
}

export interface ProduceNotificationDeliveryInput {
  owner: NotificationIntentOwner;
  intentId: string;
  outboxId: string;
  notificationKind: string;
  idempotencyKey: string;
  expiresAt: number;
  payload: NotificationDeliveryPayload;
  requiredInstallationId?: string;
  accountId?: string;
  now?: number;
  abortSignal?: AbortSignal;
}

export interface ProduceNotificationDeliveryResult {
  reference: NotificationDeliveryIntentReference;
  bindingRef: string;
  delivery: ImmediateNotificationDeliveryResult;
}

function configuration(env: NotificationDeliveryProducerEnv) {
  const environmentId = env.AUTHRIM_ENVIRONMENT_NAME;
  const idempotencyHmacKey = env.NOTIFICATION_INTENT_HMAC_KEY;
  if (!environmentId || !SAFE_ENVIRONMENT.test(environmentId) || !idempotencyHmacKey) {
    throw new Error('notification_delivery_producer_configuration_invalid');
  }
  return { environmentId, idempotencyHmacKey };
}

/** Read-only readiness check: never creates an intent or sends a probe notification. */
export async function isNotificationDeliveryAvailable(
  env: NotificationDeliveryProducerEnv,
  owner: NotificationIntentOwner
): Promise<boolean> {
  try {
    if (env.NOTIFICATION_DELIVERY_PORT) {
      return Boolean(await env.NOTIFICATION_DELIVERY_PORT.isAvailable(owner));
    }
    configuration(env);
    if (!env.PLUGIN_RUNNER) return false;
    const target = await resolveNotificationIntentTarget(env, owner);
    const order = await env.PLUGIN_RUNNER.resolveNotificationProviderOrder({
      tenantId: target.tenantId,
      channel: 'email',
    });
    return (
      !!order &&
      order.tenantId === target.tenantId &&
      order.channel === 'email' &&
      order.state === 'enabled' &&
      Number.isSafeInteger(order.configVersion) &&
      order.configVersion >= 1 &&
      Array.isArray(order.installationIds) &&
      order.installationIds.length >= 1 &&
      order.installationIds.length <= 8
    );
  } catch {
    return false;
  }
}

function maskRecipient(value: string): string {
  const separator = value.lastIndexOf('@');
  if (separator < 1) return '***';
  const local = value.slice(0, separator);
  const domain = value.slice(separator + 1);
  return `${local.slice(0, Math.min(2, local.length))}${'*'.repeat(Math.max(3, local.length - 2))}@${domain}`;
}

export async function produceNotificationDelivery(
  env: NotificationDeliveryProducerEnv,
  input: ProduceNotificationDeliveryInput
): Promise<ProduceNotificationDeliveryResult> {
  if (env.NOTIFICATION_DELIVERY_PORT) {
    const tenantId =
      input.owner.owner === 'tenant'
        ? input.owner.tenantId
        : env.DEFAULT_TENANT_ID?.trim() || 'default';
    if (input.payload.channel === 'email') {
      await consumeEmailQuota(env, {
        tenantId: input.owner.owner === 'tenant' ? tenantId : null,
        notificationKind: input.notificationKind,
      });
    }
    const delivered = await env.NOTIFICATION_DELIVERY_PORT.deliver({
      owner: input.owner,
      intentId: input.intentId,
      outboxId: input.outboxId,
      notificationKind: input.notificationKind,
      idempotencyKey: input.idempotencyKey,
      expiresAt: input.expiresAt,
      accountId: input.accountId,
      ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
      payload: input.payload,
    });
    const delivery: ImmediateNotificationDeliveryResult =
      delivered.delivery === 'delivered' ||
      delivered.delivery === 'pending' ||
      delivered.delivery === 'permanent_failure'
        ? delivered.delivery
        : 'permanent_failure';
    return {
      reference: {
        tenantId,
        intentId: input.intentId,
        outboxId: input.outboxId,
        pluginInstallationId: 'notification-delivery-port',
        notificationKind: input.notificationKind,
        channel: input.payload.channel,
        expiresAt: input.expiresAt,
        state: delivery,
      },
      bindingRef: 'NOTIFICATION_DELIVERY_PORT',
      delivery,
    };
  }
  const config = configuration(env);
  const target = await resolveNotificationIntentTarget(env, input.owner);
  if (!env.PLUGIN_RUNNER) {
    throw new Error('notification_delivery_provider_order_unavailable');
  }
  // Before anything is encrypted or stored: a refused e-mail leaves no outbox row to retry.
  if (input.payload.channel === 'email') {
    await consumeEmailQuota(env, {
      tenantId: input.owner.owner === 'tenant' ? target.tenantId : null,
      notificationKind: input.notificationKind,
    });
  }
  const [providerOrder, encryptedPayload] = await Promise.all([
    env.PLUGIN_RUNNER.resolveNotificationProviderOrder({
      tenantId: target.tenantId,
      channel: input.payload.channel,
    }).catch(() => null),
    env.PLUGIN_RUNNER.encryptNotificationPayload({
      context: {
        environmentId: config.environmentId,
        tenantId: target.tenantId,
        intentId: input.intentId,
        notificationKind: input.notificationKind,
        payloadVersion: 1,
      },
      payload: input.payload,
    }).catch(() => null),
  ]);
  if (
    !providerOrder ||
    providerOrder.tenantId !== target.tenantId ||
    providerOrder.channel !== input.payload.channel ||
    providerOrder.state !== 'enabled' ||
    !Number.isSafeInteger(providerOrder.configVersion) ||
    providerOrder.configVersion < 1 ||
    !Array.isArray(providerOrder.installationIds) ||
    providerOrder.installationIds.length < 1 ||
    providerOrder.installationIds.length > 8
  ) {
    throw new Error('notification_delivery_provider_order_unavailable');
  }
  if (
    !encryptedPayload ||
    typeof encryptedPayload.activeKeyId !== 'string' ||
    typeof encryptedPayload.envelope !== 'string'
  ) {
    throw new Error('notification_delivery_encryption_key_unavailable');
  }
  const installationIds = input.requiredInstallationId
    ? providerOrder.installationIds.includes(input.requiredInstallationId)
      ? [input.requiredInstallationId]
      : null
    : providerOrder.installationIds;
  if (!installationIds) {
    throw new Error('notification_delivery_provider_order_unavailable');
  }
  const recipientMasked = maskRecipient(input.payload.to);
  let recipientEncrypted: string | undefined;
  let recipientEncryptionKeyVersion: number | undefined;
  if (env.PII_ENCRYPTION_KEY) {
    const configuredVersion = Number.parseInt(env.PII_ENCRYPTION_KEY_VERSION ?? '1', 10);
    recipientEncryptionKeyVersion =
      Number.isSafeInteger(configuredVersion) && configuredVersion > 0 ? configuredVersion : 1;
    recipientEncrypted = (
      await encryptValue(
        input.payload.to,
        env.PII_ENCRYPTION_KEY,
        'AES-256-GCM',
        recipientEncryptionKeyVersion
      )
    ).encrypted;
  }
  const reference = await createNotificationDeliveryIntent({
    db: target.db,
    ...config,
    preparedEnvelope: {
      keyId: encryptedPayload.activeKeyId,
      envelope: encryptedPayload.envelope,
    },
    tenantId: target.tenantId,
    intentId: input.intentId,
    outboxId: input.outboxId,
    providerOrder: {
      configVersion: providerOrder.configVersion,
      installationIds,
    },
    notificationKind: input.notificationKind,
    accountId: input.accountId,
    recipientMasked,
    recipientEncrypted,
    recipientEncryptionKeyVersion,
    idempotencyKey: input.idempotencyKey,
    expiresAt: input.expiresAt,
    payload: input.payload,
    ...(input.now === undefined ? {} : { now: input.now }),
  });
  if (reference.state !== 'pending') {
    return { reference, bindingRef: target.bindingRef, delivery: reference.state };
  }
  try {
    const delivery = await env.PLUGIN_RUNNER.deliverNotification({
      tenantId: reference.tenantId,
      intentId: reference.intentId,
      outboxId: reference.outboxId,
      pluginInstallationId: reference.pluginInstallationId,
      bindingRef: target.bindingRef,
    });
    return {
      reference,
      bindingRef: target.bindingRef,
      delivery: ['delivered', 'pending', 'permanent_failure'].includes(delivery)
        ? delivery
        : 'pending',
    };
  } catch {
    // The durable outbox remains the recovery path for RPC timeout or response loss.
    return { reference, bindingRef: target.bindingRef, delivery: 'pending' };
  }
}
