/**
 * The two `account.created` events of an account creation (spec §8), with ids derived from the
 * creation operation so every writer of them (the activation batch, its replays, and the creation
 * operation's completion) writes the same rows, and a replay inserts nothing new.
 */

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The account webhook event id: `evt_` + sha256(`account.created\0tenant\0creationOp`)[0:32]. */
export async function accountCreatedWebhookEventId(
  tenantId: string,
  creationOperationId: string
): Promise<string> {
  return `evt_${(await sha256(`account.created\0${tenantId}\0${creationOperationId}`)).slice(0, 32)}`;
}

/** The account lifecycle `account.created` event (`account_lifecycle` outbox row). */
export async function accountCreatedLifecycleEvent(input: {
  tenantId: string;
  accountId: string;
  userId: string;
  operationId: string;
}): Promise<{ id: string; payload: string }> {
  return {
    id: `account-event:${await sha256(`${input.tenantId}\0${input.operationId}\0account.created`)}`,
    payload: JSON.stringify({
      tenantId: input.tenantId,
      accountId: input.accountId,
      userId: input.userId,
      eventType: 'account.created',
      eventVersion: 1,
    }),
  };
}
