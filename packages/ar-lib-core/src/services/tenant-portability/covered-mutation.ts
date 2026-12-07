import type { ControlServiceBinding } from '../control-plane/control-plane-contracts';

export type TenantBackupMutationControl = Pick<
  ControlServiceBinding,
  | 'acquireTenantBackupMutationPermit'
  | 'completeTenantBackupMutationPermit'
  | 'acquireEnvironmentBackupMutationPermit'
  | 'completeEnvironmentBackupMutationPermit'
>;

export type TenantBackupMutationCoverage =
  | Readonly<{ tenantId: string }>
  | Readonly<{ environment: true }>;

const TENANT_BACKUP_MUTATION_COVERAGE = Symbol('tenant_backup_mutation_coverage');

type CoverageCarrier = {
  [TENANT_BACKUP_MUTATION_COVERAGE]?: TenantBackupMutationCoverage;
};

export function withTenantBackupMutationCoverage<T extends object>(
  input: T,
  coverage: TenantBackupMutationCoverage
): T & CoverageCarrier {
  return Object.assign({}, input, { [TENANT_BACKUP_MUTATION_COVERAGE]: coverage });
}

export function hasTenantBackupMutationCoverage(
  input: object,
  scope: TenantBackupMutationCoverage
): boolean {
  const coverage = (input as CoverageCarrier)[TENANT_BACKUP_MUTATION_COVERAGE];
  return Boolean(
    coverage &&
    ('environment' in coverage ||
      ('tenantId' in coverage && 'tenantId' in scope && coverage.tenantId === scope.tenantId))
  );
}

export class TenantBackupMutationUnavailableError extends Error {
  constructor() {
    super('backup_mutation_unavailable');
    this.name = 'TenantBackupMutationUnavailableError';
  }
}

/**
 * A background permit was refused (a backup export notice or boundary is in force). Background
 * work skips this round and tries again on its next run; nothing was written. Same message as
 * the unavailable error, so code that only reads the message behaves as before.
 */
export class TenantBackupMutationDeferredError extends TenantBackupMutationUnavailableError {
  constructor() {
    super();
    this.name = 'TenantBackupMutationDeferredError';
  }
}

export function isTenantBackupMutationDeferred(error: unknown): boolean {
  return error instanceof TenantBackupMutationDeferredError;
}

const TENANT_BACKUP_BACKGROUND_CONTROL = Symbol('tenant_backup_background_control');

function isBackgroundControl(control: object): boolean {
  return (
    (control as { [TENANT_BACKUP_BACKGROUND_CONTROL]?: true })[TENANT_BACKUP_BACKGROUND_CONTROL] ===
    true
  );
}

/** Whether permits taken through this binding ask for background admission. */
export function isTenantBackupBackgroundMutation(control: unknown): boolean {
  return typeof control === 'object' && control !== null && isBackgroundControl(control);
}

/**
 * Refusals of the `background` field by a Control that predates it. Control's own RPC names the
 * invalid request; the narrow SAML DR entrypoint hides every error behind its unavailable code.
 * Neither has written anything, and asking again with the same permit ID is idempotent, so the
 * fallback to an ordinary permit is safe even when the error was something else.
 */
const BACKGROUND_FIELD_REFUSALS = new Set([
  'invalid_backup_mutation_permit',
  'saml_dr_writer_unavailable',
]);

/**
 * Mark cron work: permits taken through this environment's CONTROL binding ask for background
 * admission, which a backup export notice can refuse. The mark rides on the binding, so writers
 * that pass `env.CONTROL` on (most of them build their own small input) carry it without being
 * changed. Request handling must never be marked: a user's write is not refused by a notice.
 */
export function withTenantBackupBackgroundMutation<T extends { CONTROL?: object }>(input: T): T {
  const control = input.CONTROL;
  if (!control || isBackgroundControl(control)) return input;
  const marked = new Proxy(control, {
    get(target, property) {
      if (property === TENANT_BACKUP_BACKGROUND_CONTROL) return true;
      const value: unknown = Reflect.get(target, property);
      if (typeof value !== 'function') return value;
      // Keep the binding as the receiver: a service-binding stub resolves its methods by name.
      return (...args: unknown[]) => Reflect.apply(value, target, args) as unknown;
    },
  });
  return Object.assign({}, input, { CONTROL: marked });
}

/** Hold a Control admission permit until one awaited storage effect has stopped running. */
export async function runTenantBackupCoveredEffect<T>(
  input: {
    TENANT_BACKUP_WRAPPING_KEY?: string;
    CONTROL?: TenantBackupMutationControl;
  } & CoverageCarrier,
  scope: TenantBackupMutationCoverage,
  run: () => Promise<T>
): Promise<T> {
  if (hasTenantBackupMutationCoverage(input, scope)) return run();
  if (!input.TENANT_BACKUP_WRAPPING_KEY) return run();
  return runRequiredTenantBackupCoveredEffect(input, scope, run);
}

/** Admission required by an installed runtime contract; no backup encryption key is needed. */
export async function runRequiredTenantBackupCoveredEffect<T>(
  input: { CONTROL?: TenantBackupMutationControl } & CoverageCarrier,
  scope: TenantBackupMutationCoverage,
  run: () => Promise<T>
): Promise<T> {
  if (hasTenantBackupMutationCoverage(input, scope)) return run();
  const permitId = crypto.randomUUID();
  const control = input.CONTROL;
  const tenantScope = 'tenantId' in scope;
  if (
    !control ||
    (tenantScope &&
      (!control.acquireTenantBackupMutationPermit ||
        !control.completeTenantBackupMutationPermit)) ||
    (!tenantScope &&
      (!control.acquireEnvironmentBackupMutationPermit ||
        !control.completeEnvironmentBackupMutationPermit))
  )
    throw new TenantBackupMutationUnavailableError();
  let background = isBackgroundControl(control);
  const acquire = () =>
    tenantScope
      ? control.acquireTenantBackupMutationPermit?.({
          tenantId: scope.tenantId,
          permitId,
          ...(background ? { background: true as const } : {}),
        })
      : control.acquireEnvironmentBackupMutationPermit?.({
          permitId,
          ...(background ? { background: true as const } : {}),
        });
  const complete = () =>
    tenantScope
      ? control.completeTenantBackupMutationPermit?.({ tenantId: scope.tenantId, permitId })
      : control.completeEnvironmentBackupMutationPermit?.({ permitId });
  let admitted = false;
  let outcomeUnknown = false;
  let refusedInBackground = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await acquire();
      outcomeUnknown = false;
      if (!result || typeof result.admitted !== 'boolean') break;
      if (!result.admitted) {
        refusedInBackground = background;
        break;
      }
      admitted = true;
      break;
    } catch (error) {
      if (background && error instanceof Error && BACKGROUND_FIELD_REFUSALS.has(error.message)) {
        // A Control that predates background permits refuses the field before it writes
        // anything. Ask again as an ordinary permit, without using up the retry.
        background = false;
        attempt -= 1;
        continue;
      }
      // Reuse the same private permit ID: the first RPC may have committed before losing its reply.
      outcomeUnknown = true;
    }
  }
  if (!admitted) {
    if (outcomeUnknown) {
      // The service may have recorded a permit whose reply never arrived. Nothing ran under it, so
      // close it by its ID; the service also refuses an acquisition of that ID that arrives later.
      // If this fails too, the open permit is the one the service reports on its own.
      try {
        await complete();
      } catch {
        // Reported by the service itself as an open permit.
      }
    }
    throw refusedInBackground
      ? new TenantBackupMutationDeferredError()
      : new TenantBackupMutationUnavailableError();
  }
  let result!: T;
  let runError: unknown;
  let runFailed = false;
  try {
    result = await run();
  } catch (error) {
    runFailed = true;
    runError = error;
  }
  let completionAcknowledged = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await complete();
      completionAcknowledged = true;
      break;
    } catch {
      // Completion is idempotent. Retry only the acknowledgement RPC, never the storage effect.
    }
  }
  if (!completionAcknowledged) throw new TenantBackupMutationUnavailableError();
  if (runFailed) throw runError;
  return result;
}
