<script lang="ts" module>
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, screen, waitFor, within } from 'storybook/test';
	import { fakeAdminTeam } from '#lib/api/fake/admin-team-fake.js';
	import { fakeApprovals } from '#lib/api/fake/approvals-fake.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import ElevationsPage from './ElevationsPage.svelte';

	const all = { read: true, decide: true, cancel: true, revoke: true, admins: true, agents: true };
	const onsend = fn();

	const { Story } = defineMeta({
		component: ElevationsPage,
		parameters: { layout: 'fullscreen' },
		beforeEach: () => {
			onsend.mockClear();
			return () => toast.dismissAll();
		},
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

{#snippet template(args: Parameters<typeof ElevationsPage>[1])}
	<ElevationsPage {...args} />
	<Toaster />
{/snippet}

<!-- A support operation goes by its approval, so ending its access is not offered here. -->
<Story
	name="Loaded"
	{template}
	play={async ({ canvas }) => {
		await expect(await canvas.findAllByRole('button', { name: 'End access' })).toHaveLength(1);
		await expect(canvas.getByText(/open the request and withdraw the approval/)).toBeVisible();
	}}
/>

<Story
	name="End access"
	{template}
	args={{ client: fakeApprovals({ onsend }) }}
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole('button', { name: 'End access' }));
		const dialog = within(await screen.findByRole('dialog'));
		await userEvent.click(dialog.getByRole('button', { name: 'End access' }));
		await waitFor(() => expect(onsend).toHaveBeenCalledWith('revoked', 'elg_5', ''));
		await expect(await canvas.findByText('Ended early')).toBeVisible();
	}}
/>

<!-- What one's own agent asked, opened by its link and approved. -->
<Story
	name="Agent confirmation"
	{template}
	args={{ client: fakeApprovals({ onsend }) }}
	play={async ({ canvas, userEvent }) => {
		await userEvent.type(
			await canvas.findByLabelText('Confirmation ID or link'),
			'https://console.example/admin/agent-access/elevations/ael_1'
		);
		await userEvent.click(canvas.getByRole('button', { name: 'Show it' }));
		await userEvent.click(await canvas.findByRole('button', { name: 'Approve' }));
		const dialog = within(await screen.findByRole('dialog'));
		await userEvent.click(dialog.getByRole('button', { name: 'Approve' }));
		await waitFor(() => expect(onsend).toHaveBeenCalledWith('approved', 'ael_1'));
	}}
/>

<Story
	name="Agent confirmation not found"
	{template}
	play={async ({ canvas, userEvent }) => {
		const field = await canvas.findByLabelText('Confirmation ID or link');
		await userEvent.type(field, 'wrong');
		await userEvent.click(canvas.getByRole('button', { name: 'Show it' }));
		await expect(await canvas.findByText(/starts with ael_/)).toBeVisible();
		await userEvent.clear(field);
		await userEvent.type(field, 'ael_none');
		await userEvent.click(canvas.getByRole('button', { name: 'Show it' }));
		await expect(await canvas.findByText(/This confirmation could not be found/)).toBeVisible();
	}}
/>

<Story name="Empty" {template} args={{ client: fakeApprovals({ rows: [] }) }} />
<Story name="Loading" {template} args={{ client: fakeApprovals({ hang: ['list'] }) }} />
<Story name="Load failed" {template} args={{ client: fakeApprovals({ failOn: { list: 500 } }) }} />
<!-- Without the approval permission only one's own agents remain. -->
<Story name="Agents only" {template} args={{ access: { ...all, read: false } }} />
<Story name="No access" {template} args={{ access: { ...all, read: false, agents: false } }} />
