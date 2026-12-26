<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fireEvent, waitFor } from 'storybook/test';
	import { fakePlatformCapacity } from '#lib/api/fake/platform-capacity-fake.js';
	import { fakePlatformReplication } from '#lib/api/fake/platform-replication-fake.js';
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
						'Platform → Infrastructure → Scale (`/admin/platform/infra/scale`, `/api/admin/settings/*-shards`, `/refresh-token-sharding`): one system scale sets the shard count of every store, and the regions share the shards out (saved together after a confirmation, one setting after the other). The counts themselves are listed read only. Only a system administrator may open it.'
				}
			}
		}
	});

	const full = { read: true, write: true, replication: true, capacity: 'edit' as const };
	/** The saves the "Save stops at a step" story asks for, in order. */
	const saves: string[] = [];
	/** The two cards for the whole environment, each story with clients of its own. */
	const ops = () => ({
		replication: fakePlatformReplication(),
		capacity: fakePlatformCapacity(),
		tenants: [
			{ id: 'default', name: 'Default' },
			{ id: 'acme', name: 'Acme' }
		]
	});
</script>

<Story
	name="Default"
	play={async ({ canvas }) => {
		const scale = await canvas.findByRole('slider', { name: t('psc.scale.field') });
		await expect(scale).toHaveValue('12');
		await expect(scale).toHaveAttribute('step', '3');
		await expect(canvas.getAllByRole('checkbox', { checked: true })).toHaveLength(3);
		await expect(canvas.queryByRole('button', { name: t('psc.uneven.align') })).toBeNull();
	}}
>
	{#snippet template()}
		<PlatformScalePage {...ops()} client={fakePlatformScale()} access={full} />
	{/snippet}
</Story>

<Story
	name="Change the scale"
	play={async ({ canvas, userEvent }) => {
		const scale = await canvas.findByRole('slider', { name: t('psc.scale.field') });
		await fireEvent.input(scale, { target: { value: '24' } });
		await userEvent.click(await canvas.findByRole('button', { name: t('common.save') }));
		const dialog = await canvas.findByRole('dialog', { name: t('psc.confirm.title') });
		await expect(dialog).toHaveTextContent(t('psc.change', { from: '12', to: '24' }));
		await expect(dialog).toHaveTextContent(t('psc.challenge.confirm'));
		await userEvent.click(canvas.getAllByRole('button', { name: t('common.save') }).at(-1)!);
		await canvas.findByText(t('psc.toast.saved'));
		await expect(
			canvas.getByText(t('psc.logins.value', { count: 113 }), { selector: 'dd' })
		).toBeVisible();
	}}
>
	{#snippet template()}
		<PlatformScalePage {...ops()} client={fakePlatformScale()} access={full} />
		<Toaster />
	{/snippet}
</Story>

<!-- A fourth region: the shares become equal and the scale moves on to a multiple of four. -->
<Story
	name="Add a region"
	play={async ({ canvas, userEvent }) => {
		const region = await canvas.findByRole('checkbox', {
			name: new RegExp(t('psc.region.name.wnam'))
		});
		await userEvent.click(region);
		await expect(canvas.getByRole('slider', { name: t('psc.scale.field') })).toHaveAttribute(
			'step',
			'4'
		);
		await expect(
			canvas.getByRole('slider', {
				name: new RegExp(t('psc.region.share', { region: t('psc.region.name.apac') }))
			})
		).toHaveValue('25');
	}}
>
	{#snippet template()}
		<PlatformScalePage {...ops()} client={fakePlatformScale()} access={full} />
	{/snippet}
</Story>

<!-- At the smallest scale a small share is less than one shard: the page says so. -->
<Story
	name="Share too small"
	play={async ({ canvas }) => {
		const scale = await canvas.findByRole('slider', { name: t('psc.scale.field') });
		await fireEvent.input(scale, { target: { value: '3' } });
		await fireEvent.input(
			canvas.getByRole('slider', {
				name: new RegExp(t('psc.region.share', { region: t('psc.region.name.apac') }))
			}),
			{ target: { value: '98' } }
		);
		await expect(await canvas.findByRole('alert')).toHaveTextContent(t('psc.region.name.weur'));
	}}
>
	{#snippet template()}
		<PlatformScalePage {...ops()} client={fakePlatformScale()} access={full} />
	{/snippet}
</Story>

<!-- The stored counts differ: saving the same scale aligns them. -->
<Story
	name="Uneven counts"
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole('button', { name: t('psc.uneven.align') }));
		const dialog = await canvas.findByRole('dialog', { name: t('psc.confirm.title') });
		await expect(dialog).toHaveTextContent(t('psc.change', { from: '4', to: '12' }));
	}}
>
	{#snippet template()}
		<PlatformScalePage
			{...ops()}
			client={fakePlatformScale({
				settings: {
					code: { current: 4, source: 'default' },
					challenge: { current: 8, source: 'env' }
				},
				refresh: { shardCount: 4 }
			})}
			access={full}
		/>
		<Toaster />
	{/snippet}
</Story>

<!-- The third save fails: the page names it, and what was typed stays to save the rest. -->
<Story
	name="Save stops at a step"
	play={async ({ canvas, userEvent }) => {
		saves.length = 0;
		const scale = await canvas.findByRole('slider', { name: t('psc.scale.field') });
		await fireEvent.input(scale, { target: { value: '24' } });
		await userEvent.click(await canvas.findByRole('button', { name: t('common.save') }));
		await canvas.findByRole('dialog', { name: t('psc.confirm.title') });
		await userEvent.click(canvas.getAllByRole('button', { name: t('common.save') }).at(-1)!);
		await canvas.findByText(t('psc.stopped.title', { step: t('psc.revocation.title') }));
		await expect(canvas.getByRole('slider', { name: t('psc.scale.field') })).toHaveValue('24');
		// Nothing after the save that failed.
		await expect(saves).toEqual(['refresh', 'code', 'revocation']);
		// Saving again sends what is left, and not the two that are in place.
		saves.length = 0;
		// The scale typed is now the one in force, so the rest is offered as an alignment.
		await userEvent.click(await canvas.findByRole('button', { name: t('psc.uneven.align') }));
		await canvas.findByRole('dialog', { name: t('psc.confirm.title') });
		await userEvent.click(canvas.getByRole('button', { name: t('common.save') }));
		// Not the toast: one left by a story before this one would match as well.
		await waitFor(() => expect(saves).toEqual(['revocation', 'session', 'challenge', 'region']));
		await expect((await canvas.findAllByText(t('psc.toast.saved'))).length).toBeGreaterThan(0);
	}}
>
	{#snippet template()}
		<PlatformScalePage
			{...ops()}
			client={fakePlatformScale({ failSaveOf: 'revocation', saves })}
			access={full}
		/>
		<Toaster />
	{/snippet}
</Story>

<!-- A click on the map does what the checkbox of that region does. -->
<Story
	name="Choose a region on the map"
	play={async ({ canvas, canvasElement, userEvent }) => {
		const region = await canvas.findByRole('checkbox', {
			name: new RegExp(t('psc.region.name.oc'))
		});
		await expect(region).not.toBeChecked();
		const land = await waitFor(() => {
			const path = canvasElement.querySelector('[data-region="oc"]');
			if (!path) throw new Error('no outline for oc');
			return path;
		});
		await userEvent.click(land);
		await expect(region).toBeChecked();
		await expect(land).toHaveClass(/land--chosen/);
		// Africa has no place of its own to keep data: a click changes nothing.
		await userEvent.click(canvasElement.querySelector('[data-region="afr"]')!);
		await expect(
			canvas.getByRole('checkbox', { name: new RegExp(t('psc.region.name.afr')) })
		).not.toBeChecked();
	}}
>
	{#snippet template()}
		<PlatformScalePage {...ops()} client={fakePlatformScale()} access={full} />
	{/snippet}
</Story>

<!-- The tenant's data has to stay in Europe: the other regions cannot be chosen. -->
<Story
	name="Regions limited by residency"
	play={async ({ canvas }) => {
		await expect(
			await canvas.findByRole('checkbox', { name: new RegExp(t('psc.region.name.apac')) })
		).toBeDisabled();
		await expect(
			canvas.getByRole('checkbox', { name: new RegExp(t('psc.region.name.eeur')) })
		).toBeEnabled();
		await expect(canvas.getAllByText(t('psc.region.blocked.residency'))).toHaveLength(4);
		await expect(canvas.getAllByText(t('psc.region.blocked.placement'))).toHaveLength(2);
	}}
>
	{#snippet template()}
		<PlatformScalePage
			{...ops()}
			client={fakePlatformScale({
				region: {
					regions: [{ region: 'weur', startShard: 0, endShard: 11, shardCount: 12 }],
					allowedRegions: ['weur', 'eeur']
				}
			})}
			access={full}
		/>
	{/snippet}
</Story>

<Story
	name="Confirm revocation reset"
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByText(t('psc.individual.title')));
		await userEvent.click(await canvas.findByRole('button', { name: t('psc.reset') }));
		await canvas.findByRole('dialog', { name: t('psc.reset.title') });
		await expect(canvas.getByText(t('psc.reset.body'))).toBeVisible();
	}}
>
	{#snippet template()}
		<PlatformScalePage {...ops()} client={fakePlatformScale()} access={full} />
		<Toaster />
	{/snippet}
</Story>

<Story
	name="Read only"
	play={async ({ canvas }) => {
		await canvas.findByText(t('psc.readOnly'));
		await canvas.findByText(t('psc.summary.title'));
		await expect(canvas.queryByRole('slider')).toBeNull();
		for (const box of canvas.getAllByRole('checkbox')) await expect(box).toBeDisabled();
	}}
>
	{#snippet template()}
		<PlatformScalePage
			{...ops()}
			client={fakePlatformScale()}
			access={{ read: true, write: false, replication: false, capacity: 'view' }}
		/>
	{/snippet}
</Story>

<Story
	name="Region problems"
	play={async ({ canvas }) => {
		await canvas.findByText(t('psc.region.errors'));
	}}
>
	{#snippet template()}
		<PlatformScalePage
			{...ops()}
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
	play={async ({ canvas }) => {
		await canvas.findByRole('button', { name: t('psc.retry') });
		await expect(canvas.queryByRole('slider')).toBeNull();
	}}
>
	{#snippet template()}
		<PlatformScalePage
			{...ops()}
			client={fakePlatformScale({
				failOn: { shardSetting: 500, regionShards: 500, refreshStats: 500 }
			})}
			access={full}
		/>
	{/snippet}
</Story>
