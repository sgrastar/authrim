import { describe, expect, it } from 'vitest';
import { ja } from '#lib/i18n/messages/ja.js';
import { sampleSchedules } from '#lib/api/fake/platform-jobs-fake.js';
import { JOB_KINDS, jobCounts, jobKindKey, scheduleNameKey } from './job-labels';

const hasMessage = (key: string) => key in ja;

describe('job labels', () => {
	it('has words for every kind the filter offers, and none for an unknown one', () => {
		for (const kind of JOB_KINDS) expect(jobKindKey(kind, hasMessage)).not.toBeNull();
		expect(jobKindKey('example/later', hasMessage)).toBeNull();
	});

	it('names a known schedule and leaves a later one to the API name', () => {
		const names = sampleSchedules().map((task) => scheduleNameKey(task, hasMessage));
		expect(names).toEqual([
			'pinf.sched.task.r2_import_artifact_cleanup',
			'pinf.sched.task.object_artifact_cleanup',
			'pinf.sched.task.log_archive_cold_transfer',
			null
		]);
	});

	it('gives no counts when they are hidden, absent or zero', () => {
		expect(jobCounts({ progress: null })).toBeNull();
		expect(jobCounts({ progress: { total: null, processed: 3 } })).toBeNull();
		expect(jobCounts({ progress: { total: 0, processed: 0 } })).toBeNull();
		expect(jobCounts({ progress: { total: 3, processed: 2 } })).toEqual({
			processed: 2,
			total: 3,
			percent: 66
		});
	});
});
