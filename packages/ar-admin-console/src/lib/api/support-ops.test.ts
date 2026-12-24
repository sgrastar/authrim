import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './api-error';
import {
	actionStateFromBody,
	countFromBody,
	httpSupportOps,
	requestFromRow,
	selectorOf
} from './support-ops';

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const row = (over: Record<string, unknown> = {}) => ({
	public_request_id: 'apr_1',
	request_surface: 'support_ops',
	requested_action: 'support_action.suspend',
	status: 'approved',
	requester_subject_id: 'adm_3',
	reason_note: 'Leaked invitation',
	ticket_reference: { system: 'support_case', id: 'CASE-1' },
	scope_json: {
		attributes: { support_action_id: 'sact_1', counts: { actionable_count: 128 } }
	},
	approvals: [
		{ status: 'approved', subject_id: 'adm_1' },
		{ status: 'pending', subject_id: null }
	],
	requested_at: 1_000,
	expires_at: 2_000,
	...over
});

describe('support operations from the wire', () => {
	it('reads a request, with the action it is for and who approved it', () => {
		expect(requestFromRow(row())).toEqual({
			id: 'apr_1',
			actionId: 'sact_1',
			action: 'suspend',
			status: 'approved',
			accounts: 128,
			reason: 'Leaked invitation',
			caseId: 'CASE-1',
			requestedBy: 'adm_3',
			approvedBy: ['adm_1'],
			requestedAt: 1_000,
			expiresAt: 2_000
		});
	});

	it('leaves requests of other features out, and keeps a hidden count hidden', () => {
		expect(requestFromRow(row({ request_surface: 'operational_logs' }))).toBeNull();
		const hidden = row({ scope_json: { attributes: { counts: { actionable_count: null } } } });
		expect(requestFromRow(hidden)).toMatchObject({ accounts: null, actionId: null });
	});

	it('tells a hidden count from none', () => {
		expect(
			countFromBody({
				matched_count: 0,
				actionable_count: null,
				blocked_count: 20,
				privacy: { count_precision: 10 }
			})
		).toEqual({ matched: 0, actionable: null, blocked: 20, precision: 10 });
	});

	it('knows whether an action has a result, hidden or not', () => {
		expect(actionStateFromBody({ status: 'running', result_summary: {} }).hasResult).toBe(false);
		expect(
			actionStateFromBody({
				status: 'completed',
				result_summary: { succeeded_count: null, failed_count: null }
			})
		).toMatchObject({ hasResult: true, succeeded: null });
	});

	it('sends no conditions as every account', () => {
		expect(selectorOf({})).toBeUndefined();
		expect(selectorOf({ createdFrom: 5, createdTo: 9, emailVerified: false })).toEqual({
			all: [
				{ field: 'created_at', op: 'gte', value: 5 },
				{ field: 'created_at', op: 'lte', value: 9 },
				{ field: 'email_verified', op: 'eq', value: false }
			]
		});
	});
});

describe('httpSupportOps', () => {
	it('previews for its tenant, and only previews', async () => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () =>
			json({ matched_count: 20, actionable_count: 20, blocked_count: 0, privacy: {} })
		);
		vi.stubGlobal('fetch', fetch);
		await httpSupportOps('acme').preview('suspend', { emailVerified: true });
		expect(fetch).toHaveBeenCalledTimes(1);
		const [url, init] = fetch.mock.calls[0];
		expect(String(url)).toMatch(/\/api\/admin\/support-ops\/cohorts\/preview$/);
		expect(init?.method).toBe('POST');
		expect(new Headers(init?.headers).get('X-Tenant-Id')).toBe('acme');
		expect(JSON.parse(String(init?.body))).toEqual({
			resource: 'User',
			selector: { all: [{ field: 'email_verified', op: 'eq', value: true }] },
			intent: { action: 'suspend' }
		});
	});

	it('fails with the API’s code', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => json({ error: 'invalid_selector', error_description: 'x' }, 400))
		);
		const failure = await httpSupportOps('acme')
			.preview('suspend', {})
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(ApiError);
		expect(failure).toMatchObject({ status: 400, code: 'invalid_selector' });
	});
});
