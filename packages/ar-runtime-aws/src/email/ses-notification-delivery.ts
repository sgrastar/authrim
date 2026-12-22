import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import type {
  ImmediateNotificationDeliveryResult,
  NotificationDeliveryPort,
} from '@authrim/ar-lib-core';

export interface AwsSesEmailClient {
  send(
    command: SendEmailCommand,
    options?: { abortSignal?: AbortSignal }
  ): Promise<{ MessageId?: string }>;
}

export interface AwsSesNotificationDeliveryConfig {
  client: AwsSesEmailClient;
  fromAddress: string;
  fromName?: string;
  configurationSetName?: string;
}

const EMAIL_ADDRESS = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/u;
const SAFE_CONFIG_SET = /^[A-Za-z0-9_-]{1,64}$/u;

function isValidSesDisplayName(value: string): boolean {
  if (value.length === 0 || value.length > 128 || value.trim().length === 0) return false;
  if (/["<>\\]/u.test(value)) return false;
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

export function createAwsSesClient(region: string): SESv2Client {
  if (!/^[a-z]{2}(?:-[a-z]+)+-\d$/u.test(region)) {
    throw new Error('aws_ses_region_invalid');
  }
  return new SESv2Client({
    region,
    maxAttempts: 2,
    ignoreConfiguredEndpointUrls: true,
    requestHandler: { connectionTimeout: 3_000, requestTimeout: 10_000 },
  });
}

function formatFromAddress(address: string, displayName?: string): string {
  if (!displayName) return address;
  const trimmed = displayName.trim();
  if (!trimmed) return address;
  return `${trimmed} <${address}>`;
}

function looksLikeHtml(body: string): boolean {
  const trimmed = body.trim();
  return /^<!doctype\s+html/iu.test(trimmed) || /^<(?:html|div|p|table|body)\b/iu.test(trimmed);
}

/**
 * Default disabled notification delivery port (`0` extra AWS cost when SES is not enabled).
 */
export function createDisabledNotificationDeliveryPort(): NotificationDeliveryPort {
  return Object.freeze({
    isAvailable: async () => false,
    deliver: async () => ({ delivery: 'permanent_failure' as const }),
  });
}

/**
 * Thin Amazon SES v2 implementation of `NotificationDeliveryPort`.
 *
 * Only `channel === 'email'` is supported; SMS and push return `permanent_failure`. Because the
 * serving Lambda runs synchronously without an async e-mail retry worker, any SES send failure
 * returns `permanent_failure` so callers (OTP senders, step-up challenges, admin invitations)
 * surface an immediate delivery error rather than claiming a code was sent.
 */
export function createAwsSesNotificationDeliveryPort(
  config: AwsSesNotificationDeliveryConfig
): NotificationDeliveryPort {
  const fromAddress = config.fromAddress.trim();
  if (!EMAIL_ADDRESS.test(fromAddress) || fromAddress.length > 320) {
    throw new Error('aws_ses_from_address_invalid');
  }
  if (config.fromName !== undefined && config.fromName !== '') {
    if (!isValidSesDisplayName(config.fromName)) {
      throw new Error('aws_ses_from_name_invalid');
    }
  }
  const configurationSetName = config.configurationSetName?.trim();
  if (configurationSetName !== undefined && configurationSetName !== '') {
    if (!SAFE_CONFIG_SET.test(configurationSetName)) {
      throw new Error('aws_ses_configuration_set_invalid');
    }
  }
  const formattedFrom = formatFromAddress(fromAddress, config.fromName);

  return Object.freeze<NotificationDeliveryPort>({
    isAvailable: async () => true,
    async deliver(input): Promise<{
      delivery: ImmediateNotificationDeliveryResult;
      messageId?: string;
    }> {
      const payload = input.payload;
      if (payload.channel !== 'email') {
        return { delivery: 'permanent_failure' };
      }
      const recipient = typeof payload.to === 'string' ? payload.to.trim() : '';
      if (!EMAIL_ADDRESS.test(recipient) || recipient.length > 320) {
        return { delivery: 'permanent_failure' };
      }
      const replyTo = typeof payload.replyTo === 'string' ? payload.replyTo.trim() : '';
      if (replyTo && (!EMAIL_ADDRESS.test(replyTo) || replyTo.length > 320)) {
        return { delivery: 'permanent_failure' };
      }
      const subject =
        typeof payload.subject === 'string' && payload.subject.trim().length > 0
          ? payload.subject.replace(/[\r\n]+/gu, ' ').trim()
          : 'Authrim Notification';
      const body = typeof payload.body === 'string' ? payload.body : '';
      if (!body) {
        return { delivery: 'permanent_failure' };
      }
      const explicitText =
        typeof payload.metadata?.textBody === 'string' && payload.metadata.textBody.length > 0
          ? payload.metadata.textBody
          : undefined;
      const isHtml = explicitText !== undefined || looksLikeHtml(body);

      const command = new SendEmailCommand({
        FromEmailAddress: formattedFrom,
        Destination: { ToAddresses: [recipient] },
        ...(replyTo ? { ReplyToAddresses: [replyTo] } : {}),
        ...(configurationSetName ? { ConfigurationSetName: configurationSetName } : {}),
        Content: {
          Simple: {
            Subject: { Data: subject, Charset: 'UTF-8' },
            Body: isHtml
              ? {
                  Html: { Data: body, Charset: 'UTF-8' },
                  ...(explicitText ? { Text: { Data: explicitText, Charset: 'UTF-8' } } : {}),
                }
              : {
                  Text: { Data: body, Charset: 'UTF-8' },
                },
          },
        },
      });
      try {
        const response = input.abortSignal
          ? await config.client.send(command, { abortSignal: input.abortSignal })
          : await config.client.send(command);
        return {
          delivery: 'delivered',
          ...(response.MessageId ? { messageId: response.MessageId } : {}),
        };
      } catch (error) {
        if (input.abortSignal?.aborted) {
          throw error;
        }
        return { delivery: 'permanent_failure' };
      }
    },
  });
}
