/**
 * The second admin of an L3 step-up (two-person approval): the operator's request for it
 * (`/api/admin/me/step-up/approvals`), and the wait until another admin decides.
 *
 * Nothing about a request has to be remembered here: send the same request again and the API's
 * refusal says where its approval stands (`approval.status`), and names the open request. An
 * operation that cannot be sent the same way again says so (`keepOpen`).
 */
import { postJson } from '#lib/api/admin-reauth.js';
import { adminFetch, API_BASE_URL } from '#lib/api/admin-request.js';
import { ApiError } from '#lib/api/api-error.js';

/** A higher role approved (`escalation`), or an equal one (`peer`). */
export type StepUpApprovalForm = 'escalation' | 'peer';

export type StepUpApprovalStatus =
	| 'pending'
	| 'approved'
	| 'denied'
	| 'expired'
	| 'cancelled'
	| 'used';

/** Where the approval stands, as an L3 refusal says it. */
export interface StepUpApprovalState {
	status: 'none' | 'pending' | 'approved';
	requestId: string | null;
	/** Epoch ms. */
	expiresAt: number | null;
	form: StepUpApprovalForm | null;
}

/** What the API answers to a request for approval (an open one is answered again as it is). */
export interface StepUpApprovalRequested {
	requestId: string;
	status: StepUpApprovalStatus;
	expiresAt: number | null;
	operation: string;
	targetTenantId: string;
	approverCount: number;
}

/** One of the operator's own requests. */
export interface StepUpApproval {
	requestId: string;
	status: StepUpApprovalStatus;
	operation: string;
	expiresAt: number | null;
	decidedAt: number | null;
	/** Until when an approval may still be used. */
	useBefore: number | null;
	form: StepUpApprovalForm | null;
	approver: { id: string; email: string | null } | null;
}

type Row = Record<string, unknown>;
const record = (value: unknown): Row =>
	value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const time = (value: unknown): number | null =>
	typeof value === 'number' && Number.isFinite(value) ? value : null;

export const stepUpApprovalForm = (value: unknown): StepUpApprovalForm | null =>
	value === 'escalation' || value === 'peer' ? value : null;

const STATUSES: readonly StepUpApprovalStatus[] = [
	'pending',
	'approved',
	'denied',
	'expired',
	'cancelled',
	'used'
];
/** A status the console does not know reads as still waiting; the API has the last word. */
const statusOf = (value: unknown): StepUpApprovalStatus =>
	STATUSES.find((status) => status === value) ?? 'pending';

/** The `approval` part of an L3 refusal; one that says nothing means none was asked for yet. */
export function stepUpApprovalStateFrom(value: unknown): StepUpApprovalState {
	const row = record(value);
	const status = row.status === 'pending' || row.status === 'approved' ? row.status : 'none';
	return {
		status,
		requestId: text(row.request_id) || null,
		expiresAt: time(row.expires_at),
		form: stepUpApprovalForm(row.form)
	};
}

const BASE = '/api/admin/me/step-up/approvals';
const requestPath = (requestId: string) => `${BASE}/${encodeURIComponent(requestId)}`;

/**
 * Ask another admin to approve the operation of a step-up. Errors: `invalid_step_up`,
 * `step_up_evidence_required` (+`missing`), `step_up_human_required`,
 * `step_up_approval_not_required`, `step_up_approval_unavailable`, `step_up_approval_limit`,
 * `step_up_unavailable`.
 */
export async function requestStepUpApproval(
	stepUpId: string,
	note?: string,
	tenantId?: string
): Promise<StepUpApprovalRequested> {
	const body = record(
		await postJson(
			BASE,
			{
				step_up_id: stepUpId,
				...(note?.trim() ? { note: note.trim() } : {})
			},
			tenantId
		)
	);
	return {
		requestId: text(body.approval_request_id),
		status: statusOf(body.status),
		expiresAt: time(body.expires_at),
		operation: text(body.operation),
		targetTenantId: text(body.target_tenant_id),
		approverCount: time(body.approver_count) ?? 0
	};
}

export async function fetchStepUpApproval(
	requestId: string,
	tenantId?: string
): Promise<StepUpApproval> {
	const response = await adminFetch(`${API_BASE_URL}${requestPath(requestId)}`, {
		method: 'GET',
		tenantId,
		cache: 'no-store'
	});
	const body = record(await response.json().catch(() => ({})));
	if (!response.ok) {
		throw new ApiError(
			response.status,
			text(body.error),
			text(body.error_description) || `The approval could not be read (${response.status})`,
			body
		);
	}
	const approver = record(body.approver);
	return {
		requestId: text(body.approval_request_id),
		status: statusOf(body.status),
		operation: text(body.operation),
		expiresAt: time(body.expires_at),
		decidedAt: time(body.decided_at),
		useBefore: time(body.use_before),
		form: stepUpApprovalForm(body.form),
		approver: text(approver.id)
			? { id: text(approver.id), email: text(approver.email) || null }
			: null
	};
}

/** Withdraw one's own request (409 `approval_request_not_cancellable` once it is closed). */
export async function cancelStepUpApproval(requestId: string, tenantId?: string): Promise<void> {
	await postJson(`${requestPath(requestId)}/cancel`, {}, tenantId);
}

export interface StepUpApprovalCalls {
	request: (stepUpId: string, note?: string) => Promise<StepUpApprovalRequested>;
	fetch: (requestId: string) => Promise<StepUpApproval>;
	cancel: (requestId: string) => Promise<void>;
}

export const HTTP_APPROVAL_CALLS: StepUpApprovalCalls = {
	request: requestStepUpApproval,
	fetch: fetchStepUpApproval,
	cancel: cancelStepUpApproval
};

/** The Admin API's calls, sent in the tenant the operation acts on (default: the selected one). */
export const httpApprovalCalls = (tenantId?: string): StepUpApprovalCalls =>
	tenantId
		? {
				request: (stepUpId, note) => requestStepUpApproval(stepUpId, note, tenantId),
				fetch: (requestId) => fetchStepUpApproval(requestId, tenantId),
				cancel: (requestId) => cancelStepUpApproval(requestId, tenantId)
			}
		: HTTP_APPROVAL_CALLS;

/** What the waiting state is about, and how it reads and withdraws the request. */
export interface StepUpApprovalWait {
	requestId: string;
	operation?: string;
	expiresAt: number | null;
	form: StepUpApprovalForm | null;
	/**
	 * Running the operation again would send another request (it carries a new idempotency key), so
	 * leaving the wait gives this approval up.
	 */
	keepOpen?: boolean;
	read: () => Promise<StepUpApproval>;
	cancel: () => Promise<void>;
}

/** Something the admin has to be told before the flow goes on or ends. */
export type StepUpApprovalNotice = 'not_needed' | 'limit' | 'stale';

/** The dialog of the L3 states (the console mounts one). */
export interface StepUpApprovalUi {
	/** Whether to ask for approval, with the note to the approver; null when declined. */
	ask: (info: { operation?: string; note: string }) => Promise<{ note: string } | null>;
	/**
	 * Show the waiting state until the request is approved, or until the admin leaves it (the
	 * dialog shows a denied, expired or withdrawn request itself).
	 */
	wait: (info: StepUpApprovalWait) => Promise<'approved' | 'left'>;
	tell: (notice: StepUpApprovalNotice) => Promise<void>;
}

let activeUi: StepUpApprovalUi | null = null;

/** Register the dialog of the L3 states. Returns the function that unregisters it. */
export function setStepUpApprovalUi(ui: StepUpApprovalUi): () => void {
	activeUi = ui;
	return () => {
		if (activeUi === ui) activeUi = null;
	};
}

export const activeStepUpApprovalUi = (): StepUpApprovalUi | null => activeUi;

const errorCode = (error: unknown): string => (error instanceof ApiError ? error.code : '');

/** The notice for a refusal that means two-person approval cannot or need not be had. */
export const isApprovalNotNeeded = (error: unknown): boolean =>
	errorCode(error) === 'step_up_approval_not_required' ||
	errorCode(error) === 'step_up_approval_unavailable';

/**
 * - `approved`: ask for the receipt.
 * - `renew`: send the operation again, for what the API asks now.
 * - `abort`: the admin declined or left; nothing runs.
 */
export type StepUpApprovalResult = 'approved' | 'renew' | 'abort';

/** How often a stale check is made again before the request for approval is given up. */
const MAX_REQUEST_RETRIES = 2;

export async function seekStepUpApproval(input: {
	stepUpId: string;
	approval: StepUpApprovalState;
	operation?: string;
	/** See `StepUpApprovalWait.keepOpen`. */
	keepOpen?: boolean;
	ui: StepUpApprovalUi;
	calls: StepUpApprovalCalls;
	/** The note typed last, kept in case the request has to be asked for again. */
	memo: { note: string };
	/** Make the checks a `step_up_evidence_required` refusal names, or null if it is another. */
	recheck: (error: unknown) => Promise<boolean>;
}): Promise<StepUpApprovalResult> {
	const { stepUpId, approval, operation, ui, calls, memo, recheck } = input;
	if (approval.status === 'approved') return 'approved';
	let { requestId, expiresAt } = approval;
	if (approval.status === 'none' || !requestId) {
		const answer = await ui.ask({ operation, note: memo.note });
		if (!answer) return 'abort';
		memo.note = answer.note;
		for (let retries = 0; ; retries++) {
			try {
				const requested = await calls.request(stepUpId, answer.note);
				({ requestId, expiresAt } = requested);
				break;
			} catch (error) {
				if (errorCode(error) === 'invalid_step_up') return 'renew';
				if (isApprovalNotNeeded(error)) {
					await ui.tell('not_needed');
					return 'renew';
				}
				if (errorCode(error) === 'step_up_approval_limit') {
					await ui.tell('limit');
					return 'abort';
				}
				if (retries >= MAX_REQUEST_RETRIES || !(await recheck(error))) throw error;
			}
		}
	}
	const id = requestId;
	const outcome = await ui.wait({
		requestId: id,
		operation,
		expiresAt,
		form: approval.form,
		...(input.keepOpen ? { keepOpen: true } : {}),
		read: () => calls.fetch(id),
		cancel: () => calls.cancel(id)
	});
	return outcome === 'approved' ? 'approved' : 'abort';
}
