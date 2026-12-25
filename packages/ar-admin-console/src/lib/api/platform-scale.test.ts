import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, RejectedError } from './api-error';
import {
	httpPlatformScale,
	refreshShardingFromRow,
	refreshStatsFromRow,
	regionShardsFromRow,
	shardSettingFromRow
} from './platform-scale';
import { fakePlatformScale } from './fake/platform-scale-fake';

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

describe('reading the answers', () => {
	it('keeps the source a shard count answers with', () => {
		expect(shardSettingFromRow('session', { current: 8, source: 'env' })).toEqual({
			current: 8,
			source: 'env'
		});
		expect(shardSettingFromRow('code', { current: null, source: 'kv' })).toEqual({
			current: null,
			source: 'kv'
		});
	});

	it('works out where the revocation count comes from', () => {
		expect(shardSettingFromRow('revocation', { current: 8, updatedBy: 'admin-api' }).source).toBe(
			'kv'
		);
		expect(shardSettingFromRow('revocation', { current: 8, legacy_kv_value: '8' }).source).toBe(
			'kv'
		);
		expect(shardSettingFromRow('revocation', { current: 8, env_value: '8' }).source).toBe('env');
		expect(shardSettingFromRow('revocation', { current: 4 }).source).toBe('default');
	});

	it('lists regions in shard order with their validation', () => {
		const region = regionShardsFromRow({
			currentGeneration: 3,
			currentTotalShards: 4,
			currentRegions: {
				weur: { startShard: 2, endShard: 3, shardCount: 2 },
				apac: { startShard: 0, endShard: 1, shardCount: 2 }
			},
			previousGenerations: [{}],
			residency: { allowedRegions: ['apac', 'weur', 7] },
			validation: { valid: false, errors: ['mismatch'], warnings: [] }
		});
		expect(region.regions.map((row) => row.region)).toEqual(['apac', 'weur']);
		expect(region.previousGenerations).toBe(1);
		expect(region.errors).toEqual(['mismatch']);
		expect(region.allowedRegions).toEqual(['apac', 'weur']);
	});

	it('reads the answer to a region save, and one without residency', () => {
		const region = regionShardsFromRow({ currentTotalShards: 4, previousGenerationsCount: 3 });
		expect(region.previousGenerations).toBe(3);
		expect(region.allowedRegions).toEqual([]);
	});

	it('reads refresh token sharding and counts given as strings', () => {
		expect(
			refreshShardingFromRow({
				config: {
					currentGeneration: 2,
					currentShardCount: 4,
					previousGenerations: [{ generation: 1, shardCount: 8 }]
				}
			})
		).toEqual({
			generation: 2,
			shardCount: 4,
			source: 'kv',
			previous: [{ generation: 1, shardCount: 8, deprecatedAt: null }]
		});
		expect(
			refreshShardingFromRow({ config: { currentGeneration: 1, currentShardCount: 4 } }).source
		).toBe('default');
		expect(refreshStatsFromRow({ stats: [{ generation: 1, total: '3', active: '2' }] })).toEqual([
			{ generation: 1, total: 3, active: 2, revoked: 0, expired: 0 }
		]);
	});
});

describe('requests', () => {
	it('saves a shard count with only the number', async () => {
		const { sent } = stub({ success: true, shards: 8 });
		await httpPlatformScale('default').saveShardCount('code', 8);
		const [url, init] = sent();
		expect(url).toContain('/api/admin/settings/code-shards');
		expect(init?.method).toBe('PUT');
		expect(JSON.parse(String(init?.body))).toEqual({ shards: 8 });
		expect(new Headers(init?.headers).get('X-Tenant-Id')).toBe('default');
	});

	it('leaves the sync check out for a code count saved with the refresh token sharding', async () => {
		const { sent } = stub({ success: true, shards: 8 });
		await httpPlatformScale('default').saveShardCount('code', 8, true);
		expect(JSON.parse(String(sent()[1]?.body))).toEqual({ shards: 8, skip_sync_check: true });
		await httpPlatformScale('default').saveShardCount('session', 8, true);
		expect(JSON.parse(String(sent()[1]?.body))).toEqual({ shards: 8 });
	});

	it('saves the refresh token sharding without the sync check', async () => {
		const { sent } = stub({
			success: true,
			config: { currentGeneration: 3, currentShardCount: 8, updatedBy: 'admin' }
		});
		const saved = await httpPlatformScale('default').saveRefreshSharding(8);
		const [url, init] = sent();
		expect(url).toContain('/api/admin/settings/refresh-token-sharding');
		expect(init?.method).toBe('PUT');
		expect(JSON.parse(String(init?.body))).toEqual({ shardCount: 8, skip_sync_check: true });
		expect(saved).toEqual({ generation: 3, shardCount: 8, source: 'kv', previous: [] });
	});

	it('saves the region shares with the total', async () => {
		const { sent } = stub({ success: true, currentGeneration: 5, currentTotalShards: 8 });
		const saved = await httpPlatformScale('default').saveRegionShards(8, { apac: 60, weur: 40 });
		const [url, init] = sent();
		expect(url).toContain('/api/admin/settings/region-shards');
		expect(init?.method).toBe('PUT');
		expect(JSON.parse(String(init?.body))).toEqual({
			totalShards: 8,
			regionDistribution: { apac: 60, weur: 40 }
		});
		expect(saved.generation).toBe(5);
	});

	it('resets revocation with DELETE and reads the stats path', async () => {
		const first = stub({ success: true });
		await httpPlatformScale('default').resetRevocation();
		expect(first.sent()[1]?.method).toBe('DELETE');
		expect(first.sent()[0]).toContain('/api/admin/settings/revocation-shards');

		const second = stub({ stats: [] });
		await httpPlatformScale('default').refreshStats();
		expect(second.sent()[0]).toContain('/api/admin/settings/refresh-token-sharding/stats');
	});

	it('maps refusals to the console errors', async () => {
		stub({ error: 'validation_failed', current_refresh_token_shards: 4 }, 400);
		await expect(httpPlatformScale('default').saveShardCount('code', 8)).rejects.toBeInstanceOf(
			RejectedError
		);
		stub({ error: 'access_denied' }, 403);
		await expect(httpPlatformScale('default').regionShards()).rejects.toMatchObject({
			status: 403
		});
		await expect(httpPlatformScale('default').regionShards()).rejects.toBeInstanceOf(ApiError);
	});

	it('the fake refuses a code count unlike the refresh token sharding', async () => {
		await expect(fakePlatformScale().saveShardCount('code', 8)).rejects.toBeInstanceOf(
			RejectedError
		);
	});
});
