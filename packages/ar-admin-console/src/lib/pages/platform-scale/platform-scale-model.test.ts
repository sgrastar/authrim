import { describe, expect, it } from 'vitest';
import { ApiError, RejectedError, ReleasePausedError } from '#lib/api/api-error.js';
import {
	adjustDistribution,
	distributionFromRegions,
	getShardScaleRange,
	isScaleRegionSelectable,
	isShardCountValidForRegions,
	loginsPerSecond,
	normalizeShardCountForRegions,
	platformScaleAccess,
	rebalanceDistribution,
	regionBlock,
	regionsAsStored,
	regionsWithoutShard,
	saveSteps,
	SCALE_REGIONS,
	scaleChanges,
	scaleErrorKey,
	shardsPerRegion,
	targetFromStored,
	targetShards,
	toggleRegion,
	type StoredScale
} from './platform-scale-model';

const who = (over: Partial<Parameters<typeof platformScaleAccess>[0]>) => ({
	platform: true,
	roles: ['ar_super_admin'],
	permissions: ['*'],
	...over
});

describe('platformScaleAccess', () => {
	const none = { read: false, write: false, replication: false, capacity: 'none' };

	it('opens for a global super admin only', () => {
		expect(platformScaleAccess(who({}))).toEqual({
			read: true,
			write: true,
			replication: true,
			capacity: 'edit'
		});
		expect(platformScaleAccess(who({ platform: false }))).toEqual(none);
		expect(platformScaleAccess(who({ roles: ['ar_admin'] }))).toEqual(none);
		expect(platformScaleAccess(who({ permissions: ['admin:settings:read'] }))).toEqual({
			...none,
			read: true
		});
	});

	it('asks for the permissions of the replication and capacity APIs', () => {
		const access = (...extra: string[]) =>
			platformScaleAccess(who({ permissions: ['admin:settings:read', ...extra] }));
		expect(access('admin:database_connections:read').replication).toBe(false);
		expect(access('admin:database_connections:update').replication).toBe(true);
		expect(access('admin:control_plane:read').capacity).toBe('view');
		expect(access('admin:control_plane:provision').capacity).toBe('edit');
	});
});

/** Everything at `count`, over regions with the given numbers of shards. */
function stored(count: number, regions: Record<string, number>): StoredScale {
	const setting = { current: count, source: 'kv' as const };
	let start = 0;
	return {
		settings: { code: setting, session: setting, challenge: setting, revocation: setting },
		refresh: { generation: 2, shardCount: count, source: 'kv', previous: [] },
		region: {
			generation: 1,
			totalShards: count,
			regions: Object.entries(regions).map(([region, shardCount]) => {
				const row = { region, startShard: start, endShard: start + shardCount - 1, shardCount };
				start += shardCount;
				return row;
			}),
			previousGenerations: 0,
			updatedAt: null,
			updatedBy: null,
			allowedRegions: [...SCALE_REGIONS],
			errors: [],
			warnings: []
		}
	};
}

const sum = (shares: Record<string, number>) => Object.values(shares).reduce((a, b) => a + b, 0);

describe('the scale', () => {
	it('steps by the number of regions up to 128', () => {
		expect(getShardScaleRange(3)).toEqual({ min: 3, max: 126, step: 3 });
		expect(getShardScaleRange(4)).toEqual({ min: 4, max: 128, step: 4 });
		expect(() => getShardScaleRange(0)).toThrow('active_region_count_invalid');
		expect(() => getShardScaleRange(5, 4)).toThrow('maximum_shard_count_invalid');
	});

	it('is valid only as a multiple of the regions, within the maximum', () => {
		expect(isShardCountValidForRegions(12, 3)).toBe(true);
		for (const [count, regions] of [
			[10, 3],
			[0, 1],
			[132, 4],
			[1.5, 1],
			[4, 0]
		]) {
			expect(isShardCountValidForRegions(count, regions)).toBe(false);
		}
	});

	it('is rounded up to a multiple, inside the range', () => {
		expect(normalizeShardCountForRegions(10, 4)).toBe(12);
		expect(normalizeShardCountForRegions(12, 4)).toBe(12);
		expect(normalizeShardCountForRegions(1, 5)).toBe(5);
		expect(normalizeShardCountForRegions(256, 3)).toBe(126);
		expect(normalizeShardCountForRegions(Number.NaN, 4)).toBe(4);
	});

	it('stands for about 4.7 sign-ins a second per shard', () => {
		expect(loginsPerSecond(4)).toBe(19);
		expect(loginsPerSecond(32)).toBe(150);
	});
});

describe('regions', () => {
	const all = [...SCALE_REGIONS];

	it('can be chosen when data can be placed there and residency allows it', () => {
		expect(isScaleRegionSelectable('weur', ['weur', 'eeur'])).toBe(true);
		expect(isScaleRegionSelectable('apac', ['weur', 'eeur'])).toBe(false);
		expect(isScaleRegionSelectable('afr', all)).toBe(false);
		expect(isScaleRegionSelectable('me', all)).toBe(false);
		expect(regionBlock('apac', ['weur'])).toBe('residency');
		expect(regionBlock('me', all)).toBe('placement');
	});

	it('share 100 equally', () => {
		expect(rebalanceDistribution(['weur', 'apac', 'enam'])).toEqual({
			apac: 34,
			enam: 33,
			weur: 33
		});
		expect(sum(rebalanceDistribution(all))).toBe(100);
	});

	it('are chosen and taken away, but never the last one', () => {
		expect(toggleRegion({ apac: 100 }, 'weur')).toEqual({ apac: 50, weur: 50 });
		expect(toggleRegion({ apac: 70, weur: 30 }, 'apac')).toEqual({ weur: 100 });
		expect(toggleRegion({ weur: 100 }, 'weur')).toEqual({ weur: 100 });
	});

	it('split what one share leaves in the proportions they had', () => {
		expect(adjustDistribution({ apac: 40, enam: 40, weur: 20 }, 'apac', 70)).toEqual({
			apac: 70,
			enam: 20,
			weur: 10
		});
		expect(adjustDistribution({ apac: 100 }, 'apac', 20)).toEqual({ apac: 100 });
	});

	it('always add up to 100 and keep at least 1 percent each', () => {
		const start = { apac: 97, enam: 1, weur: 1, oc: 1 };
		for (const share of [0, 1, 33, 50, 96, 97, 100]) {
			for (const region of ['apac', 'enam']) {
				const moved = adjustDistribution(start, region, share);
				expect(sum(moved)).toBe(100);
				expect(Math.min(...Object.values(moved))).toBeGreaterThanOrEqual(1);
			}
		}
		expect(adjustDistribution(start, 'enam', 100)).toEqual({ apac: 1, enam: 97, weur: 1, oc: 1 });
	});

	it('start from the stored ranges', () => {
		const { region } = stored(8, { enam: 4, apac: 2, weur: 2, oc: 0 });
		expect(distributionFromRegions(region.regions)).toEqual({ apac: 25, enam: 50, weur: 25 });
		expect(distributionFromRegions([])).toEqual({});
	});

	it('get the shards the API gives them', () => {
		expect(shardsPerRegion(12, { apac: 25, enam: 50, weur: 25 })).toEqual({
			enam: 6,
			apac: 3,
			weur: 3
		});
		// 1.36, 1.32 and 1.32 round to 1 each; the last region takes the fourth.
		expect(shardsPerRegion(4, { apac: 34, enam: 33, weur: 33 })).toEqual({
			apac: 1,
			enam: 1,
			weur: 2
		});
	});

	it('are named when their share is too small for a shard', () => {
		expect(regionsWithoutShard(12, { apac: 34, enam: 33, weur: 33 })).toEqual([]);
		expect(regionsWithoutShard(4, { apac: 90, weur: 10 })).toEqual(['weur']);
		// 2 + 1 + 1 + 1 is one too many for 4: the API would leave the last region empty.
		expect(regionsWithoutShard(4, { apac: 40, enam: 20, wnam: 20, weur: 20 })).toEqual(['weur']);
	});
});

describe('what a save does', () => {
	const even = () => stored(12, { apac: 6, enam: 3, weur: 3 });

	it('starts from the highest count, on a number the regions divide', () => {
		const from = even();
		from.settings.session = { current: 16, source: 'env' };
		expect(targetFromStored(from)).toEqual({
			scale: 18,
			shares: { apac: 50, enam: 25, weur: 25 }
		});
		from.settings.code = { current: null, source: 'kv' };
		expect(targetFromStored(from).scale).toBe(18);
	});

	it('is nothing when everything has the value', () => {
		const from = even();
		expect(saveSteps(from, targetFromStored(from))).toEqual([]);
		expect(scaleChanges(from, targetFromStored(from))).toEqual([]);
	});

	it('goes from the refresh tokens to the regions', () => {
		const steps = saveSteps(even(), { scale: 24, shares: { weur: 25, enam: 25, apac: 50 } });
		expect(steps.map((step) => step.kind)).toEqual([
			'refresh',
			'code',
			'revocation',
			'session',
			'challenge',
			'region'
		]);
		expect(steps.every((step) => step.shards === 24)).toBe(true);
		expect(Object.keys((steps.at(-1) as { shares: object }).shares)).toEqual([
			'apac',
			'enam',
			'weur'
		]);
	});

	it('does only what is left after a save that stopped', () => {
		const from = even();
		from.refresh.shardCount = 24;
		from.settings.code = { current: 24, source: 'kv' };
		from.settings.revocation = { current: null, source: 'kv' };
		const target = { scale: 24, shares: { apac: 50, enam: 25, weur: 25 } };
		expect(saveSteps(from, target).map((step) => step.kind)).toEqual([
			'revocation',
			'session',
			'challenge',
			'region'
		]);
	});

	it('saves only the regions when only the shares change', () => {
		const target = { scale: 12, shares: { apac: 25, enam: 50, weur: 25 } };
		expect(saveSteps(even(), target)).toEqual([
			{ kind: 'region', shards: 12, shares: target.shares }
		]);
		expect(scaleChanges(even(), target)).toEqual([
			{ what: 'share', region: 'apac', from: 50, to: 25 },
			{ what: 'share', region: 'enam', from: 25, to: 50 }
		]);
	});

	it('leaves the regions out when a share moves too little to move a shard', () => {
		expect(saveSteps(even(), { scale: 12, shares: { apac: 51, enam: 25, weur: 24 } })).toEqual([]);
	});

	it('lists the scale once, and each count that did not follow it', () => {
		const from = even();
		from.refresh.shardCount = 4;
		from.region.totalShards = 9;
		const target = { scale: 24, shares: { apac: 50, enam: 50 } };
		expect(scaleChanges(from, target)).toEqual([
			{ what: 'scale', from: 12, to: 24 },
			{ what: 'refresh', from: 4, to: 24 },
			{ what: 'total', from: 9, to: 24 },
			{ what: 'share', region: 'enam', from: 25, to: 50 },
			{ what: 'share', region: 'weur', from: 25, to: null }
		]);
	});
});

describe('scaleErrorKey', () => {
	it('names the refusal', () => {
		expect(scaleErrorKey(new ApiError(403, 'access_denied', 'no'))).toBe('psc.err.forbidden');
		expect(scaleErrorKey(new ReleasePausedError(409, 'x', 'paused'))).toBe('psc.err.paused');
		expect(scaleErrorKey(new RejectedError('no', { current_refresh_token_shards: 4 }))).toBe(
			'psc.err.mustMatch'
		);
		expect(scaleErrorKey(new Error('boom'))).toBe('psc.err.generic');
	});
});

describe('a stored split whole percentages cannot say', () => {
	// 75 shards at 5%, 2% and 93% are stored as 4, 1 and 70.
	const uneven = stored(75, { weur: 70, apac: 4, enam: 1 });

	it('keeps the stored shards while nothing is changed', () => {
		const target = targetFromStored(uneven);
		expect(regionsAsStored(uneven.region, target)).toBe(true);
		expect(targetShards(uneven.region, target)).toEqual({ weur: 70, apac: 4, enam: 1 });
		expect(saveSteps(uneven, target)).toEqual([]);
	});

	it('works the shards out again once a share or the scale moves', () => {
		const target = targetFromStored(uneven);
		const moved = { ...target, scale: 78 };
		expect(regionsAsStored(uneven.region, moved)).toBe(false);
		expect(targetShards(uneven.region, moved)).toEqual(shardsPerRegion(78, target.shares));
	});
});
