import { describe, expect, it } from 'vitest';
import { ApiError, ConflictError } from '#lib/api/api-error.js';
import { approvalFromRow } from '#lib/api/approvals.js';
import {
	APPROVALS_NOW as NOW,
	approvalRow,
	approvalStepRow,
	stepUpRow,
	supportRow
} from '#lib/api/fake/approvals-fake.js';
import { t } from '#lib/i18n/i18n.svelte.js';
import {
	actionName,
	effectText,
	agentElevationId,
	approvalChoice,
	approvalsAccess,
	canCancel,
	shownStatus,
	canEndGrant,
	EXPIRY_TOLERANCE_MS,
	isOpen,
	decisionBasis,
	grantStatus,
	isWaiting,
	queueStatus,
	refusalText,
	rejectionStep,
	requestHref,
	selectorLines,
	unseenPart,
	usesGrant
} from './approvals-model';

const request = (over = {}) => approvalFromRow(approvalRow(1, over));
const support = (over = {}) => approvalFromRow(supportRow(1, over));

describe('approvals model', () => {
	it('gives nothing without the read permission', () => {
		const access = approvalsAccess({
			platform: true,
			roles: [],
			permissions: ['admin:approvals:approve', 'admin:agent:use']
		});
		expect(access).toMatchObject({ read: false, decide: false, agents: true });
	});

	it('counts a request that ran out as closed, though the API says pending', () => {
		expect(isWaiting(request(), NOW)).toBe(true);
		expect(isWaiting(request({ expires_at: NOW }), NOW)).toBe(false);
		const gone = request({ expires_at: NOW - EXPIRY_TOLERANCE_MS });
		expect(rejectionStep(gone, 'adm_1', NOW)).toBeNull();
	});

	it('keeps the actions for a while past the deadline, though it reads expired', () => {
		const late = request({ expires_at: NOW - EXPIRY_TOLERANCE_MS + 1 });
		expect(isWaiting(late, NOW)).toBe(false);
		expect(isOpen(late, NOW)).toBe(true);
		expect(rejectionStep(late, 'adm_1', NOW)?.id).toBe('step_1');
		expect(approvalChoice(late, 'adm_1', NOW, false)).toHaveProperty('step');
		expect(canCancel(late, NOW)).toBe(true);
		const grant = {
			id: 'elg_1',
			status: 'active',
			actorType: 'admin_user',
			actorId: 'adm_1',
			resourceClass: 'x',
			issuedAt: NOW,
			expiresAt: NOW,
			revokedAt: null
		};
		expect(canEndGrant(grant, NOW + EXPIRY_TOLERANCE_MS - 1)).toBe(true);
		expect(canEndGrant(grant, NOW + EXPIRY_TOLERANCE_MS)).toBe(false);
		expect(canEndGrant({ ...grant, status: 'revoked' }, NOW)).toBe(false);
	});

	it('finds the step an administrator can approve, or says why there is none', () => {
		expect(approvalChoice(request(), 'adm_1', NOW, false)).toMatchObject({
			step: { id: 'step_1' }
		});
		expect(approvalChoice(request(), 'adm_3', NOW, true)).toEqual({ blocked: 'own' });
		const named = request({ approvals: [approvalStepRow({ subject_id: 'adm_2' })] });
		expect(approvalChoice(named, 'adm_1', NOW, false)).toEqual({ blocked: 'notApprover' });
		expect(approvalChoice(named, 'adm_2', NOW, false)).toHaveProperty('step');
		const owner = request({
			approvals: [approvalStepRow({ side: 'customer_data_owner', subject_type: 'end_user' })]
		});
		expect(approvalChoice(owner, 'adm_1', NOW, false)).toEqual({ blocked: 'notApprover' });
		expect(approvalChoice(request({ status: 'denied' }), 'adm_1', NOW, false)).toEqual({
			blocked: 'closed'
		});
	});

	it('gives each step to another administrator', () => {
		const two = request({
			approvals: [
				approvalStepRow({ id: 'step_1' }),
				approvalStepRow({ id: 'step_2', subject_id: 'adm_1' })
			]
		});
		// The step that names them, not the one anybody could take.
		expect(approvalChoice(two, 'adm_1', NOW, false)).toMatchObject({ step: { id: 'step_2' } });
		expect(approvalChoice(two, 'adm_2', NOW, false)).toMatchObject({ step: { id: 'step_1' } });
		const half = request({
			status: 'partially_approved',
			approvals: [
				approvalStepRow({ id: 'step_1', status: 'approved', subject_id: 'adm_1' }),
				approvalStepRow({ id: 'step_2' })
			]
		});
		expect(approvalChoice(half, 'adm_1', NOW, false)).toEqual({ blocked: 'alreadyApproved' });
		expect(approvalChoice(half, 'adm_2', NOW, false)).toMatchObject({ step: { id: 'step_2' } });
	});

	it('lets the requester approve a support operation only where the tenant allows it', () => {
		expect(approvalChoice(support(), 'adm_3', NOW, false)).toEqual({ blocked: 'own' });
		expect(approvalChoice(support(), 'adm_3', NOW, true)).toHaveProperty('step');
	});

	it('lets anyone who decides reject, the requester too', () => {
		expect(rejectionStep(request(), 'adm_3', NOW)?.id).toBe('step_1');
	});

	it('cancels what waits or can still be used', () => {
		expect(canCancel(request(), NOW)).toBe(true);
		expect(canCancel(request({ status: 'approved', expires_at: NOW + 1 }), NOW)).toBe(true);
		const gone = { status: 'approved', expires_at: NOW - EXPIRY_TOLERANCE_MS };
		expect(canCancel(request(gone), NOW)).toBe(false);
		expect(canCancel(request({ status: 'denied' }), NOW)).toBe(false);
	});

	it('notices a change in what is approved', () => {
		const shown = decisionBasis(support());
		expect(decisionBasis(support())).toBe(shown);
		expect(decisionBasis(support({ status: 'denied' }))).not.toBe(shown);
		const scope = { ...(supportRow(1).scope_json as object), resource_ids: ['coh_other'] };
		expect(decisionBasis(support({ scope_json: scope }))).not.toBe(shown);
	});

	it('reads the conditions a support operation chose its accounts by', () => {
		expect(selectorLines(support())).toEqual([
			'created_at gte 2025-12-01T00:00:00.000Z',
			'email_verified eq false'
		]);
		const scoped = (selector: unknown) => {
			const scope = supportRow(1).scope_json as { attributes: object };
			return support({ scope_json: { ...scope, attributes: { ...scope.attributes, selector } } });
		};
		expect(selectorLines(scoped({}))).toEqual([]);
		expect(selectorLines(scoped(undefined))).toBeNull();
		expect(
			selectorLines(scoped({ field: 'status', op: 'in', value: ['locked', 'suspended'] }))
		).toEqual(['status in locked, suspended']);
		expect(selectorLines(scoped({ field: 'updated_at', op: 'exists' }))).toEqual([
			'updated_at exists'
		]);
		expect(
			selectorLines(scoped({ field: 'created_at', op: 'gte', value: 1767225600000.5 }))
		).toEqual(['created_at gte 1767225600000.5']);
		// A choice between conditions is not flattened into "all of them".
		const either = { any: [{ field: 'status', op: 'eq', value: 'locked' }] };
		expect(selectorLines(scoped(either))).toEqual([JSON.stringify(either)]);
	});

	it('says what the API does not show', () => {
		expect(unseenPart(support())).toBe('apv.unseen.support_ops.accounts');
		const before = { ...(supportRow(1).scope_json as object), attributes: { selector_hash: 'x' } };
		expect(unseenPart(support({ scope_json: before }))).toBe('apv.unseen.support_ops');
		expect(unseenPart(request({ request_surface: 'agent_mcp' }))).toBe('apv.unseen.agent_mcp');
		expect(unseenPart(request({ scope_json: { attributes: { body_hash: 'x' } } }))).toBe(
			'apv.unseen.hash'
		);
		expect(unseenPart(request())).toBeNull();
	});

	it('reads the state of a grant from its end too', () => {
		const grant = {
			id: 'elg_1',
			status: 'active',
			actorType: 'admin_user',
			actorId: 'adm_1',
			resourceClass: 'x',
			issuedAt: NOW,
			expiresAt: NOW + 1,
			revokedAt: null
		};
		expect(grantStatus(grant, NOW)).toBe('active');
		expect(grantStatus(grant, NOW + 1)).toBe('expired');
		expect(grantStatus({ ...grant, status: 'revoked' }, NOW)).toBe('revoked');
		expect(usesGrant(support())).toBe(false);
		expect(usesGrant(request())).toBe(true);
	});

	it('finds the ID in what an agent handed over', () => {
		expect(agentElevationId(' ael_1-a ')).toBe('ael_1-a');
		expect(agentElevationId('https://a.example/admin/agent-access/elevations/ael_1')).toBe('ael_1');
		expect(agentElevationId('apr_1')).toBeNull();
		expect(agentElevationId('ael_1/../x')).toBeNull();
	});

	it('names the tenant in the link to a request', () => {
		expect(requestHref({ id: 'apr_1', tenantId: 'a&b' })).toBe(
			'/admin/platform/approvals/queue/apr_1?tenant=a%26b'
		);
	});

	it('gives the reason of a refusal, in the words of the API where it has no other', () => {
		const conflict = (error: string) => new ConflictError('Said by the API', { error });
		expect(refusalText(conflict('approval_request_expired'))).toBe(t('apv.error.expired'));
		expect(refusalText(conflict('something_else'))).toContain('Said by the API');
		expect(refusalText(new ApiError(500, 'server_error', 'Internal'))).toBe(t('apv.error.unknown'));
	});
});

describe('an L3 (two-person approval) request', () => {
	const request = (stepUp: Record<string, unknown> = {}) =>
		approvalFromRow(stepUpRow(1, {}, stepUp));
	const now = Date.UTC(2026, 11, 20);

	it('is decided only by another admin the API says may', () => {
		expect(approvalChoice(request(), 'adm_1', now, true)).toHaveProperty('step');
		expect(rejectionStep(request(), 'adm_1', now)).not.toBeNull();
		for (const reason of ['self', 'rank', 'scope', 'permission', 'second_factor']) {
			const refused = request({ can_approve: false, refusal_reason: reason });
			expect(refused.stepUp?.refusalReason).toBe(reason);
			expect(approvalChoice(refused, 'adm_1', now, true)).toEqual({ blocked: 'notEligible' });
			expect(rejectionStep(refused, 'adm_1', now)).toBeNull();
		}
		// The operator, whom the row names as requester.
		expect(approvalChoice(request(), 'adm_3', now, true)).toEqual({ blocked: 'own' });
		expect(rejectionStep(request(), 'adm_3', now)).toBeNull();
	});

	it('shows no kind of approval for a rejection, and ends nothing once used', () => {
		const decided = (status: string, over: Record<string, unknown>) =>
			approvalFromRow(
				stepUpRow(1, {
					status,
					approvals: [approvalStepRow({ status, relation_type: 'peer', ...over })]
				})
			);
		expect(decided('denied', {}).steps[0]).not.toHaveProperty('form');
		expect(decided('approved', {}).steps[0]?.form).toBe('peer');
		expect(canCancel(decided('approved', {}), now)).toBe(true);
		expect(canCancel(decided('approved', { used_at: now }), now)).toBe(false);
	});

	it('reads where the approval stands and until when it can be used', () => {
		expect(request({ status: 'approved', use_before: now }).stepUp).toMatchObject({
			status: 'approved',
			useBefore: now
		});
		const unknown = request({ status: 'later', use_before: 'soon' }).stepUp;
		expect(unknown?.status).toBeUndefined();
		expect(unknown?.useBefore).toBeNull();
	});

	it('goes by the approval’s use window, not the request’s deadline', () => {
		// The row's own deadline is far off throughout.
		const standing = (status: string, useBefore: number | null = null) =>
			approvalFromRow(stepUpRow(1, { status: 'approved' }, { status, use_before: useBefore }));
		const usable = standing('approved', now + 1);
		expect(shownStatus(usable, now)).toBe('approved');
		expect(canCancel(usable, now)).toBe(true);
		for (const status of ['expired', 'used', 'cancelled', 'denied']) {
			expect(canCancel(standing(status), now)).toBe(false);
		}
		expect(shownStatus(standing('expired'), now)).toBe('expired');
		expect(shownStatus(standing('used'), now)).toBe('approved');
		// Run out since it was read.
		expect(shownStatus(usable, now + 1)).toBe('expired');
		expect(canCancel(usable, now + 1 + EXPIRY_TOLERANCE_MS)).toBe(false);
		expect(canCancel(request(), now)).toBe(true);
	});

	it('stands in the queue as the list says, a used approval as used', () => {
		const listed = (standing: unknown, over: Record<string, unknown> = {}) =>
			approvalFromRow({ ...stepUpRow(1, { status: 'approved', ...over }), step_up: standing });
		const usable = listed({ status: 'approved', use_before: now + 1 });
		expect(usable.stepUp).toBeUndefined();
		expect(queueStatus(usable, now)).toBe('approved');
		expect(queueStatus(usable, now + 1)).toBe('expired');
		expect(queueStatus(listed({ status: 'expired', use_before: now }), now)).toBe('expired');
		expect(queueStatus(listed({ status: 'used', use_before: now }), now)).toBe('used');
		// Left out by the API: the request's own state, and its use where the step has it.
		expect(queueStatus(listed(undefined), now)).toBe('approved');
		const used = { approvals: [approvalStepRow({ status: 'approved', used_at: now })] };
		expect(queueStatus(listed(undefined, used), now)).toBe('used');
		expect(queueStatus(approvalFromRow(approvalRow(1, { status: 'denied' })), now)).toBe('denied');
	});

	it('keeps the request’s own state for other surfaces', () => {
		const other = approvalFromRow(approvalRow(1, { status: 'approved' }));
		expect(shownStatus(other, now)).toBe('approved');
		expect(canCancel(other, now)).toBe(true);
	});

	it('gives no temporary access and says what approving does', () => {
		expect(usesGrant(request())).toBe(false);
		expect(unseenPart(request())).toBeNull();
		expect(effectText(request())).toBe(t('apv.effect.admin_step_up'));
		expect(actionName('client.trust.activate')).toBe(t('stepUp.op.client.trust.activate'));
	});

	it('explains why the API refused the decision', () => {
		const error = new ApiError(403, 'step_up_approver_not_eligible', 'x', {
			error: 'step_up_approver_not_eligible',
			reason: 'scope'
		});
		expect(refusalText(error)).toBe(t('apv.stepUp.reason.scope'));
	});
});
