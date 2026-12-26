<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, fn, waitFor } from 'storybook/test';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import RegionMap from './RegionMap.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Platform/Scale region map',
		component: RegionMap,
		tags: ['autodocs'],
		parameters: {
			docs: {
				description: {
					component:
						'The world map of the Region distribution card on Platform → Infrastructure → Scale. The chosen regions stand out, with places where their data can be kept; a click on a region asks to choose it or take it away. The outlines are drawn ahead of time by `scripts/build-world-map.mjs` and loaded with the map, so the page needs no map library. The checkboxes of the card do the same as a click, so the map is one picture to assistive technology.'
				}
			}
		}
	});

	const land = (canvasElement: HTMLElement, region: string) =>
		waitFor(() => {
			const path = canvasElement.querySelector(`[data-region="${region}"]`);
			if (!path) throw new Error(`no outline for ${region}`);
			return path;
		});
</script>

<!-- Three regions hold data; any region may be clicked. -->
<Story
	name="Default"
	args={{ chosen: ['apac', 'enam', 'weur'], canToggle: () => true, ontoggle: fn() }}
	play={async ({ canvas, canvasElement, args, userEvent }) => {
		await userEvent.click(await land(canvasElement, 'oc'));
		await expect(args.ontoggle).toHaveBeenCalledWith('oc');
		await expect(
			canvas.getByRole('img', {
				name: t('psc.map.label', {
					regions: [
						t('psc.region.name.apac'),
						t('psc.region.name.enam'),
						t('psc.region.name.weur')
					].join(', ')
				})
			})
		).toBeVisible();
		// The dots are also told in words.
		await expect(canvas.getByRole('img')).toHaveAccessibleDescription(/Tokyo.*Sydney/);
		await expect(await land(canvasElement, 'apac')).toHaveClass(/land--chosen/);
		await expect(await land(canvasElement, 'oc')).not.toHaveClass(/land--chosen/);
	}}
/>

<!-- With no right to change the regions, a click does nothing. -->
<Story
	name="Read only"
	args={{ chosen: ['apac', 'enam', 'weur'], ontoggle: fn() }}
	play={async ({ canvasElement, args, userEvent }) => {
		await userEvent.click(await land(canvasElement, 'oc'));
		await expect(args.ontoggle).not.toHaveBeenCalled();
	}}
/>

<!-- The last region cannot be taken away, and regions outside Europe may not be chosen. -->
<Story
	name="Some regions closed"
	args={{
		chosen: ['weur'],
		canToggle: (region) => region === 'eeur',
		ontoggle: fn()
	}}
	play={async ({ canvasElement, args, userEvent }) => {
		await userEvent.click(await land(canvasElement, 'weur'));
		await userEvent.click(await land(canvasElement, 'apac'));
		await expect(args.ontoggle).not.toHaveBeenCalled();
		await userEvent.click(await land(canvasElement, 'eeur'));
		await expect(args.ontoggle).toHaveBeenCalledWith('eeur');
	}}
/>

<Story name="Every region" args={{ chosen: ['apac', 'enam', 'wnam', 'weur', 'eeur', 'oc'] }} />
