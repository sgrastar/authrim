/**
 * In-memory support operations for Storybook and tests: answers in the Admin API's wire format,
 * read through the same decoding as the HTTP client. Counts are rounded and hidden as the API does.
 */
import { ApiError } from '../api-error';
import {
	actionsFromRegistry,
	actionStateFromBody,
	countFromBody,
	requestFromRow,
	type SupportCountFilter,
	type SupportOpsClient,
	type SupportRequest
} from '../support-ops';

export interface FakeSupportOpsOptions {
	/** Approval requests on the wire; defaults to `sampleApprovalRows()`. */
	rows?: Record<string, unknown>[];
	/** Active accounts that match, before rounding: in all, and of these already not active. */
	count?: (filter: SupportCountFilter) => { matched: number; blocked: number };
	delay?: number;
	failOn?: Partial<Record<keyof SupportOpsClient, 403 | 404 | 409 | 500>>;
	/** These calls never answer (to show loading). */
	hang?: (keyof SupportOpsClient)[];
	/** Every preview's conditions, in order. */
	onpreview?: (action: string, filter: SupportCountFilter) => void;
}

export const SUPPORT_NOW = Date.UTC(2026, 10, 27, 9, 0, 0);
const HOUR = 3_600_000;
const MIN_COUNT = 10;

const REGISTRY = {
	resources: [
		{
			resource: 'User',
			minCount: MIN_COUNT,
			actions: {
				suspend: { destructive: false, approvalRequired: true, implemented: true },
				delete: { destructive: true, approvalRequired: true, implemented: false },
				revoke_sessions: { destructive: false, approvalRequired: true, implemented: false },
				resync_profile: { destructive: false, approvalRequired: true, implemented: false }
			}
		}
	]
};

function row(
	n: number,
	status: string,
	requester: string,
	accounts: number | null,
	reason: string,
	more: { caseId?: string; approver?: string; ago: number; surface?: string }
): Record<string, unknown> {
	return {
		public_request_id: `apr_${n}`,
		request_surface: more.surface ?? 'support_ops',
		requested_action: 'support_action.suspend',
		status,
		requester_subject_id: requester,
		reason_note: reason,
		ticket_reference: more.caseId ? { system: 'support_case', id: more.caseId } : null,
		scope_json: {
			attributes: {
				support_action_id: `sact_${n}`,
				counts: { actionable_count: accounts, min_count: MIN_COUNT }
			}
		},
		approvals: [
			{ status: more.approver ? 'approved' : 'pending', subject_id: more.approver ?? null }
		],
		requested_at: SUPPORT_NOW - more.ago * HOUR,
		// Long after any real clock, so a pending sample stays pending.
		expires_at: status === 'pending' ? Date.UTC(2099, 0, 1) : SUPPORT_NOW - more.ago * HOUR + HOUR
	};
}

/** Newest first, with one request of another feature that the page must leave out. */
export function sampleApprovalRows(): Record<string, unknown>[] {
	return [
		row(4, 'pending', 'adm_3', 128, 'Sign-ups from a leaked invitation', {
			caseId: 'CASE-1042',
			ago: 2
		}),
		row(9, 'pending', 'adm_1', null, 'Another feature', { ago: 3, surface: 'operational_logs' }),
		row(3, 'approved', 'adm_3', 46, 'Trial accounts past their end', {
			caseId: 'CASE-1017',
			approver: 'adm_1',
			ago: 50
		}),
		row(2, 'denied', 'adm_elsewhere', 310, 'Unverified addresses', { ago: 120 })
	];
}

const STATES: Record<string, Record<string, unknown>> = {
	sact_4: { status: 'approval_required', result_summary: {}, updated_at: SUPPORT_NOW - 2 * HOUR },
	sact_3: {
		status: 'completed',
		result_summary: { succeeded_count: 46, failed_count: 0 },
		updated_at: SUPPORT_NOW - 49 * HOUR
	},
	sact_2: { status: 'approval_required', result_summary: {}, updated_at: SUPPORT_NOW - 120 * HOUR }
};

/** As the API: a small count is hidden, and with it one it could be worked out from. */
function redacted(matched: number, blocked: number) {
	const actionable = matched - blocked;
	const low = (value: number) => value > 0 && value < MIN_COUNT;
	const shown = (value: number) => Math.floor(value / MIN_COUNT) * MIN_COUNT;
	const matchedHidden =
		low(matched) || (low(actionable) && blocked > 0) || (low(blocked) && actionable > 0);
	return {
		matched_count: matchedHidden ? null : shown(matched),
		actionable_count: low(actionable) ? null : shown(actionable),
		blocked_count: low(blocked) ? null : shown(blocked),
		privacy: { count_precision: MIN_COUNT }
	};
}

export function fakeSupportOps(options: FakeSupportOpsOptions = {}): SupportOpsClient {
	async function answer<T>(call: keyof SupportOpsClient, value: () => T): Promise<T> {
		if (options.hang?.includes(call)) return new Promise<T>(() => {});
		if (options.delay) await new Promise((resolve) => setTimeout(resolve, options.delay));
		const status = options.failOn?.[call];
		if (status) {
			throw new ApiError(status, status === 409 ? 'count_unverified' : 'refused', 'Refused');
		}
		return value();
	}
	return {
		registry: () => answer('registry', () => actionsFromRegistry(REGISTRY)),
		preview: (action, filter) =>
			answer('preview', () => {
				options.onpreview?.(action, filter);
				const { matched, blocked } = options.count?.(filter) ?? { matched: 1284, blocked: 24 };
				return countFromBody(redacted(matched, blocked));
			}),
		requests: () =>
			answer('requests', () =>
				(options.rows ?? sampleApprovalRows())
					.map(requestFromRow)
					.filter((request): request is SupportRequest => request !== null)
			),
		action: (actionId) =>
			answer('action', () => {
				const state = STATES[actionId];
				if (!state) throw new ApiError(404, 'not_found', 'Action not found');
				return actionStateFromBody(state);
			})
	};
}
