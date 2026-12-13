import { AwsSetupError } from './setup-aws-cli.mjs';

const invalid = () => {
  throw new AwsSetupError('aws_setup_signing_key_store_invalid');
};
/** setup-execution-plan.mjs NEW_ENVIRONMENT_MODE (kept equal by a test; no import cycle). */
export const SIGNING_KEY_STORE_MODE = 'new-environment';
/** The bootstrap-administrator stack that grants the database service role its KMS rights. */
export const SIGNING_KEY_ROLES_STACK = 'signingKeyRoles';
export const SIGNING_KEY_ROLES_TEMPLATE = 'saml-idp-bootstrap-roles-signing-keys.yaml';
/** Its record in the setup state: part of the access stage, which completes only after it. */
export const SIGNING_KEY_ROLES_RECORD = 'access-signing-keys';

/**
 * Absent keeps the signing-key store off. Present (`{}` only, no keys at all) provisions it: the
 * database bootstrap stack creates a KMS key, and the maintenance job may then create and rotate
 * the OIDC signing keys of the platform tenant, sealed under data keys that key wraps, in the
 * core database. A new environment only.
 */
export function normalizeSetupSigningKeyStore(config) {
  const value = config.signingKeyStore;
  if (value === undefined) return undefined;
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).length > 0)
    invalid();
  if (config.mode !== SIGNING_KEY_STORE_MODE)
    throw new AwsSetupError('aws_setup_signing_key_store_requires_new_environment');
  return {};
}

/** Database bootstrap stack parameters; none when the store is off, so the stack stays as before. */
export function signingKeyStoreStackParameters(config) {
  return normalizeSetupSigningKeyStore(config) === undefined ? {} : { SigningKeyStore: 'enabled' };
}

/** Bootstrap roles stack parameters at the access stage: the job boundary's KMS statement. */
export function signingKeyStoreBootstrapParameters(config) {
  return normalizeSetupSigningKeyStore(config) === undefined
    ? {}
    : { DbBootstrapSigningKeyStore: 'enabled' };
}

/**
 * Foundation stack parameters: the private KMS interface endpoint the bootstrap job reaches KMS
 * through. None when the store is off, so the stack stays as before.
 */
export function signingKeyStoreFoundationParameters(config) {
  return normalizeSetupSigningKeyStore(config) === undefined
    ? {}
    : { KmsInterfaceEndpoint: 'enabled' };
}

/**
 * The maintenance function's resulting environment, as the template sets it. `keyArn` returns the
 * database stack's `SigningKeyKmsKeyArn` output; it is called only when the store is selected.
 */
export function signingKeyStoreEnvironment(config, keyArn) {
  return normalizeSetupSigningKeyStore(config) === undefined
    ? {}
    : { AUTHRIM_AWS_SIGNING_KEY_KMS_KEY_ARN: keyArn() };
}
