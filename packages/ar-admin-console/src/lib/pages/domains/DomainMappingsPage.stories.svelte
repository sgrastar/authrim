<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, userEvent, waitFor, within } from 'storybook/test';
	import { tenantsAccess } from '#lib/access/access.js';
	import { persona } from '#lib/access/personas.js';
	import { fakeTenantDomains } from '#lib/api/fake/tenant-domains-fake.js';
	import { fakeTenants } from '#lib/api/fake/tenants-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { waitForSettledToasts } from '#lib/ui/stories/toast-settled.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import DomainMappingsPage from './DomainMappingsPage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Platform/Custom domains',
		component: DomainMappingsPage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Platform → Tenants → Custom domains (`/admin/platform/tenants/domains`, `/api/admin/platform/tenant-vanity-domains`): which hostname goes to which tenant and how far its checks got, with adding, checking and removing. For `ar_super_admin` through a global assignment.'
				}
			}
		}
	});

	const tenantHref = (id: string) => `/tenants/${id}`;
</script>

<Story
	name="Loaded"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('login.acme.example');
		await expect(canvas.getAllByRole('link', { name: 'Acme Corporation' })).toHaveLength(2);
	}}
>
	{#snippet template()}
		<DomainMappingsPage
			domains={fakeTenantDomains({ delay: 100 })}
			tenants={fakeTenants()}
			access={tenantsAccess(persona('platform').access)}
			{tenantHref}
		/>
	{/snippet}
</Story>

<Story
	name="Remove"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		toast.dismissAll();
		await userEvent.click(
			await canvas.findByRole('button', {
				name: t('tn.dom.actions', { hostname: 'id.acme.example' })
			})
		);
		await userEvent.click(await body.findByRole('menuitem', { name: t('tn.dom.remove') }));
		const dialog = await body.findByRole('dialog');
		await userEvent.click(within(dialog).getByRole('button', { name: t('tn.dom.remove') }));
		await waitFor(() => expect(canvas.queryByText('id.acme.example')).toBeNull());
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		<Toaster />
		<DomainMappingsPage
			domains={fakeTenantDomains()}
			tenants={fakeTenants()}
			access={tenantsAccess(persona('platform').access)}
			{tenantHref}
		/>
	{/snippet}
</Story>

<Story
	name="Empty"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('dom.all.emptyBody'));
	}}
>
	{#snippet template()}
		<DomainMappingsPage
			domains={fakeTenantDomains({ domains: [] })}
			tenants={fakeTenants()}
			access={tenantsAccess(persona('platform').access)}
			{tenantHref}
		/>
	{/snippet}
</Story>

<Story
	name="Not a platform administrator"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('access.none.title'));
		await expect(canvas.queryByRole('table')).toBeNull();
	}}
>
	{#snippet template()}
		<DomainMappingsPage
			domains={fakeTenantDomains()}
			tenants={fakeTenants()}
			access={tenantsAccess(persona('tenant').access)}
			{tenantHref}
		/>
	{/snippet}
</Story>
