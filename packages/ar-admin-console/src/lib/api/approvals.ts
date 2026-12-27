/**
 * Approval requests (`/api/admin/approvals`) and the temporary access they give, and the
 * confirmations an agent asks its own administrator for (`/api/admin/agent-elevations`).
 *
 * - Every request belongs to one tenant, and the API reads one tenant at a time (`X-Tenant-Id`):
 *   there is no list across tenants, and a request's ID says nothing without its tenant.
 * - A list holds the newest `APPROVALS_READ` requests, whatever they are for. The API gives no
 *   further page and leaves a request that ran out as `pending`.
 * - A decision is made on one step of a request. One rejection ends the request; it is approved
 *   once every step is.
 * - An approved request gives its requester a grant until the request's own deadline. Grants are
 *   only listed with their request.
 * - An agent's confirmation can be read by its ID alone, by the administrator the agent acts for:
 *   the API has no list of them.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { stepUpHeaders, withStepUp } from './admin-step-up';
import {
	stepUpApprovalForm,
	type StepUpApprovalForm,
	type StepUpApprovalStatus
} from './admin-step-up-approval';
import { ApiError, errorFromResponse } from './api-error';

/** How many requests a list holds (the API's most). */
export const APPROVALS_READ = 200;

export interface ApprovalReference {
	system: string;
	id: string;
}

/** One approval a request needs. */
export interface ApprovalStep {
	id: string;
	/** `admin_operator`, `customer_data_owner`, `guardian_delegate`. */
	side: string;
	/** `admin_user`, `end_user`, `customer_delegate`, `service_principal`. */
	subjectType: string;
	/** Null: any administrator but the requester may approve it. */
	subjectId: string | null;
	status: string;
	note: string | null;
	/** Epoch ms. */
	decidedAt: number | null;
	expiresAt: number;
	/** L3 only: how the approval counted (`escalation` / `peer`), once approved. */
	form?: StepUpApprovalForm | null;
	/** L3 only: when the operator used the approval. */
	usedAt?: number | null;
}

/** Why this admin may not decide an L3 request. */
export type StepUpRefusalReason = 'self' | 'rank' | 'scope' | 'permission' | 'second_factor';

/** What an approver is told about an L3 (two-person approval) request. */
export interface StepUpRequestDetail {
	operation: string;
	operator: { id: string; email: string | null };
	/** Facts about the operation, as the server summarizes it. */
	display: Record<string, string | number | boolean>;
	canApprove: boolean;
	/** The form an approval by this admin would take. */
	formIfApproved: StepUpApprovalForm | null;
	/** Set where `canApprove` is false and the API says why. */
	refusalReason: StepUpRefusalReason | null;
	/** Where the approval stands by the tenant's use window; absent where the API does not say. */
	status?: StepUpApprovalStatus;
	/** Until when an approval may be used. */
	useBefore?: number | null;
}

/** Where an L3 approval stands by the tenant's use window. */
export interface StepUpStanding {
	status: StepUpApprovalStatus;
	/** Until when an approval may be used. */
	useBefore: number | null;
}

/** Temporary access given by an approved request. */
export interface ApprovalGrant {
	id: string;
	/** `active`, `expired`, `revoked`; one that ran out may still read `active`. */
	status: string;
	/** Who may use it. */
	actorType: string;
	actorId: string;
	resourceClass: string;
	issuedAt: number;
	expiresAt: number;
	revokedAt: number | null;
}

export interface ApprovalRequest {
	/** The public ID, unique within the tenant. */
	id: string;
	tenantId: string;
	/** The feature it was made for: `support_ops`, `agent_mcp`, `operational_logs`, … */
	surface: string;
	action: string;
	/** As the API says it; see `support-model` for the state shown. */
	status: string;
	requesterType: string;
	requesterId: string;
	targetType: string;
	targetId: string;
	/** `summary_only`, `masked`, `raw`. */
	redaction: string;
	/** What the approval covers, as the API returned it: nothing is left out. */
	scope: Record<string, unknown>;
	resourceClass: string;
	resourceIds: string[];
	detailClasses: string[];
	dataset: string | null;
	attributes: Record<string, unknown>;
	reasonCode: string;
	reason: string | null;
	reference: ApprovalReference | null;
	ticket: ApprovalReference | null;
	policy: string;
	investigationId: string;
	requestedAt: number;
	expiresAt: number;
	decidedAt: number | null;
	steps: ApprovalStep[];
	grants: ApprovalGrant[];
	/** Given by the request's own read for the `admin_step_up` surface. */
	stepUp?: StepUpRequestDetail;
	/** Given by the list for that surface: only where the approval stands. */
	stepUpStanding?: StepUpStanding;
}

export interface ApprovalList {
	requests: ApprovalRequest[];
	/** The list is full, so older requests may exist that the API does not give. */
	cut: boolean;
}

/** What an agent asks its own administrator to confirm. */
export interface AgentElevation {
	id: string;
	title: string;
	tool: string;
	summary: string;
	/** `low`, `standard`, `high`. */
	risk: string;
	status: string;
	clientId: string;
	expiresAt: number;
}

export interface ApprovalsClient {
	list(tenantId: string, signal?: AbortSignal): Promise<ApprovalList>;
	get(tenantId: string, requestId: string, signal?: AbortSignal): Promise<ApprovalRequest>;
	approve(
		tenantId: string,
		requestId: string,
		stepId: string,
		note?: string
	): Promise<ApprovalRequest>;
	reject(
		tenantId: string,
		requestId: string,
		stepId: string,
		note?: string
	): Promise<ApprovalRequest>;
	/** Also ends the access an approved request gave. The API refuses it in no state. */
	cancel(tenantId: string, requestId: string, note?: string): Promise<ApprovalRequest>;
	revokeGrant(
		tenantId: string,
		requestId: string,
		grantId: string,
		note?: string
	): Promise<ApprovalRequest>;
	agentElevation(tenantId: string, id: string): Promise<AgentElevation>;
	decideAgentElevation(
		tenantId: string,
		id: string,
		decision: 'approved' | 'denied'
	): Promise<void>;
}

type Row = Record<string, unknown>;
const record = (value: unknown): Row =>
	value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const list = (value: unknown): Row[] => (Array.isArray(value) ? value.map(record) : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const textOrNull = (value: unknown): string | null => text(value) || null;
const texts = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
const numberOrNull = (value: unknown): number | null =>
	typeof value === 'number' && Number.isFinite(value) ? value : null;

function referenceFrom(value: unknown): ApprovalReference | null {
	const row = record(value);
	return text(row.id) ? { system: text(row.system), id: text(row.id) } : null;
}

const REFUSAL_REASONS: readonly StepUpRefusalReason[] = [
	'self',
	'rank',
	'scope',
	'permission',
	'second_factor'
];

const STEP_UP_STATUSES: readonly StepUpApprovalStatus[] = [
	'pending',
	'approved',
	'denied',
	'expired',
	'cancelled',
	'used'
];

const stepUpStatusFrom = (row: Row): StepUpApprovalStatus | undefined =>
	STEP_UP_STATUSES.find((known) => known === row.status);

/** The list's short form, which does not describe the operation. */
function stepUpStandingFrom(value: unknown): StepUpStanding | undefined {
	const row = record(value);
	const status = stepUpStatusFrom(row);
	return status && !text(row.operation)
		? { status, useBefore: numberOrNull(row.use_before) }
		: undefined;
}

function stepUpDetailFrom(value: unknown): StepUpRequestDetail | undefined {
	const row = record(value);
	if (!text(row.operation)) return undefined;
	const operator = record(row.operator);
	const status = stepUpStatusFrom(row);
	return {
		...(status ? { status } : {}),
		useBefore: numberOrNull(row.use_before),
		operation: text(row.operation),
		operator: { id: text(operator.id), email: textOrNull(operator.email) },
		display: Object.fromEntries(
			Object.entries(record(row.display)).filter(([, item]) =>
				['string', 'number', 'boolean'].includes(typeof item)
			)
		) as Record<string, string | number | boolean>,
		// Only an explicit yes offers the decision.
		canApprove: row.can_approve === true,
		formIfApproved: stepUpApprovalForm(row.form_if_approved),
		refusalReason: REFUSAL_REASONS.find((reason) => reason === row.refusal_reason) ?? null
	};
}

export function approvalFromRow(row: Row): ApprovalRequest {
	const scope = record(row.scope_json);
	const stepUp = stepUpDetailFrom(row.step_up);
	const stepUpStanding = stepUpStandingFrom(row.step_up);
	return {
		...(stepUp ? { stepUp } : {}),
		...(stepUpStanding ? { stepUpStanding } : {}),
		id: text(row.public_request_id),
		tenantId: text(row.tenant_id),
		surface: text(row.request_surface),
		action: text(row.requested_action),
		status: text(row.status),
		requesterType: text(row.requester_subject_type),
		requesterId: text(row.requester_subject_id),
		targetType: text(row.target_subject_type),
		targetId: text(row.target_subject_id),
		redaction: text(row.redaction_level),
		scope,
		resourceClass: text(scope.resource_class),
		resourceIds: texts(scope.resource_ids),
		detailClasses: texts(scope.detail_classes),
		dataset: textOrNull(scope.dataset),
		attributes: record(scope.attributes),
		reasonCode: text(row.reason_code),
		reason: textOrNull(row.reason_note),
		reference: referenceFrom(row.reference),
		ticket: referenceFrom(row.ticket_reference),
		policy: text(row.policy_preset),
		investigationId: text(row.investigation_id),
		requestedAt: numberOrNull(row.requested_at) ?? numberOrNull(row.created_at) ?? 0,
		expiresAt: numberOrNull(row.expires_at) ?? 0,
		decidedAt: numberOrNull(row.decided_at),
		steps: list(row.approvals).map((step) => ({
			id: text(step.id),
			side: text(step.side),
			subjectType: text(step.subject_type),
			subjectId: textOrNull(step.subject_id),
			status: text(step.status),
			note: textOrNull(step.reason_note),
			decidedAt: numberOrNull(step.decided_at),
			expiresAt: numberOrNull(step.expires_at) ?? 0,
			// A rejection records the relation too; there is no kind of approval to show for it.
			...(step.status !== 'denied' && stepUpApprovalForm(step.relation_type)
				? { form: stepUpApprovalForm(step.relation_type) }
				: {}),
			...(numberOrNull(step.used_at) ? { usedAt: numberOrNull(step.used_at) } : {})
		})),
		grants: list(row.grants).map((grant) => ({
			id: text(grant.public_grant_id),
			status: text(grant.status),
			actorType: text(grant.actor_subject_type),
			actorId: text(grant.actor_subject_id),
			resourceClass: text(grant.resource_class),
			issuedAt: numberOrNull(grant.issued_at) ?? 0,
			expiresAt: numberOrNull(grant.expires_at) ?? 0,
			revokedAt: numberOrNull(grant.revoked_at)
		}))
	};
}

export function agentElevationFromBody(body: Row): AgentElevation {
	const row = record(body.elevation);
	return {
		id: text(row.id),
		title: text(row.title) || text(row.tool),
		tool: text(row.tool),
		summary: text(row.confirmation_summary),
		risk: text(row.risk_level),
		status: text(row.status),
		clientId: text(row.client_id),
		expiresAt: numberOrNull(row.expires_at) ?? 0
	};
}

/**
 * The agent routes write their codes in capitals, `AGENT_ELEVATION_FRESH_AUTH_REQUIRED` too, which
 * `withStepUp` knows in lower case only: said its way, the passkey is asked for as elsewhere.
 */
function readableByStepUp(error: ApiError): ApiError {
	return error.status === 403 && error.code.endsWith('FRESH_AUTH_REQUIRED')
		? new ApiError(error.status, error.code.toLowerCase(), error.message, error.body)
		: error;
}

const approvalsBase = `${API_BASE_URL}/api/admin/approvals`;
const requestUrl = (requestId: string) => `${approvalsBase}/${encodeURIComponent(requestId)}`;
const elevationUrl = (id: string) =>
	`${API_BASE_URL}/api/admin/agent-elevations/${encodeURIComponent(id)}`;

/**
 * The server's time at one moment of this page's own running time (`performance.now()`, which
 * no change to the computer's clock moves); null where no read has said it yet.
 */
let serverAnchor: { server: number; at: number } | null = null;

/**
 * The time on the server's clock, which is the one that decides what has run out: a browser set
 * ahead must not take away what the server would still accept. Counted on from the last reading
 * by running time, so setting the computer's clock afterwards changes nothing; the browser's own
 * time only until a read has given the server's.
 */
export const serverNow = (): number =>
	serverAnchor
		? Math.round(serverAnchor.server + (performance.now() - serverAnchor.at))
		: Date.now();

/** Forgets the correction (tests). */
export const forgetServerTime = (): void => {
	serverAnchor = null;
};

/** A read slower than this says too little about the server's time. */
const CLOCK_SAMPLE_MAX_MS = 5_000;

/**
 * `Date` is readable from the same origin; across origins it is hidden unless the API says so.
 * Only a fresh, successful answer sets the correction: a failure, a missing `Date`, an answer that
 * sat in a cache (`Age`) or took long keeps the one before, so neither a stale answer turns the
 * clock back nor one tenant's failed read takes another's correction away.
 */
function noteServerTime(response: Response, sent: number): void {
	const received = performance.now();
	if (!response.ok || received - sent > CLOCK_SAMPLE_MAX_MS) return;
	if (Number(response.headers.get('age') ?? 0) > 0) return;
	const date = Date.parse(response.headers.get('date') ?? '');
	if (Number.isFinite(date)) serverAnchor = { server: date, at: received };
}

async function read(url: string, tenantId: string, signal?: AbortSignal): Promise<Row> {
	const sent = performance.now();
	// Never from the cache: what is waiting, and until when, must be the server's answer now.
	const response = await adminFetch(url, { signal, tenantId, cache: 'no-store' });
	noteServerTime(response, sent);
	if (!response.ok) throw await errorFromResponse(response);
	return record(await response.json());
}

function send(url: string, tenantId: string, body: Row): Promise<Row> {
	return withStepUp(
		async (receipt) => {
			const response = await adminFetch(url, {
				method: 'POST',
				includeJsonContentType: true,
				headers: stepUpHeaders(receipt),
				body: JSON.stringify(body),
				tenantId
			});
			if (!response.ok) throw readableByStepUp(await errorFromResponse(response));
			return record(await response.json());
		},
		undefined,
		{ tenantId }
	);
}

/** The API refuses an empty note, so none is sent. */
const noteBody = (note?: string): Row => (note?.trim() ? { reason_note: note.trim() } : {});

export const httpApprovals: ApprovalsClient = {
	async list(tenantId, signal) {
		const body = await read(`${approvalsBase}?limit=${APPROVALS_READ}`, tenantId, signal);
		const requests = list(body.items).map(approvalFromRow);
		return { requests, cut: requests.length >= APPROVALS_READ };
	},
	get: async (tenantId, requestId, signal) =>
		approvalFromRow(await read(requestUrl(requestId), tenantId, signal)),
	approve: async (tenantId, requestId, stepId, note) =>
		approvalFromRow(
			await send(
				`${requestUrl(requestId)}/steps/${encodeURIComponent(stepId)}/approve`,
				tenantId,
				noteBody(note)
			)
		),
	reject: async (tenantId, requestId, stepId, note) =>
		approvalFromRow(
			await send(
				`${requestUrl(requestId)}/steps/${encodeURIComponent(stepId)}/deny`,
				tenantId,
				noteBody(note)
			)
		),
	cancel: async (tenantId, requestId, note) =>
		approvalFromRow(await send(`${requestUrl(requestId)}/cancel`, tenantId, noteBody(note))),
	revokeGrant: async (tenantId, requestId, grantId, note) =>
		approvalFromRow(
			await send(
				`${requestUrl(requestId)}/grants/${encodeURIComponent(grantId)}/revoke`,
				tenantId,
				noteBody(note)
			)
		),
	agentElevation: async (tenantId, id) =>
		agentElevationFromBody(await read(elevationUrl(id), tenantId)),
	async decideAgentElevation(tenantId, id, decision) {
		await send(`${elevationUrl(id)}/decision`, tenantId, { decision });
	}
};
