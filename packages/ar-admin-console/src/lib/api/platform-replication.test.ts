import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './api-error';
import { httpPlatformReplication, replicationStatusFromRow } from './platform-replication';

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function stub(body: unknown, status = 200) {
	const fetch = vi.fn(async (input: string, init?: RequestInit) => {
		void init;
		return input.includes('/me/api-surface') ? json({}, 404) : json(body, status);
	});
	vi.stubGlobal('fetch', fetch);
	const sent = () =>
		fetch.mock.calls.filter(([url]) => !String(url).includes('/me/api-surface')).at(-1)!;
	return { sent };
}

const row = {
	readReplication: {
		desiredMode: 'enabled',
		aggregateStatus: 'updating',
		targetCount: 4,
		convergedTargetCount: 1
	}
};

describe('platform read replication', () => {
	it('reads what is wanted and what is in force', () => {
		expect(replicationStatusFromRow(row)).toEqual({
			desiredEnabled: true,
			state: 'updating',
			targetCount: 4,
			convergedTargetCount: 1
		});
	});

	it('does not guess an unknown state', () => {
		expect(() => replicationStatusFromRow({})).toThrow();
		expect(() =>
			replicationStatusFromRow({
				readReplication: { desiredMode: 'enabled', aggregateStatus: 'later' }
			})
		).toThrow();
	});

	it('sends a change for the platform, with an idempotency key and no tenant', async () => {
		const { sent } = stub(row, 202);
		await httpPlatformReplication().setEnabled(true);
		const [url, init] = sent();
		expect(url).toContain('/api/admin/platform/read-replication');
		expect(init?.method).toBe('PUT');
		expect(init?.body).toBe(JSON.stringify({ enabled: true }));
		const headers = new Headers(init?.headers);
		expect(headers.get('Idempotency-Key')).toBeTruthy();
		expect(headers.has('X-Tenant-Id')).toBe(false);
	});

	it('keeps the status of a refusal', async () => {
		stub({ error: 'READ_REPLICATION_PLATFORM_AUTHORITY_REQUIRED' }, 403);
		const failure = await httpPlatformReplication()
			.status()
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(ApiError);
		expect((failure as ApiError).forbidden).toBe(true);
	});
});
