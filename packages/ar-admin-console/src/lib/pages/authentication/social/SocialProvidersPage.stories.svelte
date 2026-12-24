<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, waitFor, within } from 'storybook/test';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { createFakeSettings } from '#lib/api/fake/settings-fake.js';
	import { createFakeExternalProviders } from '#lib/api/fake/external-providers-fake.js';
	import { createFakeTenantInfo } from '#lib/api/fake/tenant-info-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import SocialProvidersPage from './SocialProvidersPage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Authentication/Social connections',
		component: SocialProvidersPage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Authentication → Social connections: an entrance to the consumer providers people sign in with. They are upstream providers of service flows, listed here when they are social ones (a known brand, or OAuth 2.0); a row, and a provider just added, open their service flow, where they are edited. The account creation settings shared by every external provider follow the list (`SOCIAL` in `settings/placement.ts`).'
				}
			}
		}
	});

	const onopen = fn();
	const settings = () => createFakeSettings({ access: () => adminAccess.current });
	const props = {
		info: createFakeTenantInfo(),
		tenantId: 'acme',
		canRead: true,
		canWrite: true,
		canDelete: true,
		serviceFlowsHref: '/admin/applications/all',
		onopen
	};
</script>

<Story
	name="Providers"
	play={async ({ canvas, userEvent }) => {
		const toggle = await canvas.findByRole('switch', {
			name: t('soc.enable', { name: 'GitHub' })
		});
		await expect(toggle).not.toBeChecked();
		await expect(canvas.queryByText('Corporate IdP')).not.toBeInTheDocument();
		await userEvent.click(toggle);
		await waitFor(() => expect(toggle).toBeChecked());
		// Every kind of row opens the same way, Google (OpenID Connect) as GitHub (OAuth 2.0).
		for (const [id, name] of [
			['google', 'Google'],
			['github', 'GitHub']
		]) {
			await userEvent.click(canvas.getByRole('button', { name: t('soc.open', { name }) }));
			await expect(onopen).toHaveBeenLastCalledWith(id);
		}
	}}
>
	{#snippet template()}
		<SocialProvidersPage {...props} client={createFakeExternalProviders()} settings={settings()} />
	{/snippet}
</Story>

<!-- A provider just added opens in its service flow. -->
<Story
	name="Add a provider"
	play={async ({ canvas, canvasElement, userEvent }) => {
		await userEvent.click(await canvas.findByRole('button', { name: t('soc.add') }));
		const dialog = within(
			await within(canvasElement.ownerDocument.body).findByRole('dialog', {
				name: t('soc.new.title')
			})
		);
		await userEvent.type(
			dialog.getByRole('textbox', { name: new RegExp(`^${t('soc.f.clientId')}`) }),
			'client-1'
		);
		await userEvent.type(
			dialog.getByLabelText(new RegExp(`^${t('soc.f.secret')}`), { selector: 'input' }),
			'demo-secret'
		);
		await userEvent.click(dialog.getByRole('button', { name: t('soc.new.submit') }));
		await waitFor(() => expect(onopen).toHaveBeenLastCalledWith('new-1'));
	}}
>
	{#snippet template()}
		<SocialProvidersPage {...props} client={createFakeExternalProviders()} settings={settings()} />
	{/snippet}
</Story>

<!-- A refused change puts the switch back. -->
<Story
	name="Switch refused"
	play={async ({ canvas, userEvent }) => {
		const toggle = await canvas.findByRole('switch', {
			name: t('soc.enable', { name: 'Google' })
		});
		await userEvent.click(toggle);
		await waitFor(() => expect(toggle).toBeChecked());
	}}
>
	{#snippet template()}
		<SocialProvidersPage
			{...props}
			client={createFakeExternalProviders({ failWrites: 500 })}
			settings={settings()}
		/>
	{/snippet}
</Story>

<Story
	name="Delete a provider"
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(
			await canvas.findByRole('button', { name: t('soc.delete', { name: 'GitHub' }) })
		);
		await userEvent.click(canvas.getByRole('button', { name: t('soc.delete.confirm') }));
		await waitFor(() =>
			expect(
				canvas.queryByRole('switch', { name: t('soc.enable', { name: 'GitHub' }) })
			).not.toBeInTheDocument()
		);
	}}
>
	{#snippet template()}
		<SocialProvidersPage {...props} client={createFakeExternalProviders()} settings={settings()} />
	{/snippet}
</Story>

<Story
	name="Read only"
	play={async ({ canvas }) => {
		await expect(
			await canvas.findByRole('switch', { name: t('soc.enable', { name: 'Google' }) })
		).toBeDisabled();
		await expect(canvas.queryByRole('button', { name: t('soc.add') })).not.toBeInTheDocument();
	}}
>
	{#snippet template()}
		<SocialProvidersPage
			{...props}
			canWrite={false}
			canDelete={false}
			client={createFakeExternalProviders()}
			settings={settings()}
		/>
	{/snippet}
</Story>

<Story
	name="Empty"
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('soc.empty'))).toBeInTheDocument();
	}}
>
	{#snippet template()}
		<SocialProvidersPage
			{...props}
			client={createFakeExternalProviders({ providers: [] })}
			settings={settings()}
		/>
	{/snippet}
</Story>

<Story
	name="Load failed"
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('soc.loadFailed'))).toBeInTheDocument();
	}}
>
	{#snippet template()}
		<SocialProvidersPage
			{...props}
			client={createFakeExternalProviders({ fail: 500 })}
			settings={settings()}
		/>
	{/snippet}
</Story>

<Story
	name="No access"
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('soc.noAccess'))).toBeInTheDocument();
	}}
>
	{#snippet template()}
		<SocialProvidersPage
			{...props}
			canRead={false}
			client={createFakeExternalProviders()}
			settings={settings()}
		/>
	{/snippet}
</Story>
