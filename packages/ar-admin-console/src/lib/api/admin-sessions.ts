/**
 * Admin API client for the tenant's end-user sessions (`GET /api/admin/sessions`,
 * `admin:sessions:read`): who is signed in, from where, until when. Read only; ending a session
 * is done from the user's page.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { errorFromResponse } from './api-error';
import { toEpochMs } from './admin-users';

/** Which sessions to list: the ones still valid, the ones that ended, or both. */
export type SessionStatus = 'active' | 'expired' | 'all';

/** One session as the list shows it. Times are epoch milliseconds. */
export interface AdminSessionRow {
	id: string;
	userId: string;
	/** Null once the personal data was deleted, or where the contact cannot be read. */
	userName: string | null;
	userEmail: string | null;
	createdAt: number | null;
	lastActiveAt: number | null;
	expiresAt: number | null;
	ipAddress: string | null;
	userAgent: string | null;
	active: boolean;
}

export interface AdminSessionsQuery {
	status: SessionStatus;
	/** Exact user id. */
	userId?: string;
	/** 1-based page number. */
	page?: number;
	limit?: number;
}

export interface AdminSessionsPage {
	sessions: AdminSessionRow[];
	page: number;
	total: number;
	hasNext: boolean;
}

export interface AdminSessionsClient {
	/** Needs `admin:sessions:read`. */
	list(query: AdminSessionsQuery, signal?: AbortSignal): Promise<AdminSessionsPage>;
}

/** Rows per request. */
export const ADMIN_SESSIONS_PAGE_SIZE = 50;

const record = (value: unknown): Record<string, unknown> =>
	value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};

const text = (value: unknown): string | null =>
	typeof value === 'string' && value !== '' ? value : null;

/** The query string of a list request. */
export function sessionsListParams(query: AdminSessionsQuery): URLSearchParams {
	const params = new URLSearchParams();
	params.set('limit', String(query.limit ?? ADMIN_SESSIONS_PAGE_SIZE));
	params.set('page', String(query.page ?? 1));
	// Without `status` the API answers every session, which is what "all" asks for.
	if (query.status !== 'all') params.set('status', query.status);
	const userId = query.userId?.trim();
	if (userId) params.set('user_id', userId);
	return params;
}

/** A list response as a page, with missing and odd values made safe. */
export function sessionsPageFrom(body: Record<string, unknown>): AdminSessionsPage {
	const rows = Array.isArray(body.sessions) ? body.sessions : [];
	const sessions = rows.map((raw) => {
		const row = record(raw);
		const expiresAt = toEpochMs(row.expires_at);
		return {
			id: String(row.id ?? ''),
			userId: String(row.user_id ?? ''),
			userName: text(row.user_name),
			userEmail: text(row.user_email),
			createdAt: toEpochMs(row.created_at),
			lastActiveAt: toEpochMs(row.last_accessed_at) ?? toEpochMs(row.created_at),
			expiresAt,
			ipAddress: text(row.ip_address),
			userAgent: text(row.user_agent),
			// The server says; without it, the expiry decides.
			active: typeof row.is_active === 'boolean' ? row.is_active : (expiresAt ?? 0) > Date.now()
		} satisfies AdminSessionRow;
	});
	const pagination = record(body.pagination);
	const page = typeof pagination.page === 'number' ? pagination.page : 1;
	const total = typeof pagination.total === 'number' ? pagination.total : sessions.length;
	return { sessions, page, total, hasNext: pagination.hasNext === true };
}

export const httpAdminSessions: AdminSessionsClient = {
	async list(query, signal) {
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/sessions?${sessionsListParams(query)}`,
			{ signal }
		);
		if (!response.ok) throw await errorFromResponse(response);
		return sessionsPageFrom(record(await response.json()));
	}
};
