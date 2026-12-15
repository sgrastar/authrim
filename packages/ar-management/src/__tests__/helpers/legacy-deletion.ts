/**
 * A deletion the legacy saga left behind (before the runner): the account `deleting` or `deleted`
 * under the saga's own operation, its removal rows `account-routing-removal:X:<n>` prepared, no
 * accept row and no stored plan.
 */
import {
  accountDeletionId,
  createLookupBlindIndexes,
  validateAccountDirectoryRemovalPublication,
} from '@authrim/ar-lib-core';
import { KEYS, ROUTE, TENANT, type DeletionFixture } from './account-deletion-fixture';

export async function seedLegacyDeletion(
  fixture: DeletionFixture,
  userId: string,
  state: 'deleting' | 'deleted',
  options: {
    /** Core `deleted_at` (ms); null: an account from before the column was written. */
    deletedAtMs?: number | null;
    /** `created_at` (seconds) of the legacy rows. */
    rowsCreatedAt?: number;
    /** The recorded `lifecycle_requested_at_ms` (absent: none, as on rows from before the key). */
    requestedAtMs?: number;
  } = {}
): Promise<{ deletionId: string; rowIds: string[] }> {
  const accountId = `account:${userId}`;
  const deletionId = await accountDeletionId(TENANT, accountId);
  const metadata = {
    status: state,
    lifecycle_version_ms: 1_700_000_000_000,
    lifecycle_operation_id: 'legacy-saga-operation',
    ...(options.requestedAtMs !== undefined
      ? { lifecycle_requested_at_ms: options.requestedAtMs }
      : {}),
  };
  fixture.core.db
    .prepare(
      `UPDATE identity_accounts
          SET lifecycle_state = ?, directory_publication_state = 'disabled', deleted_at = ?,
              metadata_json = ?
        WHERE id = ?`
    )
    .run(
      state,
      options.deletedAtMs === undefined ? 1_700_000_000_000 : options.deletedAtMs,
      JSON.stringify(metadata),
      accountId
    );
  const accountIndexes = await createLookupBlindIndexes('account_id', accountId, KEYS);
  const email = await createLookupBlindIndexes('email_exact', 'a@example.com', KEYS);
  const rowIds: string[] = [];
  for (const [n, extra] of [[1, email]] as const) {
    const operationId = `${deletionId}:${n}`;
    const publication = await validateAccountDirectoryRemovalPublication({
      operationId,
      idempotencyKey: operationId,
      tenantId: TENANT,
      accountId,
      routeProjection: ROUTE,
      scope: 'account',
      indexes: [...accountIndexes, ...extra],
    });
    const id = `account-routing-removal:${operationId}`;
    rowIds.push(id);
    const createdAt = options.rowsCreatedAt ?? 1_700_000_000;
    fixture.core.db
      .prepare(
        `INSERT INTO core_event_outbox (
           id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id, operation_id,
           route_generation, route_schema_version, hmac_key_generation, payload_json, status,
           attempt_count, created_at, updated_at
         ) VALUES (?, ?, 'account_routing', 'account.routing', 'account_deleted', 'account', ?, ?,
                   1, 1, 1, ?, 'prepared', 0, ?, ?)`
      )
      .run(id, TENANT, accountId, operationId, JSON.stringify(publication), createdAt, createdAt);
  }
  return { deletionId, rowIds };
}
