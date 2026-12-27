import { ADMIN_ROLE_GROUPS } from '@authrim/ar-lib-core/constants/admin-roles';
import {
	hasPermission,
	permissionLevel,
	type AccessLevel,
	type AdminAccess
} from '#lib/access/access.js';
import { ReleasePausedError, ApiError } from '#lib/api/api-error.js';
import {
	SHARD_KINDS,
	type RefreshSharding,
	type RegionRow,
	type RegionShards,
	type ShardKind,
	type ShardSetting
} from '#lib/api/platform-scale.js';

export interface PlatformScaleAccess {
	/** Open the page. */
	read: boolean;
	/** Save the scale and the regions, and reset the revocation settings. */
	write: boolean;
	/** Turn read replication on and off. The card hides itself when the API refuses the read. */
	replication: boolean;
	/** Adding databases: `view` previews, `edit` also adds. */
	capacity: AccessLevel;
}

/**
 * Every shard route asks for the system administrator (`ar_super_admin` through a global
 * assignment) on top of the settings permission. The session says only that some assignment is
 * global and which roles the admin has, so an admin whose super admin role is for one tenant
 * while another role is global is offered the page and refused by the API.
 */
export function platformScaleAccess(access: AdminAccess): PlatformScaleAccess {
	const superAdmin =
		access.platform &&
		access.roles.some((role) => (ADMIN_ROLE_GROUPS.platform as readonly string[]).includes(role));
	const read = superAdmin && hasPermission(access, 'admin:settings:read');
	return {
		read,
		write: read && hasPermission(access, 'admin:settings:write'),
		// These two APIs ask for their own permissions, from a global assignment.
		replication: read && hasPermission(access, 'admin:database_connections:update'),
		capacity: read
			? permissionLevel(access, 'admin:control_plane:read', 'admin:control_plane:provision')
			: 'none'
	};
}

// ── The number of shards ────────────────────────────────────────────────────────────────────

/** The highest system scale offered (the API itself takes counts up to 256). */
export const SCALE_MAX = 128;

export interface ShardScaleRange {
	min: number;
	max: number;
	step: number;
}

/** The scales that give every active region a whole number of shards. */
export function getShardScaleRange(regionCount: number, maximum = SCALE_MAX): ShardScaleRange {
	if (!Number.isInteger(regionCount) || regionCount < 1) {
		throw new Error('active_region_count_invalid');
	}
	if (!Number.isInteger(maximum) || maximum < regionCount) {
		throw new Error('maximum_shard_count_invalid');
	}
	return {
		min: regionCount,
		max: Math.floor(maximum / regionCount) * regionCount,
		step: regionCount
	};
}

export function isShardCountValidForRegions(
	shardCount: number,
	regionCount: number,
	maximum = SCALE_MAX
): boolean {
	if (!Number.isInteger(shardCount) || shardCount < 1 || shardCount > maximum) return false;
	if (!Number.isInteger(regionCount) || regionCount < 1) return false;
	return shardCount % regionCount === 0;
}

/** The nearest scale at or above `shardCount` that the regions divide, within the range. */
export function normalizeShardCountForRegions(
	shardCount: number,
	regionCount: number,
	maximum = SCALE_MAX
): number {
	const range = getShardScaleRange(regionCount, maximum);
	const wanted = Number.isFinite(shardCount) ? Math.max(1, Math.ceil(shardCount)) : range.min;
	const roundedUp = Math.ceil(wanted / range.step) * range.step;
	return Math.min(range.max, Math.max(range.min, roundedUp));
}

/** Sign-ins per second for the whole sign-in flow, from load tests (December 2025). */
export function loginsPerSecond(shards: number): number {
	return Math.round(shards * 4.7);
}

// ── Regions ─────────────────────────────────────────────────────────────────────────────────

export const SCALE_REGIONS = ['apac', 'enam', 'wnam', 'weur', 'eeur', 'oc', 'afr', 'me'] as const;
export type ScaleRegion = (typeof SCALE_REGIONS)[number];

/** Regions that hold data themselves; `afr` and `me` are placed in a nearby one instead. */
const NATIVE_REGIONS: readonly string[] = ['apac', 'enam', 'wnam', 'weur', 'eeur', 'oc'];

/** Why a region cannot be chosen; null when it can. */
export function regionBlock(
	region: string,
	allowedRegions: readonly string[]
): 'placement' | 'residency' | null {
	if (!NATIVE_REGIONS.includes(region)) return 'placement';
	return allowedRegions.includes(region) ? null : 'residency';
}

export function isScaleRegionSelectable(
	region: string,
	allowedRegions: readonly string[]
): boolean {
	return regionBlock(region, allowedRegions) === null;
}

/** Whole percentages of the chosen regions, adding up to 100. A region not chosen has no key. */
export type RegionShares = Record<string, number>;

const inOrder = (regions: Iterable<string>): ScaleRegion[] => {
	const chosen = new Set(regions);
	return SCALE_REGIONS.filter((region) => chosen.has(region));
};

/** `total` in whole parts of at least 1, in proportion to the weights (all alike when all are 0). */
function apportion(total: number, regions: string[], weights: RegionShares): RegionShares {
	const sum = regions.reduce((all, region) => all + weights[region], 0);
	const exact = regions.map((region) =>
		sum > 0 ? (total * weights[region]) / sum : total / regions.length
	);
	const parts = exact.map((part) => Math.max(1, Math.floor(part)));
	let left = total - parts.reduce((all, part) => all + part, 0);
	while (left > 0) {
		// The part furthest below its exact size takes the next one; the first of equals wins.
		let next = 0;
		for (let i = 1; i < parts.length; i++) {
			if (exact[i] - parts[i] > exact[next] - parts[next] + 1e-9) next = i;
		}
		parts[next]++;
		left--;
	}
	while (left < 0) {
		parts[parts.indexOf(Math.max(...parts))]--;
		left++;
	}
	return Object.fromEntries(regions.map((region, index) => [region, parts[index]]));
}

/** The same share for every region. */
export function rebalanceDistribution(regions: Iterable<string>): RegionShares {
	const chosen = inOrder(regions);
	return apportion(100, chosen, Object.fromEntries(chosen.map((region) => [region, 1])));
}

/**
 * One region's share moved to `share`; the others split the rest in the proportions they had. No
 * chosen region goes under 1%: at 0% the API would count one region fewer than the page.
 */
export function adjustDistribution(
	shares: RegionShares,
	region: string,
	share: number
): RegionShares {
	const others = inOrder(Object.keys(shares)).filter((other) => other !== region);
	if (others.length === 0) return { [region]: 100 };
	const mine = Math.min(100 - others.length, Math.max(1, Math.round(share)));
	return { ...apportion(100 - mine, others, shares), [region]: mine };
}

/** A region chosen or no longer chosen, with equal shares after it. The last one stays. */
export function toggleRegion(shares: RegionShares, region: string): RegionShares {
	const chosen = Object.keys(shares);
	if (!chosen.includes(region)) return rebalanceDistribution([...chosen, region]);
	if (chosen.length === 1) return shares;
	return rebalanceDistribution(chosen.filter((other) => other !== region));
}

/** The shares the stored shard ranges stand for. */
export function distributionFromRegions(regions: readonly RegionRow[]): RegionShares {
	const counts = Object.fromEntries(
		regions.filter((row) => row.shardCount > 0).map((row) => [row.region, row.shardCount])
	);
	const chosen = inOrder(Object.keys(counts));
	return chosen.length > 0 ? apportion(100, chosen, counts) : {};
}

/**
 * How many shards each region gets, worked out as the API does (`calculateRegionRanges`): rounded,
 * largest share first, and the last region takes what is left over or missing.
 */
export function shardsPerRegion(totalShards: number, shares: RegionShares): RegionShares {
	const sorted = inOrder(Object.keys(shares)).sort((a, b) => shares[b] - shares[a]);
	const counts: RegionShares = {};
	let given = 0;
	for (const region of sorted) {
		counts[region] = Math.max(1, Math.round((totalShards * shares[region]) / 100));
		given += counts[region];
	}
	const last = sorted.at(-1);
	if (last) counts[last] += totalShards - given;
	return counts;
}

/** Chosen regions whose share is too small for a shard. The API refuses, or empties, these. */
export function regionsWithoutShard(totalShards: number, shares: RegionShares): ScaleRegion[] {
	const counts = shardsPerRegion(totalShards, shares);
	return inOrder(Object.keys(shares)).filter(
		(region) => counts[region] < 1 || Math.round((totalShards * shares[region]) / 100) < 1
	);
}

// ── What is stored, what is wanted, and the saves between them ──────────────────────────────

export interface StoredScale {
	settings: Record<ShardKind, ShardSetting>;
	refresh: RefreshSharding;
	region: RegionShards;
}

export interface ScaleTarget {
	scale: number;
	shares: RegionShares;
}

/** The scale in force: the highest of the counts, as they may differ from each other. */
export function storedScale(stored: StoredScale): number {
	return Math.max(1, ...SHARD_KINDS.map((kind) => stored.settings[kind].current ?? 1));
}

/** What the page starts from. */
export function targetFromStored(stored: StoredScale): ScaleTarget {
	const shares = distributionFromRegions(stored.region.regions);
	const regions = Math.max(1, Object.keys(shares).length);
	return { scale: normalizeShardCountForRegions(storedScale(stored), regions), shares };
}

export type SaveStep =
	| { kind: 'refresh' | ShardKind; shards: number }
	| { kind: 'region'; shards: number; shares: RegionShares };
export type SaveStepKind = SaveStep['kind'];

const sameShares = (a: RegionShares, b: RegionShares): boolean => {
	const regions = Object.keys(a);
	return (
		regions.length === Object.keys(b).length && regions.every((region) => a[region] === b[region])
	);
};

/** The shards each region holds now. */
export function storedShards(region: RegionShards): RegionShares {
	return Object.fromEntries(
		region.regions.filter((row) => row.shardCount > 0).map((row) => [row.region, row.shardCount])
	);
}

/**
 * The target is what is stored, as the page reads it. Whole percentages cannot say every stored
 * split (4, 1 and 70 of 75 shards read as 6%, 1% and 93%), so the shards are then the stored
 * ones and are not worked out again from the shares.
 */
export function regionsAsStored(region: RegionShards, target: ScaleTarget): boolean {
	return (
		region.totalShards === target.scale &&
		sameShares(distributionFromRegions(region.regions), target.shares)
	);
}

/** The shards each region has with this target: the stored ones while nothing is changed. */
export function targetShards(region: RegionShards, target: ScaleTarget): RegionShares {
	return regionsAsStored(region, target)
		? storedShards(region)
		: shardsPerRegion(target.scale, target.shares);
}

function regionsMatch(region: RegionShards, target: ScaleTarget): boolean {
	if (region.totalShards !== target.scale) return false;
	if (sameShares(distributionFromRegions(region.regions), target.shares)) return true;
	const stored = Object.fromEntries(
		region.regions.filter((row) => row.shardCount > 0).map((row) => [row.region, row.shardCount])
	);
	return sameShares(stored, shardsPerRegion(target.scale, target.shares));
}

/**
 * The saves that bring what is stored to the target, in order. The refresh token sharding goes
 * before the authorization codes, whose count the API compares with it. What already has the
 * target's value is left out, so the same save again after a failure does only what is missing.
 */
export function saveSteps(stored: StoredScale, target: ScaleTarget): SaveStep[] {
	const steps: SaveStep[] = [];
	if (stored.refresh.shardCount !== target.scale) {
		steps.push({ kind: 'refresh', shards: target.scale });
	}
	for (const kind of ['code', 'revocation', 'session', 'challenge'] as const) {
		if (stored.settings[kind].current !== target.scale) steps.push({ kind, shards: target.scale });
	}
	if (Object.keys(target.shares).length > 0 && !regionsMatch(stored.region, target)) {
		// In the page's order: the API numbers the shards of equal shares in the order they are sent.
		const shares = Object.fromEntries(
			inOrder(Object.keys(target.shares)).map((region) => [region, target.shares[region]])
		);
		steps.push({ kind: 'region', shards: target.scale, shares });
	}
	return steps;
}

/** One line of the confirmation: a number of shards, or a region's share (null: not chosen). */
export type ScaleChange =
	| { what: 'scale' | 'total' | 'refresh' | ShardKind; from: number | null; to: number }
	| { what: 'share'; region: ScaleRegion; from: number | null; to: number | null };

/**
 * What the admin is shown before saving: the scale, then the single counts that did not follow
 * it before, then the regions.
 */
export function scaleChanges(stored: StoredScale, target: ScaleTarget): ScaleChange[] {
	const changes: ScaleChange[] = [];
	const scale = storedScale(stored);
	if (scale !== target.scale) changes.push({ what: 'scale', from: scale, to: target.scale });
	for (const step of saveSteps(stored, target)) {
		if (step.kind === 'region') continue;
		const from =
			step.kind === 'refresh' ? stored.refresh.shardCount : stored.settings[step.kind].current;
		if (from !== scale) changes.push({ what: step.kind, from, to: step.shards });
	}
	const total = stored.region.totalShards;
	if (total !== scale && total !== target.scale) {
		changes.push({ what: 'total', from: total, to: target.scale });
	}
	const before = distributionFromRegions(stored.region.regions);
	for (const region of SCALE_REGIONS) {
		const from = before[region] ?? null;
		const to = target.shares[region] ?? null;
		if (from !== to) changes.push({ what: 'share', region, from, to });
	}
	return changes;
}

export type ScaleErrorKey =
	| 'psc.err.forbidden'
	| 'psc.err.paused'
	| 'psc.err.mustMatch'
	| 'psc.err.generic';

export function scaleErrorKey(failure: unknown): ScaleErrorKey {
	if (failure instanceof ReleasePausedError) return 'psc.err.paused';
	if (failure instanceof ApiError) {
		if (failure.forbidden) return 'psc.err.forbidden';
		if (failure.body.current_refresh_token_shards !== undefined) return 'psc.err.mustMatch';
	}
	return 'psc.err.generic';
}
