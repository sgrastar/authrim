<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, waitFor, within } from 'storybook/test';
	import { persona } from '#lib/access/personas.js';
	import { createFakeAuthz, sampleGroups, sampleRoles } from '#lib/api/fake/end-user-authz-fake.js';
	import {
		fakeTenantInvitations,
		sampleTenantInvitations
	} from '#lib/api/fake/tenant-invitations-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { waitForSettledToasts } from '#lib/ui/stories/toast-settled.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import SignupInvitationsPage from './SignupInvitationsPage.svelte';

	const { Story } = defineMeta({
		component: SignupInvitationsPage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Users → Invitations (`/admin/users/invitations`, `/api/admin/tenants/{id}/invitations`): the links that let people sign up to the open tenant as end users. Listed with their state, uses and end, narrowed by state (open by default); an open one can be cancelled. A new one can be mailed to an address or left for anyone with the link, give a role or a group, and live up to 30 days; its link is shown once. Making and cancelling need `admin:users:write` and `admin:roles:write`.'
				}
			}
		}
	});

	const oncreate = fn();
	const role = sampleRoles()[0];
	const group = sampleGroups()[0];
	const sample = () =>
		sampleTenantInvitations().map((item) =>
			item.id === 'ti_1' ? { ...item, roleId: role.id, groupId: group.id } : item
		);
	const roleName = role.display_name ?? role.name;
</script>

<Story
	name="Loaded"
	play={async ({ canvas, userEvent }) => {
		await canvas.findByText('riku.abe@example.com');
		await canvas.findByText(roleName);
		await canvas.findByText(t('pi.group', { id: group.display_name }));
		// Only open ones at first; used and expired ones by their state.
		await expect(canvas.queryByText('late@example.com')).toBeNull();
		await expect(canvas.queryByText('joined@example.com')).toBeNull();
		const state = canvas.getByRole('combobox', { name: t('pi.col.state') });
		await userEvent.selectOptions(state, 'expired');
		await canvas.findByText('late@example.com');
		await userEvent.selectOptions(state, 'all');
		await canvas.findByText('joined@example.com');
		await expect(canvas.getByText('riku.abe@example.com')).toBeInTheDocument();
	}}
>
	{#snippet template()}
		{@const fake = createFakeAuthz()}
		<SignupInvitationsPage
			client={fakeTenantInvitations({ invitations: sample(), delay: 30 })}
			roles={fake.roles}
			groups={fake.groups}
			tenantId="acme"
			access={persona('tenant').access}
		/>
	{/snippet}
</Story>

<!-- An address, a role and a group; the link is shown once, then the list has the new one. -->
<Story
	name="Create"
	play={async ({ canvas, canvasElement, userEvent }) => {
		oncreate.mockClear();
		const body = within(canvasElement.ownerDocument.body);
		await canvas.findByText('riku.abe@example.com');
		await userEvent.click(canvas.getByRole('button', { name: t('inv.create') }));
		const dialog = within(await body.findByRole('dialog'));
		const email = dialog.getByRole('textbox', { name: t('inv.new.email') });
		await userEvent.type(email, 'wrong');
		await userEvent.click(dialog.getByRole('button', { name: t('inv.new.submit') }));
		await dialog.findByText(t('inv.new.emailInvalid'));
		await expect(oncreate).not.toHaveBeenCalled();
		await userEvent.clear(email);
		await userEvent.type(email, 'new@example.com');
		await waitFor(() => expect(dialog.getByRole('option', { name: roleName })).toBeInTheDocument());
		await userEvent.selectOptions(
			dialog.getByRole('combobox', { name: t('inv.new.role') }),
			role.id
		);
		await userEvent.click(dialog.getByRole('button', { name: t('inv.new.submit') }));
		await dialog.findByText(t('inv.done.once'));
		await expect(dialog.getByText(/invite_token=sample-/)).toBeInTheDocument();
		await expect(
			dialog.getByText(t('inv.done.mailed', { email: 'new@example.com' }))
		).toBeVisible();
		await expect(oncreate).toHaveBeenCalledWith('acme', {
			email: 'new@example.com',
			roleId: role.id,
			groupId: null,
			maxUses: 1,
			expiresInHours: 72
		});
		await userEvent.click(dialog.getByRole('button', { name: t('common.close') }));
		await canvas.findByText('new@example.com');
		await expect(body.queryByText(/invite_token=/)).toBeNull();
	}}
>
	{#snippet template()}
		{@const fake = createFakeAuthz()}
		<SignupInvitationsPage
			client={fakeTenantInvitations({ invitations: sample(), oncreate })}
			roles={fake.roles}
			groups={fake.groups}
			tenantId="acme"
			access={persona('tenant').access}
		/>
	{/snippet}
</Story>

<!-- No address, no limit: a link for anyone who has it. -->
<Story
	name="Create an open link"
	play={async ({ canvas, canvasElement, userEvent }) => {
		oncreate.mockClear();
		const body = within(canvasElement.ownerDocument.body);
		await userEvent.click(await canvas.findByRole('button', { name: t('inv.create') }));
		const dialog = within(await body.findByRole('dialog'));
		await userEvent.click(dialog.getByRole('switch', { name: t('inv.new.unlimited') }));
		await expect(dialog.queryByRole('textbox', { name: t('inv.new.uses') })).toBeNull();
		await userEvent.click(dialog.getByRole('button', { name: t('inv.new.submit') }));
		await dialog.findByText(t('inv.done.once'));
		await expect(oncreate).toHaveBeenCalledWith('acme', {
			email: null,
			roleId: null,
			groupId: null,
			maxUses: null,
			expiresInHours: 72
		});
	}}
>
	{#snippet template()}
		{@const fake = createFakeAuthz()}
		<SignupInvitationsPage
			client={fakeTenantInvitations({ invitations: [], oncreate })}
			roles={fake.roles}
			groups={fake.groups}
			tenantId="acme"
			access={persona('tenant').access}
		/>
	{/snippet}
</Story>

<Story
	name="Create refused"
	play={async ({ canvas, canvasElement, userEvent }) => {
		const body = within(canvasElement.ownerDocument.body);
		await userEvent.click(await canvas.findByRole('button', { name: t('inv.create') }));
		const dialog = within(await body.findByRole('dialog'));
		await userEvent.click(dialog.getByRole('button', { name: t('inv.new.submit') }));
		await dialog.findByText(t('inv.error.forbidden'));
	}}
>
	{#snippet template()}
		{@const fake = createFakeAuthz()}
		<SignupInvitationsPage
			client={fakeTenantInvitations({ failCreate: { status: 403, code: 'access_denied' } })}
			roles={fake.roles}
			groups={fake.groups}
			tenantId="acme"
			access={persona('tenant').access}
		/>
	{/snippet}
</Story>

<Story
	name="Cancel"
	play={async ({ canvas, canvasElement, userEvent }) => {
		const body = within(canvasElement.ownerDocument.body);
		toast.dismissAll();
		await userEvent.click(
			await canvas.findByRole('button', {
				name: t('pi.col.actions', { name: 'riku.abe@example.com' })
			})
		);
		await userEvent.click(await body.findByRole('menuitem', { name: t('pi.cancel') }));
		const dialog = within(await body.findByRole('dialog'));
		await userEvent.click(dialog.getByRole('button', { name: t('pi.cancel') }));
		await body.findByText(t('pi.cancelled'));
		await waitFor(() => expect(canvas.queryByText('riku.abe@example.com')).toBeNull());
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		{@const fake = createFakeAuthz()}
		<Toaster />
		<SignupInvitationsPage
			client={fakeTenantInvitations()}
			roles={fake.roles}
			groups={fake.groups}
			tenantId="acme"
			access={persona('tenant').access}
		/>
	{/snippet}
</Story>

<!-- Reading only: nothing to make or cancel. -->
<Story
	name="Read only"
	play={async ({ canvas }) => {
		await canvas.findByText('riku.abe@example.com');
		await expect(canvas.queryByRole('button', { name: t('inv.create') })).toBeNull();
		await expect(
			canvas.queryByRole('button', {
				name: t('pi.col.actions', { name: 'riku.abe@example.com' })
			})
		).toBeNull();
	}}
>
	{#snippet template()}
		{@const fake = createFakeAuthz()}
		<SignupInvitationsPage
			client={fakeTenantInvitations()}
			roles={fake.roles}
			groups={fake.groups}
			tenantId="acme"
			access={persona('viewer').access}
		/>
	{/snippet}
</Story>

<Story
	name="Empty"
	play={async ({ canvas }) => {
		await canvas.findByText(t('inv.noMatch'));
	}}
>
	{#snippet template()}
		{@const fake = createFakeAuthz()}
		<SignupInvitationsPage
			client={fakeTenantInvitations({ invitations: [] })}
			roles={fake.roles}
			groups={fake.groups}
			tenantId="acme"
			access={persona('tenant').access}
		/>
	{/snippet}
</Story>

<Story
	name="Cannot load"
	play={async ({ canvas }) => {
		await canvas.findByText(t('pi.loadFailed'));
		await expect(canvas.getByRole('button', { name: t('common.retry') })).toBeInTheDocument();
	}}
>
	{#snippet template()}
		{@const fake = createFakeAuthz()}
		<SignupInvitationsPage
			client={fakeTenantInvitations({ failOn: { acme: 500 } })}
			roles={fake.roles}
			groups={fake.groups}
			tenantId="acme"
			access={persona('tenant').access}
		/>
	{/snippet}
</Story>

<Story
	name="No access"
	play={async ({ canvas }) => {
		await canvas.findByText(t('access.none.title'));
		await expect(canvas.queryByRole('table')).toBeNull();
	}}
>
	{#snippet template()}
		{@const fake = createFakeAuthz()}
		<SignupInvitationsPage
			client={fakeTenantInvitations()}
			roles={fake.roles}
			groups={fake.groups}
			tenantId="acme"
			access={{ platform: false, roles: [], permissions: [] }}
		/>
	{/snippet}
</Story>
