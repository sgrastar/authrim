<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, userEvent, within } from 'storybook/test';
	import { fakePlatformScale } from '#lib/api/fake/platform-scale-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Toaster from '#lib/ui/toast/Toaster.svelte';
	import PlatformScalePage from './PlatformScalePage.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Platform/Scale',
		component: PlatformScalePage,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Platform → Infrastructure → Scale (`/admin/platform/infra/scale`, `/api/admin/settings/*-shards`): shard counts of the authorization code, session, challenge and token revocation stores (saved per card after a confirmation), and read-only summaries of the region shard settings and refresh token sharding. Only a system administrator may open it.'
				}
			}
		}
	});

	const full = { read: true, write: true };
</script>

<Story
	name="Default"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText('apac');
		await canvas.findByText(t('psc.source.env'));
		await expect(canvas.getAllByRole('button', { name: t('psc.save') })).toHaveLength(4);
	}}
>
	{#snippet template()}
		<PlatformScalePage client={fakePlatformScale()} access={full} />
	{/snippet}
</Story>

<Story
	name="Confirm save"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		const field = await canvas.findByRole('textbox', {
			name: new RegExp(t('psc.challenge.title'))
		});
		await userEvent.clear(field);
		await userEvent.type(field, '8');
		await userEvent.tab();
		const buttons = canvas.getAllByRole('button', { name: t('psc.save') });
		await userEvent.click(buttons.find((button) => !(button as HTMLButtonElement).disabled)!);
		const dialog = await body.findByRole('dialog');
		await expect(within(dialog).getByText(t('psc.challenge.confirm'))).toBeVisible();
	}}
>
	{#snippet template()}
		<PlatformScalePage client={fakePlatformScale()} access={full} />
		<Toaster />
	{/snippet}
</Story>

<Story
	name="Confirm revocation reset"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const body = within(canvasElement.ownerDocument.body);
		await userEvent.click(await canvas.findByRole('button', { name: t('psc.reset') }));
		const dialog = await body.findByRole('dialog');
		await expect(within(dialog).getByText(t('psc.reset.body'))).toBeVisible();
	}}
>
	{#snippet template()}
		<PlatformScalePage client={fakePlatformScale()} access={full} />
		<Toaster />
	{/snippet}
</Story>

<Story
	name="Read only"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('psc.readOnly'));
		await canvas.findByText('apac');
		await expect(canvas.queryByRole('button', { name: t('psc.save') })).toBeNull();
	}}
>
	{#snippet template()}
		<PlatformScalePage client={fakePlatformScale()} access={{ read: true, write: false }} />
	{/snippet}
</Story>

<Story
	name="Region problems"
	play={async ({ canvasElement }) => {
		await within(canvasElement).findByText(t('psc.region.errors'));
	}}
>
	{#snippet template()}
		<PlatformScalePage
			client={fakePlatformScale({
				region: { errors: ['CRITICAL: user-client group has mismatched shard counts!'] },
				stats: []
			})}
			access={full}
		/>
	{/snippet}
</Story>

<Story
	name="Load failed"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await canvas.findByText(t('psc.refresh.statsFailed'));
		await expect((await canvas.findAllByText(t('psc.loadFailed'))).length).toBeGreaterThan(1);
	}}
>
	{#snippet template()}
		<PlatformScalePage
			client={fakePlatformScale({
				failOn: { shardSetting: 500, regionShards: 500, refreshStats: 500 }
			})}
			access={full}
		/>
	{/snippet}
</Story>
