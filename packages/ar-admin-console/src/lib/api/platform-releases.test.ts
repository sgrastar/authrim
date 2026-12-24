import { describe, expect, it } from 'vitest';
import { BLOCKED_ROLLOUT, SAMPLE_FINDINGS } from './fake/platform-releases-fake';
import { controlTime, driftFrom, rolloutFrom } from './platform-releases';

describe('platform releases', () => {
	it('reads seconds and milliseconds alike', () => {
		expect(controlTime(1_700_000_000)).toBe(1_700_000_000_000);
		expect(controlTime(1_700_000_000_000)).toBe(1_700_000_000_000);
		expect(controlTime(null)).toBeNull();
	});

	it('converts every time of a rollout and a finding', () => {
		const rollout = rolloutFrom({ rollout: BLOCKED_ROLLOUT });
		expect(rollout.updatedAt).toBe((BLOCKED_ROLLOUT.updatedAt ?? 0) * 1000);
		expect(rollout.blockedTargets[0].updatedAt).toBe(rollout.updatedAt);
		expect(driftFrom({ items: SAMPLE_FINDINGS })[0].lastObservedAt).toBe(
			(SAMPLE_FINDINGS[0].lastObservedAt ?? 0) * 1000
		);
	});
});
