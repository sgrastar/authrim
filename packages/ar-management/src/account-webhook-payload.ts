import {
  readAccountWebhookSnapshot,
  validateAccountWebhookFields,
  type DatabaseAdapter,
  type WebhookConfigWithScope,
} from '@authrim/ar-lib-core';

interface DeliveryPinPayload {
  webhook_id?: string;
  fields?: unknown;
  destination_url?: string;
}

/** Called only after tenant-scoped subscription matching, never by audit/internal handlers. */
export async function materializeAccountWebhookPayload(input: {
  tenantId: string;
  eventId: string;
  eventType: string;
  userId: string;
  data: Record<string, unknown>;
  webhook: WebhookConfigWithScope;
  adapters: () => Promise<DatabaseAdapter[]>;
  now: number;
  occurredAt: number;
}): Promise<Record<string, unknown>> {
  const { webhook, data } = input;
  if (webhook.tenantId !== input.tenantId || webhook.scope !== 'tenant' || !webhook.active) {
    throw new Error('account_webhook_scope_denied');
  }
  const fields = webhook.payloadFields ?? [];
  if (!validateAccountWebhookFields(fields)) throw new Error('account_webhook_fields_invalid');
  const isEmail = input.eventType === 'account.email.changed';
  const isDeletion = input.eventType.endsWith('.deleted');
  // Selected fields are event-specific; metadata-only events retain their existing contract.
  if (!isEmail && !isDeletion) return data;
  const configuredAt = Date.parse(webhook.updatedAt);
  if (!Number.isFinite(configuredAt) || configuredAt > input.occurredAt) {
    throw new Error('account_webhook_selection_newer_than_event');
  }
  if (!fields.length) return data;
  const snapshotId = isDeletion
    ? `account-deletion:${input.tenantId}:${input.userId}`
    : input.eventId;
  const sortedFields = [...fields].sort();
  const fieldJson = JSON.stringify(sortedFields);
  const pinId =
    webhook.id && webhook.id !== 'default'
      ? `pin:${input.eventId}:${webhook.id}`
      : `pin:${input.eventId}`;

  for (const adapter of await input.adapters()) {
    const snapshot = await readAccountWebhookSnapshot(
      adapter,
      input.tenantId,
      input.userId,
      snapshotId
    );
    if (!snapshot) continue;

    const pinPayloadJson = JSON.stringify({
      webhook_id: webhook.id,
      fields: sortedFields,
      destination_url: webhook.url,
    });
    await adapter.execute(
      `INSERT INTO pii_event_outbox (
         id, tenant_id, topic, partition_key, payload_json,
         status, attempt_count, next_attempt_at, delivered_at, created_at, updated_at
       ) VALUES (?, ?, 'account.webhook.delivery_pin', ?, ?, 'delivered', 0, 0, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      [
        pinId,
        input.tenantId,
        input.eventId,
        pinPayloadJson,
        input.now,
        input.now,
        input.now,
      ]
    );
    const selectionRow = await adapter.queryOne<{ payload_json: string }>(
      `SELECT payload_json FROM pii_event_outbox
        WHERE id = ? AND tenant_id = ? AND topic = 'account.webhook.delivery_pin' AND partition_key = ?`,
      [pinId, input.tenantId, input.eventId],
      { consistencyClass: 'primary_required' }
    );
    let selection: DeliveryPinPayload | null = null;
    if (selectionRow?.payload_json) {
      try {
        const parsed = JSON.parse(selectionRow.payload_json) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          selection = parsed as DeliveryPinPayload;
        }
      } catch {
        selection = null;
      }
    }
    if (
      !selection ||
      !Array.isArray(selection.fields) ||
      JSON.stringify(selection.fields) !== fieldJson ||
      selection.destination_url !== webhook.url
    ) {
      throw new Error('account_webhook_selection_changed');
    }
    if (!fields.length) return data;
    if (Number(snapshot.expires_at) <= input.now)
      throw new Error('account_webhook_snapshot_expired');
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    if (fields.includes('email')) {
      const decode = (value: string | null): string | null => {
        if (value === null) throw new Error('account_webhook_snapshot_unavailable');
        let parsed: unknown;
        try {
          parsed = JSON.parse(value);
        } catch {
          throw new Error('account_webhook_snapshot_invalid');
        }
        if (parsed !== null && typeof parsed !== 'string')
          throw new Error('account_webhook_snapshot_invalid');
        return parsed;
      };
      before.email = decode(snapshot.email_before_json);
      after.email = decode(snapshot.email_after_json);
    }
    if (fields.includes('registration_state')) {
      before.registration_state = snapshot.registration_state;
      after.registration_state = snapshot.registration_state;
    }
    if (isDeletion) return { ...data, account_id: snapshot.account_id, before, after: null };
    const changes: Record<string, unknown> = {};
    for (const field of fields) changes[field] = { before: before[field], after: after[field] };
    return { ...data, account_id: snapshot.account_id, changes };
  }
  if (!fields.length) return data;
  throw new Error('account_webhook_snapshot_unavailable');
}
