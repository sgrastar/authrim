/**
 * The tenant secrets the sign-in path reads from the tenant's key state on AWS, where nothing
 * creates a secret on first use (the Cloudflare KeyManager does): written once, at the tenant's
 * setup, into the same sealed key state as its signing keys (key-state-store.ts).
 *
 * - `tenant:<tenant>:consent:ip-salt`: the salt of the IP hashes kept with consent records.
 * - `identifier-salt:default`: the tenant's own salt for pairwise and persistent identifiers.
 * - `field-mapping-hash`: the key of a mapping's hash step.
 * - `tenant:<tenant>:subject-reference`: the key material of the sealed account reference a
 *   token carries when its sub is not the user's id.
 * - `tenant:<tenant>:external-idp:token-key`: the key of the external providers' secrets and the
 *   tokens they issue. Read by external sign-in alone.
 *
 * Each is made as the KeyManager makes a secret (32 random bytes, base64url) and only when it is
 * missing: a secret already there is never replaced, so a re-run, or a state imported with its own
 * secrets, changes nothing. A change is one atomic batch on the core database owner's connection:
 * the compare-and-swap write of the newly sealed state and one `core_audit_events` row; a lost race
 * commits nothing (`KeyStateConflictError`). Refusals are the signing-key action's
 * (`SigningKeyMaintenanceError`, `signingKeyFailureName`), so the setup reports them by the codes it
 * knows. Results and audit rows name secrets, never values.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseAdapter } from '@authrim/ar-lib-core';
import {
  openKeyManagerState,
  sealKeyManagerState,
  type KeyStateDataKeyPort,
} from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import {
  MAX_PORTABLE_SECRETS,
  type KeyManagerTenantBackupSnapshot,
} from '@authrim/ar-lib-core/services/tenant-portability/key-manager-portability';
import { coreBatchGuardStatement, refusedByCoreBatchGuard } from './core-batch-guard';
import { SigningKeyMaintenanceError } from './signing-key-seed';
import {
  createKeyStateStore,
  KEY_STATE_KEY,
  KEY_STATE_NAMESPACE,
  KeyStateConflictError,
  KeyStateRowMismatchError,
  keyStateWriteError,
} from './key-state-store';
import { tenantSetupSecretRefs, tenantSignInSecretRefs } from './tenant-secret-refs';

export { tenantSignInSecretRefs };

export interface TenantSecretsContext {
  /** The core database owner's connection. */
  adapter: DatabaseAdapter;
  /** The job's KMS data key port (opening the state and sealing the new one). */
  dataKeys: KeyStateDataKeyPort;
  tenantId: string;
  now: number;
  /** Audit row id; a random UUID by default. */
  id?: () => string;
  /** 32 random bytes; the platform's CSPRNG by default (a seam for tests). */
  randomBytes?: () => Uint8Array;
}

export interface TenantSecretsResult {
  changed: boolean;
  /** The names of the secrets made by this run (never their values). */
  created: string[];
  revision: number;
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function defaultRandomBytes(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

/** A secret as the KeyManager makes one, so either runtime reads it the same way. */
function newSecret(
  secretRef: string,
  now: number,
  randomBytes: () => Uint8Array
): KeyManagerTenantBackupSnapshot['rsa']['secrets'][string] {
  const bytes = randomBytes();
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32)
    throw new Error('aws_tenant_secrets_random_invalid');
  return {
    secretRef,
    active: { kid: `secret-${now}-${randomUUID()}`, value: base64Url(bytes), createdAt: now },
    updatedAt: now,
  };
}

/**
 * Write every setup secret the tenant's key state lacks. Needs existing key state (the tenant's
 * signing keys are written first). Idempotent: when every secret is there nothing is sealed,
 * written or audited.
 */
export async function initializeTenantSecrets(
  context: TenantSecretsContext
): Promise<TenantSecretsResult> {
  if (!Number.isSafeInteger(context.now) || context.now < 0)
    throw new SigningKeyMaintenanceError('invalid_input');
  const store = createKeyStateStore(context.adapter);
  const row = await store.read(context.tenantId);
  // Written on top of the signing keys' state, never as a state of its own.
  if (!row) throw new SigningKeyMaintenanceError('not_initialized');
  const opened = await openKeyManagerState({
    tenantId: context.tenantId,
    envelope: row.envelope,
    dataKeys: context.dataKeys,
  });
  if (opened.revision !== row.revision) throw new KeyStateRowMismatchError();
  const secrets = opened.snapshot.rsa.secrets;
  const missing = tenantSetupSecretRefs(context.tenantId).filter(
    (secretRef) => !Object.hasOwn(secrets, secretRef)
  );
  if (missing.length === 0) return { changed: false, created: [], revision: row.revision };
  if (Object.keys(secrets).length + missing.length > MAX_PORTABLE_SECRETS)
    throw new Error('aws_tenant_secrets_limit');

  const randomBytes = context.randomBytes ?? defaultRandomBytes;
  const snapshot: KeyManagerTenantBackupSnapshot = structuredClone(opened.snapshot);
  // Every change of the state is one revision higher than the state it was made from.
  snapshot.revision = (snapshot.revision ?? 0) + 1;
  for (const secretRef of missing) {
    Object.defineProperty(snapshot.rsa.secrets, secretRef, {
      value: newSecret(secretRef, context.now, randomBytes),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  const envelope = await sealKeyManagerState({
    tenantId: context.tenantId,
    snapshot,
    dataKeys: context.dataKeys,
  });
  const stateRow = `SELECT 1 FROM core_coordination_state
                     WHERE scope_id = ? AND namespace = ? AND state_key = ?`;
  const statements = [
    // The row as it was read, checked first inside the batch: a lost race commits nothing.
    coreBatchGuardStatement(context.tenantId, {
      sql: `EXISTS (${stateRow} AND epoch_or_version = ?)`,
      params: [context.tenantId, KEY_STATE_NAMESPACE, KEY_STATE_KEY, row.revision],
    }),
    ...store.statementsForWrite({
      tenantId: context.tenantId,
      envelope,
      expectedRevision: row.revision,
      now: context.now,
    }),
    {
      sql: `INSERT INTO core_audit_events (
              id, tenant_id, event_category, event_type, result, severity,
              actor_type, actor_id, resource_type, resource_id, reason_code,
              payload_json, event_at, created_at
            ) VALUES (?, ?, 'signing_key', ?, 'success', 'info', 'maintenance', ?, 'tenant_secrets', ?, NULL, ?, ?, ?)`,
      params: [
        (context.id ?? randomUUID)(),
        context.tenantId,
        'key_manager.tenant_secrets.initialize',
        'aws-maintenance:key_manager.tenant_secrets.initialize',
        context.tenantId,
        JSON.stringify({
          tenantId: context.tenantId,
          previousRevision: row.revision,
          revision: envelope.revision,
          created: missing,
        }),
        context.now,
        context.now,
      ],
    },
  ];
  try {
    await context.adapter.batch(statements, { retry: false });
  } catch (error) {
    if (refusedByCoreBatchGuard(error)) throw new KeyStateConflictError();
    throw keyStateWriteError(error);
  }
  return { changed: true, created: missing, revision: envelope.revision };
}
