<script lang="ts">
	import { onMount } from 'svelte';
	import type { IdentityMappingClient, MappingSetSummary } from '#lib/api/identity-mapping.js';
	import { ApiError } from '#lib/api/api-error.js';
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
	let phase = $state<'loading' | 'ready' | 'failed' | 'forbidden'>('loading');
	async function load() {
		phase = 'loading';
		try {
			rows = (await client.sets(tenantId)).sets;
			phase = 'ready';
		} catch (error) {
			phase = error instanceof ApiError && error.forbidden ? 'forbidden' : 'failed';
		}
	}
	onMount(() => void load());
	const columns = $derived([
		{ key: 'name', label: t('ms.col.name') },
		{ key: 'owner', label: t('ms.col.owner'), width: '16%' },
		{ key: 'state', label: t('ms.col.state'), width: '14%' },
		{ key: 'created', label: t('ms.col.created'), width: '15%' },
		{ key: 'updated', label: t('ms.col.updated'), width: '15%' }
	]);
</script>

<Page>
	<PageHeader title={t('nav.data.mappingSets')} description={t('mc.page.setsDesc')}>
		{#snippet actions()}{#if canWrite}<Button variant="primary" icon="plus" href={hrefOf('new')}
					>{t('ms.create')}</Button
				>{/if}{/snippet}
	</PageHeader>
	<Card title={t('nav.data.mappingSets')} flush>
		{#if phase === 'loading'}<LoadingState label={t('common.loading')} />
		{:else if phase === 'forbidden'}<EmptyState icon="lock" title={t('access.none.title')} />
		{:else if phase === 'failed'}<EmptyState icon="warningCircle" title={t('mc.loadFailed')}>
				{#snippet action()}<Button size="sm" onclick={load}>{t('common.retry')}</Button>{/snippet}
			</EmptyState>
		{:else}<DataTable
				caption={t('nav.data.mappingSets')}
				{columns}
				{rows}
				rowKey={(row) => row.id}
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
