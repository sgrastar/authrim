import { AwsSetupError } from './setup-aws-cli.mjs';

const invalid = () => {
  throw new AwsSetupError('aws_setup_signing_key_store_invalid');
};
/** setup-execution-plan.mjs NEW_ENVIRONMENT_MODE (kept equal by a test; no import cycle). */
export const SIGNING_KEY_STORE_MODE = 'new-environment';
/**
 * The bootstrap-administrator stack that creates the KMS key (and alias). No deployment role gets
 * kms rights: the job role and its boundary name the key's exact ARN, passed as a parameter.
 */
export const SIGNING_KEY_STACK = 'signingKey';
export const SIGNING_KEY_TEMPLATE = 'saml-idp-signing-key.yaml';
/** Its record in the setup state: part of the bootstrap stage, which completes only after it. */
export const SIGNING_KEY_RECORD = 'bootstrap-signing-key';
/** The key stack's output holding the key ARN. */
export const SIGNING_KEY_ARN_OUTPUT = 'SigningKeyKmsKeyArn';

/**
 * Absent keeps the signing-key store off. Present (`{}` only, no keys at all) provisions it: the
 * bootstrap administrator's key stack creates a KMS key, and the maintenance job may then create and rotate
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

/**
 * Database bootstrap stack parameters; none when the store is off, so the stack stays as before.
 * `keyArn` returns the key stack's output; it is called only when the store is selected.
 */
export function signingKeyStoreStackParameters(config, keyArn) {
  return normalizeSetupSigningKeyStore(config) === undefined
    ? {}
    : { SigningKeyKmsKeyArn: keyArn() };
}

/** Bootstrap roles stack parameters at the access stage: the job boundary's KMS statement. */
export function signingKeyStoreBootstrapParameters(config, keyArn) {
  return normalizeSetupSigningKeyStore(config) === undefined
    ? {}
    : { DbBootstrapSigningKeyKmsKeyArn: keyArn() };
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
 * key stack's `SigningKeyKmsKeyArn` output; it is called only when the store is selected.
 */
export function signingKeyStoreEnvironment(config, keyArn) {
  return normalizeSetupSigningKeyStore(config) === undefined
    ? {}
    : { AUTHRIM_AWS_SIGNING_KEY_KMS_KEY_ARN: keyArn() };
}
