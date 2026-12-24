import { afterEach, describe, expect, it, vi } from 'vitest';
import { httpRoleRules } from './role-assignment-rules';

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const row = (id: string, priority: number, actions: unknown[] = [{ type: 'deny' }]) => ({
	id,
	name: id,
	role_id: 'r',
	scope_type: 'global',
	scope_target: '',
	condition: {},
	actions,
	priority,
	// The API says on for every rule.
	is_active: true,
	stop_processing: false,
	updated_at: 100
});

function stub(answer: (url: string, init: RequestInit) => Response) {
	const calls: [string, RequestInit][] = [];
	vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
		calls.push([String(url), init]);
		return Promise.resolve(answer(String(url), init));
	});
	return calls;
}

describe('role assignment rules client', () => {
	it('reads which rules are on from the filter, and leaves out provisioning rules', async () => {
		stub((url) =>
			url.includes('is_active=true')
				? json({ rules: [row('low', 1), row('mapping', 9, [])], total: 2 })
				: json({ rules: [row('off', 5)], total: 1 })
		);
		const rules = await httpRoleRules('t').list();
		expect(rules.map((rule) => [rule.id, rule.enabled])).toEqual([
			['off', false],
			['low', true]
		]);
		expect(rules[0].updated_at).toBe(100_000);
	});

	it('lists a rule switched on or off between the scans once, as the later scan saw it', async () => {
		// "a" is turned off and "b" turned on after the first scan has answered.
		let on = ['a'];
		stub((url) => {
			const rules = (url.includes('is_active=true') ? on : ['a', 'b']).map((id) => row(id, 1));
			on = ['b'];
			return json({ rules, total: rules.length });
		});
		const client = httpRoleRules('t');
		expect((await client.list()).map((rule) => [rule.id, rule.enabled])).toEqual([
			['a', false],
			['b', true]
		]);
		on = ['a'];
		expect((await client.get('a')).enabled).toBe(false);
	});

	it('lists a row repeated across pages once', async () => {
		const many = Array.from({ length: 100 }, (_, i) => row(`r${i}`, 1));
		stub((url) =>
			url.includes('is_active=true')
				? json({ rules: [], total: 0 })
				: json({ rules: url.includes('offset=0') ? many : [many[99]], total: 101 })
		);
		expect(await httpRoleRules('t').list()).toHaveLength(100);
	});

	it('finds one rule through the list, and 404s a missing one', async () => {
		stub(() => json({ rules: [], total: 0 }));
		await expect(httpRoleRules('t').get('x')).rejects.toMatchObject({ status: 404 });
	});

	it('writes is_active and Unix seconds, sending only what is given', async () => {
		const calls = stub(() => json({}));
		await httpRoleRules('t').update('a/b', { enabled: false, valid_until: 2_000_000 });
		expect(calls[0][0]).toContain('/api/admin/role-assignment-rules/a%2Fb');
		expect(calls[0][1].method).toBe('PUT');
		expect(JSON.parse(String(calls[0][1].body))).toEqual({
			is_active: false,
			valid_until: 2000
		});
	});

	it('posts a sample person to evaluate', async () => {
		const calls = stub(() =>
			json({ matched_rules: ['a'], final_roles: [{ role_id: 'r' }], final_groups: ['g'] })
		);
		const outcome = await httpRoleRules('t').evaluate({
			email_verified: true,
			idp_claims: {}
		});
		expect(JSON.parse(String(calls[0][1].body))).toEqual({
			context: { email_verified: true, idp_claims: {} }
		});
		expect(outcome.roles[0]).toEqual({ role_id: 'r', scope_type: 'global', scope_target: '' });
		expect(outcome.groups).toEqual(['g']);
		expect(outcome.denied).toBe(false);
	});
});
