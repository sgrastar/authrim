/**
 * In-memory approval requests for Storybook and tests: rows in the Admin API's wire format, read
 * through the same decoding as the HTTP client, and changed by the rules the API applies.
 */
import { ApiError, ConflictError } from '../api-error';
import {
	agentElevationFromBody,
	approvalFromRow,
	APPROVALS_READ,
	type ApprovalsClient
} from '../approvals';

type Row = Record<string, unknown>;

export interface FakeApprovalsOptions {
	/** Requests on the wire; defaults to `sampleApprovals()`. */
	rows?: Row[];
	/** The signed-in administrator, who cannot approve their own request. */
	adminId?: string;
	/** These calls fail with this status. */
	failOn?: Partial<Record<keyof ApprovalsClient, 403 | 404 | 500>>;
	/** Reading this tenant's list fails. */
	unreadableTenant?: string;
	/** These calls never answer (to show loading). */
	hang?: (keyof ApprovalsClient)[];
	/** Every decision sent, in order. */
	onsend?: (call: string, id: string, note?: string) => void;
	/** Runs before a request is read again: someone else acts meanwhile. */
	beforeReread?: (row: Row) => void;
}

export const FAKE_ADMIN = 'adm_1';
export const APPROVALS_NOW = Date.UTC(2026, 11, 20, 9, 0, 0);
const MINUTE = 60_000;
/** Long after any real clock, so what is open in a sample stays open. */
const FAR = Date.UTC(2099, 0, 1);

export function approvalRow(n: number, over: Row = {}): Row {
	const status = (over.status as string) ?? 'pending';
	const open = status === 'pending' || status === 'partially_approved';
	const requestedAt = APPROVALS_NOW - n * 20 * MINUTE;
	const expiresAt = open ? FAR + n * MINUTE : requestedAt + 15 * MINUTE;
	return {
		public_request_id: `apr_${n}`,
		tenant_id: 'acme',
		status,
		investigation_id: `inv_${n}`,
		requester_subject_type: 'admin_user',
		requester_subject_id: 'adm_3',
		target_subject_type: 'service_resource',
		target_subject_id: `log_${n}`,
		request_surface: 'operational_logs',
		requested_action: 'detail_read',
		redaction_level: 'masked',
		reason_code: 'support_case',
		reason_note: 'A customer cannot sign in',
		reference: null,
		ticket_reference: null,
		policy_preset: 'support_case_default',
		scope_json: {
			version: 1,
			surface: 'operational_logs',
			action: 'detail_read',
			tenant_id: 'acme',
			resource_class: 'operational_log_detail',
			resource_ids: [`log_${n}`],
			redaction_level: 'masked'
		},
		requested_at: requestedAt,
		expires_at: expiresAt,
		decided_at: status === 'approved' || status === 'denied' ? requestedAt + 5 * MINUTE : null,
		approvals: [approvalStepRow({ status, expires_at: expiresAt })],
		grants: [],
		...over
	};
}

export function approvalStepRow(over: Row = {}): Row {
	return {
		id: 'step_1',
		side: 'admin_operator',
		subject_type: 'admin_user',
		subject_id: null,
		status: 'pending',
		reason_note: null,
		decided_at: null,
		expires_at: FAR,
		...over
	};
}

const grantRow = (id: string, over: Row = {}): Row => ({
	public_grant_id: id,
	status: 'active',
	actor_subject_type: 'admin_user',
	actor_subject_id: 'adm_3',
	resource_class: 'operational_log_detail',
	issued_at: APPROVALS_NOW,
	expires_at: FAR,
	revoked_at: null,
	...over
});

/** A bulk suspension: the approver is given counts and a hash of the conditions. */
export function supportRow(n: number, over: Row = {}): Row {
	return approvalRow(n, {
		target_subject_type: 'tenant_resource',
		target_subject_id: `coh_${n}`,
		request_surface: 'support_ops',
		requested_action: 'support_action.suspend',
		redaction_level: 'summary_only',
		reason_note: 'Sign-ups from a leaked invitation',
		ticket_reference: { system: 'support_case', id: 'CASE-1042' },
		scope_json: {
			version: 1,
			surface: 'support_ops',
			action: 'support_action.suspend',
			tenant_id: 'acme',
			resource_class: 'support_operation_cohort',
			resource_ids: [`coh_${n}`],
			detail_classes: ['summary'],
			redaction_level: 'summary_only',
			attributes: {
				support_action_id: `sact_${n}`,
				selector: {
					all: [
						{ field: 'created_at', op: 'gte', value: 1_764_547_200_000 },
						{ field: 'email_verified', op: 'eq', value: false }
					]
				},
				selector_hash: 'b1946ac92492d2347c6235b4d2611184',
				counts: { matched_count: 130, actionable_count: 120, blocked_count: null }
			}
		},
		...over
	});
}

export function sampleApprovals(): Row[] {
	return [
		supportRow(1),
		approvalRow(2),
		approvalRow(3, { requester_subject_id: FAKE_ADMIN, reason_note: 'Checking a failed job' }),
		approvalRow(4, {
			tenant_id: 'globex',
			request_surface: 'agent_mcp',
			requested_action: 'admin.clients.update',
			reason_note: 'Update the redirect URI of one application',
			approvals: [approvalStepRow({ subject_id: 'adm_2' })]
		}),
		approvalRow(5, {
			status: 'approved',
			expires_at: FAR,
			reason_note: 'Webhook deliveries fail',
			approvals: [
				approvalStepRow({ status: 'approved', subject_id: 'adm_2', decided_at: APPROVALS_NOW })
			],
			grants: [grantRow('elg_5')]
		}),
		supportRow(6, {
			status: 'approved',
			expires_at: FAR,
			reason_note: 'Trial accounts past their end',
			approvals: [
				approvalStepRow({ status: 'approved', subject_id: 'adm_2', decided_at: APPROVALS_NOW })
			],
			grants: [grantRow('elg_6')]
		}),
		approvalRow(7, { status: 'denied', reason_note: 'Unclear purpose' }),
		// Ran out while it waited: the API still says pending.
		approvalRow(8, {
			status: 'pending',
			expires_at: APPROVALS_NOW - 60 * MINUTE,
			reason_note: 'Nobody answered'
		})
	];
}

const AGENT = {
	id: 'ael_1',
	client_id: 'agent-client',
	tool: 'admin.clients.update',
	title: 'Update an application',
	confirmation_summary: 'Change the redirect URI of “Storefront”',
	risk_level: 'high',
	status: 'pending',
	expires_at: FAR
};

export function fakeApprovals(options: FakeApprovalsOptions = {}): ApprovalsClient {
	const rows = structuredClone(options.rows ?? sampleApprovals());
	const agent = { ...AGENT };
	const adminId = options.adminId ?? FAKE_ADMIN;
	const reads = new Map<string, number>();

	const refuse = (error: string, message: string): never => {
		throw new ConflictError(message, { error, error_description: message });
	};
	async function answer<T>(call: keyof ApprovalsClient, value: () => T): Promise<T> {
		if (options.hang?.includes(call)) return new Promise<T>(() => {});
		const status = options.failOn?.[call];
		if (status) throw new ApiError(status, 'refused', 'Refused');
		return value();
	}
	function find(tenantId: string, id: string): Row {
		const row = rows.find((item) => item.public_request_id === id && item.tenant_id === tenantId);
		if (!row) throw new ApiError(404, 'not_found', 'Not found');
		return row;
	}
	const stepsOf = (row: Row) => row.approvals as Row[];
	const grantsOf = (row: Row) => row.grants as Row[];
	const endGrants = (row: Row) => {
		for (const grant of grantsOf(row)) {
			if (grant.status === 'active')
				Object.assign(grant, { status: 'revoked', revoked_at: Date.now() });
		}
	};

	function decide(tenantId: string, id: string, stepId: string, next: string, note?: string) {
		const row = find(tenantId, id);
		const step = stepsOf(row).find((item) => item.id === stepId);
		if (!step) throw new ApiError(404, 'not_found', 'Not found');
		if (row.status !== 'pending' && row.status !== 'partially_approved')
			refuse('approval_request_not_pending', 'Only pending requests can be decided.');
		if (step.status !== 'pending')
			refuse('approval_step_not_pending', 'Only pending approval steps can be decided.');
		if ((row.expires_at as number) <= Date.now())
			refuse('approval_request_expired', 'The approval request has expired.');
		if (next === 'approved' && row.requester_subject_id === adminId)
			refuse('self_approval_not_allowed', 'Must be approved by a different admin operator.');
		if (next === 'approved' && step.subject_id && step.subject_id !== adminId)
			refuse('approver_mismatch', 'Only the approver of this step can approve it.');
		options.onsend?.(next, id, note);
		Object.assign(step, {
			status: next,
			reason_note: note?.trim() || null,
			decided_at: Date.now(),
			...(next === 'approved' ? { subject_id: adminId } : {})
		});
		const all = stepsOf(row).every((item) => item.status === 'approved');
		row.status = next === 'denied' ? 'denied' : all ? 'approved' : 'partially_approved';
		if (row.status !== 'partially_approved') row.decided_at = Date.now();
		if (row.status === 'approved') {
			grantsOf(row).push(
				grantRow(`elg_new_${id}`, {
					actor_subject_id: row.requester_subject_id,
					expires_at: row.expires_at
				})
			);
		}
		return approvalFromRow(row);
	}

	return {
		list: (tenantId) =>
			answer('list', () => {
				if (tenantId === options.unreadableTenant) throw new ApiError(500, 'failed', 'Failed');
				const requests = rows.filter((row) => row.tenant_id === tenantId).map(approvalFromRow);
				return { requests, cut: requests.length >= APPROVALS_READ };
			}),
		get: (tenantId, id) =>
			answer('get', () => {
				const row = find(tenantId, id);
				const times = reads.get(id) ?? 0;
				reads.set(id, times + 1);
				if (times > 0) options.beforeReread?.(row);
				return approvalFromRow(structuredClone(row));
			}),
		approve: (tenantId, id, stepId, note) =>
			answer('approve', () => decide(tenantId, id, stepId, 'approved', note)),
		reject: (tenantId, id, stepId, note) =>
			answer('reject', () => decide(tenantId, id, stepId, 'denied', note)),
		cancel: (tenantId, id, note) =>
			answer('cancel', () => {
				const row = find(tenantId, id);
				options.onsend?.('cancelled', id, note);
				row.status = 'cancelled';
				for (const step of stepsOf(row)) {
					if (step.status === 'pending' || step.status === 'approved') step.status = 'cancelled';
				}
				endGrants(row);
				return approvalFromRow(row);
			}),
		revokeGrant: (tenantId, id, grantId, note) =>
			answer('revokeGrant', () => {
				const row = find(tenantId, id);
				const grant = grantsOf(row).find((item) => item.public_grant_id === grantId);
				if (!grant) throw new ApiError(404, 'not_found', 'Not found');
				if (grant.status !== 'active')
					refuse('inactive_elevation_grant', 'The selected elevation grant is inactive.');
				options.onsend?.('revoked', grantId, note);
				Object.assign(grant, { status: 'revoked', revoked_at: Date.now() });
				return approvalFromRow(row);
			}),
		agentElevation: (_tenantId, id) =>
			answer('agentElevation', () => {
				if (id !== agent.id) throw new ApiError(404, 'AGENT_ELEVATION_NOT_FOUND', 'Not found');
				return agentElevationFromBody({ elevation: agent });
			}),
		decideAgentElevation: (_tenantId, id, decision) =>
			answer('decideAgentElevation', () => {
				options.onsend?.(decision, id);
				agent.status = decision;
			})
	};
}
