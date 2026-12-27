<script lang="ts" module>
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, waitFor, within } from 'storybook/test';
	import { fakeAdminTeam } from '#lib/api/fake/admin-team-fake.js';
	import {
		APPROVALS_NOW,
		approvalStepRow,
		fakeApprovals,
		stepUpRow,
		supportRow
	} from '#lib/api/fake/approvals-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import ApprovalQueuePage from './ApprovalQueuePage.svelte';

	const all = { read: true, decide: true, cancel: true, revoke: true, admins: true, agents: true };

	const approvedStep = (over = {}) =>
		approvalStepRow({
			status: 'approved',
			subject_id: 'adm_2',
			relation_type: 'escalation',
			decided_at: APPROVALS_NOW,
			...over
		});
	/** Approved each time: still usable, not used in time, and used. */
	const approvedStepUps = [
		stepUpRow(1, {
			status: 'approved',
			reason_note: 'Can still be used',
			approvals: [approvedStep()]
		}),
		stepUpRow(
			2,
			{ status: 'approved', reason_note: 'Not used in time', approvals: [approvedStep()] },
			{ status: 'expired', use_before: APPROVALS_NOW }
		),
		stepUpRow(3, {
			status: 'approved',
			reason_note: 'Already used',
			approvals: [approvedStep({ used_at: APPROVALS_NOW })]
		})
	];

	const { Story } = defineMeta({
		component: ApprovalQueuePage,
		parameters: { layout: 'fullscreen' },
		args: {
			client: fakeApprovals(),
			access: all,
			tenants: [
				{ id: 'acme', name: 'Acme' },
				{ id: 'globex', name: 'Globex' }
			],
			currentTenantId: 'acme',
			teamOf: () => fakeAdminTeam(),
			onopen: fn()
		}
	});
</script>

<!-- Requests of every tenant: waiting ones first, the next to run out on top. -->
<Story
	name="Loaded"
	play={async ({ canvas, userEvent, args }) => {
		const waiting = within(await canvas.findByRole('table', { name: 'Waiting for a decision' }));
		await expect(waiting.getAllByRole('row')).toHaveLength(5);
		// Ran out while it waited: closed here, though the API still says pending.
		const closed = within(canvas.getByRole('table', { name: 'Closed requests' }));
		await expect(closed.getByText('Nobody answered')).toBeVisible();
		await expect((await waiting.findAllByText('Mina Kato')).length).toBeGreaterThan(0);
		await userEvent.click(waiting.getByText('Sign-ups from a leaked invitation'));
		await expect(args.onopen).toHaveBeenCalledWith(expect.objectContaining({ id: 'apr_1' }));
	}}
/>

<!-- Narrowed to one kind, then to one state. -->
<Story
	name="Filtered"
	play={async ({ canvas, userEvent }) => {
		await canvas.findByRole('table', { name: 'Closed requests' });
		await userEvent.selectOptions(canvas.getByLabelText('Kind'), 'support_ops');
		await waitFor(() => expect(canvas.queryByText('Unclear purpose')).toBeNull());
		await userEvent.selectOptions(canvas.getByLabelText('State'), 'approved');
		await expect(canvas.getByText('Trial accounts past their end')).toBeVisible();
		await expect(canvas.queryByRole('table', { name: 'Waiting for a decision' })).toBeNull();
	}}
/>

<Story name="Empty" args={{ client: fakeApprovals({ rows: [] }) }} />

<!-- One tenant did not answer: it is named and the others are shown. -->
<Story
	name="One tenant unread"
	args={{ client: fakeApprovals({ unreadableTenant: 'globex' }) }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(/could not be read: Globex/)).toBeVisible();
	}}
/>

<Story name="Loading" args={{ client: fakeApprovals({ hang: ['list'] }) }} />

<Story
	name="Load failed"
	args={{ client: fakeApprovals({ failOn: { list: 500 } }) }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByRole('button', { name: 'Try again' })).toBeVisible();
	}}
/>

<Story name="No access" args={{ access: { ...all, read: false } }} />

<!-- Requests for two-person approval are a kind of their own. -->
<Story
	name="Two-person approval requests"
	args={{ client: fakeApprovals({ rows: [stepUpRow(1), supportRow(2)] }) }}
	play={async ({ canvas, userEvent }) => {
		await canvas.findByText('The new portal goes live today');
		await userEvent.selectOptions(canvas.getByLabelText('Kind'), 'admin_step_up');
		await waitFor(() => expect(canvas.queryByText(/leaked invitation/)).toBeNull());
		await expect(canvas.getByText(t('stepUp.op.client.trust.activate'))).toBeVisible();
	}}
/>

<!-- An approval can be used for a while only: then it has expired, and once used it is over. -->
<Story
	name="Two-person approvals used or run out"
	args={{ client: fakeApprovals({ rows: approvedStepUps }) }}
	play={async ({ canvas, userEvent }) => {
		const stateOf = async (reason: string, state: string) =>
			expect(
				within((await canvas.findByText(reason)).closest('tr')!).getByText(state)
			).toBeVisible();
		await stateOf('Can still be used', 'Approved');
		await stateOf('Not used in time', 'Expired');
		await stateOf('Already used', 'Used');
		const filter = canvas.getByLabelText('State');
		await userEvent.selectOptions(filter, 'used');
		await waitFor(() => expect(canvas.queryByText('Can still be used')).toBeNull());
		await expect(canvas.getByText('Already used')).toBeVisible();
		await userEvent.selectOptions(filter, 'approved');
		await expect(await canvas.findByText('Can still be used')).toBeVisible();
		await expect(canvas.queryByText('Not used in time')).toBeNull();
		await expect(canvas.queryByText('Already used')).toBeNull();
	}}
/>
