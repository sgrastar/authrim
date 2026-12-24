<script lang="ts" module>
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, waitFor, within } from 'storybook/test';
	import { fakeAdminTeam } from '#lib/api/fake/admin-team-fake.js';
	import { fakeApprovals } from '#lib/api/fake/approvals-fake.js';
	import ApprovalQueuePage from './ApprovalQueuePage.svelte';

	const all = { read: true, decide: true, cancel: true, revoke: true, admins: true, agents: true };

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
