<script lang="ts">
	import type { PlatformScaleClient, RegionShards } from '#lib/api/platform-scale.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { sharePercent } from './platform-scale-model';

	/** The open tenant's region shard settings, read only. */
	let { client }: { client: PlatformScaleClient } = $props();

	let region = $state<RegionShards | null>(null);
	let failed = $state(false);

	let generation = 0;
	async function load(): Promise<void> {
		const mine = ++generation;
		failed = false;
		try {
			const read = await client.regionShards();
			if (mine === generation) region = read;
		} catch {
			if (mine === generation) failed = true;
		}
	}

	$effect(() => {
		void load();
	});

	const columns = $derived([
		{ key: 'region', label: t('psc.region.col.region') },
		{ key: 'range', label: t('psc.region.col.range') },
		{ key: 'shards', label: t('psc.region.col.shards'), align: 'end' as const },
		{ key: 'share', label: t('psc.region.col.share'), align: 'end' as const }
	]);
</script>

<Card title={t('psc.region.title')}>
	{#if failed}
		<div class="stack">
			<Callout tone="warning">{t('psc.loadFailed')}</Callout>
			<div><Button onclick={() => void load()}>{t('psc.retry')}</Button></div>
		</div>
	{:else if !region}
		<LoadingState label={t('psc.loading')} />
	{:else}
		{@const total = region.totalShards}
		<div class="stack">
			{#if region.errors.length > 0}
				<Callout tone="danger" title={t('psc.region.errors')}>
					{#each region.errors as message (message)}<div>{message}</div>{/each}
				</Callout>
			{/if}
			{#if region.warnings.length > 0}
				<Callout tone="warning" title={t('psc.region.warnings')}>
					{#each region.warnings as message (message)}<div>{message}</div>{/each}
				</Callout>
			{/if}
			<DetailList ruled>
				<DetailItem label={t('psc.generation')}>{region.generation}</DetailItem>
				<DetailItem label={t('psc.region.total')}>{total}</DetailItem>
				<DetailItem label={t('psc.region.previous')}>{region.previousGenerations}</DetailItem>
				{#if region.updatedAt !== null}
					<DetailItem label={t('psc.region.updated')}>
						<DateTime value={region.updatedAt} />
					</DetailItem>
				{/if}
				{#if region.updatedBy}
					<DetailItem label={t('psc.region.updatedBy')}>{region.updatedBy}</DetailItem>
				{/if}
			</DetailList>
			<DataTable
				caption={t('psc.region.title')}
				{columns}
				rows={region.regions}
				rowKey={(row) => row.region}
				scrollFocusable
			>
				{#snippet cell(row, column)}
					{#if column.key === 'region'}
						{row.region}
					{:else if column.key === 'range'}
						{row.shardCount > 0 ? `${row.startShard}–${row.endShard}` : '—'}
					{:else if column.key === 'shards'}
						{row.shardCount}
					{:else}
						{sharePercent(row.shardCount, total)}%
					{/if}
				{/snippet}
			</DataTable>
		</div>
	{/if}
</Card>

<style>
	.stack {
		display: grid;
		gap: var(--space-related);
	}
</style>
