<script module lang="ts">
	import { defineMeta } from '@storybook/addon-svelte-csf';
	import { expect, userEvent, waitFor, within } from 'storybook/test';
	import type { AdminAccess } from '#lib/access/access.js';
	import { createFakeSettings } from '#lib/api/fake/settings-fake.js';
	import { fakeTenantDomains } from '#lib/api/fake/tenant-domains-fake.js';
	import { createFakeTenantInfo } from '#lib/api/fake/tenant-info-fake.js';
	import { fakeTenants } from '#lib/api/fake/tenants-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { settingText } from '#lib/settings/setting-text.js';
	import TenantDiscoveryPage from './TenantDiscoveryPage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Platform/Tenant discovery',
		component: TenantDiscoveryPage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Platform → Tenants → Tenant discovery (`/admin/platform/tenants/discovery`). Top to bottom: the order in which a request’s hostname is mapped to a tenant (shared sign-in hosts, the base domain itself, a tenant’s own address under it, custom domains), with what this environment has (read off `/api/admin/tenants`, `/api/admin/platform/tenant-vanity-domains` and a tenant’s info); a hostname to try, answered from those lists with the rule that decided and what a visitor to /login meets; and the platform settings of the common entry (`login-entry`: how a visitor finds their tenant; `tenant-discovery-ui`: what the tenant-finding page says). Nothing here changes how hostnames resolve: that is the tenant list, the custom domains and the deployment; the settings change the common entry only.'
				}
			}
		}
	});

	const platform: AdminAccess = { platform: true, roles: ['ar_super_admin'], permissions: ['*'] };
	const settings = () => createFakeSettings({ access: () => platform });
	/** The tenants of the sample list have the base domain of the fake tenant info. */
	const BASE = 'auth.example.com';
</script>

<Story
	name="Platform admin"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('td.order.title'));
		// Each step shows what the environment has for it: the base domain, the tenants'
		// addresses and the active custom domains, with where it is set.
		await canvas.findByText(BASE);
		await canvas.findByText(`acme.${BASE}`);
		await canvas.findByText('login.acme.example');
		// The two deployment-time rules carry "(fixed)" instead of a settings link; each tenant
		// address says it is the default domain, the primary tenant's says so too.
		await expect(canvas.getAllByText(`(${t('td.order.fixed')})`).length).toBeGreaterThanOrEqual(2);
		await expect(canvas.getAllByText(`(${t('td.order.sub.default')})`).length).toBeGreaterThan(0);
		await expect(canvas.getByText(`(${t('td.order.sub.defaultPrimary')})`)).toBeInTheDocument();
		await expect(canvas.getAllByText(`${t('td.order.where')}:`)).toHaveLength(2);
		await expect(canvas.getByRole('link', { name: t('td.order.where.domains') })).toHaveAttribute(
			'href',
			'/admin/platform/tenants/list'
		);
		// The order card no longer links out: the entry settings (how the sign-in screens are
		// entered) sit on this page, right after it and before the tenant-finding settings.
		await expect(
			canvasElement.querySelector('a[href="/admin/settings/general"]')
		).not.toBeInTheDocument();
		await waitFor(() =>
			expect(canvas.getByText(t('set.section.tenantFinding'))).toBeInTheDocument()
		);
		const entry = canvas.getByText(t('set.section.loginEntryPlatform'));
		const finding = canvas.getByText(t('set.section.tenantFinding'));
		await expect(
			entry.compareDocumentPosition(finding) & Node.DOCUMENT_POSITION_FOLLOWING
		).toBeTruthy();
		await canvas.findAllByText(t(settingText('login-entry.mode').label));
	}}
>
	{#snippet template()}
		<TenantDiscoveryPage
			settings={settings()}
			tenants={fakeTenants()}
			domains={fakeTenantDomains()}
			info={createFakeTenantInfo()}
			access={platform}
		/>
	{/snippet}
</Story>

<Story
	name="Try a hostname"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(BASE);
		const field = canvas.getByRole('textbox', { name: new RegExp(t('td.try.label')) });
		await userEvent.type(field, `https://acme.${BASE}/login`);
		await canvas.findByText(
			t('td.try.result.tenant.subdomain', { tenant: 'Acme Corporation (acme)' })
		);
		await userEvent.clear(field);
		await userEvent.type(field, 'id.acme.example');
		await canvas.findByText(
			t('td.try.result.not_found.domain_inactive', {
				host: 'id.acme.example',
				tenant: 'Acme Corporation',
				status: 'pending'
			})
		);
		await userEvent.clear(field);
		await userEvent.type(field, `one.two.${BASE}`);
		await canvas.findByText(t('td.try.result.invalid.sub_subdomain'));
	}}
>
	{#snippet template()}
		<TenantDiscoveryPage
			settings={settings()}
			tenants={fakeTenants()}
			domains={fakeTenantDomains()}
			info={createFakeTenantInfo()}
			access={platform}
		/>
	{/snippet}
</Story>

<Story
	name="Single tenant"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('td.env.single.title'));
	}}
>
	{#snippet template()}
		<TenantDiscoveryPage
			settings={settings()}
			tenants={fakeTenants({ singleTenantMode: true })}
			domains={fakeTenantDomains({ domains: [] })}
			info={createFakeTenantInfo({ singleTenant: true })}
			access={platform}
		/>
	{/snippet}
</Story>

<Story
	name="No custom domains"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(BASE);
		const field = canvas.getByRole('textbox', { name: new RegExp(t('td.try.label')) });
		await userEvent.type(field, 'login.customer.example');
		await canvas.findByText(t('td.try.result.not_found.no_domain'));
	}}
>
	{#snippet template()}
		<TenantDiscoveryPage
			settings={settings()}
			tenants={fakeTenants()}
			domains={fakeTenantDomains({ domains: [] })}
			info={createFakeTenantInfo()}
			access={platform}
		/>
	{/snippet}
</Story>

<Story
	name="Environment unreadable"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('td.env.loadFailed.title'));
		await expect(canvas.getByRole('button', { name: t('td.env.retry') })).toBeVisible();
	}}
>
	{#snippet template()}
		<TenantDiscoveryPage
			settings={settings()}
			tenants={fakeTenants({ failOn: { list: 500 } })}
			domains={fakeTenantDomains({ failOn: { listAll: 500 } })}
			info={createFakeTenantInfo()}
			access={platform}
		/>
	{/snippet}
</Story>
