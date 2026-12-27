/**
 * In-memory step-up for the whole-console mock and Storybook: an operation goes through the real
 * `withStepUp` (so the console's step-up dialog asks, as it would), against a fake Admin API that
 * refuses as the real one does. The passkey and security key checks are assumed to succeed after
 * a short wait, and stay fresh for the evidence window.
 *
 * An operation at L3 also goes through two-person approval: the request is filed, another admin
 * "decides" after some reads (or when `decide()` is called), and the approval is used once. With
 * no approver the operation falls back to L2, as on the server.
 */
import { ApiError } from '#lib/api/api-error.js';
import {
	withStepUp,
	type StepUpFactor,
	type StepUpLevel,
	type StepUpRequirements
} from '#lib/api/admin-step-up.js';
import type {
	StepUpApproval,
	StepUpApprovalCalls,
	StepUpApprovalForm,
	StepUpApprovalStatus,
	StepUpApprovalUi
} from '#lib/api/admin-step-up-approval.js';

export interface FakeApprovalOptions {
	/** What the other admin decides; `pending` leaves it waiting until `decide()`. */
	outcome?: 'approved' | 'denied' | 'expired' | 'cancelled' | 'pending';
	/** Reads of a waiting request before the decision shows. */
	afterReads?: number;
	/** The form the approval takes. */
	form?: StepUpApprovalForm;
	/** Nobody can approve: the operation is L2. */
	noApprover?: boolean;
	/** The admin already has as many open requests as allowed. */
	limitReached?: boolean;
	/** The approval is refused when used: the approver may no longer approve. */
	stale?: boolean;
}

export interface FakeStepUpOptions {
	/** Each operation's level; operations not listed are L0. */
	levels?: Record<string, Exclude<StepUpLevel, 'L0'>>;
	/** How long a check stays fresh, in milliseconds (the server's evidence window). */
	windowMs?: number;
	/** Milliseconds a check (a passkey or a security key) takes. */
	delay?: number;
	/** How the second admin's approval of an L3 operation goes. */
	approval?: FakeApprovalOptions;
	/** The dialog of the L3 states; omitted, the registered one. */
	approvalUi?: StepUpApprovalUi;
}

export interface FakeStepUp {
	/** Run `perform` as the operation `name`, meeting its step-up first. */
	run<T>(name: string, perform: () => Promise<T>): Promise<T>;
	/** Forget the checks made (as if the window had passed). */
	expire(): void;
	/** The other admin decides the waiting request. */
	decide(status: 'approved' | 'denied' | 'expired'): void;
	/** The approval calls, as the console makes them. */
	approvals: StepUpApprovalCalls;
}

const DEFAULT_LEVELS: Record<string, Exclude<StepUpLevel, 'L0'>> = {
	'webhook.destination.update': 'L2',
	'admin.second_factor.remove': 'L2',
	'admin.passkey.add': 'L1'
};

export function createFakeStepUp(options: FakeStepUpOptions = {}): FakeStepUp {
	const levels = options.levels ?? DEFAULT_LEVELS;
	const windowMs = options.windowMs ?? 5 * 60_000;
	// The same clock withStepUp reads the requirements by (tests fake it with vi.useFakeTimers).
	const now = () => Date.now();
	const evidence: Record<StepUpFactor, number | null> = { passkey: null, second_factor: null };

	const fresh = (factor: StepUpFactor) => {
		const until = evidence[factor];
		return until !== null && until > now();
	};
	const missingFor = (level: StepUpLevel): StepUpFactor[] => {
		const missing: StepUpFactor[] = [];
		if (level !== 'L0' && !fresh('passkey')) missing.push('passkey');
		if ((level === 'L2' || level === 'L3') && !fresh('second_factor')) {
			missing.push('second_factor');
		}
		return missing;
	};
	const verify = (factor: StepUpFactor) => async () => {
		if (options.delay) await new Promise((resolve) => setTimeout(resolve, options.delay));
		evidence[factor] = now() + windowMs;
	};

	const approval = options.approval ?? {};
	/** The one request of the fake: asked for an operation, decided, then used once. */
	let request: StepUpApproval | null = null;
	let operationName = '';
	let reads = 0;
	const settle = (status: StepUpApprovalStatus) => {
		if (!request) return;
		const decided = status === 'approved' || status === 'denied';
		request = {
			...request,
			status,
			decidedAt: decided ? now() : null,
			useBefore: status === 'approved' ? now() + 900_000 : null,
			form: decided ? (approval.form ?? 'escalation') : null,
			approver: decided ? { id: 'adm_2', email: 'ken.ito@example.com' } : null
		};
	};
	const open = () =>
		request?.status === 'pending' || request?.status === 'approved' ? request : null;

	const approvals: StepUpApprovalCalls = {
		request: async () => {
			if (approval.limitReached) {
				throw new ApiError(429, 'step_up_approval_limit', 'Too many open requests');
			}
			if (!open()) {
				reads = 0;
				request = {
					requestId: 'apr_stepup',
					status: 'pending',
					operation: operationName,
					expiresAt: now() + 3_600_000,
					decidedAt: null,
					useBefore: null,
					form: null,
					approver: null
				};
			}
			return {
				requestId: request!.requestId,
				status: request!.status,
				expiresAt: request!.expiresAt,
				operation: operationName,
				targetTenantId: 'acme',
				approverCount: 2
			};
		},
		fetch: async () => {
			if (!request) throw new ApiError(404, 'not_found', 'Not found');
			const outcome = approval.outcome ?? 'approved';
			if (request.status === 'pending' && outcome !== 'pending') {
				if (reads++ >= (approval.afterReads ?? 0)) settle(outcome);
			}
			return request;
		},
		cancel: async () => {
			if (request?.status !== 'pending') {
				throw new ApiError(409, 'approval_request_not_cancellable', 'Not cancellable');
			}
			settle('cancelled');
		}
	};

	return {
		approvals,
		decide: settle,
		run<T>(name: string, perform: () => Promise<T>): Promise<T> {
			const configured: StepUpLevel = (levels[name] as StepUpLevel | undefined) ?? 'L0';
			const level: StepUpLevel = configured === 'L3' && approval.noApprover ? 'L2' : configured;
			operationName = name;
			const requirements = async (): Promise<StepUpRequirements> => ({
				tenant_id: 'acme',
				enforced: true,
				evidence_window_seconds: windowMs / 1000,
				evidence: {
					passkey_fresh_until: evidence.passkey,
					second_factor_fresh_until: evidence.second_factor
				},
				second_factor_registered: true,
				operations:
					level === 'L0'
						? {}
						: {
								[name]: {
									level,
									catalog_level: level === 'L3' ? 'L2' : level,
									always_enforced: false
								}
							}
			});
			return withStepUp(
				async (receipt) => {
					if (level === 'L1' && !fresh('passkey')) {
						throw new ApiError(403, 'admin_fresh_auth_required', 'Fresh authentication required');
					}
					if ((level === 'L2' || level === 'L3') && !receipt) {
						const waiting = open();
						throw new ApiError(403, 'step_up_required', 'This operation needs a step-up receipt', {
							step_up_id: 'asr_fake',
							required_level: level,
							missing: missingFor(level),
							...(level === 'L3'
								? {
										approval: {
											status: waiting?.status ?? 'none',
											request_id: waiting?.requestId ?? null,
											expires_at: waiting?.expiresAt ?? null,
											form: waiting?.form ?? null
										}
									}
								: {})
						});
					}
					return perform();
				},
				{
					reauthenticate: verify('passkey'),
					verifySecondFactor: verify('second_factor'),
					issueReceipt: async () => {
						const missing = missingFor(level);
						if (missing.length > 0) {
							throw new ApiError(403, 'step_up_evidence_required', 'Verify the missing factors', {
								missing
							});
						}
						if (level === 'L3') {
							if (request?.status !== 'approved') {
								throw new ApiError(409, 'step_up_approval_required', 'Approval is needed');
							}
							if (approval.stale) {
								settle('cancelled');
								throw new ApiError(409, 'step_up_approval_stale', 'The approval is stale');
							}
							settle('used');
						}
						return 'asp_fake';
					},
					requirements,
					approvals,
					...(options.approvalUi ? { approvalUi: options.approvalUi } : {})
				},
				{ operation: name }
			);
		},
		expire() {
			evidence.passkey = null;
			evidence.second_factor = null;
		}
	};
}
