/**
 * In-memory sessions for Storybook, the dev mock and tests. Follows the Admin API: newest first,
 * numbered pages with a total, `status` and an exact `user_id` narrow the list. The people are
 * fictional.
 */
import { ApiError } from '../api-error';
import {
	ADMIN_SESSIONS_PAGE_SIZE,
	type AdminSessionRow,
	type AdminSessionsClient
} from '../admin-sessions';

export interface FakeAdminSessionsOptions {
	/** The sessions that exist; defaults to `sampleSessions()`. */
	sessions?: AdminSessionRow[];
	/** Start with nothing. */
	empty?: boolean;
	/** Milliseconds each call takes. */
	delay?: number;
	/** Every list call fails with this status. */
	fail?: 403 | 500;
	/** The list never answers (to show loading). */
	hang?: boolean;
}

/** "Now" of the sample data. */
export const SESSIONS_NOW = Date.UTC(2026, 11, 10, 3, 0, 0);
const MINUTE = 60_000;
const HOUR = 3_600_000;

const AGENTS = [
	'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
	'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:127.0) Gecko/20100101 Firefox/127.0'
];
const PEOPLE: Array<[name: string | null, email: string | null]> = [
	['Aiko Tanaka', 'aiko@example.com'],
	['Ben Okafor', 'ben@example.com'],
	[null, 'chloe@example.com'],
	['Daniel Weber', 'daniel@example.com'],
	[null, null]
];

/** Sixty sessions, newest first; every sixth one has ended. */
export function sampleSessions(): AdminSessionRow[] {
	return Array.from({ length: 60 }, (_, index) => {
		const [userName, userEmail] = PEOPLE[index % PEOPLE.length];
		const lastActiveAt = SESSIONS_NOW - index * 17 * MINUTE;
		const ended = index % 6 === 5;
		return {
			id: `sess_${String(index).padStart(3, '0')}`,
			userId: `user_${String(index % PEOPLE.length).padStart(3, '0')}`,
			userName,
			userEmail,
			createdAt: lastActiveAt - 3 * HOUR,
			lastActiveAt,
			expiresAt: ended ? lastActiveAt - HOUR : SESSIONS_NOW + (48 - (index % 24)) * HOUR,
			ipAddress: `203.0.113.${(index % 200) + 1}`,
			userAgent: index % 11 === 10 ? null : AGENTS[index % AGENTS.length],
			active: !ended
		};
	});
}

export function createFakeAdminSessions(
	options: FakeAdminSessionsOptions = {}
): AdminSessionsClient {
	const all = options.empty ? [] : structuredClone(options.sessions ?? sampleSessions());
	return {
		async list(query, signal) {
			if (options.hang) return new Promise(() => {});
			if (options.delay) await new Promise((resolve) => setTimeout(resolve, options.delay));
			signal?.throwIfAborted();
			if (options.fail === 403) throw new ApiError(403, 'forbidden', 'Forbidden');
			if (options.fail) throw new ApiError(options.fail, 'error', 'Could not list');
			const userId = query.userId?.trim();
			const matching = all.filter(
				(row) =>
					(query.status === 'all' || row.active === (query.status === 'active')) &&
					(!userId || row.userId === userId)
			);
			const limit = query.limit ?? ADMIN_SESSIONS_PAGE_SIZE;
			const page = query.page ?? 1;
			const start = (page - 1) * limit;
			return {
				sessions: matching.slice(start, start + limit),
				page,
				total: matching.length,
				hasNext: start + limit < matching.length
			};
		}
	};
}
