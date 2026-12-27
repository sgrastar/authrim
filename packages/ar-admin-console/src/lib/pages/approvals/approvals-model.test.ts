import { describe, expect, it } from 'vitest';
import { ApiError, ConflictError } from '#lib/api/api-error.js';
import { approvalFromRow } from '#lib/api/approvals.js';
import {
	APPROVALS_NOW as NOW,
	approvalRow,
	approvalStepRow,
	supportRow
} from '#lib/api/fake/approvals-fake.js';
import { t } from '#lib/i18n/i18n.svelte.js';
import {
	agentElevationId,
	approvalChoice,
	approvalsAccess,
	canCancel,
	canEndGrant,
	EXPIRY_TOLERANCE_MS,
	isOpen,
	decisionBasis,
	grantStatus,
	isWaiting,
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
