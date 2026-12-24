import { afterEach, describe, expect, it, vi } from 'vitest';
import { httpPlatformJobs, jobListParams, jobPageFrom, jobResultFrom } from './platform-jobs';

afterEach(() => vi.unstubAllGlobals());

describe('platform jobs', () => {
	it('sends filters in the form the API reads (key=value)', () => {
		const params = jobListParams({ status: 'failed', type: 'users/import', cursor: 'c1' });
		expect(params.get('filter')).toBe('status=failed,job_type=users/import');
		expect(params.get('cursor')).toBe('c1');
		expect(jobListParams({}).has('filter')).toBe(false);
	});

	it('has a next page only when the API gives both the flag and the cursor', () => {
		expect(jobPageFrom({ data: [], pagination: { has_more: true } }).next).toBeNull();
		expect(jobPageFrom({ data: [], pagination: { has_more: true, next_cursor: 'n' } }).next).toBe(
			'n'
		);
	});

	it('reads a result without failures or a file', () => {
		expect(jobResultFrom({ job_id: 'j', summary: null })).toEqual({
			job_id: 'j',
			summary: null,
			failures: [],
			hasFile: false
		});
	});

	it('names the tenant on tenant reads', async () => {
		const fetchMock = vi.fn(async () => Response.json({ data: [], pagination: {} }));
		vi.stubGlobal('fetch', fetchMock);
		await httpPlatformJobs.list('acme', {});
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toContain('/api/admin/jobs?limit=50');
		expect(new Headers(init.headers).get('X-Tenant-Id')).toBe('acme');
	});
});
