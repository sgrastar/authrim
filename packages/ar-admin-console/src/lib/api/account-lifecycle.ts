/**
 * The open tenant's guest accounts and their retention
 * (`/api/admin/account-lifecycle/guests`, `…/guest-retention/preview` and `…/apply`; they need the
 * settings permissions of the `account-lifecycle` category). A preview is one page of active
 * guests with the deletion date the saved setting would give each; applying changes exactly the
 * accounts of one preview. Deletion itself happens later, in scheduled maintenance. Previews and
 * cursors expire after 15 minutes and when the saved setting changes (409). The API's times are
 * Unix seconds; here they are milliseconds.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { errorFromResponse } from './api-error';

export type GuestPhase = 'active' | 'upgrading' | 'registered' | 'deleting' | 'deleted';

export interface GuestAccount {
	userId: string;
	phase: GuestPhase;
	createdAt: number;
	/** When it may be deleted; null when it is kept. */
	deletionDueAt: number | null;
	/** Past its deletion date by this much; 0 when it is not. */
	overdueSeconds: number;
	/** The last maintenance run could not finish this one and will try again. */
	retrying: boolean;
}

export interface GuestPage {
	items: GuestAccount[];
	nextCursor: string | null;
	observedAt: number;
}

export interface RetentionItem {
	userId: string;
	createdAt: number;
	previousDueAt: number | null;
	newDueAt: number | null;
}

export interface RetentionPreview {
	token: string;
	expiresAt: number;
	/** Days after creation a guest is deleted; null when automatic deletion is off. */
	days: number | null;
	/** Of the items, how many are already past their new date. */
	dueNow: number;
	nextCursor: string | null;
	items: RetentionItem[];
}

export interface RetentionResult {
	applied: number;
	unchanged: number;
	/** Changed, registered or being deleted since the preview. */
	skipped: number;
	total: number;
}

export interface AccountLifecycleClient {
	listGuests(options?: { cursor?: string; limit?: number }): Promise<GuestPage>;
	previewRetention(options?: { cursor?: string; limit?: number }): Promise<RetentionPreview>;
	applyRetention(token: string): Promise<RetentionResult>;
}

type Row = Record<string, unknown>;

const BASE = '/api/admin/account-lifecycle';
const PHASES: readonly GuestPhase[] = ['active', 'upgrading', 'registered', 'deleting', 'deleted'];

const record = (value: unknown): Row =>
	value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.map(record) : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const count = (value: unknown): number => (typeof value === 'number' ? value : 0);
const cursorOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const millis = (value: unknown): number | null => (typeof value === 'number' ? value * 1000 : null);

async function read(response: Response): Promise<Row> {
	if (!response.ok) throw await errorFromResponse(response);
	return record(await response.json());
}

const send = (path: string, body: Row) =>
	adminFetch(`${API_BASE_URL}${BASE}${path}`, {
		method: 'POST',
		includeJsonContentType: true,
		body: JSON.stringify(body)
	}).then(read);

export const httpAccountLifecycle: AccountLifecycleClient = {
	async listGuests({ cursor, limit } = {}) {
		const query = new URLSearchParams();
		if (limit) query.set('limit', String(limit));
		if (cursor) query.set('cursor', cursor);
		const suffix = query.size ? `?${query}` : '';
		const body = await read(await adminFetch(`${API_BASE_URL}${BASE}/guests${suffix}`));
		return {
			items: rows(body.items).map((item) => ({
				userId: text(item.user_id),
				phase: PHASES.find((phase) => phase === item.phase) ?? 'active',
				createdAt: millis(item.created_at) ?? 0,
				deletionDueAt: millis(item.deletion_due_at),
				overdueSeconds: count(item.overdue_seconds),
				retrying: record(item.maintenance).state === 'retrying'
			})),
			nextCursor: cursorOf(body.next_cursor),
			observedAt: millis(body.observed_at) ?? Date.now()
		};
	},

	async previewRetention({ cursor, limit } = {}) {
		const body = await send('/guest-retention/preview', {
			...(limit ? { limit } : {}),
			...(cursor ? { cursor } : {})
		});
		return {
			token: text(body.preview_token),
			expiresAt: millis(body.expires_at) ?? 0,
			days: typeof body.deletion_after_days === 'number' ? body.deletion_after_days : null,
			dueNow: count(body.due_now),
			nextCursor: cursorOf(body.next_cursor),
			items: rows(body.items).map((item) => ({
				userId: text(item.user_id),
				createdAt: millis(item.created_at) ?? 0,
				previousDueAt: millis(item.previous_due_at),
				newDueAt: millis(item.new_due_at)
			}))
		};
	},

	async applyRetention(token) {
		const body = await send('/guest-retention/apply', { preview_token: token });
		return {
			applied: count(body.applied),
			unchanged: count(body.unchanged),
			skipped: count(body.skipped),
			total: count(body.total)
		};
	}
};
