/**
 * Shapes shared by the passkey enrolment link operations: the stored link, the account state
 * the operations are gated on, and the typed results the operations answer with.
 */
import type { PreparedStatement } from '../../db/adapter';
import type { CoreLifecycleCommitGate } from '../account-lifecycle/core-store';

/** The `core_coordination_state` namespace that holds one enrolment link per end user. */
export const ENROLMENT_LINK_NAMESPACE = 'end_user_credential_enrolment';

export type EnrolmentLinkStatus = 'issued' | 'consumed' | 'revoked';

/** The link's `value_json` (version 1). Unknown versions and shapes are not a usable link. */
export interface EnrolmentLinkValue {
  v: 1;
  /** Lowercase hex SHA-256 of the token; the token itself is never stored. */
  tokenSha256: string;
  accountId: string;
  issuedBy: string;
  issuedAtMs: number;
  /** The environment (data centre) that issued the link. */
  issuerEnvironmentId: string;
  /** Whether the link may add a passkey to a user who already has one. */
  allowAdditional: boolean;
  /** A hash of the administrator's stated reason, when one was given. */
  reasonHash?: string;
  loginOrigin: string;
  rpId: string;
  /** The account's `metadata_json` text (or null) as the issuer saw it. */
  accountMetadataAtIssue: string | null;
  lifecycleStateAtIssue: string;
  /** Informational only: no operation compares it. */
  revokedAfterMsAtIssue: number | null;
}

/** One user's link row as read from the database. */
export interface EnrolmentLinkRecord {
  tenantId: string;
  userId: string;
  status: EnrolmentLinkStatus;
  /** `epoch_or_version`: raised by every write, compared by every write. */
  version: number;
  /** The operation that last wrote the row. */
  correlationId: string | null;
  expiresAtMs: number | null;
  /** `created_at`: the instant (ms) the current link was issued. */
  issuedAtMs: number;
  /** The parsed `value_json`, or null when it is not a version this code understands. */
  value: EnrolmentLinkValue | null;
}

/** The columns of the user's `identity_accounts` row the operations are gated on. */
export interface AccountGateSnapshot {
  tenantId: string;
  userId: string;
  accountId: string;
  lifecycleState: string;
  directoryPublicationState: string;
  /** The exact `metadata_json` text, or null. */
  metadataJson: string | null;
  accountRouteGeneration: number;
}

/** What the caller read before the operation; the batch refuses if either has moved since. */
export interface EnrolmentObservation {
  account: AccountGateSnapshot;
  link: EnrolmentLinkRecord | null;
}

/**
 * A statement committed in the same batch as the link write, selected from the link row as the
 * write leaves it (`INSERT … SELECT … FROM <gate.table> WHERE <gate.where>`), so it lands exactly
 * when the write did.
 */
export type EnrolmentCoCommit = (gate: CoreLifecycleCommitGate) => PreparedStatement;

export type IssueEnrolmentLinkRefusal =
  | 'account_not_active'
  | 'user_already_has_passkey'
  | 'account_busy'
  | 'enrolment_publication_pending'
  | 'not_found';

export type IssueEnrolmentLinkResult =
  | { ok: true; version: number; expiresAtMs: number }
  | { ok: false; reason: IssueEnrolmentLinkRefusal };

export type RevokeEnrolmentLinkRefusal =
  | 'already_revoked'
  | 'not_found'
  | 'enrolment_link_used'
  | 'account_busy';

export type RevokeEnrolmentLinkResult =
  | { ok: true; version: number }
  | { ok: false; reason: RevokeEnrolmentLinkRefusal };

export type ConsumeEnrolmentLinkRefusal =
  | 'credential_already_registered'
  | 'enrolment_link_used'
  | 'enrolment_link_expired'
  | 'enrolment_link_revoked'
  | 'enrolment_link_fenced'
  | 'user_already_has_passkey'
  | 'account_not_active'
  | 'account_busy'
  | 'not_found';

export type ConsumeEnrolmentLinkResult =
  | { ok: true; passkeyId: string }
  | { ok: false; reason: ConsumeEnrolmentLinkRefusal };

/** The settings that bound a link could not be read; nothing may be decided without them. */
export class EnrolmentSettingsUnavailableError extends Error {
  readonly code = 'credential_enrolment_settings_unavailable';
  constructor(options?: { cause?: unknown }) {
    super('credential_enrolment_settings_unavailable', options);
    this.name = 'EnrolmentSettingsUnavailableError';
  }
}
