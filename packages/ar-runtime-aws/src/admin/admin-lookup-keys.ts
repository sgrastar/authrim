import type { LookupBlindIndexKey } from '@authrim/ar-lib-core/services/lookup-directory/blind-index';
import {
  LOOKUP_HMAC_KEY_STATE_AUDIENCE,
  fingerprintLookupHmacKey,
  type ResolvedLookupHmacKeys,
} from '@authrim/ar-lib-core/services/lookup-directory/hmac-key-state';
import type { LookupHmacKeyProvider } from '@authrim/ar-lib-core/types/account-stores';

/** Account writes take exactly one Lookup key: there is no rotation on AWS yet. */
export const AWS_ADMIN_API_USERS_LOOKUP_KEY_ROTATION_UNSUPPORTED =
  'aws_admin_api_users_lookup_key_rotation_unsupported';

const ENVIRONMENT_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
/** How long a loaded key state claims to be valid; re-derived on every load. */
const STATE_TTL_SECONDS = 86_400;

/**
 * The Lookup HMAC keys of an AWS environment, from its deployment secret's `lookupReadKeys`
 * instead of Control's signed key state: exactly one key, read and written, in a `stable` state
 * with no previous key. The state's claims have the shape the signed state has (the fingerprint is
 * the one the key-state builder uses); nothing on AWS verifies a signature over them.
 */
export function createAwsLookupHmacKeyProvider(input: {
  environmentId: string;
  lookupReadKeys: readonly LookupBlindIndexKey[];
}): LookupHmacKeyProvider {
  if (!ENVIRONMENT_ID.test(input.environmentId)) throw new Error('aws_lookup_keys_invalid');
  if (input.lookupReadKeys.length !== 1)
    throw new Error(AWS_ADMIN_API_USERS_LOOKUP_KEY_ROTATION_UNSUPPORTED);
  const [key] = input.lookupReadKeys;
  if (!Number.isSafeInteger(key.generation) || key.generation < 1)
    throw new Error('aws_lookup_keys_invalid');
  const environmentId = input.environmentId;
  const { generation, secret } = key;
  // Computed once, on the first load; it refuses key material shorter than 32 bytes, as the
  // key-state builder does. A failed computation is not kept.
  let fingerprint: Promise<string> | undefined;
  return {
    async load({ nowMs }): Promise<ResolvedLookupHmacKeys> {
      if (!Number.isSafeInteger(nowMs) || nowMs < 1000) throw new Error('aws_lookup_keys_invalid');
      fingerprint ??= fingerprintLookupHmacKey(secret).catch((error: unknown) => {
        fingerprint = undefined;
        throw error;
      });
      const loadSec = Math.floor(nowMs / 1000);
      return {
        state: {
          iss: 'authrim-aws-deployment',
          aud: LOOKUP_HMAC_KEY_STATE_AUDIENCE,
          iat: loadSec,
          exp: loadSec + STATE_TTL_SECONDS,
          environmentId,
          generation,
          rotationState: 'stable',
          writeMode: 'current_only',
          current: {
            generation,
            keyId: `aws-lookup-${generation}`,
            slot: 'A',
            fingerprint: await fingerprint,
          },
          previous: null,
        },
        readKeys: [{ generation, secret }],
        writeKeys: [{ generation, secret }],
      };
    },
  };
}
