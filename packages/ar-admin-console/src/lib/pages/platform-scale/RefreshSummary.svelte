<script lang="ts">
	import type {
		PlatformScaleClient,
		RefreshSharding,
		RefreshStats
	} from '#lib/api/platform-scale.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';

	/** The open tenant's refresh token sharding and token counts, read only. */
	interface Props {
		client: PlatformScaleClient;
		/** The configuration, read by the page (the authorization code card needs it too). */
		sharding: RefreshSharding | null;
		failed: boolean;
	}

	let { client, sharding, failed }: Props = $props();

	let stats = $state<RefreshStats[] | null>(null);
	let statsFailed = $state(false);

	$effect(() => {
		let current = true;
		client.refreshStats().then(
			(read) => current && (stats = read),
			() => current && (statsFailed = true)
		);
		return () => (current = false);
	});

	const columns = $derived([
		{ key: 'generation', label: t('psc.generation') },
		{ key: 'total', label: t('psc.refresh.col.total'), align: 'end' as const },
		{ key: 'active', label: t('psc.refresh.col.active'), align: 'end' as const },
		{ key: 'revoked', label: t('psc.refresh.col.revoked'), align: 'end' as const },
		{ key: 'expired', label: t('psc.refresh.col.expired'), align: 'end' as const }
	]);
</script>

<Card title={t('psc.refresh.title')}>
	<div class="stack">
		{#if failed}
			<Callout tone="warning">{t('psc.loadFailed')}</Callout>
		{:else if !sharding}
			<LoadingState label={t('psc.loading')} />
		{:else}
			<DetailList ruled>
				<DetailItem label={t('psc.generation')}>{sharding.generation}</DetailItem>
				<DetailItem label={t('psc.current')}>{sharding.shardCount}</DetailItem>
				{#each sharding.previous as previous (previous.generation)}
					<DetailItem label={t('psc.refresh.previous', { generation: previous.generation })}>
						{t('psc.refresh.shards', { count: previous.shardCount })}
					</DetailItem>
				{/each}
			</DetailList>
		{/if}

		{#if statsFailed}
			<Callout tone="warning">{t('psc.refresh.statsFailed')}</Callout>
		{:else if stats && stats.length === 0}
			<p class="note">{t('psc.refresh.empty')}</p>
		{:else if stats}
			<DataTable
				caption={t('psc.refresh.stats')}
				{columns}
				rows={stats}
				rowKey={(row) => String(row.generation)}
				scrollFocusable
			>
				{#snippet cell(row, column)}
					{row[column.key as keyof RefreshStats]}
				{/snippet}
			</DataTable>
		{/if}
		<p class="note">{t('psc.refresh.note')}</p>
	</div>
</Card>

<style>
	.stack {
		display: grid;
		gap: var(--space-related);
	}

	.note {
		margin: 0;
		font-size: var(--fs-label);
		color: var(--text-secondary);
	}
</style>
