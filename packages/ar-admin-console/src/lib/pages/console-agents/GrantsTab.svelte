<script lang="ts">
	import { untrack } from 'svelte';
	import { ApiError } from '#lib/api/api-error.js';
	import {
		AGENT_GRANT_STATUSES,
		type AgentGrant,
		type AgentGrantStatus,
		type ConsoleAgentsClient
	} from '#lib/api/console-agents.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import CellText from '#lib/ui/patterns/CellText.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import FilterBar from '#lib/ui/patterns/FilterBar.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import Pagination from '#lib/ui/patterns/Pagination.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { adminNames, type AdminLookup } from './admin-names';
	import { nameOr, type ConsoleAgentsAccess } from './console-agents-model';
	import GrantStatusBadge from './GrantStatusBadge.svelte';

	/** The grants, newest first, a page at a time from the API; a row opens its grant. */
	interface Props {
		client: ConsoleAgentsClient;
		admins: AdminLookup;
		access: ConsoleAgentsAccess;
		onopen: (grantId: string) => void;
	}

	let { client, admins, access, onopen }: Props = $props();

	let grants = $state<AgentGrant[]>([]);
	let total = $state(0);
	let page = $state(1);
	let pageSize = $state(50);
	let status = $state('');
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');
	let names = $state<ReadonlyMap<string, string>>(new Map());
	/** Only the answer to the last request is shown. */
	let request = 0;

	async function load() {
		const mine = ++request;
		phase = 'loading';
		try {
			const found = await client.listGrants({
				status: status ? (status as AgentGrantStatus) : undefined,
				page,
				pageSize
			});
			if (mine !== request) return;
			const last = Math.max(1, Math.ceil(found.total / pageSize));
			if (page > last) {
				// The list has become shorter than the page asked for.
				page = last;
				return void load();
			}
			grants = found.grants;
			total = found.total;
			phase = 'ready';
		} catch (failure) {
			if (mine !== request) return;
			phase = failure instanceof ApiError && failure.status === 403 ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		untrack(() => {
			void load();
			if (access.admins) void adminNames(admins).then((found) => (names = found));
		});
	});

	function filter(next: string) {
		status = next;
		page = 1;
		void load();
	}

	const statusOptions = $derived([
		{ value: '', label: t('cag.filter.all') },
		...AGENT_GRANT_STATUSES.map((value) => ({ value, label: t(`cag.status.${value}`) }))
	]);
	const columns = $derived([
		{ key: 'agent', label: t('cag.col.agent') },
		{ key: 'delegator', label: t('cag.col.delegator'), width: '15%' },
		{ key: 'purpose', label: t('cag.col.purpose'), width: '22%' },
		{ key: 'status', label: t('cag.col.status'), width: '12%' },
		{ key: 'expires', label: t('cag.col.expires'), width: '16%' },
		{ key: 'used', label: t('cag.col.used'), width: '16%' }
	]);
</script>

{#snippet pager()}
	<Pagination
		{page}
		{pageSize}
		{total}
		pageSizes={[50, 100]}
		onchange={(nextPage, nextSize) => {
			page = nextSize === pageSize ? nextPage : 1;
			pageSize = nextSize;
			void load();
		}}
	/>
{/snippet}

{#if phase === 'forbidden'}
	<EmptyState icon="lock" title={t('access.none.title')} />
{:else}
	<FilterBar
		results={phase === 'ready' ? total : undefined}
		active={status !== ''}
		onclear={() => filter('')}
	>
		<Select
			label={t('cag.col.status')}
			size="sm"
			inline
			options={statusOptions}
			value={status}
			onchange={filter}
		/>
	</FilterBar>
	<Card
		title={t('cag.list.title')}
		info={t('cag.list.info')}
		flush
		footer={phase === 'ready' && total > 50 ? pager : undefined}
	>
		{#if phase === 'loading'}
			<LoadingState label={t('common.loading')} />
		{:else if phase === 'failed'}
			<EmptyState icon="warningCircle" title={t('cag.list.failed')}>
				{#snippet action()}
					<Button size="sm" onclick={() => void load()}>{t('common.retry')}</Button>
				{/snippet}
			</EmptyState>
		{:else}
			<DataTable
				caption={t('cag.list.title')}
				{columns}
				rows={grants}
				rowKey={(row) => row.id}
				minWidth="960px"
				onrowopen={(row) => onopen(row.id)}
				rowOpenLabel={(row) => t('cag.list.open', { name: row.clientId })}
			>
				{#snippet cell(row, column)}
					{#if column.key === 'agent'}
						<CellText title={row.clientId} description={row.machinePrincipalId ?? undefined} />
					{:else if column.key === 'delegator'}
						{nameOr(names, row.delegatorId)}
					{:else if column.key === 'purpose'}
						{row.purpose ?? t('cag.none')}
					{:else if column.key === 'status'}
						<GrantStatusBadge grant={row} />
					{:else if column.key === 'expires'}
						{#if row.expiresAt === null}{t('cag.none')}{:else}<DateTime
								value={row.expiresAt}
							/>{/if}
					{:else if row.lastUsedAt === null}
						{t('cag.never')}
					{:else}
						<DateTime value={row.lastUsedAt} />
					{/if}
				{/snippet}
				{#snippet empty()}
					{#if status}
						<EmptyState icon="robot" title={t('cag.list.noMatch')} />
					{:else}
						<EmptyState
							icon="robot"
							title={t('cag.list.empty')}
							description={t('cag.list.emptyBody')}
						/>
					{/if}
				{/snippet}
			</DataTable>
		{/if}
	</Card>
{/if}
