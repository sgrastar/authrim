import { describe, expect, it } from 'vitest';
import { sessionsListParams, sessionsPageFrom, type AdminSessionsClient } from './admin-sessions';
import { createFakeAdminSessions, sampleSessions } from './fake/admin-sessions-fake';

describe('sessionsListParams', () => {
	it('asks for the first page of the valid sessions by default', () => {
		const params = sessionsListParams({ status: 'active' });
		expect(params.get('status')).toBe('active');
		expect(params.get('page')).toBe('1');
		expect(params.get('limit')).toBe('50');
		expect(params.has('user_id')).toBe(false);
	});

	it('leaves the status out for "all" and trims the user id', () => {
		const params = sessionsListParams({ status: 'all', userId: '  user_1 ', page: 3, limit: 20 });
		expect(params.has('status')).toBe(false);
		expect(params.get('user_id')).toBe('user_1');
		expect(params.get('page')).toBe('3');
		expect(params.get('limit')).toBe('20');
	});
});

describe('sessionsPageFrom', () => {
	it('reads a session, widening seconds and keeping the contact as given', () => {
		const page = sessionsPageFrom({
			sessions: [
				{
					id: 'sess_1',
					user_id: 'user_1',
					user_email: 'a@example.com',
					user_name: null,
					created_at: '2026-06-19T00:00:00.000Z',
					last_accessed_at: 1_781_827_800,
					expires_at: 1_781_914_200_000,
					ip_address: '203.0.113.10',
					user_agent: '',
					is_active: true
				}
			],
			pagination: { page: 2, total: 61, hasNext: true }
		});
		expect(page).toMatchObject({ page: 2, total: 61, hasNext: true });
		const [row] = page.sessions;
		expect(row.userName).toBeNull();
		expect(row.userEmail).toBe('a@example.com');
		expect(row.lastActiveAt).toBe(1_781_827_800_000);
		expect(row.userAgent).toBeNull();
		expect(row.active).toBe(true);
	});

	it('survives a body without sessions or pagination', () => {
		expect(sessionsPageFrom({})).toEqual({ sessions: [], page: 1, total: 0, hasNext: false });
	});

	it('takes the expiry for the state when the server does not say', () => {
		const past = sessionsPageFrom({ sessions: [{ id: 's', user_id: 'u', expires_at: 1000 }] });
		expect(past.sessions[0].active).toBe(false);
	});
});

describe('fake sessions client', () => {
	const read = (client: AdminSessionsClient, status: 'active' | 'expired' | 'all') =>
		client.list({ status, limit: 100 });

	it('splits the sample into valid and ended sessions', async () => {
		const client = createFakeAdminSessions();
		const [active, expired, all] = await Promise.all([
			read(client, 'active'),
			read(client, 'expired'),
			read(client, 'all')
		]);
		expect(all.total).toBe(sampleSessions().length);
		expect(active.total + expired.total).toBe(all.total);
		expect(expired.sessions.every((row) => !row.active)).toBe(true);
	});

	it('narrows to one user and pages with a total', async () => {
		const client = createFakeAdminSessions();
		const one = await client.list({ status: 'all', userId: 'user_000' });
		expect(one.sessions.every((row) => row.userId === 'user_000')).toBe(true);
		const first = await client.list({ status: 'all', limit: 25 });
		expect(first.hasNext).toBe(true);
		const last = await client.list({ status: 'all', limit: 25, page: 3 });
		expect(last.hasNext).toBe(false);
		expect(last.sessions).toHaveLength(10);
	});
});
