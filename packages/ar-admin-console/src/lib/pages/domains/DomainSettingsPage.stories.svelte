<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, userEvent, waitFor, within } from 'storybook/test';
	import { persona } from '#lib/access/personas.js';
	import { createFakeSettings } from '#lib/api/fake/settings-fake.js';
	import { fakeTenantDomains } from '#lib/api/fake/tenant-domains-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { settingText } from '#lib/settings/setting-text.js';
	import DomainSettingsPage from './DomainSettingsPage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Settings/Custom domains',
		component: DomainSettingsPage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Settings → Custom domains (`/admin/settings/domains`): the open tenant’s hostnames (`/api/admin/tenant-vanity-domains`, `admin:tenant_domains:*`), then the hosts, issuer identifiers and browser origins the tenant accepts and the service-app fallback, from the Settings API.'
				}
			}
		}
	});

	const label = (key: string) => t(settingText(key).label);
</script>

<Story
	name="Loaded"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('login.acme.example');
		await canvas.findByText(t('set.section.domainsOrigins'));
		await canvas.findByLabelText(label('tenant.allowed_domains'));
		// The rest is under Advanced.
		await userEvent.click(canvas.getByText(t('settings.advanced')));
		await waitFor(() =>
			expect(canvas.getByLabelText(label('tenant.allowed_origins'))).toBeVisible()
		);
	}}
>
	{#snippet template()}
		{@const platform = persona('platform').access}
		<DomainSettingsPage
			domains={fakeTenantDomains({ delay: 100 })}
			settings={createFakeSettings({ access: () => platform, latency: 100 })}
			tenantId="acme"
			access={platform}
		/>
	{/snippet}
</Story>

<Story
	name="No domain permission"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('set.section.domainsOrigins'));
		await expect(canvas.queryByText(t('dom.addresses'))).toBeNull();
	}}
>
	{#snippet template()}
		{@const admin = persona('tenant').access}
		<DomainSettingsPage
			domains={fakeTenantDomains()}
			settings={createFakeSettings({ access: () => admin })}
			tenantId="acme"
			access={admin}
		/>
	{/snippet}
</Story>

<Story
	name="Read domains only"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('login.acme.example');
		await expect(canvas.queryByRole('button', { name: t('tn.dom.add') })).toBeNull();
		await expect(
			canvas.queryByRole('button', {
				name: t('tn.dom.actions', { hostname: 'login.acme.example' })
			})
		).toBeNull();
	}}
>
	{#snippet template()}
		{@const reader = {
			platform: false,
			roles: ['custom_reader'],
			permissions: ['admin:tenant_domains:read']
		}}
		<DomainSettingsPage
			domains={fakeTenantDomains()}
			settings={createFakeSettings({ access: () => reader })}
			tenantId="acme"
			access={reader}
		/>
	{/snippet}
</Story>

<Story
	name="No access"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('access.none.title'));
	}}
>
	{#snippet template()}
		{@const none = { platform: false, roles: ['custom_none'], permissions: [] }}
		<DomainSettingsPage
			domains={fakeTenantDomains()}
			settings={createFakeSettings({ access: () => none })}
			tenantId="acme"
			access={none}
		/>
	{/snippet}
</Story>
