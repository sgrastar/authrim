<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, userEvent, waitFor } from 'storybook/test';
	import { persona } from '#lib/access/personas.js';
	import { fakeAccountLifecycle } from '#lib/api/fake/account-lifecycle-fake.js';
	import { createFakeSettings } from '#lib/api/fake/settings-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { settingText } from '#lib/settings/setting-text.js';
	import LifecyclePage from './LifecyclePage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Users/Account lifecycle',
		component: LifecyclePage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Users → Account lifecycle (`/admin/users/lifecycle`): guest accounts and applying the guest retention to existing ones (`/api/admin/account-lifecycle/*`), then the settings for guests, unfinished sign-ups and deleted accounts.'
				}
			}
		}
	});

	const label = (key: string) => t(settingText(key).label);
	const userHref = (userId: string) => `/admin/users/all/${userId}`;
</script>

{#snippet page(who: 'tenant' | 'viewer' | 'none')}
	{@const access =
		who === 'none'
			? { platform: false, roles: ['custom_none'], permissions: [] }
			: persona(who).access}
	<LifecyclePage
		lifecycle={fakeAccountLifecycle({ delay: 100 })}
		settings={createFakeSettings({ access: () => access, latency: 100 })}
		tenantId="acme"
		{userHref}
		{access}
	/>
{/snippet}

<Story
	name="Loaded"
	play={async ({ canvas }) => {
		await canvas.findByRole('link', { name: 'guest_01a9' });
		await canvas.findByText(t('set.section.unfinishedSignups'));
		const setHere = await canvas.findByRole('checkbox', {
			name: new RegExp(`${label('account-lifecycle.guest.deletion_enabled')}$`)
		});
		// An unsaved setting holds the preview back until it is saved.
		await userEvent.click(setHere);
		await waitFor(() =>
			expect(canvas.getByRole('button', { name: t('lc.retention.preview') })).toBeDisabled()
		);
	}}
>
	{#snippet template()}{@render page('tenant')}{/snippet}
</Story>

<Story
	name="View only"
	play={async ({ canvas }) => {
		await canvas.findByRole('link', { name: 'guest_01a9' });
		await canvas.findByText(t('settings.readOnly.title'));
	}}
>
	{#snippet template()}{@render page('viewer')}{/snippet}
</Story>

<Story
	name="No access"
	play={async ({ canvas }) => {
		await canvas.findByText(t('access.none.title'));
		await expect(canvas.queryByText(t('lc.guests.title'))).toBeNull();
	}}
>
	{#snippet template()}{@render page('none')}{/snippet}
</Story>
