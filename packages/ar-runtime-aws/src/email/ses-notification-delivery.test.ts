import type { SendEmailCommand } from '@aws-sdk/client-sesv2';
import {
  NotificationQuotaExceededError,
  isNotificationDeliveryAvailable,
  produceNotificationDelivery,
  type Env,
} from '@authrim/ar-lib-core';
import { describe, expect, it } from 'vitest';
import {
  createAwsSesClient,
  createAwsSesNotificationDeliveryPort,
  createDisabledNotificationDeliveryPort,
  type AwsSesEmailClient,
} from './ses-notification-delivery';

const TENANT_OWNER = { owner: 'tenant' as const, tenantId: 'default' };

function deliveryInput(payload: {
  channel: 'email' | 'sms' | 'push';
  to: string;
  replyTo?: string;
  subject?: string;
  body: string;
  metadata?: Record<string, unknown>;
}) {
  return {
    owner: TENANT_OWNER,
    intentId: 'intent-1',
    outboxId: 'outbox-1',
    notificationKind: 'auth.email_otp',
    idempotencyKey: 'idem-1',
    expiresAt: Date.now() + 300_000,
    payload,
  };
}

describe('ses-notification-delivery', () => {
  it('reports unavailable and returns permanent_failure when disabled', async () => {
    const port = createDisabledNotificationDeliveryPort();
    expect(await port.isAvailable(TENANT_OWNER)).toBe(false);
    expect(
      await port.deliver(
        deliveryInput({
          channel: 'email',
          to: 'alice@example.com',
          subject: 'Sign-in code',
          body: 'Your code is 123456',
        })
      )
    ).toEqual({ delivery: 'permanent_failure' });

    const env = { NOTIFICATION_DELIVERY_PORT: port } as unknown as Env;
    expect(await isNotificationDeliveryAvailable(env, TENANT_OWNER)).toBe(false);
    const produced = await produceNotificationDelivery(
      env,
      deliveryInput({
        channel: 'email',
        to: 'alice@example.com',
        subject: 'Sign-in code',
        body: 'Your code is 123456',
      })
    );
    expect(produced.delivery).toBe('permanent_failure');
  });

  it('validates region, fromAddress, fromName, and configurationSetName strictly', () => {
    expect(() => createAwsSesClient('invalid_region')).toThrow('aws_ses_region_invalid');
    const client = createAwsSesClient('ap-northeast-1');
    expect(client).toBeDefined();

    const fakeClient: AwsSesEmailClient = { send: async () => ({ MessageId: 'msg-1' }) };
    expect(() =>
      createAwsSesNotificationDeliveryPort({
        client: fakeClient,
        fromAddress: 'not-an-email',
      })
    ).toThrow('aws_ses_from_address_invalid');
    expect(() =>
      createAwsSesNotificationDeliveryPort({
        client: fakeClient,
        fromAddress: 'noreply@example.com',
        fromName: 'Injected <attacker@example.com>',
      })
    ).toThrow('aws_ses_from_name_invalid');
    expect(() =>
      createAwsSesNotificationDeliveryPort({
        client: fakeClient,
        fromAddress: 'noreply@example.com',
        fromName: 'Authrim "Support"',
      })
    ).toThrow('aws_ses_from_name_invalid');
    expect(() =>
      createAwsSesNotificationDeliveryPort({
        client: fakeClient,
        fromAddress: 'noreply@example.com',
        fromName: '   ',
      })
    ).toThrow('aws_ses_from_name_invalid');
    expect(() =>
      createAwsSesNotificationDeliveryPort({
        client: fakeClient,
        fromAddress: 'noreply@example.com',
        fromName: ` ${'A'.repeat(128)}`,
      })
    ).toThrow('aws_ses_from_name_invalid');
    expect(() =>
      createAwsSesNotificationDeliveryPort({
        client: fakeClient,
        fromAddress: 'noreply@example.com',
        configurationSetName: 'bad config set!',
      })
    ).toThrow('aws_ses_configuration_set_invalid');
  });

  it('sends plain-text and HTML + text emails via SESv2 SendEmailCommand and strips CR/LF from subjects', async () => {
    const sent: SendEmailCommand[] = [];
    const fakeClient: AwsSesEmailClient = {
      async send(command) {
        sent.push(command);
        return { MessageId: `ses-${sent.length}` };
      },
    };
    const port = createAwsSesNotificationDeliveryPort({
      client: fakeClient,
      fromAddress: 'noreply@example.com',
      fromName: 'Authrim Login',
      configurationSetName: 'authrim_tx',
    });
    expect(await port.isAvailable(TENANT_OWNER)).toBe(true);

    const plainResult = await port.deliver(
      deliveryInput({
        channel: 'email',
        to: 'alice@example.com',
        replyTo: 'support@example.com',
        subject: 'Your OTP\r\nBcc: evil@example.com',
        body: 'Code: 654321',
      })
    );
    expect(plainResult).toEqual({ delivery: 'delivered', messageId: 'ses-1' });
    expect(sent[0].input).toEqual({
      FromEmailAddress: 'Authrim Login <noreply@example.com>',
      Destination: { ToAddresses: ['alice@example.com'] },
      ReplyToAddresses: ['support@example.com'],
      ConfigurationSetName: 'authrim_tx',
      Content: {
        Simple: {
          Subject: { Data: 'Your OTP Bcc: evil@example.com', Charset: 'UTF-8' },
          Body: { Text: { Data: 'Code: 654321', Charset: 'UTF-8' } },
        },
      },
    });

    const htmlResult = await port.deliver(
      deliveryInput({
        channel: 'email',
        to: 'bob@example.com',
        subject: 'Team Invitation',
        body: '<html><body><p>Accept invitation</p></body></html>',
        metadata: { textBody: 'Accept invitation' },
      })
    );
    expect(htmlResult).toEqual({ delivery: 'delivered', messageId: 'ses-2' });
    expect(sent[1].input.Content?.Simple?.Body).toEqual({
      Html: { Data: '<html><body><p>Accept invitation</p></body></html>', Charset: 'UTF-8' },
      Text: { Data: 'Accept invitation', Charset: 'UTF-8' },
    });
  });

  it('rejects non-email channels, malformed recipients, empty body, and SDK errors cleanly', async () => {
    const fakeClient: AwsSesEmailClient = {
      async send() {
        throw new Error('AccountSendingPausedException');
      },
    };
    const port = createAwsSesNotificationDeliveryPort({
      client: fakeClient,
      fromAddress: 'noreply@example.com',
    });

    expect(
      await port.deliver(
        deliveryInput({
          channel: 'sms',
          to: '+819012345678',
          body: 'code',
        })
      )
    ).toEqual({ delivery: 'permanent_failure' });

    expect(
      await port.deliver(
        deliveryInput({
          channel: 'email',
          to: 'bad address',
          subject: 'Test',
          body: 'hello',
        })
      )
    ).toEqual({ delivery: 'permanent_failure' });

    expect(
      await port.deliver(
        deliveryInput({
          channel: 'email',
          to: 'alice@example.com',
          subject: 'Test',
          body: '',
        })
      )
    ).toEqual({ delivery: 'permanent_failure' });

    expect(
      await port.deliver(
        deliveryInput({
          channel: 'email',
          to: 'alice@example.com',
          subject: 'Test',
          body: 'hello',
        })
      )
    ).toEqual({ delivery: 'permanent_failure' });
  });

  it('enforces AUTH_RUNTIME_PORTS.rateLimit email quota before invoking NOTIFICATION_DELIVERY_PORT', async () => {
    let deliveries = 0;
    const rateLimitKeys: string[] = [];
    const port = createAwsSesNotificationDeliveryPort({
      client: {
        async send() {
          deliveries += 1;
          return { MessageId: `ses-quota-${deliveries}` };
        },
      },
      fromAddress: 'noreply@example.com',
    });

    let allowQuota = true;
    const env = {
      NOTIFICATION_DELIVERY_PORT: port,
      AUTH_RUNTIME_PORTS: {
        rateLimit: {
          async check(input: { key: string; maxRequests: number }) {
            rateLimitKeys.push(input.key);
            return {
              allowed: allowQuota,
              current: allowQuota ? 1 : input.maxRequests + 1,
              limit: input.maxRequests,
              remaining: allowQuota ? input.maxRequests - 1 : 0,
              resetAt: Math.floor(Date.now() / 1000) + 60,
            };
          },
          async reset() {},
        },
      },
    } as unknown as Env;

    const ok = await produceNotificationDelivery(
      env,
      deliveryInput({
        channel: 'email',
        to: 'alice@example.com',
        subject: 'Verification code',
        body: 'Code: 111222',
      })
    );
    expect(ok.delivery).toBe('delivered');
    expect(deliveries).toBe(1);
    expect(rateLimitKeys.length).toBeGreaterThan(0);

    allowQuota = false;
    await expect(
      produceNotificationDelivery(
        env,
        deliveryInput({
          channel: 'email',
          to: 'alice@example.com',
          subject: 'Verification code',
          body: 'Code: 333444',
        })
      )
    ).rejects.toBeInstanceOf(NotificationQuotaExceededError);
    expect(deliveries).toBe(1);
  });

  it('shares a single global deployment email quota counter across tenants while keeping per-tenant counters separate', async () => {
    let deliveries = 0;
    const counters = new Map<string, number>();
    const observedChecks: Array<{ tenantId: string | undefined; key: string }> = [];
    const port = createAwsSesNotificationDeliveryPort({
      client: {
        async send() {
          deliveries += 1;
          return { MessageId: `ses-shared-${deliveries}` };
        },
      },
      fromAddress: 'noreply@example.com',
    });

    const env = {
      EMAIL_TENANT_HOURLY_MAX: '5',
      EMAIL_DEPLOYMENT_HOURLY_MAX: '2',
      NOTIFICATION_DELIVERY_PORT: port,
      AUTH_RUNTIME_PORTS: {
        rateLimit: {
          async check(input: { tenantId?: string; key: string; maxRequests: number }) {
            observedChecks.push({ tenantId: input.tenantId, key: input.key });
            const scopeId = input.tenantId === undefined ? 'global' : `tenant:${input.tenantId}`;
            const bucketKey = `${scopeId}|${input.key}`;
            const next = (counters.get(bucketKey) ?? 0) + 1;
            counters.set(bucketKey, next);
            return {
              allowed: next <= input.maxRequests,
              current: next,
              limit: input.maxRequests,
              remaining: Math.max(0, input.maxRequests - next),
              resetAt: Math.floor(Date.now() / 1000) + 60,
            };
          },
          async reset() {},
        },
      },
    } as unknown as Env;

    const sendForTenant = (tenantId: string, idx: number) =>
      produceNotificationDelivery(env, {
        ...deliveryInput({
          channel: 'email',
          to: `user-${idx}@example.com`,
          subject: 'Verification code',
          body: `Code: ${100000 + idx}`,
        }),
        owner: { owner: 'tenant', tenantId },
        idempotencyKey: `idem-${tenantId}-${idx}`,
      });

    expect((await sendForTenant('tenant-a', 1)).delivery).toBe('delivered');
    expect((await sendForTenant('tenant-b', 2)).delivery).toBe('delivered');
    // Third email across a third tenant hits the shared deployment cap of 2 even though each tenant cap is 5.
    await expect(sendForTenant('tenant-c', 3)).rejects.toBeInstanceOf(
      NotificationQuotaExceededError
    );
    expect(deliveries).toBe(2);
    expect(observedChecks.filter((entry) => entry.key.endsWith(':email_quota_deployment'))).toEqual(
      [
        {
          tenantId: undefined,
          key: 'rate-limit:email-quota-hourly:deployment:email_quota_deployment',
        },
        {
          tenantId: undefined,
          key: 'rate-limit:email-quota-hourly:deployment:email_quota_deployment',
        },
        {
          tenantId: undefined,
          key: 'rate-limit:email-quota-hourly:deployment:email_quota_deployment',
        },
      ]
    );
  });
});
