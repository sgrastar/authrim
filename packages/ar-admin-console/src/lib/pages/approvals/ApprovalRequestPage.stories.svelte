<script lang="ts" module>
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, screen, waitFor, within } from 'storybook/test';
	import { fakeAdminTeam } from '#lib/api/fake/admin-team-fake.js';
	import {
		approvalRow,
		approvalStepRow,
		FAKE_ADMIN,
		fakeApprovals,
		stepUpRow,
		supportRow
	} from '#lib/api/fake/approvals-fake.js';
	import { createFakeSettings } from '#lib/api/fake/settings-fake.js';
	import { createFakeStepUp } from '#lib/api/fake/step-up-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import StepUpDialog from '#lib/shell/StepUpDialog.svelte';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import ApprovalRequestPage from './ApprovalRequestPage.svelte';

	const all = { read: true, decide: true, cancel: true, revoke: true, admins: true, agents: true };
	const onsend = fn();
	/** One L3 request, as `over` and `stepUp` change it. */
	const l3 = (
		over: Record<string, unknown> = {},
		stepUp: Record<string, unknown> = {},
		options: Parameters<typeof fakeApprovals>[0] = {}
	) => fakeApprovals({ rows: [stepUpRow(1, over, stepUp)], ...options });
	const closed = (status: string, step: Record<string, unknown>) =>
		l3({
			status,
			decided_at: Date.UTC(2026, 11, 20, 9),
			approvals: [approvalStepRow({ status, decided_at: Date.UTC(2026, 11, 20, 9), ...step })]
		});

	const { Story } = defineMeta({
		component: ApprovalRequestPage,
		parameters: { layout: 'fullscreen' },
		beforeEach: () => {
			onsend.mockClear();
			return () => toast.dismissAll();
		},
		args: {
			client: fakeApprovals(),
			team: fakeAdminTeam(),
			settings: createFakeSettings(),
			access: all,
			adminId: FAKE_ADMIN,
			tenant: { id: 'acme', name: 'Acme' },
			requestId: 'apr_1',
			listHref: '#queue',
			grantsHref: '#grants',
			supportHref: '#support'
		}
	});
</script>

{#snippet template(args: Parameters<typeof ApprovalRequestPage>[1])}
	<ApprovalRequestPage {...args} />
	<Toaster />
{/snippet}

<!-- A bulk operation: the page says that neither the accounts nor the conditions are given. -->
<Story
	name="Support operation"
	{template}
	play={async ({ canvas }) => {
		await expect(
			await canvas.findByText('Part of this operation cannot be shown here')
		).toBeVisible();
		await expect(canvas.getByText('Accounts it would change')).toBeVisible();
	}}
/>

<!-- Approving restates the operation and sends the note. -->
<Story
	name="Approve"
	{template}
	args={{ client: fakeApprovals({ onsend }) }}
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole('button', { name: 'Approve' }));
		const dialog = within(await screen.findByRole('dialog'));
		await expect(dialog.getByText('Accounts it would change')).toBeVisible();
		await userEvent.type(dialog.getByLabelText(/Note/), 'Checked with the requester');
		await userEvent.click(dialog.getByRole('button', { name: 'Approve' }));
		await waitFor(() =>
			expect(onsend).toHaveBeenCalledWith('approved', 'apr_1', 'Checked with the requester')
		);
		await expect(
			await canvas.findByRole('button', { name: 'Withdraw the approval' })
		).toBeVisible();
	}}
/>

<Story
	name="Reject"
	{template}
	args={{ client: fakeApprovals({ onsend }) }}
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole('button', { name: 'Reject' }));
		const dialog = within(await screen.findByRole('dialog'));
		await userEvent.click(dialog.getByRole('button', { name: 'Reject' }));
		await waitFor(() => expect(onsend).toHaveBeenCalledWith('denied', 'apr_1', ''));
		await waitFor(() => expect(canvas.queryByRole('button', { name: 'Approve' })).toBeNull());
	}}
/>

<!-- Someone else decided meanwhile: nothing is sent and the current state is shown. -->
<Story
	name="Changed meanwhile"
	{template}
	args={{
		client: fakeApprovals({ onsend, beforeReread: (row) => (row.status = 'denied') })
	}}
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole('button', { name: 'Approve' }));
		const dialog = within(await screen.findByRole('dialog'));
		await userEvent.click(dialog.getByRole('button', { name: 'Approve' }));
		await expect(await canvas.findByText(/changed after it was shown/)).toBeVisible();
		await expect(onsend).not.toHaveBeenCalled();
	}}
/>

<!-- One's own request can be rejected or cancelled, not approved. -->
<Story
	name="Own request"
	{template}
	args={{ requestId: 'apr_3' }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(/You cannot approve your own request/)).toBeVisible();
		await expect(canvas.queryByRole('button', { name: 'Approve' })).toBeNull();
		await expect(canvas.getByRole('button', { name: 'Reject' })).toBeVisible();
	}}
/>

<!-- The tenant does not let support operations be approved by who asked: the setting is linked. -->
<Story
	name="Own support operation"
	{template}
	args={{
		client: fakeApprovals({ rows: [supportRow(1, { requester_subject_id: FAKE_ADMIN })] })
	}}
	play={async ({ canvas }) => {
		await expect(
			await canvas.findByRole('link', { name: 'Settings for approving support operations' })
		).toBeVisible();
	}}
/>

<!-- An agent's action, for a named approver who is someone else. -->
<Story
	name="Named approver"
	{template}
	args={{ requestId: 'apr_4', tenant: { id: 'globex', name: 'Globex' } }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(/Only the named approvers/)).toBeVisible();
		await expect(await canvas.findByText('Ken Ito')).toBeVisible();
	}}
/>

<!-- Approved in part: one approver has decided, another is still needed. -->
<Story
	name="Partially approved"
	{template}
	args={{
		requestId: 'apr_2',
		client: fakeApprovals({
			rows: [
				approvalRow(2, {
					status: 'partially_approved',
					approvals: [
						approvalStepRow({
							status: 'approved',
							subject_id: 'adm_2',
							decided_at: Date.UTC(2026, 11, 20),
							reason_note: 'Fine for me'
						}),
						approvalStepRow({ id: 'step_2' })
					]
				})
			]
		})
	}}
/>

<!-- Ran out while it waited: no decision is offered. -->
<Story
	name="Expired"
	{template}
	args={{ requestId: 'apr_8' }}
	play={async ({ canvas }) => {
		await expect((await canvas.findAllByText('Expired')).length).toBeGreaterThan(0);
		await expect(canvas.queryByRole('button', { name: 'Reject' })).toBeNull();
	}}
/>

<!-- Just past the deadline: the decision is still offered, and the server has the last word. -->
<Story
	name="Just past the deadline"
	{template}
	args={{
		requestId: 'apr_2',
		client: fakeApprovals({ rows: [approvalRow(2, { expires_at: Date.now() - 1_000 })] })
	}}
	play={async ({ canvas, userEvent }) => {
		await expect(await canvas.findByText(/This may have expired/)).toBeVisible();
		await userEvent.click(canvas.getByRole('button', { name: 'Approve' }));
		const dialog = within(await screen.findByRole('dialog'));
		await userEvent.click(dialog.getByRole('button', { name: 'Approve' }));
		await expect(await dialog.findByText('This request has expired.')).toBeVisible();
	}}
/>

<!-- The API refuses: the dialog stays with the reason. -->
<Story
	name="Refused"
	{template}
	args={{ client: fakeApprovals({ failOn: { approve: 500 } }) }}
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole('button', { name: 'Approve' }));
		const dialog = within(await screen.findByRole('dialog'));
		await userEvent.click(dialog.getByRole('button', { name: 'Approve' }));
		await expect(await dialog.findByText(/could not be confirmed/)).toBeVisible();
	}}
/>

<Story
	name="Read only"
	{template}
	args={{ access: { ...all, decide: false, cancel: false } }}
	play={async ({ canvas }) => {
		await expect(
			await canvas.findByText('You are not allowed to decide on requests.')
		).toBeVisible();
	}}
/>

<Story name="Loading" {template} args={{ client: fakeApprovals({ hang: ['get'] }) }} />
<Story name="Not found" {template} args={{ requestId: 'apr_none' }} />
<Story name="Load failed" {template} args={{ client: fakeApprovals({ failOn: { get: 500 } }) }} />

<!-- Two-person approval: the approver's own step-up is asked before the approval is sent. -->
<Story
	name="Two-person approval"
	args={{
		client: l3(
			{},
			{},
			{
				onsend,
				stepUp: createFakeStepUp({ levels: { 'admin_step_up.approval.decide': 'L2' } })
			}
		)
	}}
	play={async ({ canvas, userEvent }) => {
		await expect(await canvas.findByText('Customer portal')).toBeVisible();
		await userEvent.click(canvas.getByRole('button', { name: t('apv.approve') }));
		const dialog = within(await screen.findByRole('dialog'));
		await userEvent.click(dialog.getByRole('button', { name: t('apv.approve') }));
		await userEvent.click(await screen.findByRole('button', { name: t('stepUp.confirm') }));
		await waitFor(() => expect(onsend).toHaveBeenCalledWith('approved', 'apr_1', ''));
		await expect(await canvas.findByText(t('apv.stepUp.outcome'))).toBeVisible();
	}}
>
	{#snippet template(args: Parameters<typeof ApprovalRequestPage>[1])}
		<ApprovalRequestPage {...args} />
		<StepUpDialog />
		<Toaster />
	{/snippet}
</Story>

<Story
	name="L3: rank too low"
	{template}
	args={{ client: l3({}, { can_approve: false, refusal_reason: 'rank' }) }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('apv.stepUp.reason.rank'))).toBeVisible();
		await expect(canvas.queryByRole('button', { name: t('apv.approve') })).toBeNull();
		await expect(canvas.queryByRole('button', { name: t('apv.reject') })).toBeNull();
	}}
/>
<Story
	name="L3: outside the group"
	{template}
	args={{ client: l3({}, { can_approve: false, refusal_reason: 'scope' }) }}
/>
<Story
	name="L3: no permission"
	{template}
	args={{ client: l3({}, { can_approve: false, refusal_reason: 'permission' }) }}
/>
<Story
	name="L3: no second factor"
	{template}
	args={{ client: l3({}, { can_approve: false, refusal_reason: 'second_factor' }) }}
/>
<Story
	name="L3: approved"
	{template}
	args={{ client: closed('approved', { subject_id: 'adm_2', relation_type: 'peer' }) }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('apv.stepUp.useBefore'))).toBeVisible();
		await expect(canvas.getByRole('button', { name: t('apv.cancel.approved') })).toBeVisible();
	}}
/>
<!-- The time to use the approval is over, though the request's own deadline is not. -->
<Story
	name="L3: approval no longer usable"
	{template}
	args={{
		client: l3(
			{
				status: 'approved',
				decided_at: Date.UTC(2026, 11, 20, 9),
				approvals: [approvalStepRow({ status: 'approved', subject_id: 'adm_2' })]
			},
			{ status: 'expired', use_before: Date.UTC(2026, 11, 20, 9, 15) }
		)
	}}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('apv.stepUp.outcome'))).toBeVisible();
		await expect(canvas.getAllByText(t('sop.approval.expired')).length).toBeGreaterThan(0);
		await expect(canvas.queryByRole('button', { name: t('apv.cancel.approved') })).toBeNull();
	}}
/>
<Story
	name="L3: used"
	{template}
	args={{
		client: closed('approved', {
			subject_id: 'adm_2',
			relation_type: 'escalation',
			used_at: Date.UTC(2026, 11, 20, 10)
		})
	}}
/>
<Story
	name="L3: rejected"
	{template}
	args={{ client: closed('denied', { subject_id: 'adm_2', relation_type: 'escalation' }) }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('apv.stepUp.outcome'))).toBeVisible();
		await expect(canvas.queryByText(t('apv.stepUp.formLabel'))).toBeNull();
	}}
/>
<!-- Who asked is told why there is nothing to approve. -->
<Story
	name="L3: own request"
	{template}
	args={{
		client: l3(
			{ requester_subject_id: FAKE_ADMIN },
			{ can_approve: false, form_if_approved: null, refusal_reason: 'self' }
		)
	}}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('apv.stepUp.reason.self'))).toBeVisible();
		await expect(canvas.queryByRole('button', { name: t('apv.approve') })).toBeNull();
		await expect(canvas.queryByRole('button', { name: t('apv.reject') })).toBeNull();
	}}
/>
<Story name="L3: expired" {template} args={{ client: l3({ expires_at: 1 }) }} />
<Story name="L3: cancelled" {template} args={{ client: closed('cancelled', {}) }} />
