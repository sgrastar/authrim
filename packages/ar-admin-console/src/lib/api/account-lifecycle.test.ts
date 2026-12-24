import { beforeEach, describe, expect, it, vi } from 'vitest';
import { httpAccountLifecycle } from './account-lifecycle';
import { adminFetch } from './admin-request';
import { fakeAccountLifecycle } from './fake/account-lifecycle-fake';

vi.mock('./admin-request', () => ({ API_BASE_URL: '', adminFetch: vi.fn() }));

const answer = (body: unknown, status = 200) =>
	vi.mocked(adminFetch).mockResolvedValue(new Response(JSON.stringify(body), { status }));

beforeEach(() => vi.mocked(adminFetch).mockReset());

describe('httpAccountLifecycle', () => {
	it('lists guests a page at a time, with times in milliseconds', async () => {
		answer({
			items: [
				{
					user_id: 'u1',
					phase: 'deleting',
					created_at: 100,
					deletion_due_at: 200,
					overdue_seconds: 5,
					maintenance: { state: 'retrying', attempted_at: 1 }
				}
			],
			next_cursor: 'c2',
			observed_at: 300
		});
		const page = await httpAccountLifecycle.listGuests({ cursor: 'c1', limit: 20 });
		expect(vi.mocked(adminFetch).mock.calls[0][0]).toBe(
			'/api/admin/account-lifecycle/guests?limit=20&cursor=c1'
		);
		expect(page).toEqual({
			items: [
				{
					userId: 'u1',
					phase: 'deleting',
					createdAt: 100_000,
					deletionDueAt: 200_000,
					overdueSeconds: 5,
					retrying: true
				}
			],
			nextCursor: 'c2',
			observedAt: 300_000
		});
	});

	it('previews and applies exactly the previewed page', async () => {
		answer({
			preview_token: 't1',
			expires_at: 900,
			deletion_after_days: null,
			due_now: 0,
			next_cursor: null,
			items: [{ user_id: 'u1', created_at: 1, previous_due_at: 2, new_due_at: null }]
		});
		const preview = await httpAccountLifecycle.previewRetention({ limit: 100 });
		expect(preview).toMatchObject({ token: 't1', expiresAt: 900_000, days: null });
		expect(preview.items[0]).toEqual({
			userId: 'u1',
			createdAt: 1000,
			previousDueAt: 2000,
			newDueAt: null
		});

		answer({ applied: 1, unchanged: 0, skipped: 0, total: 1 });
		await expect(httpAccountLifecycle.applyRetention('t1')).resolves.toMatchObject({ applied: 1 });
		const [url, init] = vi.mocked(adminFetch).mock.calls[1];
		expect(url).toBe('/api/admin/account-lifecycle/guest-retention/apply');
		expect(init?.body).toBe(JSON.stringify({ preview_token: 't1' }));
	});

	it('reports a refused apply with the API’s code', async () => {
		answer({ error: 'retention_policy_changed' }, 409);
		await expect(httpAccountLifecycle.applyRetention('t1')).rejects.toMatchObject({
			status: 409,
			body: { error: 'retention_policy_changed' }
		});
	});
});

describe('fakeAccountLifecycle', () => {
	it('refuses a preview made before the setting changed', async () => {
		const client = fakeAccountLifecycle();
		const preview = await client.previewRetention();
		client.setDays(90);
		await expect(client.applyRetention(preview.token)).rejects.toMatchObject({
			body: { error: 'retention_policy_changed' }
		});
	});
});
