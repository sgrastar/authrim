/** Rules of the approval pages, kept out of the components so they can be tested. */
import { hasPermission, type AdminAccess } from '#lib/access/access.js';
import { StepUpCancelledError, type StepUpApprovalStatus } from '#lib/api/admin-step-up.js';
import { ApiError, ReleasePausedError } from '#lib/api/api-error.js';
import type { ApprovalGrant, ApprovalRequest, ApprovalStep } from '#lib/api/approvals.js';
import { APPROVAL_STATUSES, type ApprovalStatus } from '#lib/api/support-ops.js';
import { hasMessage, t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
import { approvalStatus } from '#lib/pages/support/support-model.js';

/** More tenants than this are read one at a time: the API has no list across tenants. */
export const ALL_TENANTS_LIMIT = 50;

export const QUEUE_HREF = '/admin/platform/approvals/queue';
export const GRANTS_HREF = '/admin/platform/approvals/elevations';
export const requestHref = (request: Pick<ApprovalRequest, 'id' | 'tenantId'>): string =>
	`${QUEUE_HREF}/${encodeURIComponent(request.id)}?tenant=${encodeURIComponent(request.tenantId)}`;

/** What the API lets this admin do; it decides again on every call. */
export interface ApprovalsAccess {
	/** See the requests and the access they gave (`admin:approvals:read`). */
	read: boolean;
	/** Approve and reject (`admin:approvals:approve`). */
	decide: boolean;
	/** Cancel a request (`admin:approvals:write`). */
	cancel: boolean;
	/** End access early (`admin:approvals:grant:issue`). */
	revoke: boolean;
	/** Name the administrators (`admin:admin_users:read`). */
	admins: boolean;
	/** Answer what one's own agents ask (`admin:agent:use`). */
	agents: boolean;
}

export function approvalsAccess(who: AdminAccess): ApprovalsAccess {
	const read = hasPermission(who, 'admin:approvals:read');
	return {
		read,
		decide: read && hasPermission(who, 'admin:approvals:approve'),
		cancel: read && hasPermission(who, 'admin:approvals:write'),
		revoke: read && hasPermission(who, 'admin:approvals:grant:issue'),
		admins: hasPermission(who, 'admin:admin_users:read'),
		agents: hasPermission(who, 'admin:agent:use')
	};
}

/** Still waiting for a decision (and not run out, which the API does not say). */
export function isWaiting(request: ApprovalRequest, now: number): boolean {
	const status = approvalStatus(request, now);
	return status === 'pending' || status === 'partially_approved';
}

/**
 * How far past its deadline something the server still calls open keeps its actions. The server
 * decides what has run out; without its time, a browser clock a little ahead must not take them.
 */
export const EXPIRY_TOLERANCE_MS = 2 * 60_000;

/** Whether actions are still offered; the state shown may already read expired. */
export const isOpen = (request: ApprovalRequest, now: number): boolean =>
	isWaiting(request, now - EXPIRY_TOLERANCE_MS);

/** The next to run out first. */
export const waitingFirst = (a: ApprovalRequest, b: ApprovalRequest) => a.expiresAt - b.expiresAt;
export const newestFirst = (a: ApprovalRequest, b: ApprovalRequest) =>
	b.requestedAt - a.requestedAt;

/** The API compares the two administrator types by ID alone. */
const isAdmin = (type: string) => type === 'admin_user' || type === 'service_principal';

export const isOwnRequest = (request: ApprovalRequest, adminId: string) =>
	isAdmin(request.requesterType) && request.requesterId === adminId;

/** An L3 (two-person approval) request: one admin's operation waiting for another's yes. */
export const isStepUpRequest = (request: Pick<ApprovalRequest, 'surface'>): boolean =>
	request.surface === 'admin_step_up';

/**
 * Who asked neither approves nor rejects an L3 request here (they withdraw it where they asked),
 * and another admin only where the API says they may.
 */
const stepUpDecidable = (request: ApprovalRequest, adminId: string): boolean =>
	!isStepUpRequest(request) ||
	(!isOwnRequest(request, adminId) && request.stepUp?.canApprove === true);

/** When the operator used an L3 approval, or null. */
export const stepUpUsedAt = (request: ApprovalRequest): number | null =>
	request.steps.find((step) => step.usedAt)?.usedAt ?? null;

const stepOpen = (step: ApprovalStep, now: number) =>
	step.status === 'pending' && step.expiresAt > now - EXPIRY_TOLERANCE_MS;

function mayApprove(step: ApprovalStep, adminId: string): boolean {
	return step.subjectId
		? isAdmin(step.subjectType) && step.subjectId === adminId
		: step.side === 'admin_operator';
}

export type ApprovalChoice =
	| { step: ApprovalStep }
	| { blocked: 'closed' | 'own' | 'notApprover' | 'notEligible' | 'alreadyApproved' };

/**
 * The step this admin can approve, or why there is none, as the API decides it.
 * `selfApproval`: the tenant lets support operations be approved by who asked for them.
 */
export function approvalChoice(
	request: ApprovalRequest,
	adminId: string,
	now: number,
	selfApproval: boolean
): ApprovalChoice {
	const open = request.steps.filter((step) => stepOpen(step, now));
	if (!isOpen(request, now) || open.length === 0) return { blocked: 'closed' };
	const exempt = selfApproval && request.surface === 'support_ops';
	if (isOwnRequest(request, adminId) && !exempt) return { blocked: 'own' };
	if (!stepUpDecidable(request, adminId)) return { blocked: 'notEligible' };
	// Each step is another person's approval: who approved one approves no other.
	const approvedOne = request.steps.some(
		(step) => step.status === 'approved' && isAdmin(step.subjectType) && step.subjectId === adminId
	);
	if (approvedOne) return { blocked: 'alreadyApproved' };
	// The step that names this admin comes first: nobody else can take it.
	const step =
		open.find((candidate) => candidate.subjectId && mayApprove(candidate, adminId)) ??
		open.find((candidate) => mayApprove(candidate, adminId));
	return step ? { step } : { blocked: 'notApprover' };
}

/** The step a rejection is recorded on: one's own, else an administrator's, else any open one. */
export function rejectionStep(
	request: ApprovalRequest,
	adminId: string,
	now: number
): ApprovalStep | null {
	if (!isOpen(request, now) || !stepUpDecidable(request, adminId)) return null;
	const open = request.steps.filter((step) => stepOpen(step, now));
	return (
		open.find((step) => mayApprove(step, adminId)) ??
		open.find((step) => step.side === 'admin_operator') ??
		open[0] ??
		null
	);
}

/**
 * Where an L3 approval stands: as the server says it (by the tenant's use window, not the
 * request's deadline), and expired once the time it gave has passed. Null for any other request,
 * and where the server does not say.
 */
export function stepUpStatus(request: ApprovalRequest, now: number): StepUpApprovalStatus | null {
	const detail = isStepUpRequest(request) ? (request.stepUp ?? request.stepUpStanding) : undefined;
	if (!detail?.status) return null;
	const until =
		detail.status === 'pending'
			? request.expiresAt
			: detail.status === 'approved'
				? (detail.useBefore ?? null)
				: null;
	return until !== null && until <= now ? 'expired' : detail.status;
}

/** The state shown; a used approval reads as approved, with its use said beside it. */
export function shownStatus(request: ApprovalRequest, now: number): ApprovalStatus | null {
	const status = stepUpStatus(request, now);
	if (!status) return approvalStatus(request, now);
	return status === 'used' ? 'approved' : status;
}

/** The states the queue shows and filters by; `used` is an L3 approval that is over. */
export const QUEUE_STATUSES = [...APPROVAL_STATUSES, 'used'] as const;
export type QueueStatus = (typeof QUEUE_STATUSES)[number];

/** The state in the queue: a used L3 approval is told apart from one that can still be used. */
export function queueStatus(request: ApprovalRequest, now: number): QueueStatus | null {
	const status = stepUpStatus(request, now) ?? approvalStatus(request, now);
	// Where the API does not say where it stands, its use is still on the step.
	return status === 'approved' && isStepUpRequest(request) && stepUpUsedAt(request) !== null
		? 'used'
		: status;
}

/** While it waits, or while what it approved can still be used. */
export function canCancel(request: ApprovalRequest, now: number): boolean {
	const stepUp = stepUpStatus(request, now - EXPIRY_TOLERANCE_MS);
	if (stepUp) return stepUp === 'pending' || stepUp === 'approved';
	return (
		isOpen(request, now) ||
		(request.status === 'approved' &&
			request.expiresAt > now - EXPIRY_TOLERANCE_MS &&
			// A used L3 approval is over.
			stepUpUsedAt(request) === null)
	);
}

/**
 * Everything a decision rests on. When this differs from what the admin was shown, the decision
 * is not sent.
 */
export const decisionBasis = (request: ApprovalRequest): string =>
	JSON.stringify([
		request.status,
		request.surface,
		request.action,
		request.requesterId,
		request.targetType,
		request.targetId,
		request.redaction,
		request.reason,
		request.expiresAt,
		request.scope,
		request.steps.map((step) => [step.id, step.status, step.subjectId, step.expiresAt])
	]);

const isRow = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** A time is given in epoch ms; shown as a date so it can be read. */
function conditionValue(field: string, value: unknown): string {
	if (Array.isArray(value)) return value.map((entry) => conditionValue(field, entry)).join(', ');
	if (typeof value === 'number' && field.endsWith('_at') && Number.isFinite(value)) {
		const date = new Date(value);
		// A time the date cannot say exactly (a fraction of a ms, out of range) stays a number.
		return date.getTime() === value ? date.toISOString() : String(value);
	}
	return typeof value === 'string' ? value : JSON.stringify(value);
}

/** One condition in the API's words; a group inside a group as the API wrote it. */
function conditionLine(condition: unknown): string {
	if (
		!isRow(condition) ||
		typeof condition.field !== 'string' ||
		typeof condition.op !== 'string'
	) {
		return JSON.stringify(condition);
	}
	const { field, op } = condition;
	return 'value' in condition
		? `${field} ${op} ${conditionValue(field, condition.value)}`
		: `${field} ${op}`;
}

/**
 * By which conditions the accounts of a support operation were chosen, a line each (all of them
 * must hold). No line: no condition. Null where the API does not say, as for a request made before
 * it did.
 */
export function selectorLines(request: ApprovalRequest): string[] | null {
	const selector = request.attributes.selector;
	if (!isRow(selector)) return null;
	const keys = Object.keys(selector);
	if (keys.length === 0) return [];
	const conditions = keys.length === 1 && Array.isArray(selector.all) ? selector.all : [selector];
	return conditions.map(conditionLine);
}

/**
 * What the API does not tell an approver about the operation. A field named `…_hash` stands for
 * content it keeps to itself.
 */
export function unseenPart(request: ApprovalRequest): MessageKey | null {
	if (request.surface === 'support_ops') {
		return selectorLines(request) === null
			? 'apv.unseen.support_ops'
			: 'apv.unseen.support_ops.accounts';
	}
	if (request.surface === 'agent_mcp') return 'apv.unseen.agent_mcp';
	// What an L3 operation does is given as its own facts (`StepUpFacts`).
	if (isStepUpRequest(request) && request.stepUp) return null;
	return Object.keys(request.attributes).some((key) => key.endsWith('_hash'))
		? 'apv.unseen.hash'
		: null;
}

/** Support operations and agents go by the request, not by its grant: ending the grant stops nothing. */
export const usesGrant = (request: ApprovalRequest): boolean =>
	request.surface !== 'support_ops' && request.surface !== 'agent_mcp' && !isStepUpRequest(request);

export type GrantStatus = 'active' | 'expired' | 'revoked';
export function grantStatus(grant: ApprovalGrant, now: number): GrantStatus {
	if (grant.status === 'revoked' || grant.revokedAt !== null) return 'revoked';
	return grant.status === 'active' && grant.expiresAt > now ? 'active' : 'expired';
}

export const canEndGrant = (grant: ApprovalGrant, now: number): boolean =>
	grantStatus(grant, now - EXPIRY_TOLERANCE_MS) === 'active';

const known = (key: string): MessageKey | null => (hasMessage(key) ? (key as MessageKey) : null);

/** The API's own word where the console has no name for it. */
const named = (prefix: string, value: string): string => {
	const key = known(`${prefix}.${value}`);
	return key ? t(key) : value;
};
export const surfaceName = (surface: string) => named('apv.surface', surface);
export const targetTypeName = (type: string) => named('apv.target', type);
export const redactionName = (level: string) => named('apv.redaction', level);
export const riskName = (risk: string) => named('apv.risk', risk);
export function actionName(action: string): string {
	const support = action.replace(/^support_action\./, '');
	if (support !== action) return named('sop.action', support);
	// An L3 request's action is an operation of the step-up catalog.
	return hasMessage(`stepUp.op.${action}`)
		? named('stepUp.op', action)
		: named('apv.action', action);
}

export function effectText(request: ApprovalRequest): string {
	if (request.surface === 'support_ops') {
		const detail = known(`${request.action.replace(/^support_action\./, 'sop.action.')}.desc`);
		return [detail ? t(detail) : '', t('apv.effect.support_ops')].filter(Boolean).join(' ');
	}
	if (isStepUpRequest(request)) return t('apv.effect.admin_step_up');
	return t(request.surface === 'agent_mcp' ? 'apv.effect.agent_mcp' : 'apv.effect.access');
}

/** The ID in what an agent handed over: the ID itself or the link that ends with it. */
export function agentElevationId(input: string): string | null {
	return /(?:^|\/)(ael_[A-Za-z0-9-]{1,128})\/?$/.exec(input.trim())?.[1] ?? null;
}

const REFUSALS: Readonly<Record<string, MessageKey>> = {
	approval_request_not_pending: 'apv.error.decided',
	approval_step_not_pending: 'apv.error.decided',
	approval_request_expired: 'apv.error.expired',
	self_approval_not_allowed: 'apv.blocked.own',
	approver_mismatch: 'apv.blocked.notApprover',
	approver_already_approved: 'apv.blocked.alreadyApproved',
	step_up_human_required: 'apv.error.humanRequired',
	step_up_unavailable: 'apv.error.stepUpUnavailable',
	approval_request_not_cancellable: 'apv.error.decided',
	inactive_elevation_grant: 'apv.error.grantEnded',
	AGENT_MCP_DISABLED: 'apv.agent.off',
	AGENT_ELEVATION_NOT_FOUND: 'apv.agent.notFound',
	AGENT_ELEVATION_CONTEXT_INACTIVE: 'apv.agent.inactive',
	AGENT_ELEVATION_PERMISSION_DENIED: 'apv.agent.permission',
	AGENT_ELEVATION_DECISION_CONFLICT: 'apv.error.decided'
};

/** Why this admin may not decide an L3 request. */
export function stepUpRefusalText(reason: unknown): string {
	const key = known(`apv.stepUp.reason.${String(reason)}`);
	return t(key ?? 'apv.stepUp.reason.other');
}

/** Why nothing happened: in the console's words where it knows the reason, else in the API's. */
export function refusalText(error: unknown): string {
	if (error instanceof StepUpCancelledError || (error as Error | null)?.name === 'NotAllowedError')
		return t('apv.error.cancelled');
	if (error instanceof ReleasePausedError) return t('common.releasePaused');
	if (error instanceof ApiError) {
		// A 409 is a ConflictError, which keeps the API's own code in the body only.
		const code = typeof error.body.error === 'string' ? error.body.error : error.code;
		if (code === 'step_up_approver_not_eligible') return stepUpRefusalText(error.body.reason);
		if (Object.hasOwn(REFUSALS, code)) return t(REFUSALS[code]);
		if (error.status === 404) return t('apv.error.notFound');
		if (error.status >= 400 && error.status < 500 && error.message)
			return t('apv.error.reason', { reason: error.message });
	}
	return t('apv.error.unknown');
}
