/**
 * Passkey enrolment links: an administrator issues a single-use link for an existing end user,
 * who opens it and registers a passkey. Pure operations over the Core database that holds the
 * user; HTTP, WebAuthn verification and the administrator's audit trail are the caller's.
 */
export * from './types';
export {
  buildEnrolmentLinkUrl,
  ENROLMENT_LINK_PATH,
  enrolmentTokenMatches,
  generateEnrolmentToken,
  hashEnrolmentToken,
  isEnrolmentTokenShape,
  parseEnrolmentFragment,
  tokenHashPrefix,
} from './token';
export {
  deriveEnrolmentPasskeyId,
  enrolmentLinkBoundToAccount,
  enrolmentStateKey,
  parseEnrolmentLinkValue,
  passkeyRouteOperationId,
  passkeyRouteOutboxId,
  readAccountGateSnapshot,
  readEnrolmentLink,
} from './row';
export { issueEnrolmentLink, type IssueEnrolmentLinkInput } from './issue';
export { revokeEnrolmentLink, type RevokeEnrolmentLinkInput } from './revoke';
export {
  consumeEnrolmentLink,
  type ConsumeEnrolmentLinkInput,
  type EnrolmentPasskeyInput,
  type EnrolmentRouteOutboxInput,
} from './consume';
export { resolveEnrolmentLinkTtlSeconds, resolveEnrolmentMinIssuedAtMs } from './settings';
