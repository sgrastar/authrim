/**
 * Which subject a verified grant token names, deciding whether the account epoch applies to it
 * (grant admission). Decided only from what the authorization server signed:
 *
 * | class                   | rule                                                       | admission |
 * |-------------------------|------------------------------------------------------------|-----------|
 * | `non_account_principal` | client, machine or admin-agent principal (incl. downscope) | none      |
 * | `non_user_elevation`    | an elevation whose target subject is not a user            | none      |
 * | `external_subject`      | an external issuer asserted the sub, no sealed reference   | never an account: none; former account: deny; current account: admission (the caller resolves which, as today) |
 * | `account`               | otherwise                                                  | open the sealed reference (invalid: deny; unavailable: 503), then admission |
 */
import type { Env } from '../../types/env';
import { externalSubjectIssuer } from '../../utils/jwt-bearer';
import {
  nonAccountPrincipalKind,
  resolvePresentedTokenAccount,
  SUBJECT_REFERENCE_CLAIM,
  tokenRecordsUserGrant,
  type NonAccountPrincipalKind,
} from '../subject-reference';

export type GrantSubjectClass =
  | { class: 'non_account_principal'; kind: NonAccountPrincipalKind }
  | { class: 'non_user_elevation' }
  | { class: 'external_subject'; issuer: string }
  | { class: 'account' };

function isNonUserElevation(payload: Record<string, unknown>): boolean {
  // A token recording a user's grant names an account, whatever its elevation says.
  if (tokenRecordsUserGrant(payload)) return false;
  const elevation = payload.authrim_elevation;
  return (
    typeof elevation === 'object' &&
    elevation !== null &&
    (elevation as { target_subject_type?: unknown }).target_subject_type !== 'user'
  );
}

export function classifyGrantSubject(payload: Record<string, unknown>): GrantSubjectClass {
  const principal = nonAccountPrincipalKind(payload);
  if (principal !== null) return { class: 'non_account_principal', kind: principal };
  if (isNonUserElevation(payload)) return { class: 'non_user_elevation' };
  const issuer = externalSubjectIssuer(payload);
  if (issuer !== undefined && payload[SUBJECT_REFERENCE_CLAIM] === undefined) {
    return { class: 'external_subject', issuer };
  }
  return { class: 'account' };
}

export type GrantSubjectAccount =
  | { kind: 'account'; userId: string }
  | { kind: 'deny'; reason: 'subject_reference_invalid' }
  | { kind: 'unavailable' };

/**
 * The account an `account`-class token names: its sealed reference opened for its tenant and
 * consent client, else its sub when the token shows the sub is the user's id. A reference that
 * does not open (or a sub that names no account) is refused; a key that cannot be read is 503.
 */
export async function openGrantSubjectAccount(
  env: Pick<Env, 'OBJECT_ENCRYPTION_ROOT_KEY'>,
  tenantId: string,
  payload: Record<string, unknown>
): Promise<GrantSubjectAccount> {
  const resolved = await resolvePresentedTokenAccount(env, tenantId, payload);
  if (resolved.ok) return { kind: 'account', userId: resolved.userId };
  return resolved.reason === 'unavailable'
    ? { kind: 'unavailable' }
    : { kind: 'deny', reason: 'subject_reference_invalid' };
}
