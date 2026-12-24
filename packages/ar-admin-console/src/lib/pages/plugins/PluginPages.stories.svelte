<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, screen, userEvent, waitFor, within } from 'storybook/test';
	import type { AdminAccess } from '#lib/access/access.js';
	import { persona } from '#lib/access/personas.js';
	import {
		fakePlugins,
		samplePlugins,
		type FakePluginsOptions
	} from '#lib/api/fake/plugins-fake.js';
	import { createFakeSettings } from '#lib/api/fake/settings-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import PluginListPage from './PluginListPage.svelte';
	import PluginPage from './PluginPage.svelte';

	const { Story } = defineMeta({
		component: PluginPage,
		tags: ['autodocs'],
		beforeEach: () => {
			toast.dismissAll();
			onsave.mockClear();
			onopen.mockClear();
		},
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Integrations → Plugins (`/admin/integrations/plugins`): the plugins the open tenant can use, and one plugin with its switch, what it can access and its configuration (`/api/admin/plugins`). Secrets are write-only.'
				}
			}
		}
	});

	const onsave = fn();
	const onopen = fn();
	const none: AdminAccess = { platform: false, roles: ['custom_none'], permissions: [] };
	const held: AdminAccess = {
		...persona('tenant').access,
		disabledCapabilities: ['external_plugins', 'email_provider_config']
	};
	const toggle = (name: string) => ({ name: t('pl.status.toggle', { name }) });
	const save = () => screen.findByRole('button', { name: t('common.save') });
</script>

{#snippet list(options: FakePluginsOptions = {}, access: AdminAccess = persona('tenant').access)}
	<PluginListPage
		client={fakePlugins({ delay: 50, ...options })}
		settings={createFakeSettings({ access: () => access, latency: 50 })}
		tenantId="acme"
		{onopen}
		{access}
	/>
	<Toaster />
{/snippet}

{#snippet detail(
	pluginId: string,
	options: FakePluginsOptions = {},
	access: AdminAccess = persona('tenant').access
)}
	<PluginPage
		client={fakePlugins({ delay: 50, onsave, ...options })}
		{pluginId}
		listHref="#plugins"
		{access}
	/>
	<Toaster />
{/snippet}

<!-- The list, with the tenant's switch for external plugin code below it. -->
<Story
	name="List"
	play={async ({ canvas }) => {
		await userEvent.click(
			await canvas.findByRole('button', { name: t('pl.open', { name: 'Resend Email' }) })
		);
		await expect(onopen).toHaveBeenCalledWith('notifier-resend');
		await canvas.findByText(t('pl.state.needsConfig'));
		await expect((await canvas.findAllByText(t('set.k.plugin.enabled'))).length).toBeGreaterThan(0);
	}}
>
	{#snippet template()}{@render list()}{/snippet}
</Story>

<!-- No plugin is available. -->
<Story
	name="List empty"
	play={async ({ canvas }) => {
		await canvas.findByText(t('pl.list.empty'));
	}}
>
	{#snippet template()}{@render list({ plugins: [] })}{/snippet}
</Story>

<!-- The list could not be read. -->
<Story
	name="List error"
	play={async ({ canvas }) => {
		await canvas.findByText(t('pl.list.failed'));
		await canvas.findByRole('button', { name: t('common.retry') });
	}}
>
	{#snippet template()}{@render list({ failOn: { list: 500 } })}{/snippet}
</Story>

<!-- The platform turned external plugins off for tenants: the switch for them is not offered. -->
<Story
	name="List external plugins off"
	play={async ({ canvas }) => {
		await canvas.findByText(t('pl.external.off'));
		await expect(canvas.queryByText(t('set.k.plugin.enabled'))).toBeNull();
	}}
>
	{#snippet template()}{@render list({}, held)}{/snippet}
</Story>

<!-- An administrator without the permission to read settings. -->
<Story
	name="No access"
	play={async ({ canvas }) => {
		await canvas.findByText(t('access.none.title'));
	}}
>
	{#snippet template()}{@render list({}, none)}{/snippet}
</Story>

<!-- A stored key reads "Set"; saving another field does not send it. -->
<Story
	name="Email provider"
	play={async ({ canvas }) => {
		await canvas.findByText(t('secret.stored'));
		await userEvent.type(
			await canvas.findByRole('textbox', { name: t('pl.field.fromName') }),
			'Example'
		);
		await userEvent.click(await save());
		await waitFor(() =>
			expect(onsave).toHaveBeenCalledWith('notifier-resend', { fromName: 'Example' })
		);
		await screen.findByText(t('pl.toast.saved', { name: 'Resend Email' }));
	}}
>
	{#snippet template()}{@render detail('notifier-resend')}{/snippet}
</Story>

<!-- Turning a plugin off says what stops; canceling leaves it on. -->
<Story
	name="Turn off"
	play={async ({ canvas }) => {
		const control = await canvas.findByRole('switch', toggle('Resend Email'));
		await userEvent.click(control);
		let dialog = await screen.findByRole('dialog');
		await within(dialog).findByText(t('pl.off.email'));
		await userEvent.click(within(dialog).getByRole('button', { name: t('common.cancel') }));
		await expect(control).toBeChecked();
		await userEvent.click(control);
		dialog = await screen.findByRole('dialog');
		await userEvent.click(within(dialog).getByRole('button', { name: t('pl.off.action') }));
		await waitFor(() => expect(control).not.toBeChecked());
	}}
>
	{#snippet template()}{@render detail('notifier-resend')}{/snippet}
</Story>

<!-- Sign-in uses the provider: the refusal names the setting, and it stays on. -->
<Story
	name="Turn off refused"
	play={async ({ canvas }) => {
		const control = await canvas.findByRole('switch', toggle('hCaptcha'));
		await userEvent.click(control);
		await userEvent.click(
			within(await screen.findByRole('dialog')).getByRole('button', { name: t('pl.off.action') })
		);
		await screen.findByText(
			t('pl.error.inUse', {
				settings: t('set.k.authentication-methods.human_verification.login_enabled')
			})
		);
		await expect(control).toBeChecked();
	}}
>
	{#snippet template()}{@render detail('human-verification-hcaptcha', { inUse: true })}{/snippet}
</Story>

<!-- Required settings are missing: it cannot be turned on until they are saved. -->
<Story
	name="Needs configuration"
	play={async ({ canvas }) => {
		const control = await canvas.findByRole('switch', toggle('Google reCAPTCHA'));
		await expect(control).toBeDisabled();
		await userEvent.type(
			await canvas.findByRole('textbox', { name: new RegExp(t('pl.field.siteKey')) }),
			'example-site-key'
		);
		await userEvent.click(await save());
		await canvas.findByText(t('pl.problem.required'));
		await expect(onsave).not.toHaveBeenCalled();
	}}
>
	{#snippet template()}{@render detail('human-verification-google-recaptcha')}{/snippet}
</Story>

<!-- An external plugin: what it was approved for, and its storage is prepared before it runs. -->
<Story
	name="External plugin"
	play={async ({ canvas }) => {
		await canvas.findByText('BADGES_DB');
		await canvas.findByText(t('pl.thirdParty'));
		await userEvent.click(await canvas.findByRole('switch', toggle('Visitor badges')));
		await userEvent.click(
			within(await screen.findByRole('dialog')).getByRole('button', { name: t('pl.on.action') })
		);
		await canvas.findByText(t('pl.status.preparing'));
	}}
>
	{#snippet template()}{@render detail('visitor-badges')}{/snippet}
</Story>

<!-- The operator changed the approval while the question was open: nothing is turned on. -->
<Story
	name="External plugin approval changed"
	play={async ({ canvas }) => {
		const control = await canvas.findByRole('switch', toggle('Visitor badges'));
		await userEvent.click(control);
		await userEvent.click(
			within(await screen.findByRole('dialog')).getByRole('button', { name: t('pl.on.action') })
		);
		await canvas.findByText(t('pl.on.changed'));
		await canvas.findByText('VISITS_KV');
		await expect(control).not.toBeChecked();
		await expect(canvas.queryByText(t('pl.status.preparing'))).toBeNull();
	}}
>
	{#snippet template()}
		{@render detail('visitor-badges', { approvalChangedMeanwhile: true })}
	{/snippet}
</Story>

<!-- The tenant does not let external plugin code run. -->
<Story
	name="External plugin not allowed"
	play={async ({ canvas }) => {
		await canvas.findByText(t('pl.status.notAllowed'));
		await expect(await canvas.findByRole('switch', toggle('Visitor badges'))).toBeDisabled();
	}}
>
	{#snippet template()}
		{@render detail('visitor-badges', {
			plugins: samplePlugins().map((plugin) =>
				plugin.kind === 'external' ? { ...plugin, executionAllowed: false } : plugin
			)
		})}
	{/snippet}
</Story>

<!-- The platform decides about email: the plugin can still be turned off, but not configured. -->
<Story
	name="Held back by the platform"
	play={async ({ canvas }) => {
		await canvas.findByText(t('pl.status.emailOff'));
		await expect(await canvas.findByRole('switch', toggle('Resend Email'))).toBeEnabled();
		await expect(
			canvas.queryByRole('button', { name: t('pl.reset.action') })
		).not.toBeInTheDocument();
	}}
>
	{#snippet template()}{@render detail('notifier-resend', {}, held)}{/snippet}
</Story>

<!-- Someone else saved after the page was opened: nothing is written. -->
<Story
	name="Changed elsewhere"
	play={async ({ canvas }) => {
		await userEvent.type(
			await canvas.findByRole('textbox', { name: t('pl.field.fromName') }),
			'Example'
		);
		await userEvent.click(await save());
		await canvas.findByText(t('pl.changedElsewhere'));
		await expect(onsave).not.toHaveBeenCalled();
	}}
>
	{#snippet template()}{@render detail('notifier-resend', { changedMeanwhile: true })}{/snippet}
</Story>

<!-- Dropping the tenant's configuration asks first. -->
<Story
	name="Back to the platform's configuration"
	play={async ({ canvas }) => {
		await userEvent.click(await canvas.findByRole('button', { name: t('pl.reset.action') }));
		await userEvent.click(
			within(await screen.findByRole('dialog')).getByRole('button', { name: t('pl.reset.action') })
		);
		await canvas.findByText(t('pl.config.inherited'));
		await expect(canvas.queryByText(t('secret.stored'))).toBeNull();
		await expect(await canvas.findByRole('switch', toggle('Resend Email'))).toBeVisible();
	}}
>
	{#snippet template()}{@render detail('notifier-resend')}{/snippet}
</Story>

<!-- An administrator who may only look. -->
<Story
	name="View only"
	play={async ({ canvas }) => {
		await canvas.findByText(t('settings.readOnly.title'));
		await canvas.findByText(t('secret.stored'));
		await expect(canvas.queryByRole('switch')).toBeNull();
	}}
>
	{#snippet template()}{@render detail('notifier-resend', {}, persona('viewer').access)}{/snippet}
</Story>

<!-- The plugin is not available to the tenant. -->
<Story
	name="Not found"
	play={async ({ canvas }) => {
		await canvas.findByText(t('pl.notFound'));
	}}
>
	{#snippet template()}{@render detail('unknown')}{/snippet}
</Story>

<!-- The plugin could not be read. -->
<Story
	name="Error"
	exportName="ErrorState"
	play={async ({ canvas }) => {
		await canvas.findByText(t('pl.failed'));
	}}
>
	{#snippet template()}{@render detail('notifier-resend', { failOn: { get: 500 } })}{/snippet}
</Story>
