<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, userEvent, waitFor, within } from 'storybook/test';
	import { persona } from '#lib/access/personas.js';
	import { createFakeCacheMode } from '#lib/api/fake/cache-mode-fake.js';
	import { createFakeRuntimeProfiles } from '#lib/api/fake/runtime-profiles-fake.js';
	import { createFakeSettings } from '#lib/api/fake/settings-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { settingText } from '#lib/settings/setting-text.js';
	import RuntimePage from './RuntimePage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Monitoring/Runtime and cache',
		component: RuntimePage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Monitoring → Runtime / cache (`/admin/monitoring/runtime`): the platform’s cache mode (`/api/admin/settings/cache-mode`), its audit and residency profiles (`/api/admin/runtime-profiles`, only the default can be changed) and conformance testing. System administrators only.'
				}
			}
		}
	});

	const platform = () => persona('platform').access;
	const body = () => within(document.body);
</script>

<Story
	name="Loaded"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('rt.cache.unsaved'));
		await canvas.findByText('Standard Audit');
		await canvas.findByText('EU Residency');
		// A profile whose references are missing cannot become the default.
		await expect(
			canvas.queryByRole('button', {
				name: t('rt.default.setNamed', { name: 'SIEM forwarding' })
			})
		).toBeNull();
		await userEvent.click(await canvas.findByText(t('settings.advanced')));
		await waitFor(() =>
			expect(
				canvas.getByLabelText(t(settingText('feature.conformance_enabled').label))
			).toBeVisible()
		);
	}}
>
	{#snippet template()}
		<RuntimePage
			cacheMode={createFakeCacheMode({ delay: 50 })}
			profiles={createFakeRuntimeProfiles({ delay: 50 })}
			settings={createFakeSettings({ access: platform, latency: 50 })}
			access={platform()}
		/>
	{/snippet}
</Story>

<Story
	name="Changing the cache mode"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(
			await canvas.findByRole('button', { name: t('rt.cache.switch.maintenance') })
		);
		const dialog = await body().findByRole('dialog');
		await userEvent.click(
			within(dialog).getByRole('button', { name: t('rt.cache.switch.maintenance') })
		);
		await canvas.findByText(t('rt.cache.maintenance.title'));
		await canvas.findByRole('button', { name: t('rt.cache.switch.fixed') });
	}}
>
	{#snippet template()}
		<RuntimePage
			cacheMode={createFakeCacheMode()}
			profiles={createFakeRuntimeProfiles()}
			settings={createFakeSettings({ access: platform })}
			access={platform()}
		/>
	{/snippet}
</Story>

<Story
	name="Changing a default profile"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const set = t('rt.default.setNamed', { name: 'EU Residency' });
		await userEvent.click(await canvas.findByRole('button', { name: set }));
		const dialog = await body().findByRole('dialog');
		await userEvent.click(within(dialog).getByRole('button', { name: t('rt.default.set') }));
		await canvas.findByRole('button', {
			name: t('rt.default.setNamed', { name: 'Default Residency' })
		});
		await expect(canvas.queryByRole('button', { name: set })).toBeNull();
	}}
>
	{#snippet template()}
		<RuntimePage
			cacheMode={createFakeCacheMode({ mode: 'fixed' })}
			profiles={createFakeRuntimeProfiles()}
			settings={createFakeSettings({ access: platform })}
			access={platform()}
		/>
	{/snippet}
</Story>

<Story
	name="No profiles"
	play={async ({ canvasElement }) => {
		const found = await within(canvasElement).findAllByText(t('rt.profiles.empty'));
		await expect(found).toHaveLength(2);
	}}
>
	{#snippet template()}
		<RuntimePage
			cacheMode={createFakeCacheMode({ mode: 'maintenance' })}
			profiles={createFakeRuntimeProfiles({
				state: { audit: [], residency: [], defaults: { audit: '', residency: '' } }
			})}
			settings={createFakeSettings({ access: platform })}
			access={platform()}
		/>
	{/snippet}
</Story>

<Story
	name="Load failed"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('load.error.title'));
		await canvas.findByText(t('rt.unavailable.title'));
	}}
>
	{#snippet template()}
		<RuntimePage
			cacheMode={createFakeCacheMode({ failGet: 500 })}
			profiles={createFakeRuntimeProfiles({ failGet: 'unexposed' })}
			settings={createFakeSettings({ access: platform })}
			access={platform()}
		/>
	{/snippet}
</Story>

<Story
	name="Tenant administrator"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('access.none.title'));
		await expect(canvas.queryByText(t('rt.cache.title'))).toBeNull();
	}}
>
	{#snippet template()}
		{@const admin = persona('tenant').access}
		<RuntimePage
			cacheMode={createFakeCacheMode()}
			profiles={createFakeRuntimeProfiles()}
			settings={createFakeSettings({ access: () => admin })}
			access={admin}
		/>
	{/snippet}
</Story>
