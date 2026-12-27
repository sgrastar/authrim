import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APPROVALS_READ, forgetServerTime, httpApprovals, serverNow } from './approvals';
import { approvalChoice, canCancel, rejectionStep } from '#lib/pages/approvals/approvals-model.js';
import { ConflictError } from './api-error';
import { approvalRow, stepUpRow, supportRow } from './fake/approvals-fake';

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' }
	});
const sent = (index = 0) => {
	const [url, init] = fetchMock.mock.calls[index];
	return {
		url: String(url),
		method: init?.method,
		tenant: new Headers(init?.headers).get('X-Tenant-Id'),
		body: init?.body ? JSON.parse(String(init.body)) : undefined
	};
};

beforeEach(() => vi.stubGlobal('fetch', fetchMock));
afterEach(() => {
	fetchMock.mockReset();
	vi.unstubAllGlobals();
});

describe('httpApprovals', () => {
	it('reads the newest requests of one tenant and says when the list is full', async () => {
		fetchMock.mockResolvedValueOnce(json({ items: [supportRow(1)], total: 1 }));
		const { requests, cut } = await httpApprovals.list('acme');
		expect(sent().url).toContain(`/api/admin/approvals?limit=${APPROVALS_READ}`);
		expect(sent().tenant).toBe('acme');
		expect(cut).toBe(false);
		expect(requests[0]).toMatchObject({
			id: 'apr_1',
			surface: 'support_ops',
			resourceIds: ['coh_1'],
			ticket: { system: 'support_case', id: 'CASE-1042' }
		});
		// The scope is kept whole, so nothing the API says about the operation is lost.
		expect(requests[0].scope).toEqual(supportRow(1).scope_json);

		const full = Array.from({ length: APPROVALS_READ }, (_, n) => approvalRow(n));
		fetchMock.mockResolvedValueOnce(json({ items: full, total: full.length }));
		expect((await httpApprovals.list('acme')).cut).toBe(true);
	});

	it('reads where a listed two-person approval stands, and nothing it does not know', async () => {
		const items = [
			{ status: 'used', use_before: 5 },
			{ status: 'expired', use_before: null },
			{ status: 'later', use_before: 5 },
			undefined
		].map((step_up, n) => ({ ...stepUpRow(n), step_up }));
		fetchMock.mockResolvedValueOnce(json({ items, total: items.length }));
		const { requests } = await httpApprovals.list('acme');
		expect(requests.map((request) => request.stepUpStanding)).toEqual([
			{ status: 'used', useBefore: 5 },
			{ status: 'expired', useBefore: null },
			undefined,
			undefined
		]);
		for (const request of requests) expect(request.stepUp).toBeUndefined();
	});

	describe('the time by which something has run out', () => {
		const SERVER = Date.UTC(2026, 11, 20, 9, 0, 0);
		const MINUTE = 60_000;
		/** A request the server still accepts for five more minutes. */
		async function readWith(browser: number, date?: number) {
			vi.useFakeTimers({ toFake: ['Date', 'performance'] });
			vi.setSystemTime(browser);
			const response = json(approvalRow(2, { expires_at: SERVER + 5 * MINUTE }));
			if (date !== undefined) response.headers.set('Date', new Date(date).toUTCString());
			fetchMock.mockResolvedValueOnce(response);
			return httpApprovals.get('acme', 'apr_2');
		}
		const offered = (request: Awaited<ReturnType<typeof readWith>>) => ({
			approve: 'step' in approvalChoice(request, 'adm_1', serverNow(), false),
			reject: rejectionStep(request, 'adm_1', serverNow()) !== null,
			cancel: canCancel(request, serverNow())
		});
		const every = { approve: true, reject: true, cancel: true };
		afterEach(() => {
			vi.useRealTimers();
			forgetServerTime();
		});

		it('is the server’s, so a browser set ahead takes nothing away', async () => {
			const request = await readWith(SERVER + 10 * MINUTE, SERVER);
			expect(serverNow()).toBe(SERVER);
			expect(offered(request)).toEqual(every);
		});

		it('is the browser’s where no Date is given, with a tolerance', async () => {
			const late = await readWith(SERVER + 6 * MINUTE);
			expect(serverNow()).toBe(SERVER + 6 * MINUTE);
			expect(offered(late)).toEqual(every);
			const gone = await readWith(SERVER + 10 * MINUTE);
			expect(offered(gone)).toEqual({ approve: false, reject: false, cancel: false });
		});

		it('keeps its correction when a later read fails, has no Date, or comes from a cache', async () => {
			await readWith(SERVER + 10 * MINUTE, SERVER);
			fetchMock.mockResolvedValueOnce(new Response('{}', { status: 404 }));
			await expect(httpApprovals.get('acme', 'apr_9')).rejects.toBeDefined();
			expect(serverNow()).toBe(SERVER);
			await readWith(SERVER + 10 * MINUTE);
			expect(serverNow()).toBe(SERVER);
			const cached = json(approvalRow(2));
			cached.headers.set('Date', new Date(SERVER - 10 * MINUTE).toUTCString());
			cached.headers.set('Age', '600');
			fetchMock.mockResolvedValueOnce(cached);
			await httpApprovals.get('acme', 'apr_2');
			expect(serverNow()).toBe(SERVER);
		});

		it('does not follow the computer’s clock being set after a reading', async () => {
			await readWith(SERVER + 10 * MINUTE, SERVER);
			vi.setSystemTime(SERVER);
			expect(serverNow()).toBe(SERVER);
			vi.advanceTimersByTime(MINUTE);
			expect(serverNow()).toBe(SERVER + MINUTE);
		});

		it('changes nothing for a browser set behind', async () => {
			const request = await readWith(SERVER - 10 * MINUTE, SERVER);
			expect(serverNow()).toBe(SERVER);
			expect(offered(request)).toEqual(every);
		});
	});

	it('sends a decision to its step, with a note only when there is one', async () => {
		fetchMock.mockImplementation(async () => json(approvalRow(2)));
		await httpApprovals.approve('acme', 'apr_2', 'step_1', '  ');
		await httpApprovals.reject('acme', 'apr_2', 'step_1', ' No purpose ');
		await httpApprovals.cancel('acme', 'apr_2');
		await httpApprovals.revokeGrant('acme', 'apr_2', 'elg_1', 'Done');
		expect(sent(0)).toMatchObject({ method: 'POST', tenant: 'acme', body: {} });
		expect(sent(0).url).toMatch(/\/approvals\/apr_2\/steps\/step_1\/approve$/);
		expect(sent(1).url).toMatch(/\/steps\/step_1\/deny$/);
		expect(sent(1).body).toEqual({ reason_note: 'No purpose' });
		expect(sent(2).url).toMatch(/\/apr_2\/cancel$/);
		expect(sent(3).url).toMatch(/\/grants\/elg_1\/revoke$/);
	});

	it('keeps the code of a refusal', async () => {
		fetchMock.mockResolvedValueOnce(
			json({ error: 'approval_request_expired', error_description: 'Expired' }, 409)
		);
		const failure = await httpApprovals.approve('acme', 'apr_2', 's').catch((e: unknown) => e);
		expect(failure).toBeInstanceOf(ConflictError);
		expect((failure as ConflictError).body.error).toBe('approval_request_expired');
	});

	it('decides on what an agent asked', async () => {
		fetchMock.mockResolvedValueOnce(
			json({ elevation: { id: 'ael_1', tool: 'admin.clients.update', risk_level: 'high' } })
		);
		expect(await httpApprovals.agentElevation('acme', 'ael_1')).toMatchObject({
			title: 'admin.clients.update',
			risk: 'high'
		});
		fetchMock.mockResolvedValueOnce(json({ status: 'approved' }));
		await httpApprovals.decideAgentElevation('acme', 'ael_1', 'approved');
		expect(sent(1)).toMatchObject({ method: 'POST', body: { decision: 'approved' } });
		expect(sent(1).url).toMatch(/\/agent-elevations\/ael_1\/decision$/);
	});
});
