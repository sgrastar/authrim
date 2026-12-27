<script lang="ts">
	import type { Snippet } from 'svelte';

	/**
	 * One email provider on a line: its place in the order (when it has one), what it is, and the
	 * controls for it at the end.
	 */
	interface Props {
		id: string;
		name: string;
		description: string;
		/** Its place in the sending order, from 1. */
		rank?: number;
		/** Facts and marks under the description. */
		children: Snippet;
		actions?: Snippet;
	}

	let { id, name, description, rank, children, actions }: Props = $props();
</script>

<li class="provider" data-provider={id}>
	{#if rank !== undefined}<span class="provider__rank">{rank}</span>{/if}
	<div class="provider__body">
		<h3 class="provider__name">{name}</h3>
		{#if description}<p class="provider__desc">{description}</p>{/if}
		<div class="provider__facts">{@render children()}</div>
	</div>
	{#if actions}<div class="provider__actions">{@render actions()}</div>{/if}
</li>

<style>
	.provider {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px 14px;
		padding: var(--tile-pad);
		border: 1px solid var(--border-subtle);
		border-radius: var(--radius-panel);
		background: var(--bg-card);
	}

	.provider__rank {
		display: grid;
		flex-shrink: 0;
		place-items: center;
		width: 28px;
		height: 28px;
		border-radius: 50%;
		background: var(--bg-subtle);
		font-weight: var(--fw-semibold);
		font-variant-numeric: tabular-nums;
	}

	.provider__body {
		display: grid;
		flex: 1 1 220px;
		gap: 4px;
		min-width: 0;
		overflow-wrap: anywhere;
	}

	.provider__name {
		margin: 0;
		font-size: var(--fs-heading);
		font-weight: var(--fw-semibold);
	}

	.provider__desc {
		margin: 0;
		color: var(--text-secondary);
		font-size: var(--fs-body);
	}

	.provider__facts {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px 14px;
		color: var(--text-muted);
		font-size: var(--fs-caption);
	}

	.provider__actions {
		display: flex;
		align-items: center;
		gap: 6px;
		margin-inline-start: auto;
	}
</style>
