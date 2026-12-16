import type { D1DatabaseSession } from '@cloudflare/workers-types';
import {
  IDENTIFIER_REMOVAL_ACCOUNT_LIFECYCLE_STATES,
  accountDirectoryRemovalOutboxId,
  validateAccountDirectoryRemovalPublication,
  type AccountDirectoryPublishResult,
  type AccountDirectoryRemovalPublication,
  type DatabaseAdapter,
  type DatabaseSource,
  type LookupBlindIndex,
  type PreparedStatement,
} from '@authrim/ar-lib-core';
import type { AccountDirectoryOutboxClaim } from './account-directory-coordinator';
import { noRetryDatabaseAdapter } from './account-store-resolver';

interface AccountStateRow {
  lifecycle_state: string;
  directory_publication_state: string;
  account_route_generation: number | string;
}

interface RemovalOutboxRow {
  created_at: number | string;
  payload_json: string;
  status: string;
  attempt_count: number | string;
  lease_owner: string | null;
  event_kind: string;
}

interface ReservationRow {
  account_id: string;
  claim_state: string;
  created_at: number | string;
}

export interface AccountDirectoryRemovalCoordinatorDependencies {
  /** D1 runs without retry, as the raw D1 calls did; an adapter is used as given. */
  tenantCore: DatabaseSource;
  lookupForBucket(virtualBucket: number): Promise<DatabaseSource>;
  now: () => number;
}

function indexParams(index: LookupBlindIndex): unknown[] {
  return [
    index.virtualBucket,
    index.indexKind,
    index.normalizationVersion,
    index.hmacKeyGeneration,
    index.digest,
  ];
}

function integer(value: number | string, code: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(code);
  return parsed;
}

function expectedEventKind(scope: AccountDirectoryRemovalPublication['scope']): string {
  return scope === 'account' ? 'account_deleted' : 'identifier_removed';
}

function publicationIdentity(value: AccountDirectoryRemovalPublication): string {
  return JSON.stringify({
    ...value,
    indexes: [...value.indexes].sort(
      (left, right) =>
        left.indexKind.localeCompare(right.indexKind) ||
        left.hmacKeyGeneration - right.hmacKeyGeneration ||
        left.digest.localeCompare(right.digest)
    ),
  });
}

/**
 * T1 (spec §4 T): an account-scope removal retires the index for good. The row is written even
 * when it is absent (a restore or a lost publish), as a disabled/disabled row carrying
 * `retired_at`; an existing row is disabled. A retired row can never be pending or active again
 * (CHECK on `retired_at`), so no revival, cutover or bucket copy brings the deleted account's
 * index back. Nothing clears `retired_at`.
 *
 * `retiredAt` is the deletion's own stored time (its removal row's `created_at`), not the time
 * of this run: every retry and every mirror of a bucket under migration writes the same value,
 * so a write that reached only one mirror is completed to the same row by the retry (the
 * removal compares the mirrors' `retired_at`, and the bucket copy's digest includes it). Rows
 * that already differ converge on the earliest time: `disabled_at` and `retired_at` keep the
 * smaller of the stored and the written value (the bucket copy merges the same way), and the
 * stored time is never later than any earlier run's clock.
 */
export function retireAccountIndex(
  lookup: D1DatabaseSession,
  publication: Pick<
    AccountDirectoryRemovalPublication,
    'tenantId' | 'accountId' | 'routeProjection'
  >,
  index: LookupBlindIndex,
  retiredAt: number,
  now: number
) {
  const statement = retireAccountIndexStatement(publication, index, retiredAt, now);
  return lookup.prepare(statement.sql).bind(...(statement.params ?? []));
}

function retireAccountIndexStatement(
  publication: Pick<
    AccountDirectoryRemovalPublication,
    'tenantId' | 'accountId' | 'routeProjection'
  >,
  index: LookupBlindIndex,
  retiredAt: number,
  now: number
): PreparedStatement {
  const projection = publication.routeProjection;
  return {
    sql: `INSERT INTO lookup_identifiers (
         virtual_bucket, index_kind, normalization_version, hmac_key_generation,
         identifier_blind_digest, tenant_id, account_id, route_schema_version,
         account_route_generation, required_binding_route_generation, residency_policy_id,
         route_projection_json, tenant_lifecycle_state, runtime_route_status,
         lifecycle_state, created_at, updated_at, disabled_at, retired_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'disabled', 'disabled', ?, ?, ?, ?)
       ON CONFLICT (
         virtual_bucket, index_kind, normalization_version, hmac_key_generation,
         identifier_blind_digest, tenant_id, account_id
       ) DO UPDATE SET
         lifecycle_state = 'disabled',
         runtime_route_status = 'disabled',
         disabled_at = ${earliestTime('disabled_at')},
         retired_at = ${earliestTime('retired_at')},
         updated_at = excluded.updated_at`,
    params: [
      ...indexParams(index),
      publication.tenantId,
      publication.accountId,
      projection.schemaVersion,
      projection.accountRouteGeneration,
      Math.max(...projection.targets.map((target) => target.requiredBindingRouteGeneration)),
      projection.residencyPolicyId,
      JSON.stringify(projection),
      retiredAt,
      now,
      retiredAt,
      retiredAt,
    ],
  };
}

/** The earlier of the stored and the written time (portable: no two-argument MIN). */
function earliestTime(column: 'disabled_at' | 'retired_at'): string {
  return `CASE WHEN lookup_identifiers.${column} IS NULL
                  OR lookup_identifiers.${column} > excluded.${column}
                THEN excluded.${column} ELSE lookup_identifiers.${column} END`;
}

export class AccountDirectoryRemovalCoordinator {
  constructor(private readonly dependencies: AccountDirectoryRemovalCoordinatorDependencies) {}

  async remove(
    input: AccountDirectoryRemovalPublication,
    claim?: AccountDirectoryOutboxClaim
  ): Promise<AccountDirectoryPublishResult> {
    const publication = await validateAccountDirectoryRemovalPublication(input);
    const tenant = noRetryDatabaseAdapter(this.dependencies.tenantCore, 'account-directory-core');
    const account = await tenant.queryOne<AccountStateRow>(
      `SELECT lifecycle_state, directory_publication_state, account_route_generation
         FROM identity_accounts WHERE tenant_id = ? AND id = ?`,
      [publication.tenantId, publication.accountId]
    );
    if (!account) throw new Error('directory_removal_account_not_found');
    if (
      Number(account.account_route_generation) !==
        publication.routeProjection.accountRouteGeneration ||
      (publication.scope === 'account'
        ? account.directory_publication_state !== 'disabled' ||
          !['deleting', 'deleted'].includes(account.lifecycle_state)
        : account.directory_publication_state !== 'active' ||
          !IDENTIFIER_REMOVAL_ACCOUNT_LIFECYCLE_STATES.includes(account.lifecycle_state))
    ) {
      throw new Error('directory_removal_account_state_conflict');
    }

    const outboxId = accountDirectoryRemovalOutboxId(publication.operationId);
    const outbox = await tenant.queryOne<RemovalOutboxRow>(
      `SELECT created_at, payload_json, status, attempt_count, lease_owner, event_type AS event_kind
         FROM core_event_outbox
        WHERE id = ? AND tenant_id = ? AND outbox_kind = 'account_routing' AND subject_id = ?`,
      [outboxId, publication.tenantId, publication.accountId]
    );
    if (
      !outbox ||
      outbox.event_kind !== expectedEventKind(publication.scope) ||
      !['pending', 'leased', 'retry', 'succeeded'].includes(outbox.status)
    ) {
      throw new Error('directory_removal_outbox_not_runnable');
    }
    if (
      claim &&
      (outbox.status !== 'leased' ||
        outbox.lease_owner !== claim.ownerId ||
        Number(outbox.attempt_count) !== claim.fencingToken)
    ) {
      throw new Error('directory_removal_outbox_stale_lease');
    }
    let persisted: AccountDirectoryRemovalPublication;
    try {
      persisted = await validateAccountDirectoryRemovalPublication(
        JSON.parse(outbox.payload_json) as AccountDirectoryRemovalPublication
      );
    } catch {
      throw new Error('directory_removal_outbox_payload_invalid');
    }
    if (publicationIdentity(persisted) !== publicationIdentity(publication)) {
      throw new Error('directory_removal_outbox_payload_mismatch');
    }

    const now = this.dependencies.now();
    // The removal acts on what existed when it was prepared. The same removal can run twice at
    // once (the routing-outbox processor and the unlink scheduler both execute it), so a slow run
    // can reach the lookup after the identifier was added again. The identifier's reservation
    // records when its current owner acquired it (a re-add re-acquires it, with a new created_at),
    // so a reservation acquired after this removal was prepared belongs to a later add: this run
    // leaves that reservation and the route behind it alone. Account removals are not fenced: an
    // account id is never added again.
    const preparedAt = integer(outbox.created_at, 'directory_removal_outbox_time_invalid');
    const fence = publication.scope === 'identifier' ? preparedAt : Number.MAX_SAFE_INTEGER;
    // The store is kept per bucket; each use opens its own primary session, as before.
    const lookupByBucket = new Map<number, Promise<DatabaseSource>>();
    const lookupForBucket = async (virtualBucket: number): Promise<DatabaseAdapter> => {
      let lookup = lookupByBucket.get(virtualBucket);
      if (!lookup) {
        lookup = this.dependencies.lookupForBucket(virtualBucket);
        lookupByBucket.set(virtualBucket, lookup);
      }
      return noRetryDatabaseAdapter(await lookup, 'account-directory-lookup');
    };

    for (const index of publication.indexes) {
      const lookup = await lookupForBucket(index.virtualBucket);
      const reservationKey = [
        index.virtualBucket,
        publication.tenantId,
        index.indexKind,
        index.normalizationVersion,
        index.hmacKeyGeneration,
        index.digest,
      ];
      let newerAdd = false;
      let foreignReservation = false;
      if (index.indexKind !== 'account_id') {
        const reservation = await lookup.queryOne<ReservationRow>(
          `SELECT account_id, claim_state, created_at
             FROM lookup_identifier_claims
            WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
              AND index_kind = ? AND normalization_version = ? AND hmac_key_generation = ?
              AND identifier_blind_digest = ? AND claim_id = ''`,
          reservationKey
        );
        // A reservation of ANOTHER account is never touched: an earlier run of this removal
        // released the identifier and the other account has acquired it since (or it was
        // inconsistent from the start). Either way this account's own route row is still disabled
        // below, and the remaining identifiers of the removal are not held up by it.
        foreignReservation =
          reservation !== null && reservation.account_id !== publication.accountId;
        newerAdd =
          reservation !== null &&
          !foreignReservation &&
          integer(reservation.created_at, 'directory_removal_time_invalid') > fence;
      }

      // The route row is disabled unless the account's own reservation of the identifier is newer
      // than the removal (a later add of the same account).
      await lookup.batch([
        {
          sql: `UPDATE lookup_bucket_counters
                SET estimated_active_identifier_count = CASE
                      WHEN estimated_active_identifier_count > 0
                      THEN estimated_active_identifier_count - 1
                      ELSE 0
                    END,
                    reconciliation_cursor = 'identifier-batch',
                    reconciliation_error_code = NULL,
                    updated_at = ?
              WHERE virtual_bucket = ?
                AND EXISTS (
                  SELECT 1 FROM lookup_identifiers
                   WHERE virtual_bucket = ? AND index_kind = ? AND normalization_version = ?
                     AND hmac_key_generation = ? AND identifier_blind_digest = ?
                     AND tenant_id = ? AND account_id = ? AND lifecycle_state = 'active'
                     AND NOT EXISTS (
                       SELECT 1 FROM lookup_identifier_claims reservation
                        WHERE reservation.claim_kind = 'reservation'
                          AND reservation.virtual_bucket = lookup_identifiers.virtual_bucket
                          AND reservation.tenant_id = lookup_identifiers.tenant_id
                          AND reservation.index_kind = lookup_identifiers.index_kind
                          AND reservation.normalization_version = lookup_identifiers.normalization_version
                          AND reservation.hmac_key_generation = lookup_identifiers.hmac_key_generation
                          AND reservation.identifier_blind_digest = lookup_identifiers.identifier_blind_digest
                          AND reservation.claim_id = ''
                          AND reservation.account_id = lookup_identifiers.account_id
                          AND reservation.created_at > ?
                     )
                )`,
          params: [
            now,
            index.virtualBucket,
            ...indexParams(index),
            publication.tenantId,
            publication.accountId,
            fence,
          ],
        },
        publication.scope === 'account'
          ? retireAccountIndexStatement(publication, index, preparedAt, now)
          : {
              sql: `UPDATE lookup_identifiers
                    SET lifecycle_state = 'disabled', runtime_route_status = 'disabled',
                        disabled_at = COALESCE(disabled_at, ?), updated_at = ?
                  WHERE virtual_bucket = ? AND index_kind = ? AND normalization_version = ?
                    AND hmac_key_generation = ? AND identifier_blind_digest = ?
                    AND tenant_id = ? AND account_id = ? AND lifecycle_state <> 'disabled'
                    AND NOT EXISTS (
                      SELECT 1 FROM lookup_identifier_claims reservation
                       WHERE reservation.claim_kind = 'reservation'
                         AND reservation.virtual_bucket = lookup_identifiers.virtual_bucket
                         AND reservation.tenant_id = lookup_identifiers.tenant_id
                         AND reservation.index_kind = lookup_identifiers.index_kind
                         AND reservation.normalization_version = lookup_identifiers.normalization_version
                         AND reservation.hmac_key_generation = lookup_identifiers.hmac_key_generation
                         AND reservation.identifier_blind_digest = lookup_identifiers.identifier_blind_digest
                         AND reservation.claim_id = ''
                         AND reservation.account_id = lookup_identifiers.account_id
                         AND reservation.created_at > ?
                    )`,
              params: [
                now,
                now,
                ...indexParams(index),
                publication.tenantId,
                publication.accountId,
                fence,
              ],
            },
      ]);
      const active = await lookup.queryOne<{ count: number | string }>(
        `SELECT COUNT(*) AS count FROM lookup_identifiers
          WHERE virtual_bucket = ? AND index_kind = ? AND normalization_version = ?
            AND hmac_key_generation = ? AND identifier_blind_digest = ?
            AND tenant_id = ? AND account_id = ? AND lifecycle_state <> 'disabled'`,
        [...indexParams(index), publication.tenantId, publication.accountId]
      );
      if (Number(active?.count ?? 0) !== 0 && !newerAdd) {
        throw new Error('directory_removal_lookup_reflection_failed');
      }
      if (publication.scope === 'account') {
        // T3: the routed shard holds the retired row (a T1 that lost its write would leave the
        // index revivable).
        const retired = await lookup.queryOne<{ retired_at: number | string | null }>(
          `SELECT retired_at FROM lookup_identifiers
            WHERE virtual_bucket = ? AND index_kind = ? AND normalization_version = ?
              AND hmac_key_generation = ? AND identifier_blind_digest = ?
              AND tenant_id = ? AND account_id = ?`,
          [...indexParams(index), publication.tenantId, publication.accountId]
        );
        if (retired?.retired_at === null || retired?.retired_at === undefined) {
          throw new Error('directory_removal_lookup_retirement_failed');
        }
      }

      if (index.indexKind !== 'account_id' && !newerAdd && !foreignReservation) {
        await lookup.execute(
          `UPDATE lookup_identifier_claims
                SET claim_state = 'released', lease_expires_at = NULL,
                    released_at = COALESCE(released_at, ?), updated_at = ?
              WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
                AND index_kind = ? AND normalization_version = ? AND hmac_key_generation = ?
                AND identifier_blind_digest = ? AND claim_id = ''
                AND account_id = ? AND created_at <= ?
                AND claim_state IN ('reserved', 'committed', 'releasing', 'repair_required')`,
          [now, now, ...reservationKey, publication.accountId, fence]
        );
        const reservation = await lookup.queryOne<ReservationRow>(
          `SELECT account_id, claim_state, created_at
             FROM lookup_identifier_claims
            WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
              AND index_kind = ? AND normalization_version = ? AND hmac_key_generation = ?
              AND identifier_blind_digest = ? AND claim_id = ''`,
          reservationKey
        );
        // A reservation acquired by a later add between the read above and the release is that
        // add's, not this removal's, and one of another account is not ours to release.
        if (
          reservation &&
          reservation.account_id === publication.accountId &&
          integer(reservation.created_at, 'directory_removal_time_invalid') <= fence &&
          reservation.claim_state !== 'released'
        ) {
          throw new Error('directory_removal_reservation_release_failed');
        }
      }
    }

    if (outbox.status !== 'succeeded') {
      const completionSql = claim
        ? `UPDATE core_event_outbox
              SET status = 'succeeded', completed_at = COALESCE(completed_at, ?),
                  lease_owner = NULL, lease_expires_at = NULL, next_attempt_at = NULL,
                  last_error_code = NULL, updated_at = ?
            WHERE id = ? AND outbox_kind = 'account_routing'
              AND status IN ('pending', 'leased', 'retry')
              AND lease_owner = ? AND attempt_count = ?`
        : `UPDATE core_event_outbox
              SET status = 'succeeded', completed_at = COALESCE(completed_at, ?),
                  lease_owner = NULL, lease_expires_at = NULL, next_attempt_at = NULL,
                  last_error_code = NULL, updated_at = ?
            WHERE id = ? AND outbox_kind = 'account_routing'
              AND status IN ('pending', 'leased', 'retry')`;
      const completed = claim
        ? await tenant.execute(completionSql, [
            now,
            now,
            outboxId,
            claim.ownerId,
            claim.fencingToken,
          ])
        : await tenant.execute(completionSql, [now, now, outboxId]);
      if (completed.rowsAffected !== 1) {
        throw new Error('directory_removal_outbox_completion_failed');
      }
    }
    return { status: 201, accountId: publication.accountId, operationId: publication.operationId };
  }
}
