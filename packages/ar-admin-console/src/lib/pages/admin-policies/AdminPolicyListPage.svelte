<script lang="ts">
	import { untrack } from 'svelte';
	import type { AdminPoliciesClient, AdminPolicy } from '#lib/api/admin-policies.js';
	import { ApiError } from '#lib/api/api-error.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import CellText from '#lib/ui/patterns/CellText.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import FilterBar from '#lib/ui/patterns/FilterBar.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Pagination from '#lib/ui/patterns/Pagination.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import OnOff from '#lib/ui/primitives/OnOff.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import type { AdminPoliciesAccess } from './admin-policies-model';

	/**
	 * Platform → Administrators → Admin policies: the tenant's rules that allow or deny
	 * administrator actions, highest priority first. A row opens its policy.
	 */
	interface Props {
		client: AdminPoliciesClient;
		access: AdminPoliciesAccess;
		newHref: string;
		onopen: (policyId: string) => void;
		pageSize?: number;
	}

	let { client, access, newHref, onopen, pageSize = 20 }: Props = $props();

	let policies = $state<AdminPolicy[]>([]);
	let total = $state(0);
	let page = $state(1);
	let activeOnly = $state(false);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');

	let generation = 0;
	async function load() {
		const mine = ++generation;
		phase = 'loading';
		try {
			const result = await client.list({
				activeOnly,
				limit: pageSize,
				offset: (page - 1) * pageSize
			});
			if (mine !== generation) return;
			policies = result.items;
			total = result.total;
			phase = 'ready';
		} catch (failure) {
			if (mine !== generation) return;
			phase = failure instanceof ApiError && failure.status === 403 ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		void [activeOnly, page];
		if (access.read) untrack(() => void load());
	});

	function show(value: string) {
		activeOnly = value === 'active';
		page = 1;
	}

	const columns = $derived([
		{ key: 'policy', label: t('apo.col.policy') },
		{ key: 'effect', label: t('apo.col.effect'), width: '10%' },
		{ key: 'resource', label: t('apo.col.resource'), width: '22%' },
		{ key: 'actions', label: t('apo.col.actions'), width: '16%' },
		{ key: 'priority', label: t('apo.col.priority'), width: '9%', align: 'end' as const },
		{ key: 'state', label: t('apo.col.state'), width: '10%' }
	]);
	const filterOptions = $derived([
		{ value: '', label: t('apo.filter.all') },
		{ value: 'active', label: t('apo.filter.active') }
	]);
</script>

<Page>
	<PageHeader title={t('nav.pa.policies')}>
		{#snippet actions()}
			{#if access.write}
				<Button variant="primary" icon="plus" href={newHref}>{t('apo.create')}</Button>
			{/if}
		{/snippet}
	</PageHeader>

	{#if !access.read || phase === 'forbidden'}
		<EmptyState icon="lock" title={t('access.none.title')} />
	{:else}
		<Callout icon="info">{t('apo.notEnforced')}</Callout>

		<FilterBar
			results={phase === 'ready' ? total : undefined}
			active={activeOnly}
			onclear={() => show('')}
		>
			<Select
				size="sm"
				label={t('apo.filter.label')}
				options={filterOptions}
				bind:value={() => (activeOnly ? 'active' : ''), show}
			/>
		</FilterBar>

		<Card title={t('apo.list.title')} flush>
			{#if phase === 'loading'}
				<LoadingState label={t('common.loading')} />
			{:else if phase === 'failed'}
				<EmptyState icon="warningCircle" title={t('apo.list.loadFailed')}>
					{#snippet action()}
						<Button size="sm" onclick={load}>{t('common.retry')}</Button>
					{/snippet}
				</EmptyState>
			{:else}
				<DataTable
					caption={t('apo.list.title')}
					{columns}
					rows={policies}
					rowKey={(row) => row.id}
					onrowopen={(row) => onopen(row.id)}
					rowOpenLabel={(row) => t('apo.list.open', { name: row.displayName ?? row.name })}
					minWidth="640px"
				>
					{#snippet cell(row, column)}
						{#if column.key === 'policy'}
							<CellText title={row.displayName ?? row.name} description={row.name}>
								{#if row.system}<Badge tone="info">{t('apo.system')}</Badge>{/if}
							</CellText>
						{:else if column.key === 'effect'}
							<Badge tone={row.effect === 'deny' ? 'danger' : 'success'}>
								{t(row.effect === 'deny' ? 'apo.effect.deny' : 'apo.effect.allow')}
							</Badge>
						{:else if column.key === 'resource'}
							<code>{row.resourcePattern}</code>
						{:else if column.key === 'actions'}
							<code>{row.actions.join(', ')}</code>
						{:else if column.key === 'priority'}
							{row.priority}
						{:else}
							<OnOff on={row.active} />
						{/if}
					{/snippet}
					{#snippet empty()}
						<EmptyState
							icon="shield"
							title={t(activeOnly ? 'apo.list.noMatch' : 'apo.list.empty')}
						/>
					{/snippet}
				</DataTable>
				{#if total > pageSize}
					<Pagination {total} {pageSize} {page} onchange={(next) => (page = next)} />
				{/if}
			{/if}
		</Card>
	{/if}
</Page>
