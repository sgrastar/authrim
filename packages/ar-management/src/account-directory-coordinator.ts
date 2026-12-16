import type { D1DatabaseSession } from '@cloudflare/workers-types';
import {
  accountDirectoryOutboxId,
  validateAccountDirectoryPublication,
  type AccountDirectoryPublication,
  type AccountDirectoryPublishResult,
  type DatabaseAdapter,
  type DatabaseSource,
  type LookupBlindIndex,
  type PreparedStatement,
} from '@authrim/ar-lib-core';
import {
  accountCreatedLifecycleEvent,
  accountCreatedWebhookEventId,
} from './account-created-events';
import { noRetryDatabaseAdapter } from './account-store-resolver';

interface AccountRow {
  directory_publication_state: string;
  account_route_generation: number | string;
}

interface LookupRow {
  tenant_id: string;
  account_id: string;
  route_projection_json: string;
  lifecycle_state: string;
}

interface ReservationRow {
  tenant_id: string;
  account_id: string;
  operation_id: string;
  claim_state: string;
}

interface RoutingOutboxRow {
  outbox_id: string;
  event_kind: 'account_created' | 'identifier_added';
  payload_json: string;
  status: string;
  attempt_count: number | string;
  lease_owner: string | null;
}

export interface AccountDirectoryOutboxClaim {
  ownerId: string;
  fencingToken: number;
}

export interface AccountDirectoryCoordinatorDependencies {
  /** D1 runs without retry, as the raw D1 calls did; an adapter is used as given. */
  tenantCore: DatabaseSource;
  lookupForBucket(virtualBucket: number): Promise<DatabaseSource>;
  now: () => number;
  onAccountActivated?(publication: AccountDirectoryPublication, now: number): Promise<void>;
}

async function first<T>(
  session: D1DatabaseSession,
  sql: string,
  params: unknown[]
): Promise<T | null> {
  return session
    .prepare(sql)
    .bind(...params)
    .first<T>();
}

function exactProjection(value: AccountDirectoryPublication): string {
  return JSON.stringify(value.routeProjection);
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

function publicationIdentity(value: AccountDirectoryPublication): string {
  return JSON.stringify({
    operationId: value.operationId,
    tenantId: value.tenantId,
    accountId: value.accountId,
    idempotencyKey: value.idempotencyKey,
    routeProjection: value.routeProjection,
    indexes: [...value.indexes].sort(
      (left, right) =>
        left.indexKind.localeCompare(right.indexKind) ||
        left.hmacKeyGeneration - right.hmacKeyGeneration ||
        left.digest.localeCompare(right.digest)
    ),
  });
}

/**
 * The reservation of an identifier is the claim on it: a route is only written for an identifier
 * while the reservation, read in the same statement, is this operation's. The reservation lease
 * can end and another operation can take the identifier over at any moment, also between the
 * checks above and the write.
 */
const OWNS_RESERVATION_SQL = `EXISTS (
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
     AND reservation.operation_id = ?
     AND reservation.claim_state IN ('reserved', 'committed')
)`;

/**
 * Brings a route row the removal disabled back to the state a fresh insert has, but only in the
 * same statement that proves THIS operation owns the identifier's reservation, only from a
 * disabled row, and never from a retired one (an account deletion's, spec §4 T): a row that is
 * pending or active (a replay of this operation) is not touched, and neither is a row of another
 * account (its key differs by account_id).
 */
export function reviveRemovedIdentifierStatement(
  lookup: D1DatabaseSession,
  publication: AccountDirectoryPublication,
  index: LookupBlindIndex,
  now: number
) {
  const statement = reviveRemovedIdentifier(publication, index, now);
  return lookup.prepare(statement.sql).bind(...(statement.params ?? []));
}

function reviveRemovedIdentifier(
  publication: AccountDirectoryPublication,
  index: LookupBlindIndex,
  now: number
): PreparedStatement {
  return {
    sql: `UPDATE lookup_identifiers
          SET route_schema_version = ?, account_route_generation = ?,
              required_binding_route_generation = ?, residency_policy_id = ?,
              route_projection_json = ?, tenant_lifecycle_state = 'active',
              runtime_route_status = 'active', lifecycle_state = 'pending',
              disabled_at = NULL, updated_at = ?
        WHERE virtual_bucket = ? AND index_kind = ? AND normalization_version = ?
          AND hmac_key_generation = ? AND identifier_blind_digest = ?
          AND tenant_id = ? AND account_id = ?
          AND lifecycle_state = 'disabled' AND tenant_lifecycle_state = 'active'
          AND retired_at IS NULL
          AND ${OWNS_RESERVATION_SQL}`,
    params: [
      publication.routeProjection.schemaVersion,
      publication.routeProjection.accountRouteGeneration,
      Math.max(
        ...publication.routeProjection.targets.map(
          (target) => target.requiredBindingRouteGeneration
        )
      ),
      publication.routeProjection.residencyPolicyId,
      exactProjection(publication),
      now,
      ...indexParams(index),
      publication.tenantId,
      publication.accountId,
      publication.operationId,
    ],
  };
}

/**
 * The activation batch of an account creation (spec §8), replacing the earlier webhook-then-update
 * pair: S0 activates the account row, S1 the `account.created` webhook, S2 the lifecycle
 * `account.created` event.
 */
export async function accountActivationStatements(
  tenant: D1DatabaseSession,
  publication: AccountDirectoryPublication,
  now: number
) {
  const subject = await first<{ user_id: string | null }>(tenant, ACCOUNT_USER_ID_SQL, [
    publication.tenantId,
    publication.accountId,
  ]);
  return (await accountActivation(subject?.user_id ?? null, publication, now)).map((statement) =>
    tenant.prepare(statement.sql).bind(...(statement.params ?? []))
  );
}

const ACCOUNT_USER_ID_SQL = `SELECT user_id FROM identity_accounts WHERE tenant_id = ? AND id = ?`;

async function accountActivation(
  userId: string | null,
  publication: AccountDirectoryPublication,
  now: number
): Promise<PreparedStatement[]> {
  const occurredAtMs = now < 100_000_000_000 ? now * 1000 : now;
  const webhookEventId = await accountCreatedWebhookEventId(
    publication.tenantId,
    publication.operationId
  );
  const guestWebhookPayload = JSON.stringify({
    event_type: 'account.created',
    registration_state: 'guest',
    previous_registration_state: null,
    changed_field: null,
    occurred_at: occurredAtMs,
  });
  const registeredWebhookPayload = JSON.stringify({
    event_type: 'account.created',
    registration_state: 'registered',
    previous_registration_state: null,
    changed_field: null,
    occurred_at: occurredAtMs,
  });
  // Spec §8. S0 takes the account row first (the row lock on PostgreSQL) and activates it
  // from its pre-state only; both events are written only when the row is in the post-state
  // (active, a user, not being deleted), so a deletion accepted first leaves all three at
  // 0 rows. The ids are derived from the creation operation: a replay inserts nothing new.
  // S0 itself is not limited to `user` accounts: admin-created `admin`/`service_account`
  // accounts are published through the same path and are activated as before, without the
  // two events (which only `user` accounts ever had).
  const postState = `account.tenant_id = ? AND account.id = ?
            AND account.account_route_generation = ?
            AND account.directory_publication_state = 'active'
            AND account.account_type = 'user'
            AND account.user_id IS NOT NULL
            AND account.deleted_at IS NULL
            AND account.lifecycle_state NOT IN ('deleting', 'deleted')`;
  const postStateParams = [
    publication.tenantId,
    publication.accountId,
    publication.routeProjection.accountRouteGeneration,
  ];
  const statements: PreparedStatement[] = [
    {
      sql: `UPDATE identity_accounts SET directory_publication_state = 'active'
          WHERE tenant_id = ? AND id = ? AND account_route_generation = ?
            AND directory_publication_state = 'active_pending_directory'
            AND deleted_at IS NULL
            AND lifecycle_state NOT IN ('deleting', 'deleted')`,
      params: [
        publication.tenantId,
        publication.accountId,
        publication.routeProjection.accountRouteGeneration,
      ],
    },
    {
      sql: `INSERT INTO core_event_outbox (
           id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
           status, attempt_count, next_attempt_at, payload_json, created_at, updated_at
         )
         SELECT ?, account.tenant_id, 'account_webhook', 'account.webhook', 'account.created',
                'user', account.user_id, 'pending', 0, 0,
                CASE WHEN account.registration_state = 'guest' THEN ? ELSE ? END,
                CAST(? AS BIGINT), CAST(? AS BIGINT)
           FROM identity_accounts account
          WHERE ${postState}
         ON CONFLICT (id) DO NOTHING`,
      params: [
        webhookEventId,
        guestWebhookPayload,
        registeredWebhookPayload,
        occurredAtMs,
        occurredAtMs,
        ...postStateParams,
      ],
    },
  ];
  if (userId !== null) {
    const lifecycleEvent = await accountCreatedLifecycleEvent({
      tenantId: publication.tenantId,
      accountId: publication.accountId,
      userId,
      operationId: publication.operationId,
    });
    statements.push({
      sql: `INSERT INTO core_event_outbox (
             id, tenant_id, outbox_kind, topic, event_type, event_version,
             subject_type, subject_id, operation_id, payload_json,
             status, attempt_count, created_at, updated_at
           )
           SELECT ?, account.tenant_id, 'account_lifecycle', 'account.lifecycle',
                  'account.created', 1, 'account', account.id, ?, ?, 'pending', 0,
                  CAST(? AS BIGINT), CAST(? AS BIGINT)
             FROM identity_accounts account
            WHERE ${postState} AND account.user_id = ?
           ON CONFLICT (id) DO NOTHING`,
      params: [
        lifecycleEvent.id,
        publication.operationId,
        lifecycleEvent.payload,
        now,
        now,
        ...postStateParams,
        userId,
      ],
    });
  }
  return statements;
}

export class AccountDirectoryCoordinator {
  constructor(private readonly dependencies: AccountDirectoryCoordinatorDependencies) {}

  async publish(
    input: AccountDirectoryPublication,
    claim?: AccountDirectoryOutboxClaim
  ): Promise<AccountDirectoryPublishResult> {
    const publication = await validateAccountDirectoryPublication(input);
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
    const now = this.dependencies.now();
    const tenant = noRetryDatabaseAdapter(this.dependencies.tenantCore, 'account-directory-core');
    const account = await tenant.queryOne<AccountRow>(
      `SELECT directory_publication_state, account_route_generation
         FROM identity_accounts WHERE tenant_id = ? AND id = ?`,
      [publication.tenantId, publication.accountId]
    );
    if (!account) throw new Error('directory_account_not_found');
    if (
      Number(account.account_route_generation) !==
      publication.routeProjection.accountRouteGeneration
    ) {
      throw new Error('directory_account_state_conflict');
    }
    const outbox = await tenant.queryOne<RoutingOutboxRow>(
      `SELECT id AS outbox_id, event_type AS event_kind, payload_json, status, attempt_count, lease_owner
         FROM core_event_outbox
        WHERE id = ? AND tenant_id = ? AND outbox_kind = 'account_routing' AND subject_id = ?
          AND event_type IN ('account_created', 'identifier_added')
          AND route_generation = ?`,
      [
        accountDirectoryOutboxId(publication.operationId),
        publication.tenantId,
        publication.accountId,
        publication.routeProjection.accountRouteGeneration,
      ]
    );
    if (!outbox || !['pending', 'leased', 'retry', 'succeeded'].includes(outbox.status)) {
      throw new Error('directory_routing_outbox_not_runnable');
    }
    const accountCreation = outbox.event_kind === 'account_created';
    if (
      (accountCreation &&
        !['pending', 'active_pending_directory', 'active'].includes(
          account.directory_publication_state
        )) ||
      (!accountCreation && account.directory_publication_state !== 'active')
    ) {
      throw new Error('directory_account_state_conflict');
    }
    if (
      claim &&
      (outbox.status !== 'leased' ||
        outbox.lease_owner !== claim.ownerId ||
        Number(outbox.attempt_count) !== claim.fencingToken)
    ) {
      throw new Error('directory_routing_outbox_stale_lease');
    }
    let persisted: AccountDirectoryPublication;
    try {
      persisted = await validateAccountDirectoryPublication(
        JSON.parse(outbox.payload_json) as AccountDirectoryPublication
      );
    } catch {
      throw new Error('directory_routing_outbox_payload_invalid');
    }
    if (publicationIdentity(persisted) !== publicationIdentity(publication)) {
      throw new Error('directory_routing_outbox_payload_mismatch');
    }
    const projection = exactProjection(publication);
    if (!accountCreation) {
      for (const index of publication.indexes.filter(
        (candidate) => candidate.indexKind === 'account_id'
      )) {
        const lookup = await lookupForBucket(index.virtualBucket);
        const baseRoute = await lookup.queryOne<LookupRow>(
          `SELECT tenant_id, account_id, route_projection_json, lifecycle_state
             FROM lookup_identifiers
            WHERE virtual_bucket = ? AND index_kind = 'account_id'
              AND normalization_version = ? AND hmac_key_generation = ?
              AND identifier_blind_digest = ? AND tenant_id = ? AND account_id = ?`,
          [
            index.virtualBucket,
            index.normalizationVersion,
            index.hmacKeyGeneration,
            index.digest,
            publication.tenantId,
            publication.accountId,
          ]
        );
        if (
          !baseRoute ||
          baseRoute.lifecycle_state !== 'active' ||
          baseRoute.route_projection_json !== projection
        ) {
          throw new Error('directory_identifier_addition_base_route_missing');
        }
      }
    }
    for (const index of publication.indexes) {
      if (index.indexKind === 'account_id') continue;
      const lookup = await lookupForBucket(index.virtualBucket);
      const reservation = await lookup.queryOne<ReservationRow>(
        `SELECT tenant_id, account_id, operation_id, claim_state
           FROM lookup_identifier_claims
          WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
            AND index_kind = ? AND normalization_version = ? AND hmac_key_generation = ?
            AND identifier_blind_digest = ? AND claim_id = ''`,
        [
          index.virtualBucket,
          publication.tenantId,
          index.indexKind,
          index.normalizationVersion,
          index.hmacKeyGeneration,
          index.digest,
        ]
      );
      if (
        !reservation ||
        reservation.tenant_id !== publication.tenantId ||
        reservation.account_id !== publication.accountId ||
        reservation.operation_id !== publication.operationId ||
        !['reserved', 'committed'].includes(reservation.claim_state)
      ) {
        throw new Error('directory_identifier_reservation_conflict');
      }
    }
    for (const index of publication.indexes) {
      const lookup = await lookupForBucket(index.virtualBucket);
      await lookup.execute(
        `INSERT INTO lookup_identifiers (
               virtual_bucket, index_kind, normalization_version, hmac_key_generation,
               identifier_blind_digest, tenant_id, account_id, route_schema_version,
               account_route_generation, required_binding_route_generation, residency_policy_id,
               route_projection_json, tenant_lifecycle_state, runtime_route_status,
               lifecycle_state, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'active', 'pending', ?, ?)
             ON CONFLICT (
               virtual_bucket, index_kind, normalization_version, hmac_key_generation,
               identifier_blind_digest, tenant_id, account_id
             ) DO NOTHING`,
        [
          ...indexParams(index),
          publication.tenantId,
          publication.accountId,
          publication.routeProjection.schemaVersion,
          publication.routeProjection.accountRouteGeneration,
          Math.max(
            ...publication.routeProjection.targets.map(
              (target) => target.requiredBindingRouteGeneration
            )
          ),
          publication.routeProjection.residencyPolicyId,
          projection,
          now,
          now,
        ]
      );
      if (index.indexKind !== 'account_id') {
        // An identifier that was removed from this account earlier leaves its (disabled) route
        // row behind, and the insert above leaves that row alone (see the statement's rules).
        const revival = reviveRemovedIdentifier(publication, index, now);
        await lookup.execute(revival.sql, revival.params);
      }
      const reflected = await lookup.queryOne<LookupRow>(
        `SELECT tenant_id, account_id, route_projection_json, lifecycle_state
           FROM lookup_identifiers
          WHERE virtual_bucket = ? AND index_kind = ? AND normalization_version = ?
            AND hmac_key_generation = ? AND identifier_blind_digest = ?
            AND tenant_id = ? AND account_id = ?`,
        [...indexParams(index), publication.tenantId, publication.accountId]
      );
      if (
        !reflected ||
        reflected.route_projection_json !== projection ||
        !['pending', 'active'].includes(reflected.lifecycle_state)
      ) {
        throw new Error('directory_lookup_pending_reflection_failed');
      }
      if (index.indexKind !== 'account_id') {
        const reservation = await lookup.queryOne<ReservationRow>(
          `SELECT tenant_id, account_id, operation_id, claim_state
             FROM lookup_identifier_claims
            WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
              AND index_kind = ? AND normalization_version = ? AND hmac_key_generation = ?
              AND identifier_blind_digest = ? AND claim_id = ''`,
          [
            index.virtualBucket,
            publication.tenantId,
            index.indexKind,
            index.normalizationVersion,
            index.hmacKeyGeneration,
            index.digest,
          ]
        );
        if (
          !reservation ||
          reservation.account_id !== publication.accountId ||
          reservation.operation_id !== publication.operationId ||
          !['reserved', 'committed'].includes(reservation.claim_state)
        ) {
          throw new Error('directory_identifier_reservation_conflict');
        }
      }
    }

    if (accountCreation) {
      await tenant.execute(
        `UPDATE identity_accounts SET directory_publication_state = 'active_pending_directory'
            WHERE tenant_id = ? AND id = ? AND account_route_generation = ?
              AND directory_publication_state IN ('pending', 'active_pending_directory')`,
        [
          publication.tenantId,
          publication.accountId,
          publication.routeProjection.accountRouteGeneration,
        ]
      );
      const pendingDirectory = await tenant.queryOne<AccountRow>(
        `SELECT directory_publication_state, account_route_generation
           FROM identity_accounts WHERE tenant_id = ? AND id = ?`,
        [publication.tenantId, publication.accountId]
      );
      if (
        !pendingDirectory ||
        !['active_pending_directory', 'active'].includes(
          pendingDirectory.directory_publication_state
        )
      ) {
        throw new Error('directory_account_pending_reflection_failed');
      }
    }

    for (const index of publication.indexes) {
      const lookup = await lookupForBucket(index.virtualBucket);
      const publicationCounter = await lookup.queryOne<{ present: number }>(
        `SELECT 1 AS present FROM lookup_bucket_counters WHERE virtual_bucket = ?`,
        [index.virtualBucket]
      );
      if (publicationCounter?.present !== 1) {
        throw new Error('directory_publication_counter_missing');
      }
      // The counter and the activation are written only while this operation owns the identifier,
      // so an operation that lost its reservation leaves the route pending and the check below
      // fails it.
      const ownership =
        index.indexKind === 'account_id' ? '' : `\n                AND ${OWNS_RESERVATION_SQL}`;
      const ownershipParams = index.indexKind === 'account_id' ? [] : [publication.operationId];
      await lookup.batch([
        {
          sql: `UPDATE lookup_bucket_counters
                SET estimated_active_identifier_count = estimated_active_identifier_count + 1,
                    reconciliation_cursor = 'identifier-batch',
                    reconciliation_error_code = NULL,
                    updated_at = ?,
                    successful_route_publication_count = successful_route_publication_count + 1,
                    publication_counter_updated_at = CASE
                      WHEN publication_counter_updated_at >= ? THEN publication_counter_updated_at
                      ELSE ?
                    END
              WHERE virtual_bucket = ?
                AND EXISTS (
                  SELECT 1 FROM lookup_identifiers
                   WHERE virtual_bucket = ? AND index_kind = ? AND normalization_version = ?
                     AND hmac_key_generation = ? AND identifier_blind_digest = ?
                     AND tenant_id = ? AND account_id = ? AND route_projection_json = ?
                     AND lifecycle_state = 'pending'${ownership}
                )`,
          params: [
            now,
            now,
            now,
            index.virtualBucket,
            ...indexParams(index),
            publication.tenantId,
            publication.accountId,
            projection,
            ...ownershipParams,
          ],
        },
        {
          sql: `UPDATE lookup_identifiers SET lifecycle_state = 'active', updated_at = ?
              WHERE virtual_bucket = ? AND index_kind = ? AND normalization_version = ?
                AND hmac_key_generation = ? AND identifier_blind_digest = ?
                AND tenant_id = ? AND account_id = ? AND route_projection_json = ?
                AND lifecycle_state IN ('pending', 'active') AND retired_at IS NULL${ownership}`,
          params: [
            now,
            ...indexParams(index),
            publication.tenantId,
            publication.accountId,
            projection,
            ...ownershipParams,
          ],
        },
        ...(index.indexKind === 'account_id'
          ? []
          : [
              {
                sql: `UPDATE lookup_identifier_claims
                      SET claim_state = 'committed', committed_at = COALESCE(committed_at, ?),
                          updated_at = ?
                    WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
                      AND index_kind = ? AND normalization_version = ? AND hmac_key_generation = ?
                      AND identifier_blind_digest = ? AND claim_id = ''
                      AND account_id = ? AND operation_id = ?
                      AND claim_state IN ('reserved', 'committed')`,
                params: [
                  now,
                  now,
                  index.virtualBucket,
                  publication.tenantId,
                  index.indexKind,
                  index.normalizationVersion,
                  index.hmacKeyGeneration,
                  index.digest,
                  publication.accountId,
                  publication.operationId,
                ],
              },
            ]),
      ]);
      const active = await lookup.queryOne<LookupRow>(
        `SELECT tenant_id, account_id, route_projection_json, lifecycle_state
           FROM lookup_identifiers
          WHERE virtual_bucket = ? AND index_kind = ? AND normalization_version = ?
            AND hmac_key_generation = ? AND identifier_blind_digest = ?
            AND tenant_id = ? AND account_id = ?`,
        [...indexParams(index), publication.tenantId, publication.accountId]
      );
      if (
        !active ||
        active.lifecycle_state !== 'active' ||
        active.route_projection_json !== projection
      ) {
        throw new Error('directory_lookup_activation_reflection_failed');
      }
      if (index.indexKind !== 'account_id') {
        const committed = await lookup.queryOne<ReservationRow>(
          `SELECT tenant_id, account_id, operation_id, claim_state
             FROM lookup_identifier_claims
            WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
              AND index_kind = ? AND normalization_version = ? AND hmac_key_generation = ?
              AND identifier_blind_digest = ? AND claim_id = ''`,
          [
            index.virtualBucket,
            publication.tenantId,
            index.indexKind,
            index.normalizationVersion,
            index.hmacKeyGeneration,
            index.digest,
          ]
        );
        if (
          !committed ||
          committed.account_id !== publication.accountId ||
          committed.operation_id !== publication.operationId ||
          committed.claim_state !== 'committed'
        ) {
          throw new Error('directory_identifier_reservation_commit_failed');
        }
      }
    }

    if (accountCreation) {
      const subject = await tenant.queryOne<{ user_id: string | null }>(ACCOUNT_USER_ID_SQL, [
        publication.tenantId,
        publication.accountId,
      ]);
      const activationBatch = await tenant.batch(
        await accountActivation(subject?.user_id ?? null, publication, now)
      );
      const completed = activationBatch[0];
      const activated = await tenant.queryOne<AccountRow>(
        `SELECT directory_publication_state, account_route_generation
           FROM identity_accounts WHERE tenant_id = ? AND id = ?`,
        [publication.tenantId, publication.accountId]
      );
      if (
        ((completed?.rowsAffected ?? 0) !== 1 &&
          activated?.directory_publication_state !== 'active') ||
        Number(activated?.account_route_generation) !==
          publication.routeProjection.accountRouteGeneration
      ) {
        throw new Error('directory_account_activation_failed');
      }
      await this.dependencies.onAccountActivated?.(publication, now);
    }
    const completionSql = claim
      ? `UPDATE core_event_outbox
            SET status = 'succeeded', completed_at = COALESCE(completed_at, ?),
                lease_owner = NULL, lease_expires_at = NULL, next_attempt_at = NULL,
                last_error_code = NULL, updated_at = ?
          WHERE id = ? AND outbox_kind = 'account_routing'
            AND status = 'leased' AND lease_owner = ? AND attempt_count = ?`
      : `UPDATE core_event_outbox
            SET status = 'succeeded', completed_at = COALESCE(completed_at, ?),
                lease_owner = NULL, lease_expires_at = NULL, next_attempt_at = NULL,
                last_error_code = NULL, updated_at = ?
          WHERE id = ? AND outbox_kind = 'account_routing'
            AND status IN ('pending', 'leased', 'retry', 'succeeded')`;
    const outboxCompleted = claim
      ? await tenant.execute(completionSql, [
          now,
          now,
          outbox.outbox_id,
          claim.ownerId,
          claim.fencingToken,
        ])
      : await tenant.execute(completionSql, [now, now, outbox.outbox_id]);
    if (outboxCompleted.rowsAffected !== 1) {
      throw new Error('directory_routing_outbox_completion_failed');
    }
    return { status: 201, accountId: publication.accountId, operationId: publication.operationId };
  }
}
