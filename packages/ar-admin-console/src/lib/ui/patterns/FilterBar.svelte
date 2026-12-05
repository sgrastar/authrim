<script lang="ts">
	import type { Snippet } from 'svelte';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Button from '../primitives/Button.svelte';

	/**
	 * The row above a list that narrows it: a SearchField, then filters (Select, SelectMenu,
	 * DateRangeField — all `size="sm"`, so they line up), then the number of results and a way
	 * back to everything. Sits directly above the table's card.
	 *
	 * - The result count is announced when it changes, so a screen-reader user hears the effect
	 *   of each filter.
	 * - "Clear filters" appears only while something narrows the list (`active`).
	 * - With `onsubmit` the bar is an explicit search: a primary button (and Enter in a text field)
	 *   reads the list; `dirty` says the filters were edited since the last search.
	 * - Wraps on narrow screens; the search box takes the space that is left.
	 */
	interface Props {
		/** Accessible name of the search landmark. */
		label?: string;
		/** The search box (SearchField size="sm"). */
		search?: Snippet;
		/** Filters, in the order people narrow by. */
		children?: Snippet;
		/** Number of results after filtering; omit while loading. */
		results?: number;
		/** Whether any search text or filter is set. */
		active?: boolean;
		onclear?: () => void;
		/**
		 * Makes the bar an explicit search: the list is read when this fires (the 検索 button, or
		 * Enter in a text field), not when a filter changes.
		 */
		onsubmit?: () => void;
		/** The filters were edited but not searched yet. */
		dirty?: boolean;
		/** A search is running. */
		searching?: boolean;
		/** One filter per row (for bars of wide, growing controls); default wraps them inline. */
		stacked?: boolean;
	}

	let {
		label = t('filter.region'),
		search,
		children,
		results,
		active = false,
		onclear,
		onsubmit,
		dirty = false,
		searching = false,
		stacked = false
	}: Props = $props();
</script>

<!-- Enter in a text field (not in an open list of choices) searches. -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
	class="filter-bar"
	role="search"
	aria-label={label}
	onkeydown={(event) => {
		const target = event.target;
		if (!onsubmit || event.key !== 'Enter' || event.isComposing || searching) return;
		if (!(target instanceof HTMLInputElement)) return;
		if (target.readOnly || target.disabled || target.getAttribute('aria-expanded') === 'true')
			return;
		event.preventDefault();
		onsubmit();
	}}
>
	{#if search}<div class="filter-bar__search">{@render search()}</div>{/if}
	{#if children}<div class="filter-bar__filters" class:filter-bar__filters--stacked={stacked}>
			{@render children()}
		</div>{/if}
	<div class="filter-bar__end">
		{#if onsubmit}
			{#if dirty}
				<span class="filter-bar__dirty" role="status">{t('filter.unapplied')}</span>
			{/if}
			<Button size="sm" variant="primary" icon="search" loading={searching} onclick={onsubmit}
				>{t('filter.search')}</Button
			>
		{/if}
		<p class="filter-bar__count" aria-live="polite">
			{results === undefined ? '' : t('filter.results', { n: results })}
		</p>
		{#if active && onclear}
			<Button size="sm" variant="ghost" icon="close" onclick={onclear}
				>{t('filter.clearAll')}</Button
			>
		{/if}
	</div>
</div>

<style>
	.filter-bar {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-end;
		gap: var(--space-related) 12px;
	}

	.filter-bar__search {
		flex: 1 1 240px;
		max-width: 360px;
	}

	.filter-bar__filters {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-end;
		gap: var(--space-related);
	}

	/* One control per row, so adding chips never reflows the others. */
	.filter-bar__filters--stacked {
		flex-direction: column;
		flex-wrap: nowrap;
		align-items: flex-start;
		flex: 1 1 100%;
	}

	.filter-bar__end {
		display: flex;
		align-items: center;
		gap: var(--space-related);
		min-height: var(--control-h-sm);
		margin-inline-start: auto;
	}

	.filter-bar__dirty {
		color: var(--text-secondary);
		font-size: var(--fs-caption);
	}

	.filter-bar__count {
		margin: 0;
		color: var(--text-secondary);
		font-size: var(--fs-caption);
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
</style>
