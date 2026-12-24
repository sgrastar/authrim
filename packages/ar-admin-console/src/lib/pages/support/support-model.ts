/** What the support actions page may show, and how it names what the API answers. */
import { hasPermission, type AdminAccess } from '#lib/access/access.js';
import {
	APPROVAL_STATUSES,
	type ApprovalStatus,
	type SupportCountFilter,
	type SupportRequest
} from '#lib/api/support-ops.js';
import { hasMessage, type MessageKey } from '#lib/i18n/i18n.svelte.js';
import { isReversed, resolveRange, type DateRange } from '#lib/ui/patterns/date-range.js';

type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

/**
 * What the API lets this admin read. Each path is checked twice there: a rule for the whole of
 * `/support-ops` (reading: the registry's permission; any POST, counting included: the permission
 * to request actions), then the route's own.
 */
export function supportAccess(who: AdminAccess) {
	const registry = hasPermission(who, 'admin:support_ops:registry:read');
	return {
		registry,
		count:
			registry &&
			hasPermission(who, 'admin:support_ops:actions:request') &&
			hasPermission(who, 'admin:support_ops:cohorts:preview'),
		requests: hasPermission(who, 'admin:approvals:read'),
		result: registry && hasPermission(who, 'admin:support_ops:actions:read'),
		admins: hasPermission(who, 'admin:admin_users:read')
	};
}

export type EmailChoice = '' | 'yes' | 'no';

/** The conditions as the API takes them; null when the period ends before it starts. */
export function filterOf(
	created: DateRange,
	email: EmailChoice,
	now = new Date()
): SupportCountFilter | null {
	if (isReversed(created)) return null;
	const { from, to } = resolveRange(created, now);
	return {
		...(from ? { createdFrom: from.getTime() } : {}),
		...(to ? { createdTo: to.getTime() } : {}),
		...(email ? { emailVerified: email === 'yes' } : {})
	};
}

/** What a count rounded down to `precision` stands for; null when it is hidden. */
export function countRange(
	value: number | null,
	precision: number
): { from: number; to: number } | null {
	if (value === null) return null;
	return { from: value, to: value === 0 ? 0 : value + Math.max(1, precision) - 1 };
}

export const actionLabel = (action: string): MessageKey | null =>
	hasMessage(`sop.action.${action}`) ? (`sop.action.${action}` as MessageKey) : null;
export const actionEffect = (action: string): MessageKey | null =>
	hasMessage(`sop.action.${action}.desc`) ? (`sop.action.${action}.desc` as MessageKey) : null;
export const stateLabel = (status: string): MessageKey | null =>
	hasMessage(`sop.state.${status}`) ? (`sop.state.${status}` as MessageKey) : null;

export const APPROVAL_TONE: Record<ApprovalStatus, Tone> = {
	pending: 'warning',
	partially_approved: 'warning',
	approved: 'success',
	denied: 'danger',
	expired: 'neutral',
	cancelled: 'neutral'
};

/** Where the approval stands; the API leaves a request that ran out as `pending`. */
export function approvalStatus(
	request: Pick<SupportRequest, 'status' | 'expiresAt'>,
	now = Date.now()
): ApprovalStatus | null {
	const status = APPROVAL_STATUSES.find((known) => known === request.status);
	if (!status) return null;
	const open = status === 'pending' || status === 'partially_approved';
	return open && request.expiresAt <= now ? 'expired' : status;
}
