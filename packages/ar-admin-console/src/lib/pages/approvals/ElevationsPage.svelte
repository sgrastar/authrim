<script lang="ts">
	import { untrack } from 'svelte';
	import type { ApprovalGrant, ApprovalRequest, ApprovalsClient } from '#lib/api/approvals.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import CellText from '#lib/ui/patterns/CellText.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import FilterBar from '#lib/ui/patterns/FilterBar.svelte';
	import FormDialog from '#lib/ui/patterns/FormDialog.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Pagination from '#lib/ui/patterns/Pagination.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import TextArea from '#lib/ui/primitives/TextArea.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import AgentConfirmationCard from './AgentConfirmationCard.svelte';
	import { createApprovalsList, type TeamOf } from './approvals-list.svelte';
	import {
		actionName,
		canEndGrant,
		grantStatus,
		refusalText,
		surfaceName,
		usesGrant,
		type ApprovalsAccess
	} from './approvals-model';
	import { createClock } from './clock.svelte';
	import GrantBadge from './GrantBadge.svelte';
	import ListNotices from './ListNotices.svelte';
	import OperationFacts from './OperationFacts.svelte';
	import TenantFilter from './TenantFilter.svelte';

	/**
	 * Platform → Approvals → Elevation grants: the temporary access approved requests gave, what
	 * can still be used first, with a way to end it early; then the confirmation an administrator's
	 * own agent asked for, opened by its ID (the API has no list of those).
	 */
	interface Props {
		client: Pick<
			ApprovalsClient,
			'list' | 'revokeGrant' | 'agentElevation' | 'decideAgentElevation'
		>;
		access: ApprovalsAccess;
		tenants: ReadonlyArray<{ id: string; name: string }>;
		currentTenantId: string;
		teamOf: TeamOf;
		/** Opens the request that gave the access. */
		onopen: (request: ApprovalRequest) => void;
	}

	let { client, access, tenants, currentTenantId, teamOf, onopen }: Props = $props();

	interface Row {
		grant: ApprovalGrant;
		request: ApprovalRequest;
	}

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

	let page = $state(1);
	let pageSize = $state(50);
	const rows = $derived.by(() => {
		const active = ({ grant }: Row) => grantStatus(grant, clock.now) === 'active';
		return list.requests
			.flatMap((request) => request.grants.map((grant): Row => ({ grant, request })))
			.sort((a, b) => Number(active(b)) - Number(active(a)) || b.grant.issuedAt - a.grant.issuedAt);
	});
	const shownPage = $derived(Math.min(page, Math.max(1, Math.ceil(rows.length / pageSize))));

	let ending = $state.raw<Row | null>(null);
	let note = $state('');
	let busy = $state(false);
	let error = $state('');

	function askEnd(row: Row) {
		note = error = '';
		ending = row;
	}

	async function end() {
		if (!ending) return;
		const { request, grant } = ending;
		busy = true;
		error = '';
		try {
			await client.revokeGrant(request.tenantId, request.id, grant.id, note);
			ending = null;
			toast.success(t('apv.g.revoke.done'));
			await list.load(true);
		} catch (failure) {
			error = refusalText(failure);
		} finally {
			busy = false;
		}
	}

	const columns = $derived([
		{ key: 'what', label: t('apv.col.what') },
		...(tenants.length > 1 ? [{ key: 'tenant', label: t('apv.tenant'), width: '10%' }] : []),
		{ key: 'who', label: t('apv.g.col.who'), width: '12%' },
		{ key: 'issued', label: t('apv.g.col.issued'), width: '18%' },
		{ key: 'ends', label: t('apv.g.col.ends'), width: '18%' },
		{ key: 'state', label: t('apv.filter.state'), width: '11%' },
		{ key: 'actions', label: t('apv.g.col.actions'), width: '16%' }
	]);
</script>

{#snippet pager()}
	<Pagination
		page={shownPage}
		{pageSize}
		total={rows.length}
		pageSizes={[50, 100]}
		onchange={(nextPage, nextSize) => {
			page = nextSize === pageSize ? nextPage : 1;
			pageSize = nextSize;
		}}
	/>
{/snippet}

<Page>
	<PageHeader title={t('nav.pv.elevations')}>
		{#snippet actions()}
			{#if access.read && list.phase === 'ready'}
				<Button onclick={() => list.load()}>{t('apv.refresh')}</Button>
			{/if}
		{/snippet}
	</PageHeader>

	{#if !access.read && !access.agents}
		<EmptyState icon="lock" title={t('access.none.title')} />
	{/if}

	{#if access.read}
		{#if tenants.length > 1}
			<FilterBar results={list.phase === 'ready' ? rows.length : undefined}>
				<TenantFilter {list} {tenants} />
			</FilterBar>
		{/if}
		<ListNotices {list} />
		<Card
			title={t('apv.g.title')}
			info={t('apv.g.info')}
			flush
			footer={list.phase === 'ready' && rows.length > pageSize ? pager : undefined}
		>
			{#if list.phase === 'loading'}
				<LoadingState label={t('common.loading')} />
			{:else if list.phase === 'forbidden'}
				<EmptyState icon="lock" title={t('access.none.title')} />
			{:else if list.phase === 'failed'}
				<EmptyState icon="warningCircle" title={t('apv.loadFailed')}>
					{#snippet action()}
						<Button size="sm" onclick={() => list.load()}>{t('common.retry')}</Button>
					{/snippet}
				</EmptyState>
			{:else}
				<DataTable
					caption={t('apv.g.title')}
					{columns}
					rows={rows.slice((shownPage - 1) * pageSize, shownPage * pageSize)}
					rowKey={({ request, grant }) => `${request.tenantId}/${grant.id}`}
					minWidth="1030px"
					onrowopen={({ request }) => onopen(request)}
					rowOpenLabel={({ request }) =>
						t('apv.open', { name: request.reason ?? actionName(request.action) })}
				>
					{#snippet cell(row, column)}
						{@const { grant, request } = row}
						{#if column.key === 'what'}
							<CellText
								title={actionName(request.action)}
								description={surfaceName(request.surface)}
							/>
						{:else if column.key === 'tenant'}
							{list.tenantName(request.tenantId)}
						{:else if column.key === 'who'}
							{@const name = list.adminName(request.tenantId, grant.actorId)}
							{#if name}{name}{:else}<code>{grant.actorId}</code>{/if}
						{:else if column.key === 'issued'}
							<DateTime value={grant.issuedAt} />
						{:else if column.key === 'ends'}
							<DateTime value={grant.revokedAt ?? grant.expiresAt} />
						{:else if column.key === 'state'}
							<GrantBadge {grant} now={clock.now} />
						{:else if canEndGrant(grant, clock.now)}
							{#if grantStatus(grant, clock.now) === 'expired'}
								<span class="hint">{t('apv.maybeExpired')}</span>
							{/if}
							{#if !usesGrant(request)}
								<span class="hint">{t('apv.g.byRequest')}</span>
							{:else if access.revoke}
								<Button size="sm" onclick={() => askEnd(row)}>{t('apv.g.revoke')}</Button>
							{/if}
						{/if}
					{/snippet}
					{#snippet empty()}<EmptyState icon="clock" title={t('apv.g.empty')} />{/snippet}
				</DataTable>
			{/if}
		</Card>
	{/if}

	{#if access.agents}
		<AgentConfirmationCard
			{client}
			tenant={tenants.find(({ id }) => id === currentTenantId) ?? {
				id: currentTenantId,
				name: currentTenantId
			}}
		/>
	{/if}
</Page>

<FormDialog
	open={ending !== null}
	size="wide"
	title={t('apv.g.revoke.title')}
	description={t('apv.g.revoke.body')}
	submitLabel={t('apv.g.revoke')}
	{busy}
	{error}
	onsubmit={end}
	oncancel={() => (ending = null)}
>
	{#if ending}<OperationFacts request={ending.request} />{/if}
	<TextArea label={t('apv.note')} hint={t('apv.note.hint')} rows={3} bind:value={note} />
</FormDialog>

<style>
	.hint {
		color: var(--text-muted);
		font-size: var(--fs-caption);
		line-height: var(--lh-body);
	}
</style>
