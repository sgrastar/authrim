import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, ConflictError } from './api-error';
import {
	agentGrantFromRow,
	agentHistoryFrom,
	agentSettingsFrom,
	httpConsoleAgents
} from './console-agents';
import { fakeConsoleAgents, sampleAgentSettings } from './fake/console-agents-fake';

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function answer(body: unknown, status = 200) {
	const mock = vi.fn(async () => json(body, status));
	vi.stubGlobal('fetch', mock);
	return (index = 0) => {
		const [url, init] = mock.mock.calls[index] as unknown as [string, RequestInit];
		return { url: new URL(String(url), 'http://x'), init };
	};
}

describe('grants from the wire', () => {
	it('reads the snake_case grant', () => {
		expect(
			agentGrantFromRow({
				id: 'g1',
				client_id: 'ops',
				machine_principal_id: null,
				delegator_id: 'adm_1',
				permissions: ['a:b:c', 1],
				scopes: ['s'],
				purpose: null,
				status: 'suspended',
				task_set_id: 'ts',
				task_set_version: 3,
				expires_at: 5,
				last_used_at: null,
				consent_current: false
			})
		).toMatchObject({
			id: 'g1',
			clientId: 'ops',
			machinePrincipalId: null,
			delegatorId: 'adm_1',
			permissions: ['a:b:c'],
			scopes: ['s'],
			status: 'suspended',
			taskSetVersion: 3,
			expiresAt: 5,
			lastUsedAt: null,
			consentCurrent: false
		});
	});

	it('never reads an unknown status as active, and says when consent is not told', () => {
		const grant = agentGrantFromRow({ status: 'something' });
		expect(grant.status).toBe('revoked');
		expect(grant.consentCurrent).toBeNull();
	});
});

describe('history from the wire', () => {
	const event = (id: string) => ({ id, action: 'agent.grant.created', result: 'success' });

	it('gives the cursor of an archive read', () => {
		const history = agentHistoryFrom({
			events: [event('e1')],
			coverage: { consistency: 'eventual', pending_deliveries: 0 },
			pagination: { has_more: true, next_cursor: 'c2' }
		});
		expect(history).toMatchObject({ next: 'c2', cut: false, mayLag: true });
		expect(
			agentHistoryFrom({ events: [], pagination: { has_more: false, next_cursor: 'c2' } }).next
		).toBeNull();
	});

	it('says a full answer without paging is cut', () => {
		expect(agentHistoryFrom({ events: [event('1'), event('2')] }, 2).cut).toBe(true);
		expect(agentHistoryFrom({ events: [event('1')] }, 2).cut).toBe(false);
	});
});

describe('settings from the wire', () => {
	it('refuses an answer that lacks a field', () => {
		const settings = sampleAgentSettings();
		expect(agentSettingsFrom(settings)).toEqual(settings);
		for (const name of Object.keys(settings)) {
			expect(() => agentSettingsFrom({ ...settings, [name]: undefined })).toThrow();
		}
	});
});

describe('the console agents client', () => {
	it('pages and filters the list in the tenant given', async () => {
		const sent = answer({ grants: [{ id: 'g1', status: 'active' }], pagination: { total: 101 } });
		const page = await httpConsoleAgents('t1').listGrants({
			status: 'active',
			page: 3,
			pageSize: 50
		});
		expect(page.total).toBe(101);
		expect(page.grants[0].id).toBe('g1');
		const { url, init } = sent();
		expect(url.pathname).toBe('/api/admin/agent-grants');
		expect(Object.fromEntries(url.searchParams)).toEqual({
			status: 'active',
			limit: '50',
			offset: '100'
		});
		expect(new Headers(init.headers).get('X-Tenant-Id')).toBe('t1');
	});

	it('leaves the status out for all grants', async () => {
		const sent = answer({ grants: [], pagination: { total: 0 } });
		await httpConsoleAgents('t1').listGrants({ page: 1, pageSize: 50 });
		expect(sent().url.searchParams.has('status')).toBe(false);
	});

	it.each(['suspend', 'resume', 'revoke'] as const)('sends %s as a POST', async (action) => {
		const sent = answer({ grant_id: 'g/1' });
		await httpConsoleAgents('t1')[action]('g/1');
		expect(sent().url.pathname).toBe(`/api/admin/agent-grants/g%2F1/${action}`);
		expect(sent().init.method).toBe('POST');
	});

	it('reads the history from a cursor', async () => {
		const sent = answer({ events: [] });
		await httpConsoleAgents('t1').history('g1', 'c2');
		expect(sent().url.pathname).toBe('/api/admin/agent-grants/g1/audit');
		expect(sent().url.searchParams.get('cursor')).toBe('c2');
	});

	it('puts every setting, also those the page does not show', async () => {
		const settings = sampleAgentSettings({ highRiskPermissionsAdditional: ['admin:users:write'] });
		const sent = answer({ settings, version: 2 });
		await expect(httpConsoleAgents('t1').saveSettings(settings)).resolves.toEqual(settings);
		expect(sent().url.pathname).toBe('/api/admin/settings/agent');
		expect(sent().init.method).toBe('PUT');
		expect(JSON.parse(sent().init.body as string)).toEqual(settings);
	});

	it('keeps the API code of a refusal', async () => {
		answer({ error: 'AGENT_GRANT_NOT_ACTIVE' }, 409);
		const refused = await httpConsoleAgents('t1')
			.revoke('g1')
			.catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(ConflictError);
		expect((refused as ConflictError).body.error).toBe('AGENT_GRANT_NOT_ACTIVE');
	});
});

describe('the fake follows the API', () => {
	it('revokes an active grant only, and never resumes a revoked one', async () => {
		const fake = fakeConsoleAgents();
		await expect(fake.revoke('agr_audit')).rejects.toBeInstanceOf(ConflictError);
		await fake.revoke('agr_ops');
		await expect(fake.resume('agr_ops')).rejects.toBeInstanceOf(ConflictError);
	});

	it('does not resume while the feature is off', async () => {
		const fake = fakeConsoleAgents({ settings: { enabled: false } });
		await expect(fake.resume('agr_audit')).rejects.toBeInstanceOf(ApiError);
	});
});
