<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, screen, userEvent, waitFor } from 'storybook/test';
	import type { AdminAccess } from '#lib/access/access.js';
	import { persona } from '#lib/access/personas.js';
	import {
		createFakeEmailSettings,
		sampleEmailPlugins,
		type FakeEmailSettingsOptions
	} from '#lib/api/fake/email-settings-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import EmailSettingsPage from './EmailSettingsPage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Customization/Email settings',
		component: EmailSettingsPage,
		tags: ['autodocs'],
		beforeEach: () => {
			toast.dismissAll();
			onsave.mockClear();
		},
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Customization → Email settings (`/admin/customization/emails`): which email providers the tenant sends with, the first tried first and the next when it fails (`/api/admin/tenants/:tenantId/email-settings`). Providers that are off or not set up are listed apart, with a link to their plugin page.'
				}
			}
		}
	});

	const onsave = fn();
	const readOnly: AdminAccess = {
		platform: false,
		roles: ['ar_viewer'],
		permissions: ['admin:settings:read']
	};
	const none: AdminAccess = { platform: false, roles: ['custom_none'], permissions: [] };
	const held: AdminAccess = {
		...persona('tenant').access,
		disabledCapabilities: ['email_provider_config']
	};
	const named = (key: 'es.up' | 'es.down' | 'es.add.named', name: string) => ({
		name: t(key, { name })
	});
	const save = () => screen.findByRole('button', { name: t('common.save') });
</script>

{#snippet page(
	options: FakeEmailSettingsOptions = {},
	access: AdminAccess = persona('tenant').access
)}
	<EmailSettingsPage
		client={createFakeEmailSettings({ delay: 50, onsave, ...options })}
		pluginHref={(id: string) => `#plugin-${id}`}
		deliveriesHref="#deliveries"
		{access}
	/>
	<Toaster />
{/snippet}

<!-- Add a second provider, move it first with the keyboard, save. -->
<Story
	name="Choose and reorder"
	play={async ({ canvas }) => {
		await userEvent.click(
			await canvas.findByRole('button', named('es.add.named', 'Cloudflare Email'))
		);
		const up = await canvas.findByRole('button', named('es.up', 'Cloudflare Email'));
		up.focus();
		await userEvent.keyboard('{Enter}');
		// At the top "up" is off, so the focus goes to "down" of the same provider.
		await waitFor(() =>
			expect(canvas.getByRole('button', named('es.down', 'Cloudflare Email'))).toHaveFocus()
		);
		await userEvent.click(await save());
		await waitFor(() =>
			expect(onsave).toHaveBeenCalledWith(['notifier-cloudflare', 'notifier-resend'])
		);
		await screen.findByText(t('es.toast.saved'));
	}}
>
	{#snippet template()}{@render page()}{/snippet}
</Story>

<!-- Nothing is chosen yet. -->
<Story
	name="Nothing chosen"
	play={async ({ canvas }) => {
		await canvas.findByText(t('es.order.empty'));
		await canvas.findByText(t('es.reason.missing'));
		await canvas.findByText(t('es.reason.off'));
	}}
>
	{#snippet template()}{@render page({ order: [] })}{/snippet}
</Story>

<!-- No provider can be chosen: none is set up. -->
<Story
	name="No provider available"
	play={async ({ canvas }) => {
		await canvas.findByText(t('es.order.none'));
		await canvas.findByRole('link', {
			name: t('es.providerSettings', { name: 'Acme Mail' })
		});
	}}
>
	{#snippet template()}{@render page({
			providers: [],
			plugins: sampleEmailPlugins().filter((p) => p.id === 'notifier-acme')
		})}{/snippet}
</Story>

<Story
	name="Read only"
	play={async ({ canvas }) => {
		await canvas.findByText(t('settings.readOnly.title'));
		await expect(canvas.queryByRole('button', named('es.up', 'Resend Email'))).toBeNull();
		await expect(
			canvas.queryByRole('button', named('es.add.named', 'Cloudflare Email'))
		).toBeNull();
	}}
>
	{#snippet template()}{@render page({}, readOnly)}{/snippet}
</Story>

<!-- The platform has turned email provider settings off for tenants. -->
<Story
	name="Capability off"
	play={async ({ canvas }) => {
		await canvas.findByText(t('es.capabilityOff'));
		await expect(
			canvas.queryByRole('button', named('es.add.named', 'Cloudflare Email'))
		).toBeNull();
	}}
>
	{#snippet template()}{@render page({}, held)}{/snippet}
</Story>

<Story
	name="Save refused"
	play={async ({ canvas }) => {
		await userEvent.click(
			await canvas.findByRole('button', named('es.add.named', 'Cloudflare Email'))
		);
		await userEvent.click(await save());
		await canvas.findByText(t('es.error.capabilityOff'));
		await expect(onsave).not.toHaveBeenCalled();
	}}
>
	{#snippet template()}{@render page({ failOn: { save: 'capability_disabled' } })}{/snippet}
</Story>

<Story
	name="Plugin list unavailable"
	play={async ({ canvas }) => {
		await canvas.findByText(t('es.pluginsFailed'));
		await canvas.findByRole('button', named('es.add.named', 'Cloudflare Email'));
	}}
>
	{#snippet template()}{@render page({ failOn: { plugins: 500 } })}{/snippet}
</Story>

<Story
	name="Loading"
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('common.loading'))).toBeInTheDocument();
	}}
>
	{#snippet template()}{@render page({ delay: 100_000 })}{/snippet}
</Story>

<Story
	name="Load failed"
	exportName="ErrorState"
	play={async ({ canvas }) => {
		await canvas.findByText(t('es.failed'));
	}}
>
	{#snippet template()}{@render page({ failOn: { get: 500 } })}{/snippet}
</Story>

<Story
	name="No access"
	play={async ({ canvas }) => {
		await canvas.findByText(t('access.none.title'));
	}}
>
	{#snippet template()}{@render page({}, none)}{/snippet}
</Story>
