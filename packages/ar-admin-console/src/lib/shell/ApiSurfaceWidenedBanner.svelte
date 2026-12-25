<script lang="ts">
	import { apiSurfaceWidened } from '#lib/api/api-surface-widened.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';

	/**
	 * Says on every page that the environment now accepts more operations than when the page was
	 * loaded, and that loading it again shows them all: a flat full-width band in the shell's
	 * `banner` slot, like the release pause notice. It stays until the page is loaded again, since
	 * nothing else brings back the parts that hid themselves. The status region itself is always
	 * there, so screen readers announce the text when it appears.
	 */
	interface Props {
		/** Whether to show it. Not given: follows what the Admin API last listed. */
		active?: boolean;
	}

	let { active }: Props = $props();

	const shown = $derived(active ?? apiSurfaceWidened.active);
</script>

<div role="status">
	{#if shown}
		<p class="surface-widened">{t('common.apiSurfaceWidened')}</p>
	{/if}
</div>

<style>
	.surface-widened {
		margin: 0;
		padding: 6px var(--space-page-x);
		border-block-end: 1px solid color-mix(in srgb, var(--info) 24%, transparent);
		background: var(--info-bg);
		color: var(--info-text);
		font-size: var(--fs-small);
		text-align: center;
		overflow-wrap: anywhere;
	}
</style>
