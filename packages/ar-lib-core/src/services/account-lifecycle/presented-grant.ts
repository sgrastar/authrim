/**
 * Consumer-side grant admission of a presented access token (§4.1 (a), §4.3): `/userinfo`,
 * `introspectTokenFromContext` (and the resources behind it), `/introspect` and the credential
 * endpoint.
 *
 * For a marked token only: classify the subject → `grantBoundMs` → `admitGrant`.
 * - an unmarked token (no `authrim_gb` in the verified protected header, which includes every
 *   pre-A0 token): no read at all, so the consumer keeps exactly its pre-A0 checks;
 * - a non-account subject (client, machine, admin agent, a non-user elevation): no read at all;
 * - a marked token with an invalid bound: refused (`grant_bound_malformed`);
 * - an externally asserted subject: its Core account route decides. No route (or a sub that cannot
 *   be an account id): no epoch read, the consumer's earlier result stands. A route: admitted like
 *   any account (`admitGrant` against that account);
 * - otherwise `admitGrant` against the account the caller resolved the token to.
 *
 * Unavailable carries its cause: `binding_missing` (this Worker has no authentication-state
 * binding, a configuration error, logged at error level) or `read_failed` (a transient read).
 *
 * The header must be the one the signature verification parsed (`verifiedProtectedHeader`), and
 * the payload that verification's payload, so the check and the verifier read the same parse.
 */
import type { Env } from '../../types/env';
import { grantBoundMs } from '../../utils/jwt';
import { createLogger } from '../../utils/logger';
import { resolveAccountCoreForLifecycleGate } from '../runtime-data-context';
import { admitGrant, type GrantAdmission, type GrantAdmissionDeps } from './grant-admission';
import { classifyGrantSubject } from './grant-subject';

export type PresentedGrantAdmission =
  | {
      outcome: 'allow';
      /** Whether the account epoch was compared (a marked account-subject token). */
      admitted: boolean;
    }
  | {
      outcome: 'deny';
      reason: 'grant_revoked' | 'account_not_active' | 'grant_bound_malformed' | 'subject_invalid';
    }
  | { outcome: 'unavailable'; cause: 'binding_missing' | 'read_failed' };

const log = createLogger().module('PRESENTED-GRANT');

/**
 * What the caller resolved a presented token's subject to:
 * - `user`: the account id (its sealed reference opened, else its sub);
 * - `never_account`: the caller already established that an externally asserted subject was
 *   never an account;
 * - `unresolved`: the token names no account id (no sub).
 */
export type PresentedAccount =
  | { kind: 'user'; userId: string }
  | { kind: 'never_account' }
  | { kind: 'unresolved' };

/** A presented account from an optional id: an empty or missing id names no account. */
export function presentedAccountFromUserId(userId: unknown): PresentedAccount {
  return typeof userId === 'string' && userId.length > 0
    ? { kind: 'user', userId }
    : { kind: 'unresolved' };
}

export interface PresentedGrantDeps extends GrantAdmissionDeps {
  admit?: typeof admitGrant;
  /**
   * Whether an externally asserted subject has an account route in the tenant (Core only; the
   * authentication state is not read for it).
   */
  externalSubjectAccount?: (tenantId: string, userId: string) => Promise<'account' | 'no_account'>;
}

const NO_ACCOUNT_ID_ERRORS = new Set([
  'account_data_account_id_invalid',
  'session_revocation_identity_invalid',
]);

async function defaultExternalSubjectAccount(
  env: Env,
  tenantId: string,
  userId: string
): Promise<'account' | 'no_account'> {
  try {
    const core = await resolveAccountCoreForLifecycleGate(env, {
      tenantId,
      accountId: `account:${userId}`,
    });
    return core === 'not_found' ? 'no_account' : 'account';
  } catch (error) {
    // A sub that cannot be an account id names no account (as /introspect decides today).
    if (error instanceof Error && NO_ACCOUNT_ID_ERRORS.has(error.message)) return 'no_account';
    throw error;
  }
}

/** The real reader needs the authentication-state binding (or the AWS port). */
function authenticationStateBindingMissing(env: Env, deps: PresentedGrantDeps): boolean {
  if (deps.admit || deps.readAuthenticationState) return false;
  return !env.AUTH_RUNTIME_PORTS && !env.SESSION_REVOCATION_STORE;
}

function fromAdmission(admission: GrantAdmission): PresentedGrantAdmission {
  if (admission.outcome === 'allow') return { outcome: 'allow', admitted: true };
  if (admission.outcome === 'deny') return { outcome: 'deny', reason: admission.reason };
  log.warn('Grant admission state unreadable', {
    metric: 'grant_admission_read_failed',
    source: admission.source,
  });
  return { outcome: 'unavailable', cause: 'read_failed' };
}

export async function admitPresentedAccessToken(
  env: Env,
  input: {
    tenantId: string;
    /** The protected header the signature verification parsed; undefined: none is known. */
    header: Readonly<Record<string, unknown>> | undefined;
    payload: Record<string, unknown>;
    /** The account the caller resolved the token to, as a classification (never a sentinel id). */
    account: PresentedAccount;
  },
  deps: PresentedGrantDeps = {}
): Promise<PresentedGrantAdmission> {
  // No verified header known: nothing marks the token (only a test double of the verifier).
  if (input.header === undefined) return { outcome: 'allow', admitted: false };
  // An unmarked token takes no further step, whatever its subject. Otherwise the subject is
  // classified before the bound is judged (a non-account subject is never refused here).
  const bound = grantBoundMs(input.header, input.payload);
  if (bound === 'unmarked') return { outcome: 'allow', admitted: false };
  const subject = classifyGrantSubject(input.payload);
  if (subject.class === 'non_account_principal' || subject.class === 'non_user_elevation') {
    return { outcome: 'allow', admitted: false };
  }
  if (bound === 'malformed') return { outcome: 'deny', reason: 'grant_bound_malformed' };
  if (input.account.kind === 'never_account') return { outcome: 'allow', admitted: false };
  if (input.account.kind !== 'user' || input.account.userId.length === 0) {
    return { outcome: 'deny', reason: 'subject_invalid' };
  }
  const userId = input.account.userId;
  if (subject.class === 'external_subject') {
    let kind: 'account' | 'no_account';
    try {
      kind = await (
        deps.externalSubjectAccount ??
        ((t: string, u: string) => defaultExternalSubjectAccount(env, t, u))
      )(input.tenantId, userId);
    } catch (error) {
      log.warn('External subject account route unreadable', {
        metric: 'grant_admission_read_failed',
        source: 'core',
        error: error instanceof Error ? error.message : String(error),
      });
      return { outcome: 'unavailable', cause: 'read_failed' };
    }
    if (kind === 'no_account') return { outcome: 'allow', admitted: false };
  }
  if (authenticationStateBindingMissing(env, deps)) {
    log.error('Grant admission impossible: no authentication-state binding in this Worker', {
      metric: 'grant_admission_binding_missing',
    });
    return { outcome: 'unavailable', cause: 'binding_missing' };
  }
  const admit = deps.admit ?? admitGrant;
  return fromAdmission(
    await admit(env, { tenantId: input.tenantId, userId, boundAtMs: bound }, deps)
  );
}
