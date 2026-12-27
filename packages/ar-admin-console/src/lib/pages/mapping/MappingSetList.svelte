<script lang="ts">
	import { onMount } from 'svelte';
	import type { IdentityMappingClient, MappingSetSummary } from '#lib/api/identity-mapping.js';
	import { ApiError, isUnexposedRouteError } from '#lib/api/api-error.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import CellText from '#lib/ui/patterns/CellText.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	let {
		client,
		tenantId,
		canWrite,
		hrefOf,
		onopen
	}: {
		client: IdentityMappingClient;
		tenantId: string;
		canWrite: boolean;
		hrefOf: (id: string) => string;
		onopen: (id: string) => void;
	} = $props();
	let rows = $state<MappingSetSummary[]>([]);
	let phase = $state<'loading' | 'ready' | 'failed' | 'forbidden' | 'unavailable'>('loading');
	async function load() {
		phase = 'loading';
		try {
			rows = (await client.sets(tenantId)).sets;
			phase = 'ready';
		} catch (error) {
			phase =
				error instanceof ApiError && error.forbidden
					? 'forbidden'
					: isUnexposedRouteError(error)
						? 'unavailable'
						: 'failed';
		}
	}
	onMount(() => void load());
	const columns = $derived([
		{ key: 'name', label: t('ms.col.name') },
		// A date and time stay on one line (a second zone, when shown, goes under it), so the date
		// columns are as wide as the longest form (en, "12/02/2026, 05:45 GMT+5:45": 26 monospace
		// characters plus the cell's padding); the name takes the rest and wraps, so a long name
		// never makes the table scroll sideways. Below the table's own floor (these columns plus
		// 10rem for the name) the table scrolls instead of wrapping the name letter by letter.
		{ key: 'owner', label: t('ms.col.owner'), width: '7rem' },
		{ key: 'state', label: t('ms.col.state'), width: '6rem' },
		{ key: 'created', label: t('ms.col.created'), width: '14rem' },
		{ key: 'updated', label: t('ms.col.updated'), width: '14rem' }
	]);
</script>

<Page>
	<PageHeader title={t('nav.data.mappingSets')}>
		{#snippet actions()}{#if canWrite && phase !== 'unavailable'}<Button
					variant="primary"
					icon="plus"
					href={hrefOf('new')}>{t('ms.create')}</Button
				>{/if}{/snippet}
	</PageHeader>
	<Card title={t('nav.data.mappingSets')} flush>
		{#if phase === 'loading'}<LoadingState label={t('common.loading')} />
		{:else if phase === 'forbidden'}<EmptyState icon="lock" title={t('access.none.title')} />
		{:else if phase === 'unavailable'}<EmptyState icon="map" title={t('mc.unavailable')} />
		{:else if phase === 'failed'}<EmptyState icon="warningCircle" title={t('mc.loadFailed')}>
				{#snippet action()}<Button size="sm" onclick={load}>{t('common.retry')}</Button>{/snippet}
			</EmptyState>
		{:else}<DataTable
				caption={t('nav.data.mappingSets')}
				{columns}
				{rows}
				rowKey={(row) => row.id}
				minWidth="51rem"
				onrowopen={(row) => onopen(row.id)}
				rowOpenLabel={(row) => t('ms.open', { name: row.display_name ?? row.field_mapping_key })}
			>
				{#snippet cell(row, column)}
					{#if column.key === 'name'}<CellText
							title={row.display_name ?? row.field_mapping_key}
							description={row.description ?? undefined}
						/>
					{:else if column.key === 'owner'}{t(
							row.owner === 'platform' ? 'mc.nav.platform' : 'ms.tenant'
						)}
					{:else if column.key === 'state'}<Badge tone={row.enabled ? 'success' : 'neutral'}
							>{t(row.enabled ? 'ms.enabled' : 'ms.disabled')}</Badge
						>
					{:else if column.key === 'created'}<DateTime value={row.created_at} stacked />
					{:else if column.key === 'updated'}<DateTime value={row.updated_at} stacked />{/if}
				{/snippet}
				{#snippet empty()}<EmptyState icon="map" title={t('ms.empty')} />{/snippet}
			</DataTable>{/if}
	</Card>
</Page>
