<script lang="ts">
	import { untrack } from 'svelte';
	import type { ApprovalRequest, ApprovalsClient } from '#lib/api/approvals.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { APPROVAL_TONE } from '#lib/pages/support/support-model.js';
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
	import Select from '#lib/ui/primitives/Select.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { createApprovalsList, type TeamOf } from './approvals-list.svelte';
	import {
		actionName,
		isWaiting,
		newestFirst,
		QUEUE_STATUSES,
		queueStatus,
		surfaceName,
		waitingFirst,
		type ApprovalsAccess,
		type QueueStatus
	} from './approvals-model';
	import { createClock } from './clock.svelte';
	import ListNotices from './ListNotices.svelte';
	import TenantFilter from './TenantFilter.svelte';

	/**
	 * Platform → Approvals → Approval queue: the requests waiting for a decision, the next to run
	 * out first, then the closed ones. A request belongs to a tenant; the tenants are read one by
	 * one and shown together. Opening a request shows what it covers and offers the decision.
	 */
	interface Props {
		client: Pick<ApprovalsClient, 'list'>;
		access: ApprovalsAccess;
		tenants: ReadonlyArray<{ id: string; name: string }>;
		currentTenantId: string;
		teamOf: TeamOf;
		onopen: (request: ApprovalRequest) => void;
	}

	let { client, access, tenants, currentTenantId, teamOf, onopen }: Props = $props();

	const list = createApprovalsList(() => ({
		client,
		tenants,
		currentTenantId,
		teamOf: access.admins ? teamOf : undefined
	}));
	const clock = createClock();

	$effect(() => {
		if (access.read) untrack(() => void list.load());
	});

	let status = $state('');
	let kind = $state('');
	let page = $state(1);
	let pageSize = $state(50);

	const kinds = $derived([...new Set(list.requests.map((request) => request.surface))].sort());
	const matching = $derived(
		list.requests.filter(
			(request) =>
				(!kind || request.surface === kind) &&
				(!status || queueStatus(request, clock.now) === status)
		)
	);
	const waiting = $derived(
		matching.filter((request) => isWaiting(request, clock.now)).sort(waitingFirst)
	);
	const closed = $derived(
		matching.filter((request) => !isWaiting(request, clock.now)).sort(newestFirst)
	);
	const lastPage = $derived(Math.max(1, Math.ceil(closed.length / pageSize)));
	const shownPage = $derived(Math.min(page, lastPage));
	const waitingState = $derived(status === 'pending' || status === 'partially_approved');

	const columns = $derived([
		{ key: 'what', label: t('apv.col.what'), width: '20%' },
		...(tenants.length > 1 ? [{ key: 'tenant', label: t('apv.tenant'), width: '13%' }] : []),
		{ key: 'by', label: t('sop.col.by'), width: '14%' },
		{ key: 'reason', label: t('sop.col.reason') },
		{ key: 'requested', label: t('sop.col.requested'), width: '18%' },
		{ key: 'state', label: t('apv.filter.state'), width: '15%' }
	]);
	const nameOf = (request: ApprovalRequest) =>
		`${surfaceName(request.surface)} · ${actionName(request.action)}`;
	const statusName = (value: QueueStatus) =>
		value === 'used' ? t('apv.stepUp.used') : t(`sop.approval.${value}`);
</script>

{#snippet table(title: string, rows: ApprovalRequest[], emptyTitle: string)}
	<DataTable
		caption={title}
		{columns}
		{rows}
		rowKey={(row) => `${row.tenantId}/${row.id}`}
		minWidth="1030px"
		onrowopen={onopen}
		rowOpenLabel={(row) => t('apv.open', { name: row.reason ?? nameOf(row) })}
	>
		{#snippet cell(row, column)}
			{#if column.key === 'what'}
				<CellText title={actionName(row.action)} description={surfaceName(row.surface)} />
			{:else if column.key === 'tenant'}
				{list.tenantName(row.tenantId)}
			{:else if column.key === 'by'}
				{@const name = list.adminName(row.tenantId, row.requesterId)}
				{#if name}{name}{:else}<code>{row.requesterId}</code>{/if}
			{:else if column.key === 'reason'}
				{row.reason ?? '—'}
			{:else if column.key === 'requested'}
				<DateTime value={row.requestedAt} />
			{:else}
				{@const current = queueStatus(row, clock.now)}
				{#if current}
					<Badge tone={current === 'used' ? 'neutral' : APPROVAL_TONE[current]}
						>{statusName(current)}</Badge
					>
				{:else}
					<code>{row.status}</code>
				{/if}
				{#if isWaiting(row, clock.now)}
					<span class="deadline"
						>{t('apv.col.expires')}: <DateTime value={row.expiresAt} style="time" /></span
					>
				{/if}
			{/if}
		{/snippet}
		{#snippet empty()}<EmptyState icon="clipboardText" title={emptyTitle} />{/snippet}
	</DataTable>
{/snippet}

{#snippet pager()}
	<Pagination
		page={shownPage}
		{pageSize}
		total={closed.length}
		pageSizes={[50, 100]}
		onchange={(nextPage, nextSize) => {
			page = nextSize === pageSize ? nextPage : 1;
			pageSize = nextSize;
		}}
	/>
{/snippet}

<Page>
	<PageHeader title={t('nav.pv.queue')}>
		{#snippet actions()}
			{#if access.read && list.phase === 'ready'}
				<Button onclick={() => list.load()}>{t('apv.refresh')}</Button>
			{/if}
		{/snippet}
	</PageHeader>

	{#if !access.read || list.phase === 'forbidden'}
		<EmptyState icon="lock" title={t('access.none.title')} />
	{:else}
		<FilterBar
			results={list.phase === 'ready' ? matching.length : undefined}
			active={status !== '' || kind !== ''}
			onclear={() => {
				status = kind = '';
				page = 1;
			}}
		>
			<TenantFilter {list} {tenants} />
			<Select
				label={t('apv.filter.state')}
				hideLabel
				size="sm"
				options={[
					{ value: '', label: t('apv.filter.state.all') },
					...QUEUE_STATUSES.map((value) => ({ value, label: statusName(value) }))
				]}
				bind:value={status}
				onchange={() => (page = 1)}
			/>
			<Select
				label={t('apv.filter.kind')}
				hideLabel
				size="sm"
				options={[
					{ value: '', label: t('apv.filter.kind.all') },
					...[...new Set([...kinds, ...(kind ? [kind] : [])])].map((value) => ({
						value,
						label: surfaceName(value)
					}))
				]}
				bind:value={kind}
				onchange={() => (page = 1)}
			/>
		</FilterBar>
		<ListNotices {list} />

		{#if list.phase === 'loading'}
			<LoadingState label={t('common.loading')} />
		{:else if list.phase === 'failed'}
			<EmptyState icon="warningCircle" title={t('apv.loadFailed')}>
				{#snippet action()}
					<Button size="sm" onclick={() => list.load()}>{t('common.retry')}</Button>
				{/snippet}
			</EmptyState>
		{:else}
			{#if !status || waitingState}
				<Card title={t('apv.waiting.title')} flush>
					{@render table(t('apv.waiting.title'), waiting, t('apv.waiting.empty'))}
				</Card>
			{/if}
			{#if !waitingState}
				<Card
					title={t('apv.closed.title')}
					flush
					footer={closed.length > pageSize ? pager : undefined}
				>
					{@render table(
						t('apv.closed.title'),
						closed.slice((shownPage - 1) * pageSize, shownPage * pageSize),
						t('apv.closed.empty')
					)}
				</Card>
			{/if}
		{/if}
	{/if}
</Page>

<style>
	.deadline {
		display: block;
		color: var(--text-muted);
		font-size: var(--fs-caption);
		line-height: var(--lh-body);
	}
</style>
