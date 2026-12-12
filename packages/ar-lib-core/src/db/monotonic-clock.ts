let lastAccountWebhookTimestampMs = 0;

/**
 * Monotonically increasing millisecond timestamp shared across account webhook outbox producers
 * (canonical-identity and account-governance-mutations) so same-millisecond updates and deletions
 * preserve strict causal ordering without introducing circular module dependencies.
 */
export function nextAccountWebhookTimestampMs(): number {
  const nowMs = Date.now();
  lastAccountWebhookTimestampMs =
    nowMs > lastAccountWebhookTimestampMs ? nowMs : lastAccountWebhookTimestampMs + 1;
  return lastAccountWebhookTimestampMs;
}
