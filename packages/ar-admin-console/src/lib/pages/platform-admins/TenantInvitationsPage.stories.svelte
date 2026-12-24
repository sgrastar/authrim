<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, waitFor, within } from 'storybook/test';
	import { tenantsAccess } from '#lib/access/access.js';
	import { persona } from '#lib/access/personas.js';
	import { fakeTenantInvitations } from '#lib/api/fake/tenant-invitations-fake.js';
	import { fakeTenants, sampleTenants } from '#lib/api/fake/tenants-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { waitForSettledToasts } from '#lib/ui/stories/toast-settled.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import TenantInvitationsPage from './TenantInvitationsPage.svelte';

	const { Story } = defineMeta({
		component: TenantInvitationsPage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Platform → Tenants → Tenant invitations (`/admin/platform/tenants/invitations`, `/api/admin/tenants/{id}/invitations`): the links that let people sign up to a tenant as end users, across the tenants. The API lists one tenant at a time (the newest 100), so each tenant is asked and one that fails is named; with more than 50 tenants one is chosen. An open invitation can be cancelled. The API cannot send one again and keeps no record of a cancelled one. For `ar_super_admin` through a global assignment.'
				}
			}
		}
	});

	const access = tenantsAccess(persona('platform').access);
	const tenantHref = (id: string) => `#tenant-${id}`;
	const rolesOf = async () => [{ id: 'role_editor', name: 'editor', display_name: 'Editor' }];
	const manyTenants = Array.from({ length: 51 }, (_, index) => ({
		...sampleTenants()[1],
		id: index === 0 ? 'acme' : `tenant-${index}`,
		name: index === 0 ? 'Acme Corporation' : `Tenant ${index}`
	}));
</script>

<Story
	name="Loaded"
	play={async ({ canvas, userEvent }) => {
		await canvas.findByText('riku.abe@example.com');
		await canvas.findByText('Editor');
		await expect(canvas.getByText(t('pi.uses.unlimited', { count: 12 }))).toBeInTheDocument();
		// A used one has nothing left to cancel, and expired ones come on request.
		await expect(
			canvas.queryByRole('button', { name: t('pi.col.actions', { name: 'joined@example.com' }) })
		).toBeNull();
		await expect(canvas.queryByText('late@example.com')).toBeNull();
		await userEvent.click(canvas.getByRole('checkbox', { name: t('pi.showExpired') }));
		await canvas.findByText('late@example.com');
		await userEvent.selectOptions(
			canvas.getByRole('combobox', { name: t('pi.col.tenant') }),
			'acme-staging'
		);
		await waitFor(() => expect(canvas.queryByText('late@example.com')).toBeNull());
		await canvas.findByText(t('pi.anyone'));
	}}
>
	{#snippet template()}
		<TenantInvitationsPage
			client={fakeTenantInvitations({ delay: 50 })}
			tenants={fakeTenants()}
			{rolesOf}
			{access}
			{tenantHref}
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
		<Toaster />
		<TenantInvitationsPage
			client={fakeTenantInvitations()}
			tenants={fakeTenants()}
			{rolesOf}
			{access}
			{tenantHref}
		/>
	{/snippet}
</Story>

<!-- The tenant is named, the others are shown. -->
<Story
	name="One tenant cannot be read"
	play={async ({ canvas }) => {
		await canvas.findByText(t('pi.unread', { tenants: 'Acme (staging)' }));
		await expect(canvas.getByText('riku.abe@example.com')).toBeInTheDocument();
	}}
>
	{#snippet template()}
		<TenantInvitationsPage
			client={fakeTenantInvitations({ failOn: { 'acme-staging': 500 } })}
			tenants={fakeTenants()}
			{rolesOf}
			{access}
			{tenantHref}
		/>
	{/snippet}
</Story>

<!-- No "every tenant" choice: the first one is read. -->
<Story
	name="Many tenants"
	play={async ({ canvas }) => {
		await canvas.findByText('riku.abe@example.com');
		await expect(canvas.queryByRole('option', { name: t('pi.tenant.all') })).toBeNull();
	}}
>
	{#snippet template()}
		<TenantInvitationsPage
			client={fakeTenantInvitations()}
			tenants={fakeTenants({ tenants: manyTenants })}
			{rolesOf}
			{access}
			{tenantHref}
		/>
	{/snippet}
</Story>

<Story
	name="Empty"
	play={async ({ canvas }) => {
		await canvas.findByText(t('pi.empty'));
	}}
>
	{#snippet template()}
		<TenantInvitationsPage
			client={fakeTenantInvitations({ invitations: [] })}
			tenants={fakeTenants()}
			{rolesOf}
			{access}
			{tenantHref}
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
		<TenantInvitationsPage
			client={fakeTenantInvitations()}
			tenants={fakeTenants({ failOn: { list: 500 } })}
			{rolesOf}
			{access}
			{tenantHref}
		/>
	{/snippet}
</Story>

<Story
	name="Not a platform administrator"
	play={async ({ canvas }) => {
		await canvas.findByText(t('access.none.title'));
		await expect(canvas.queryByRole('table')).toBeNull();
	}}
>
	{#snippet template()}
		<TenantInvitationsPage
			client={fakeTenantInvitations()}
			tenants={fakeTenants()}
			{rolesOf}
			access={tenantsAccess(persona('tenant').access)}
			{tenantHref}
		/>
	{/snippet}
</Story>
