/**
 * Support operations of a tenant, read side: actions on many end-user accounts at once that
 * another administrator has to approve (`/api/admin/support-ops`), and the requests made for them.
 *
 * - `registry` lists the actions Authrim knows, and the limits they have. Only `implemented` ones
 *   can be requested.
 * - `preview` counts the accounts an action would reach. It changes nothing, but the API writes an
 *   audit record of it. Counts are rounded down to `precision`, and null where so few accounts
 *   match that the number could point at a person. Accounts themselves are never returned.
 * - The API has no list of actions. Each request files an approval request
 *   (`/api/admin/approvals`, surface `support_ops`), so `requests` reads those: the newest
 *   `REQUESTS_READ` of the tenant, whatever they are for, reduced to support operations.
 * - `action` is one request's own state and result.
 *
 * Requesting, approving and running an action are not here: the approver is given counts and a
 * hash, not the conditions, and the console could not show what is being approved.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { errorFromResponse } from './api-error';

export interface SupportActionInfo {
	/** `suspend`, … */
	name: string;
	approvalRequired: boolean;
	implemented: boolean;
	/** The fewest accounts it can be requested for. */
	minCount: number;
}

/** Which accounts to count; an absent condition does not narrow. */
export interface SupportCountFilter {
	/** Epoch ms, inclusive. */
	createdFrom?: number;
	createdTo?: number;
	emailVerified?: boolean;
}

export interface SupportCount {
	/** Active accounts that meet the conditions. */
	matched: number | null;
	/** Of these, the ones the action would change. */
	actionable: number | null;
	blocked: number | null;
	/** Counts are rounded down to a multiple of this. */
	precision: number;
}

export const APPROVAL_STATUSES = [
	'pending',
	'partially_approved',
	'approved',
	'denied',
	'expired',
	'cancelled'
] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export interface SupportRequest {
	/** The approval request's public ID. */
	id: string;
	actionId: string | null;
	/** `suspend`, … */
	action: string;
	/** As the API says it; not always one of `APPROVAL_STATUSES`. */
	status: string;
	/** Accounts it reaches; null when hidden because there are few. */
	accounts: number | null;
	reason: string | null;
	/** The support case it was made for. */
	caseId: string | null;
	requestedBy: string;
	/** Administrators who approved it. */
	approvedBy: string[];
	/** Epoch ms. */
	requestedAt: number;
	expiresAt: number;
}

export interface SupportActionState {
	/** `approval_required`, `approved`, `running`, `completed`, `failed`, `cancelled`. */
	status: string;
	updatedAt: number | null;
	/** Null until it ended, and when hidden because there are few. */
	succeeded: number | null;
	failed: number | null;
	/** It ended with counts (hidden or not). */
	hasResult: boolean;
}

export interface SupportOpsClient {
	registry(signal?: AbortSignal): Promise<SupportActionInfo[]>;
	preview(action: string, filter: SupportCountFilter): Promise<SupportCount>;
	requests(signal?: AbortSignal): Promise<SupportRequest[]>;
	action(actionId: string, signal?: AbortSignal): Promise<SupportActionState>;
}

/** How many approval requests are read (the API's most). */
export const REQUESTS_READ = 200;

type Row = Record<string, unknown>;
const record = (value: unknown): Row =>
	value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const list = (value: unknown): Row[] => (Array.isArray(value) ? value.map(record) : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const textOrNull = (value: unknown): string | null => text(value) || null;
const numberOrNull = (value: unknown): number | null =>
	typeof value === 'number' && Number.isFinite(value) ? value : null;

/** The actions on accounts, from the registry's only resource for them (`User`). */
export function actionsFromRegistry(body: Row): SupportActionInfo[] {
	const users = list(body.resources).find((resource) => resource.resource === 'User');
	return Object.entries(record(users?.actions)).map(([name, value]) => {
		const action = record(value);
		return {
			name,
			approvalRequired: action.approvalRequired === true,
			implemented: action.implemented === true,
			minCount: numberOrNull(users?.minCount) ?? 0
		};
	});
}

/** The conditions in the API's words; undefined for every active account. */
export function selectorOf(filter: SupportCountFilter): { all: Row[] } | undefined {
	const all: Row[] = [];
	if (filter.createdFrom !== undefined) {
		all.push({ field: 'created_at', op: 'gte', value: filter.createdFrom });
	}
	if (filter.createdTo !== undefined) {
		all.push({ field: 'created_at', op: 'lte', value: filter.createdTo });
	}
	if (filter.emailVerified !== undefined) {
		all.push({ field: 'email_verified', op: 'eq', value: filter.emailVerified });
	}
	return all.length > 0 ? { all } : undefined;
}

export function countFromBody(body: Row): SupportCount {
	return {
		matched: numberOrNull(body.matched_count),
		actionable: numberOrNull(body.actionable_count),
		blocked: numberOrNull(body.blocked_count),
		precision: numberOrNull(record(body.privacy).count_precision) ?? 1
	};
}

/** A support operation's request; null for an approval request of anything else. */
export function requestFromRow(row: Row): SupportRequest | null {
	if (row.request_surface !== 'support_ops' || !text(row.public_request_id)) return null;
	const attributes = record(record(row.scope_json).attributes);
	return {
		id: text(row.public_request_id),
		actionId: textOrNull(attributes.support_action_id),
		action: text(row.requested_action).replace(/^support_action\./, ''),
		status: text(row.status),
		accounts: numberOrNull(record(attributes.counts).actionable_count),
		reason: textOrNull(row.reason_note),
		caseId: textOrNull(record(row.ticket_reference).id),
		requestedBy: text(row.requester_subject_id),
		approvedBy: list(row.approvals)
			.filter((step) => step.status === 'approved' && text(step.subject_id))
			.map((step) => text(step.subject_id)),
		requestedAt: numberOrNull(row.requested_at) ?? numberOrNull(row.created_at) ?? 0,
		expiresAt: numberOrNull(row.expires_at) ?? 0
	};
}

export function actionStateFromBody(body: Row): SupportActionState {
	const result = record(body.result_summary);
	return {
		status: text(body.status),
		updatedAt: numberOrNull(body.updated_at),
		succeeded: numberOrNull(result.succeeded_count),
		failed: numberOrNull(result.failed_count),
		hasResult: 'succeeded_count' in result
	};
}

export function httpSupportOps(tenantId: string): SupportOpsClient {
	const base = `${API_BASE_URL}/api/admin/support-ops`;
	async function read(url: string, init: Parameters<typeof adminFetch>[1] = {}): Promise<Row> {
		const response = await adminFetch(url, { ...init, tenantId });
		if (!response.ok) throw await errorFromResponse(response);
		return record(await response.json());
	}

	return {
		registry: async (signal) => actionsFromRegistry(await read(`${base}/registry`, { signal })),
		async preview(action, filter) {
			const body = await read(`${base}/cohorts/preview`, {
				method: 'POST',
				includeJsonContentType: true,
				body: JSON.stringify({
					resource: 'User',
					selector: selectorOf(filter),
					intent: { action }
				})
			});
			return countFromBody(body);
		},
		async requests(signal) {
			const body = await read(`${API_BASE_URL}/api/admin/approvals?limit=${REQUESTS_READ}`, {
				signal
			});
			return list(body.items)
				.map(requestFromRow)
				.filter((request): request is SupportRequest => request !== null);
		},
		action: async (actionId, signal) =>
			actionStateFromBody(await read(`${base}/actions/${encodeURIComponent(actionId)}`, { signal }))
	};
}
