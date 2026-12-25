<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect } from 'storybook/test';
	import ApiSurfaceWidenedBanner from './ApiSurfaceWidenedBanner.svelte';

	const { Story } = defineMeta({
		component: ApiSurfaceWidenedBanner,
		tags: ['autodocs'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Shown on every page once the environment accepts more operations than when the page was loaded (for example after a setup opens the write routes): a flat full-width band in the app shell’s `banner` slot, in the same info tone and shape as the release pause notice. Parts of a page that hid themselves because a route was missing do not come back by themselves, so the band stays until the page is loaded again. It sits in a status region that is always there, so screen readers announce it. Use the language and theme toolbars to see it in each language (Arabic is right to left) and in each theme.'
				}
			}
		}
	});
</script>

<Story
	name="More operations"
	args={{ active: true }}
	play={async ({ canvas }) => {
		const status = canvas.getByRole('status');
		await expect(status).toBeVisible();
		await expect(status.textContent?.trim()).not.toBe('');
	}}
/>

<Story
	name="Nothing to show"
	args={{ active: false }}
	play={async ({ canvas }) => {
		await expect(canvas.getByRole('status').textContent?.trim()).toBe('');
	}}
/>
