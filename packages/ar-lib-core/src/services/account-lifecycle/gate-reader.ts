/**
 * The session lifecycle gate (both runtimes, every session validation): a session is admitted
 * only when its account's authentication state allows it AND the Core account, its subject and its
 * directory publication are all active. Core decides; the authentication state may lag behind a
 * Core decision whose follower has not run yet (a crash), and this gate covers that window.
 *
 * - The authentication state already denies: refused without reading Core.
 * - Core is read primary (`primary_required`), from the account's own Core database, PII-free
 *   (lifecycle columns only), with no cross-request cache.
 * - Core cannot be read: `account_lifecycle_unavailable` (a 503); the session is kept.
 * - Core denies while the authentication state does not yet: refused, and the session is kept.
 *   The gate only decides: it never settles the authentication state. The revocation is applied
 *   by the lifecycle service (its follower, a converging retry, or the next transition's
 *   settle), each of which reports the sessions it ends to their relying parties.
 */
import type { DatabaseAdapter } from '../../db/adapter';
import { ensureDatabaseAdapter, type DatabaseSource } from '../../db/adapter-source';
import type { AccountAuthenticationLifecycle } from '../../durable-objects/SessionRevocationStore';
import { authLifecycleOfCore } from './decide';

export const ACCOUNT_LIFECYCLE_UNAVAILABLE = 'account_lifecycle_unavailable';

export class AccountLifecycleUnavailableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(ACCOUNT_LIFECYCLE_UNAVAILABLE, options);
    this.name = 'AccountLifecycleUnavailableError';
  }
}

export function isAccountLifecycleUnavailable(error: unknown): boolean {
  return error instanceof Error && error.message === ACCOUNT_LIFECYCLE_UNAVAILABLE;
}

export interface CoreLifecycleGateState {
  lifecycleState: string;
  subjectLifecycleState: string | null;
  directoryPublicationState: string | null;
}

export interface AccountLifecycleGateReader {
  /** Core's lifecycle rows of the account; null when Core holds no such account (deny). */
  read(input: { tenantId: string; userId: string }): Promise<CoreLifecycleGateState | null>;
}

/**
 * A gate reader over the account's Core database, as `resolveCore` routes it (Cloudflare: the
 * Lookup directory and the account's Core shard; AWS: the runtime data ports).
 */
export function createCoreAccountLifecycleGateReader(input: {
  resolveCore(tenantId: string, accountId: string): Promise<DatabaseSource | 'not_found'>;
}): AccountLifecycleGateReader {
  const adapterFor = async (
    tenantId: string,
    userId: string
  ): Promise<DatabaseAdapter | 'not_found'> => {
    const source = await input.resolveCore(tenantId, `account:${userId}`);
    return source === 'not_found'
      ? source
      : ensureDatabaseAdapter(source, 'account-lifecycle-gate');
  };
  return {
    async read({ tenantId, userId }) {
      let row: {
        lifecycle_state: string;
        directory_publication_state: string | null;
        subject_lifecycle_state: string | null;
      } | null;
      try {
        const adapter = await adapterFor(tenantId, userId);
        if (adapter === 'not_found') return null;
        row = await adapter.queryOne(
          `SELECT a.lifecycle_state AS lifecycle_state,
                  a.directory_publication_state AS directory_publication_state,
                  s.lifecycle_state AS subject_lifecycle_state
             FROM identity_accounts a
             LEFT JOIN identity_subjects s
               ON s.id = a.primary_subject_id AND s.tenant_id = a.tenant_id
            WHERE a.tenant_id = ? AND a.user_id = ? AND a.id = ?
            LIMIT 1`,
          [tenantId, userId, `account:${userId}`],
          { consistencyClass: 'primary_required' }
        );
      } catch (error) {
        throw new AccountLifecycleUnavailableError({ cause: error });
      }
      if (!row) return null;
      return {
        lifecycleState: row.lifecycle_state,
        subjectLifecycleState: row.subject_lifecycle_state,
        directoryPublicationState: row.directory_publication_state,
      };
    },
  };
}

export function coreGateAllows(state: CoreLifecycleGateState | null): boolean {
  if (!state) return false;
  return (
    state.lifecycleState === 'active' &&
    state.subjectLifecycleState === 'active' &&
    state.directoryPublicationState === 'active'
  );
}

/**
 * The gate's decision for one session. `authDenies` reads the authentication state now; it is
 * read before Core (a refusal needs no Core read) and again after Core allowed, so an allowing
 * state read before a suspension is never paired with a Core read after the resume that followed
 * it (the resume cannot undo the suspension's revocation epoch). Throws
 * `account_lifecycle_unavailable` when Core cannot be read.
 */
export async function admitByAccountLifecycle(input: {
  gate: AccountLifecycleGateReader;
  tenantId: string;
  userId: string;
  /** Reads whether the authentication state refuses this session now (epoch or lifecycle). */
  authDenies: () => Promise<boolean>;
}): Promise<'allow' | 'deny_auth' | 'deny_core'> {
  if (await input.authDenies()) return 'deny_auth';
  const core = await input.gate.read({ tenantId: input.tenantId, userId: input.userId });
  if (coreGateAllows(core)) return (await input.authDenies()) ? 'deny_auth' : 'allow';
  return 'deny_core';
}

/** The Core lifecycle the gate read, as an authentication lifecycle (for logs and tests). */
export function gateStateLifecycle(state: CoreLifecycleGateState): AccountAuthenticationLifecycle {
  return authLifecycleOfCore(state);
}
