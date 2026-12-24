<script lang="ts">
	import { untrack } from 'svelte';
	import type { AdminTeamClient, TeamAdmin } from '#lib/api/admin-team.js';
	import { ApiError } from '#lib/api/api-error.js';
	import {
		REQUESTS_READ,
		type SupportOpsClient,
		type SupportRequest
	} from '#lib/api/support-ops.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import SupportRequestDetail from './SupportRequestDetail.svelte';
	import { actionLabel, APPROVAL_TONE, approvalStatus } from './support-model';

	/**
	 * Recent requests for support actions: when, what, for how many accounts, by whom, why, and
	 * where the approval stands. Opening one shows the rest of it above the list. Administrators
	 * are named where the caller may read them, else by ID.
	 */
	interface Props {
		client: Pick<SupportOpsClient, 'requests' | 'action'>;
		/** Names the administrators; absent when the caller may not read them. */
		team?: Pick<AdminTeamClient, 'listAdmins'>;
		/** Whether the caller may read an action's state and result. */
		canReadResult: boolean;
	}

	let { client, team, canReadResult }: Props = $props();

	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');
	let rows = $state<SupportRequest[]>([]);
	let admins = $state<TeamAdmin[]>([]);
	let selectedId = $state<string | null>(null);
	const selected = $derived(rows.find((row) => row.id === selectedId) ?? null);

	const adminName = (id: string): string | null => {
		const admin = admins.find((candidate) => candidate.id === id);
		return admin ? admin.name || admin.email : null;
	};

	async function load() {
		phase = 'loading';
		try {
			const [requests, page] = await Promise.all([
				client.requests(),
				// Names only help reading: without them the IDs are shown.
				team?.listAdmins({ page: 1, limit: 100 }).catch(() => null)
			]);
			rows = requests;
			admins = page?.admins ?? [];
			phase = 'ready';
		} catch (failure) {
			phase = failure instanceof ApiError && failure.forbidden ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		untrack(() => void load());
	});
</script>

{#if selected}
	{#key selected.id}
		<SupportRequestDetail
			request={selected}
			{client}
			{adminName}
			{canReadResult}
			onclose={() => (selectedId = null)}
		/>
	{/key}
{/if}

<Card
	title={t('sop.requests.title')}
	info={t('sop.requests.info', { count: REQUESTS_READ })}
	flush={phase === 'ready'}
>
	{#if phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if phase === 'forbidden'}
		<EmptyState icon="lock" title={t('sop.requests.forbidden')} />
	{:else if phase === 'failed'}
		<EmptyState icon="warning" title={t('load.error.title')} description={t('load.error.body')}>
			{#snippet action()}<Button onclick={load}>{t('load.retry')}</Button>{/snippet}
		</EmptyState>
	{:else}
		<DataTable
			caption={t('sop.requests.title')}
			columns={[
				{ key: 'time', label: t('sop.col.requested'), width: '22%' },
				{ key: 'action', label: t('sop.col.action'), width: '16%' },
				{ key: 'by', label: t('sop.col.by'), width: '16%' },
				{ key: 'reason', label: t('sop.col.reason') },
				{ key: 'status', label: t('sop.col.approval'), width: '16%' }
			]}
			{rows}
			rowKey={(row) => row.id}
			minWidth="900px"
			onrowopen={(row) => (selectedId = row.id)}
			rowOpenLabel={(row) => t('sop.requests.open', { reason: row.reason ?? row.id })}
		>
			{#snippet cell(row, column)}
				{#if column.key === 'time'}
					<DateTime value={row.requestedAt} stacked />
				{:else if column.key === 'action'}
					{@const label = actionLabel(row.action)}
					{#if label}{t(label)}{:else}<code>{row.action}</code>{/if}
					<span class="second"
						>{row.accounts === null
							? t('sop.hidden')
							: t('sop.accounts', { count: row.accounts })}</span
					>
				{:else if column.key === 'by'}
					{@const name = adminName(row.requestedBy)}
					{#if name}{name}{:else}<code>{row.requestedBy}</code>{/if}
				{:else if column.key === 'reason'}
					{row.reason ?? '—'}
					{#if row.caseId}<span class="second">{t('sop.case', { id: row.caseId })}</span>{/if}
				{:else}
					{@const status = approvalStatus(row)}
					{#if status}
						<Badge tone={APPROVAL_TONE[status]}>{t(`sop.approval.${status}`)}</Badge>
					{:else}
						<code>{row.status}</code>
					{/if}
				{/if}
			{/snippet}
			{#snippet empty()}
				<EmptyState icon="clipboardText" title={t('sop.requests.empty')} />
			{/snippet}
		</DataTable>
	{/if}
</Card>

<style>
	.second {
		display: block;
		color: var(--text-muted);
		font-size: var(--fs-caption);
		line-height: var(--lh-body);
	}
</style>
