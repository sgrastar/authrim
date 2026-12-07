import type {
  TenantBackupBoundaryAdmissionPort,
  TenantBackupBoundaryReceiptsPort,
} from './boundary-rpc-contract';
import type { TenantMutationBoundary } from './mutation-admission';
import type { BackupBoundaryIdentity, BackupBoundaryParticipant } from './boundary-receipts';
import {
  prepareTenantBackupSqliteCaptureStart,
  type TenantBackupSqliteCaptureInput,
} from './sqlite-operation-capture';

export interface TenantBackupBoundaryStart extends BackupBoundaryParticipant {
  /** Must resolve only after the exact snapshot is active; retain uncertain starts for cleanup. */
  start(assertHeld: () => Promise<void>, boundaryUnixMs: number): Promise<void>;
  /**
   * Optional source-schema check, run outside the hold: before admission and after release.
   * Equal results around the hold mean no schema change persisted across the snapshot start.
   */
  verifySchema?: () => Promise<void>;
}

/**
 * Millisecond timings of one failed boundary attempt, for the scheduler log. Holds no identifiers
 * or source text: durations, the step reached, and the stable codes of rejected starts.
 */
export interface TenantBackupBoundaryTimings {
  /** The step that was running when the attempt failed. */
  stage:
    | 'verify_schema'
    | 'admit'
    | 'check'
    | 'start'
    | 'post_start_check'
    | 'acknowledge'
    | 'release'
    | 'verify_schema_after';
  verifySchemaMs?: number;
  admitMs?: number;
  /** Boundary creation to hold: the writer drain the deadline already counts. */
  drainMs?: number;
  /** Deadline minus hold: the time left for every step inside the hold. */
  holdBudgetMs?: number;
  /** `check()` and `receipts.assertHeld` right after the hold. */
  checkMs?: number;
  /** Each participant's start, in participant order. */
  startMs?: number[];
  /** Stable codes of the rejected starts, in participant order; others read `other`. */
  participantCodes?: string[];
  postStartCheckMs?: number;
  acknowledgeMs?: number;
  releaseMs?: number;
  /** Hold to the failure. */
  sinceHoldMs?: number;
}

/** A failed boundary attempt; its message is the stable code, its timings go to the log. */
export class TenantBackupBoundaryFailure extends Error {
  constructor(
    message: string,
    readonly timings: TenantBackupBoundaryTimings
  ) {
    super(message);
    this.name = 'TenantBackupBoundaryFailure';
  }
}

const STABLE_BOUNDARY_CODE = /^[a-z][a-z0-9_]{0,63}$/;
/**
 * A participant's own error reaches the log only as a product code (`backup_…`): a source error
 * could carry identifiers even in this character set, so anything else reads `other`.
 */
const PARTICIPANT_FAILURE_CODE = /^backup_[a-z0-9_]{1,57}$/;

/** Adapter for an already prepared SQL resource, retaining its operation and DDL guards. */
export async function sqliteBoundaryParticipant(
  input: TenantBackupSqliteCaptureInput
): Promise<TenantBackupBoundaryStart> {
  const { start, verifySchema } = await prepareTenantBackupSqliteCaptureStart(input);
  return {
    resourceId: input.resourceId,
    snapshotId: input.snapshotId,
    async start(assertHeld) {
      await assertHeld();
      await start(assertHeld);
    },
    verifySchema,
  };
}

/**
 * One short admission attempt across the complete prepared participant set.
 * The caller must verify required-store coverage and hold routing/DDL exclusions in assertReady.
 * A failed attempt never reuses its partial snapshots as a new boundary: they remain recorded
 * for cleanup. Retrying the same released attempt recovers its receipt without starting again.
 */
export async function startTenantBackupSnapshotBoundary(input: {
  identity: BackupBoundaryIdentity;
  participants: readonly TenantBackupBoundaryStart[];
  admission: TenantBackupBoundaryAdmissionPort;
  receipts: TenantBackupBoundaryReceiptsPort;
  signal: AbortSignal;
  now: () => number;
  assertReady: () => Promise<void>;
  /** Admission window of a new boundary (a selectable deadline); omitted means the default. */
  deadlineMs?: number;
}): Promise<TenantMutationBoundary> {
  const { admission, receipts, signal, now } = input;
  const identity = { ...input.identity };
  // Keep the identities and callbacks stable across awaits, independent of caller mutation.
  const participants = input.participants.map((item) => ({
    resourceId: item.resourceId,
    snapshotId: item.snapshotId,
    start: item.start.bind(item),
    verifySchema: item.verifySchema?.bind(item),
  }));
  const check = async () => {
    signal.throwIfAborted();
    await input.assertReady();
    signal.throwIfAborted();
  };
  // Schema checks stay outside the short writer hold; each one reads the full source schema.
  const verifySchemas = async () => {
    await Promise.all(participants.map(async (participant) => participant.verifySchema?.()));
    signal.throwIfAborted();
  };
  await check();
  const recovered = await receipts.readReleased(identity, participants, now());
  if (recovered) {
    if (!Number.isSafeInteger(recovered.held_at) || (recovered.held_at ?? -1) < 0)
      throw new Error('backup_boundary_snapshot_timestamp_invalid');
    await verifySchemas();
    await check();
    return recovered;
  }
  const timings: TenantBackupBoundaryTimings = { stage: 'verify_schema' };
  let heldAt: number | null = null;
  // Each step's duration on the injected clock; the stage records where a failure happened.
  const timed = async <T>(
    stage: TenantBackupBoundaryTimings['stage'],
    record: (ms: number) => void,
    step: () => Promise<T>
  ): Promise<T> => {
    timings.stage = stage;
    const startedAt = now();
    try {
      return await step();
    } finally {
      record(Math.max(0, now() - startedAt));
    }
  };
  try {
    // Runs before this attempt admits anything; abort only touches a draining or held row.
    await timed('verify_schema', (ms) => (timings.verifySchemaMs = ms), verifySchemas);
    const admissionInput = {
      id: identity.boundaryId,
      tenantId: identity.tenantId,
      operationId: identity.operationId,
      inventoryDigest: identity.inventoryDigest,
      now: now(),
    };
    const held = await timed(
      'admit',
      (ms) => (timings.admitMs = ms),
      async () =>
        admission.admit
          ? await admission.admit(
              input.deadlineMs === undefined
                ? admissionInput
                : { ...admissionInput, deadlineMs: input.deadlineMs },
              participants
            )
          : await (async () => {
              const boundary = await admission.begin(admissionInput);
              if (!boundary) throw new Error('backup_boundary_unavailable');
              if (!(await receipts.plan(identity, participants, now())))
                throw new Error('backup_boundary_plan_rejected');
              signal.throwIfAborted();
              return admission.hold(identity.tenantId, identity.boundaryId, now());
            })()
    );
    if (!held) throw new Error('backup_boundary_writers_pending');
    if (!Number.isSafeInteger(held.held_at) || (held.held_at ?? -1) < 0)
      throw new Error('backup_boundary_snapshot_timestamp_invalid');
    const boundaryUnixMs = held.held_at ?? -1;
    heldAt = boundaryUnixMs;
    timings.drainMs = boundaryUnixMs - held.created_at;
    timings.holdBudgetMs = held.deadline_at - boundaryUnixMs;
    const assertHeld = async () => {
      signal.throwIfAborted();
      const timestamp = now();
      if (!Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp >= held.deadline_at)
        throw new Error('backup_boundary_not_held');
    };
    await timed(
      'check',
      (ms) => (timings.checkMs = ms),
      async () => {
        await check();
        await receipts.assertHeld(identity, now());
      }
    );
    timings.stage = 'start';
    const startMs = participants.map(() => 0);
    timings.startMs = startMs;
    // Await every start, including failures, so abort cannot race our own unfinished callbacks.
    const starts = await Promise.allSettled(
      participants.map(async (participant, index) => {
        const startedAt = now();
        try {
          await participant.start(assertHeld, boundaryUnixMs);
          await assertHeld();
        } finally {
          startMs[index] = Math.max(0, now() - startedAt);
        }
      })
    );
    if (starts.some((result) => result.status === 'rejected')) {
      timings.participantCodes = starts.map((result) =>
        result.status === 'fulfilled'
          ? 'ok'
          : result.reason instanceof Error && PARTICIPANT_FAILURE_CODE.test(result.reason.message)
            ? result.reason.message
            : 'other'
      );
      throw new Error('backup_boundary_participant_failed');
    }
    await timed(
      'post_start_check',
      (ms) => (timings.postStartCheckMs = ms),
      async () => {
        await assertHeld();
        await check();
        await receipts.assertHeld(identity, now());
      }
    );
    const acknowledged = await timed(
      'acknowledge',
      (ms) => (timings.acknowledgeMs = ms),
      async () =>
        receipts.acknowledgeAll
          ? await receipts.acknowledgeAll(identity, participants, now())
          : (
              await Promise.all(
                participants.map((participant) =>
                  receipts.acknowledge(identity, participant, now())
                )
              )
            ).every(Boolean)
    );
    if (!acknowledged) throw new Error('backup_boundary_receipt_rejected');
    const released = await timed(
      'release',
      (ms) => (timings.releaseMs = ms),
      async () => receipts.release(identity, now())
    );
    if (!released) throw new Error('backup_boundary_release_rejected');
    if (released.held_at !== boundaryUnixMs)
      throw new Error('backup_boundary_snapshot_timestamp_invalid');
    // A schema change kept across the hold fails closed; abort leaves the released row as is.
    await timed('verify_schema_after', () => {}, verifySchemas);
    return released;
  } catch (error) {
    if (heldAt !== null) timings.sinceHoldMs = Math.max(0, now() - heldAt);
    // A lost successful release response remains released; abort only changes active attempts.
    await receipts.abort(identity, now());
    // The cause's code travels with the failure (it reaches the scheduler's log); anything else
    // stays out of it.
    const code =
      error instanceof Error && STABLE_BOUNDARY_CODE.test(error.message) ? error.message : null;
    throw new TenantBackupBoundaryFailure(
      code ? `backup_snapshot_boundary_failed:${code}` : 'backup_snapshot_boundary_failed',
      timings
    );
  }
}
