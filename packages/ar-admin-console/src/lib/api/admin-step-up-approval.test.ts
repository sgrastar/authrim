import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@simplewebauthn/browser', () => ({
	startAuthentication: vi.fn(),
	WebAuthnAbortService: { cancelCeremony: vi.fn() }
}));

import {
	issueStepUpReceiptWithLevel,
	StepUpCancelledError,
	stepUpRequired,
	withStepUp,
	type StepUpSteps
} from './admin-step-up';
import {
	cancelStepUpApproval,
	fetchStepUpApproval,
	requestStepUpApproval,
	type StepUpApprovalUi
} from './admin-step-up-approval';
import { ApiError } from './api-error';

afterEach(() => vi.unstubAllGlobals());

const refusal = (status: 'none' | 'pending' | 'approved', stepUpId = 'asr_1', missing = []) =>
	new ApiError(403, 'step_up_required', 'x', {
		step_up_id: stepUpId,
		required_level: 'L3',
		missing,
		approval:
			status === 'none'
				? { status, request_id: null, expires_at: null, form: null }
				: { status, request_id: 'apr_1', expires_at: 10, form: 'peer' }
	});
const code = (status: number, error: string, extra: Record<string, unknown> = {}) =>
	new ApiError(status, error, error, { error, ...extra });

function flow() {
	const ui = {
		ask: vi.fn<StepUpApprovalUi['ask']>().mockResolvedValue({ note: 'please' }),
		wait: vi.fn<StepUpApprovalUi['wait']>().mockResolvedValue('approved'),
		tell: vi.fn<StepUpApprovalUi['tell']>().mockResolvedValue(undefined)
	};
	const approvals = {
		request: vi.fn().mockResolvedValue({ requestId: 'apr_1', expiresAt: 10 }),
		fetch: vi.fn(),
		cancel: vi.fn()
	};
	const steps = {
		reauthenticate: vi.fn().mockResolvedValue(undefined),
		verifySecondFactor: vi.fn().mockResolvedValue(undefined),
		issueReceipt: vi.fn().mockResolvedValue('asp_1'),
		approvalUi: ui,
		approvals
	} satisfies StepUpSteps;
	return { ui, approvals, steps };
}

describe('the L3 refusal', () => {
	it('says where the approval stands', () => {
		expect(stepUpRequired(refusal('pending'))).toEqual({
			stepUpId: 'asr_1',
			missing: [],
			level: 'L3',
			approval: { status: 'pending', requestId: 'apr_1', expiresAt: 10, form: 'peer' }
		});
		const bare = new ApiError(403, 'step_up_required', 'x', {
			step_up_id: 'asr_1',
			required_level: 'L3'
		});
		expect(stepUpRequired(bare)?.approval?.status).toBe('none');
	});
});

describe('withStepUp at L3', () => {
	it('asks for approval, waits, then sends the operation with the receipt', async () => {
		const { ui, approvals, steps } = flow();
		const operation = vi.fn().mockRejectedValueOnce(refusal('none')).mockResolvedValue('done');
		await expect(withStepUp(operation, steps)).resolves.toBe('done');
		expect(approvals.request).toHaveBeenCalledWith('asr_1', 'please');
		expect(ui.wait).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'apr_1' }));
		expect(operation).toHaveBeenLastCalledWith('asp_1');
	});

	it.each([
		[false, { keepOpen: true }],
		[true, {}]
	])('tells the wait whether the operation can be run again (%s)', async (resumable, told) => {
		const { ui, steps } = flow();
		const operation = vi.fn(async (receipt?: string) => {
			if (receipt) return 'done';
			throw code(403, 'step_up_required', {
				step_up_id: 'asr_1',
				required_level: 'L3',
				missing: [],
				approval: { status: 'none', request_id: null, expires_at: null, form: null }
			});
		});
		await withStepUp(operation, steps, { resumable });
		const [wait] = ui.wait.mock.calls[0] as unknown as [{ keepOpen?: boolean }];
		expect({ ...(wait.keepOpen ? { keepOpen: true } : {}) }).toEqual(told);
	});

	it('goes straight to waiting for a request already open, and to the receipt once approved', async () => {
		const waiting = flow();
		await withStepUp(
			vi.fn().mockRejectedValueOnce(refusal('pending')).mockResolvedValue('done'),
			waiting.steps
		);
		expect(waiting.ui.ask).not.toHaveBeenCalled();
		expect(waiting.ui.wait).toHaveBeenCalledOnce();

		const approved = flow();
		await withStepUp(
			vi.fn().mockRejectedValueOnce(refusal('approved')).mockResolvedValue('done'),
			approved.steps
		);
		expect(approved.ui.wait).not.toHaveBeenCalled();
		expect(approved.steps.issueReceipt).toHaveBeenCalledWith('asr_1');
	});

	it.each([
		['declines to ask', (ui: ReturnType<typeof flow>['ui']) => ui.ask.mockResolvedValue(null)],
		['leaves the wait', (ui: ReturnType<typeof flow>['ui']) => ui.wait.mockResolvedValue('left')]
	])('runs nothing when the admin %s', async (_label, set) => {
		const { ui, steps } = flow();
		set(ui);
		const operation = vi.fn().mockRejectedValue(refusal('none'));
		await expect(withStepUp(operation, steps)).rejects.toBeInstanceOf(StepUpCancelledError);
		expect(steps.issueReceipt).not.toHaveBeenCalled();
		expect(operation).toHaveBeenCalledOnce();
	});

	it('checks again after a long wait, and renews an expired step-up', async () => {
		const { ui, steps } = flow();
		steps.issueReceipt
			.mockRejectedValueOnce(code(400, 'invalid_step_up'))
			.mockRejectedValueOnce(code(403, 'step_up_evidence_required', { missing: ['second_factor'] }))
			.mockResolvedValue('asp_2');
		const operation = vi
			.fn()
			.mockRejectedValueOnce(refusal('pending'))
			.mockRejectedValueOnce(refusal('approved', 'asr_2'))
			.mockResolvedValue('done');
		await expect(withStepUp(operation, steps)).resolves.toBe('done');
		expect(ui.wait).toHaveBeenCalledOnce();
		expect(steps.verifySecondFactor).toHaveBeenCalledOnce();
		expect(steps.issueReceipt).toHaveBeenLastCalledWith('asr_2');
		expect(operation).toHaveBeenLastCalledWith('asp_2');
	});

	it.each(['step_up_approval_not_required', 'step_up_approval_unavailable'])(
		'starts over with L2 on %s',
		async (error) => {
			const { ui, approvals, steps } = flow();
			approvals.request.mockRejectedValue(code(409, error));
			const l2 = new ApiError(403, 'step_up_required', 'x', {
				step_up_id: 'asr_2',
				required_level: 'L2',
				missing: []
			});
			const operation = vi
				.fn()
				.mockRejectedValueOnce(refusal('none'))
				.mockRejectedValueOnce(l2)
				.mockResolvedValue('done');
			await expect(withStepUp(operation, steps)).resolves.toBe('done');
			expect(ui.tell).toHaveBeenCalledWith('not_needed');
			expect(steps.issueReceipt).toHaveBeenCalledWith('asr_2');
		}
	);

	it.each([
		['step_up_approval_limit', 'limit', 'request'],
		['step_up_approval_stale', 'stale', 'receipt']
	])('tells the admin about %s and runs nothing', async (error, notice, where) => {
		const { ui, approvals, steps } = flow();
		if (where === 'request') approvals.request.mockRejectedValue(code(429, error));
		else steps.issueReceipt.mockRejectedValue(code(409, error));
		const operation = vi.fn().mockRejectedValue(refusal('none'));
		await expect(withStepUp(operation, steps)).rejects.toBeInstanceOf(StepUpCancelledError);
		expect(ui.tell).toHaveBeenCalledWith(notice);
		expect(operation).toHaveBeenCalledOnce();
	});

	it('does not start over without end', async () => {
		const { steps } = flow();
		const required = code(409, 'step_up_approval_required');
		steps.issueReceipt.mockRejectedValue(required);
		const operation = vi.fn().mockRejectedValue(refusal('approved'));
		await expect(withStepUp(operation, steps)).rejects.toBe(required);
		expect(steps.issueReceipt).toHaveBeenCalledTimes(3);
	});
});

describe('the approval calls', () => {
	const stub = (body: unknown, status = 200) => {
		const fetch = vi.fn(async () => Response.json(body, { status }));
		vi.stubGlobal('fetch', fetch);
		return () => {
			const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
			return { url, method: init.method, body: init.body ? JSON.parse(String(init.body)) : null };
		};
	};

	it('asks for approval, leaving out an empty note', async () => {
		const sent = stub(
			{
				approval_request_id: 'apr_1',
				status: 'pending',
				expires_at: 10,
				operation: 'client.trust.activate',
				target_tenant_id: 'acme',
				approver_count: 2
			},
			201
		);
		await expect(requestStepUpApproval('asr_1', '  ')).resolves.toMatchObject({
			requestId: 'apr_1',
			approverCount: 2
		});
		expect(sent()).toMatchObject({ method: 'POST', body: { step_up_id: 'asr_1' } });
		expect(sent().url).toContain('/api/admin/me/step-up/approvals');
	});

	it('reads one request', async () => {
		const sent = stub({
			approval_request_id: 'apr_1',
			status: 'denied',
			operation: 'tenant.backup.export',
			approver: { id: 'adm_2', email: 'ken@example.com' }
		});
		await expect(fetchStepUpApproval('apr_1')).resolves.toMatchObject({
			status: 'denied',
			approver: { email: 'ken@example.com' }
		});
		expect(sent().url).toContain('/api/admin/me/step-up/approvals/apr_1');
	});

	it('passes on why a request cannot be read or withdrawn', async () => {
		stub({ error: 'not_found' }, 404);
		await expect(fetchStepUpApproval('apr_1')).rejects.toMatchObject({ status: 404 });
		stub({ error: 'approval_request_not_cancellable' }, 409);
		await expect(cancelStepUpApproval('apr_1')).rejects.toMatchObject({
			code: 'approval_request_not_cancellable'
		});
	});

	it('reads the level a receipt was issued for', async () => {
		stub({ step_up_receipt: 'asp_1', expires_at: 1, level: 'L3' });
		await expect(issueStepUpReceiptWithLevel('asr_1')).resolves.toEqual({
			receipt: 'asp_1',
			level: 'L3'
		});
	});
});
