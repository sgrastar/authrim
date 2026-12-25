import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConflictError } from './api-error';
import {
	capacityPreviewFromRow,
	httpPlatformCapacity,
	type CapacityRequest
} from './platform-capacity';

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

const asked: CapacityRequest = { profile: 'recommended', scope: 'shared_pool', tenantId: null };

const preview = {
	...asked,
	dryRun: true,
	available: true,
	reasonCode: null,
	capacityUnitsAdded: 1,
	d1DatabasesAdded: 1,
	projectedEnvironmentD1Count: 7,
	targets: [
		{
			operationId: 'op-1',
			dataRole: 'tenant_pii',
			residencyPartition: 'apac',
			databaseName: 'db-1',
			bindingRef: 'DB_1',
			workerScripts: ['ar-auth']
		}
	]
};

describe('platform D1 capacity', () => {
	it('reads a preview of what was asked', () => {
		const read = capacityPreviewFromRow(preview, asked);
		expect(read.d1DatabasesAdded).toBe(1);
		expect(read.targets[0].workerScripts).toEqual(['ar-auth']);
	});

	it('refuses a preview of something else, or one that does not add up', () => {
		expect(() => capacityPreviewFromRow(preview, { ...asked, profile: 'minimum' })).toThrow();
		expect(() => capacityPreviewFromRow({ ...preview, d1DatabasesAdded: 2 }, asked)).toThrow();
		expect(() => capacityPreviewFromRow(undefined, asked)).toThrow();
	});

	it('sends a request for the platform, with an idempotency key and no tenant header', async () => {
		const { sent } = stub(
			{
				result: {
					preview,
					operations: [{ operationId: 'op-1', status: 'queued', lastErrorCode: null }]
				},
				auditId: 'audit-1'
			},
			202
		);
		const result = await httpPlatformCapacity().request(asked);
		expect(result.operations).toEqual([
			{ operationId: 'op-1', status: 'queued', lastErrorCode: null }
		]);
		const [url, init] = sent();
		expect(url).toContain('/api/admin/platform/control-plane/capacity/requests');
		expect(init?.body).toBe(JSON.stringify(asked));
		const headers = new Headers(init?.headers);
		expect(headers.get('Idempotency-Key')).toBeTruthy();
		expect(headers.has('X-Tenant-Id')).toBe(false);
	});

	it('keeps the code of a refusal', async () => {
		stub({ error: 'CONTROL_PLANE_CAPACITY_POLICY_CONFLICT' }, 409);
		const failure = await httpPlatformCapacity()
			.preview(asked)
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(ConflictError);
		expect((failure as ConflictError).body.error).toBe('CONTROL_PLANE_CAPACITY_POLICY_CONFLICT');
	});
});
