<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, userEvent, waitFor, within } from 'storybook/test';
	import { ApiError } from '#lib/api/api-error.js';
	import { fakeTenantDomains } from '#lib/api/fake/tenant-domains-fake.js';
	import { fakeTenants } from '#lib/api/fake/tenants-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { waitForSettledToasts } from '#lib/ui/stories/toast-settled.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import DomainsCard from './DomainsCard.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Platform/Custom domains/List card',
		component: DomainsCard,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Custom domains: each hostname with its state and which one is primary (the tokens’ `iss`), the DNS records still to publish, and adding, making primary (confirmed: it changes the issuer), checking again (Cloudflare) or marking as verified (set up by hand, confirmed) and removing. With `tenantId` it lists one tenant’s domains (the tenant’s page, Settings → Custom domains); without it every tenant’s, with a tenant column and a tenant choice when adding.'
				}
			}
		}
	});

	const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
</script>

<Story
	name="Loaded"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('login.acme.example');
		await expect(canvas.getByText(t('tn.dom.primary'))).toBeInTheDocument();
		await expect(canvas.getByText(t('tn.dom.status.pending'))).toBeInTheDocument();
		await expect(
			canvas.getByText(t('tn.dom.records.title', { hostname: 'id.acme.example' }))
		).toBeInTheDocument();
	}}
>
	{#snippet template()}
		<div style="max-width: 880px; padding: 24px;">
			<DomainsCard client={fakeTenantDomains({ delay: 100 })} tenantId="acme" canEdit />
		</div>
	{/snippet}
</Story>

<Story
	name="Add"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		toast.dismissAll();
		await userEvent.click(await canvas.findByRole('button', { name: t('tn.dom.add') }));
		const dialog = await body.findByRole('dialog');
		const field = within(dialog).getByLabelText(new RegExp(escapeRe(t('tn.dom.f.hostname'))));
		await userEvent.type(field, 'https://bad');
		await userEvent.click(within(dialog).getByRole('button', { name: t('tn.dom.add.submit') }));
		await within(dialog).findByText(t('tn.dom.f.hostnameInvalid'));
		await userEvent.clear(field);
		await userEvent.type(field, 'Auth.Acme.Example.');
		await userEvent.click(within(dialog).getByRole('button', { name: t('tn.dom.add.submit') }));
		await canvas.findByText('auth.acme.example');
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		<Toaster />
		<div style="max-width: 880px; padding: 24px;">
			<DomainsCard client={fakeTenantDomains()} tenantId="acme" canEdit />
		</div>
	{/snippet}
</Story>

<Story
	name="Set up by hand"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('tn.dom.manualNote'));
		await expect(canvas.getByText(t('tn.dom.status.pending_manual'))).toBeInTheDocument();
	}}
>
	{#snippet template()}
		<div style="max-width: 880px; padding: 24px;">
			<DomainsCard
				client={fakeTenantDomains({
					cloudflareConfigured: false,
					domains: [
						{
							id: 'dom_manual',
							tenantId: 'acme',
							hostname: 'sso.acme.example',
							isPrimary: false,
							isActive: true,
							status: 'pending_manual',
							sslStatus: null,
							managedByCloudflare: false,
							validationRecords: [],
							lastSyncAt: null,
							createdAt: null
						}
					]
				})}
				tenantId="acme"
				canEdit
			/>
		</div>
	{/snippet}
</Story>

<Story
	name="None, read-only"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('tn.dom.empty'));
		await expect(canvas.queryByRole('button', { name: t('tn.dom.add') })).toBeNull();
	}}
>
	{#snippet template()}
		<div style="max-width: 880px; padding: 24px;">
			<DomainsCard client={fakeTenantDomains({ domains: [] })} tenantId="acme" canEdit={false} />
		</div>
	{/snippet}
</Story>

<Story
	name="Refused by Cloudflare, HTTP check"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('tn.dom.failedNote', { hostnames: 'old.acme.example' }));
		await expect(canvas.getByText(t('tn.dom.record.howHttp'))).toBeInTheDocument();
		await expect(canvas.getByText(t('tn.dom.record.url'))).toBeInTheDocument();
	}}
>
	{#snippet template()}
		<div style="max-width: 880px; padding: 24px;">
			<DomainsCard
				client={fakeTenantDomains({
					domains: [
						{
							id: 'dom_failed',
							tenantId: 'acme',
							hostname: 'old.acme.example',
							isPrimary: false,
							isActive: true,
							status: 'failed',
							sslStatus: null,
							managedByCloudflare: false,
							validationRecords: [],
							lastSyncAt: null,
							createdAt: null
						},
						{
							id: 'dom_http',
							tenantId: 'acme',
							hostname: 'web.acme.example',
							isPrimary: false,
							isActive: true,
							status: 'pending',
							sslStatus: 'pending_validation',
							managedByCloudflare: true,
							validationRecords: [
								{
									kind: 'certificate',
									type: 'HTTP',
									name: 'http://web.acme.example/.well-known/acme-challenge/abc',
									value: 'abc.def'
								}
							],
							lastSyncAt: null,
							createdAt: null
						}
					]
				})}
				tenantId="acme"
				canEdit
			/>
		</div>
	{/snippet}
</Story>

<Story
	name="Unexposed route"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await waitFor(() => expect(canvas.queryByText(t('tn.dom.title'))).toBeNull());
	}}
>
	{#snippet template()}
		<div style="max-width: 880px; padding: 24px;">
			<DomainsCard
				client={{
					...fakeTenantDomains(),
					list: async () => {
						throw new ApiError(404, 'not_found', '');
					}
				}}
				tenantId="acme"
				canEdit
			/>
		</div>
	{/snippet}
</Story>

<Story
	name="Load failed"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('tn.dom.loadFailed'));
		await canvas.findByRole('button', { name: t('common.retry') });
	}}
>
	{#snippet template()}
		<div style="max-width: 880px; padding: 24px;">
			<DomainsCard client={fakeTenantDomains({ failOn: { list: 500 } })} tenantId="acme" canEdit />
		</div>
	{/snippet}
</Story>

<Story
	name="Every tenant: add"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		toast.dismissAll();
		const link = await canvas.findAllByRole('link', { name: 'Acme Corporation' });
		await expect(link[0]).toHaveAttribute('href', '/tenants/acme');
		await userEvent.click(canvas.getByRole('button', { name: t('tn.dom.add') }));
		const dialog = await body.findByRole('dialog');
		await userEvent.click(within(dialog).getByRole('button', { name: t('tn.dom.add.submit') }));
		await within(dialog).findByText(t('dom.f.tenantRequired'));
		await userEvent.selectOptions(
			within(dialog).getByLabelText(new RegExp(escapeRe(t('dom.col.tenant')))),
			'acme-staging'
		);
		await userEvent.type(
			within(dialog).getByLabelText(new RegExp(escapeRe(t('tn.dom.f.hostname')))),
			'staging.acme.example'
		);
		await userEvent.click(within(dialog).getByRole('button', { name: t('tn.dom.add.submit') }));
		await canvas.findByText('staging.acme.example');
		await waitForSettledToasts();
	}}
>
	{#snippet template()}
		<Toaster />
		<div style="max-width: 880px; padding: 24px;">
			<DomainsCard
				client={fakeTenantDomains()}
				tenants={fakeTenants()}
				tenantHref={(id) => `/tenants/${id}`}
				canEdit
			/>
		</div>
	{/snippet}
</Story>

<Story
	name="Every tenant: names unreadable"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('login.acme.example');
		await expect(canvas.getAllByRole('link', { name: 'acme' }).length).toBeGreaterThan(0);
		await expect(canvas.queryByRole('button', { name: t('tn.dom.add') })).toBeNull();
	}}
>
	{#snippet template()}
		<div style="max-width: 880px; padding: 24px;">
			<DomainsCard
				client={fakeTenantDomains()}
				tenants={fakeTenants({ failOn: { list: 500 } })}
				tenantHref={(id) => `/tenants/${id}`}
				canEdit
			/>
		</div>
	{/snippet}
</Story>

<Story
	name="Every tenant: unexposed route"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('dom.unavailable'));
	}}
>
	{#snippet template()}
		<div style="max-width: 880px; padding: 24px;">
			<DomainsCard
				client={{
					...fakeTenantDomains(),
					listAll: async () => {
						throw new ApiError(404, 'not_found', '');
					}
				}}
				tenants={fakeTenants()}
				canEdit
			/>
		</div>
	{/snippet}
</Story>
