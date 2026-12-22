import { AwsSetupError } from './setup-aws-cli.mjs';

const EMAIL_ADDRESS = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/u;
const CONFIG_SET = /^[A-Za-z0-9_-]{1,64}$/u;

const invalid = () => {
  throw new AwsSetupError('aws_setup_email_delivery_invalid');
};

function nonEmptyText(value, max) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    ![...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  );
}

/**
 * Opt-in outbound email delivery for a fresh AWS environment (`freshEnvironment.email`).
 * Absent or `{ provider: 'disabled' }` keeps outbound email off (`0` extra USD/day, no SES VPC
 * endpoint). `{ provider: 'ses', fromAddress, fromName?, configurationSetName? }` provisions the
 * private-VPC Amazon SES interface endpoint (`com.amazonaws.<region>.email`) and wires
 * `NOTIFICATION_DELIVERY_PORT` via `@aws-sdk/client-sesv2`.
 */
export function normalizeSetupEmailValue(value) {
  if (value === undefined) return undefined;
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) invalid();
  if (value.provider === 'disabled') {
    if (Object.keys(value).some((key) => key !== 'provider')) invalid();
    return { provider: 'disabled' };
  }
  if (value.provider === 'ses') {
    const allowed = ['provider', 'fromAddress', 'fromName', 'configurationSetName'];
    if (Object.keys(value).some((key) => !allowed.includes(key))) invalid();
    if (!nonEmptyText(value.fromAddress, 320) || !EMAIL_ADDRESS.test(value.fromAddress)) invalid();
    if (
      value.fromName !== undefined &&
      (!nonEmptyText(value.fromName, 128) ||
        value.fromName.trim().length === 0 ||
        /["<>\\]/u.test(value.fromName))
    ) {
      invalid();
    }
    if (
      value.configurationSetName !== undefined &&
      (!nonEmptyText(value.configurationSetName, 64) ||
        !CONFIG_SET.test(value.configurationSetName))
    ) {
      invalid();
    }
    return {
      provider: 'ses',
      fromAddress: value.fromAddress,
      ...(value.fromName !== undefined ? { fromName: value.fromName } : {}),
      ...(value.configurationSetName !== undefined
        ? { configurationSetName: value.configurationSetName }
        : {}),
    };
  }
  return invalid();
}

export function normalizeSetupEmail(config) {
  const email = config?.freshEnvironment?.email;
  if (email === undefined) return undefined;
  if (config.mode !== 'new-environment') {
    throw new AwsSetupError('aws_setup_email_delivery_requires_new_environment');
  }
  return normalizeSetupEmailValue(email);
}

export function isSesEmailEnabled(config) {
  return normalizeSetupEmail(config)?.provider === 'ses';
}

export function emailDeliveryFoundationParameters(config) {
  return isSesEmailEnabled(config) ? { SesInterfaceEndpoint: 'enabled' } : {};
}

export function emailDeliveryRuntimeBindParameters(config, sesEndpointSecurityGroupId) {
  return isSesEmailEnabled(config)
    ? { SesEndpointSecurityGroupId: sesEndpointSecurityGroupId() }
    : {};
}

export function emailDeliveryWorkloadParameters(config, sesEndpointSecurityGroupId) {
  return isSesEmailEnabled(config)
    ? {
        SesDeliveryEnabled: 'true',
        SesEndpointSecurityGroupId: sesEndpointSecurityGroupId(),
      }
    : {};
}

export function freshEmailManifest(config) {
  const normalized = normalizeSetupEmail(config);
  if (normalized === undefined) return undefined;
  return {
    formatVersion: 1,
    ...normalized,
  };
}
