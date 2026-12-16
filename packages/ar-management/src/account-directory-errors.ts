export const ACCOUNT_DIRECTORY_WRITE_BINDING_UNAVAILABLE =
  'account_directory_write_binding_unavailable';
/**
 * Thrown by an in-process directory binding (the AWS Admin API's) when the request has no time
 * left for a publication or removal; the routing outbox row is its durable retry. Cloudflare's
 * binding never throws it.
 */
export const ACCOUNT_DIRECTORY_PUBLISH_DEADLINE = 'account_directory_publish_deadline';
/** A creation refused after its reservation: the address belongs to a deleted account. */
export const ACCOUNT_CREATION_REREGISTRATION_BLOCKED = 'email_reregistration_blocked';
/** The re-check after the reservation could not be answered; nothing was written. */
export const ACCOUNT_REGISTRATION_CHECK_UNAVAILABLE = 'account_registration_check_unavailable';
export const LOOKUP_REGISTRY_GENERATION_PROPAGATING = 'lookup_registry_generation_mismatch';

export function isAccountDirectoryWriteBindingUnavailable(error: unknown): boolean {
  return error instanceof Error && error.message === ACCOUNT_DIRECTORY_WRITE_BINDING_UNAVAILABLE;
}

export function isLookupRegistryGenerationPropagating(error: unknown): boolean {
  return error instanceof Error && error.message === LOOKUP_REGISTRY_GENERATION_PROPAGATING;
}

export const LOOKUP_REGISTRY_SNAPSHOT_UNAVAILABLE = 'lookup_registry_snapshot_unavailable';

/**
 * The lookup registry is published to KV, so a Worker can read it a moment before the snapshot or
 * its generation pointer has reached that location (most visibly right after an environment's
 * first publication). Nothing is wrong with the request: the caller should send it again.
 */
export function lookupRegistryPropagationError(
  error: unknown
): { error: string; error_description: string } | null {
  if (isLookupRegistryGenerationPropagating(error)) {
    return {
      error: 'snapshot_generation_propagating',
      error_description: 'Runtime lookup registry generation is propagating; retry shortly',
    };
  }
  if (error instanceof Error && error.message === LOOKUP_REGISTRY_SNAPSHOT_UNAVAILABLE) {
    return {
      error: LOOKUP_REGISTRY_SNAPSHOT_UNAVAILABLE,
      error_description: 'Runtime lookup registry snapshot is propagating; retry shortly',
    };
  }
  return null;
}
