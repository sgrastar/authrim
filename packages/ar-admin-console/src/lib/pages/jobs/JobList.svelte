<script lang="ts">
	import { untrack } from 'svelte';
	import { hasPermission, type AdminAccess } from '#lib/access/access.js';
	import { ApiError } from '#lib/api/api-error.js';
	import {
		JOB_STATUSES,
		type AdminJob,
		type JobStatus,
		type PlatformJobsClient
	} from '#lib/api/platform-jobs.js';
	import type { TenantRef } from '#lib/auth/tenant-scope.svelte.js';
	import { hasMessage, i18n, t } from '#lib/i18n/i18n.svelte.js';
	import { formatNumber } from '#lib/ui/format.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import FilterBar from '#lib/ui/patterns/FilterBar.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { JOB_KINDS, JOB_STATUS_TONE, isJobStatus, jobCounts, jobKindKey } from './job-labels';

	/**
	 * One tenant's jobs, newest first, narrowed by status and kind. The tenant is chosen here
	 * because jobs are kept per tenant and platform pages have none selected in the header.
	 */
	interface Props {
		client: PlatformJobsClient;
		tenants: readonly TenantRef[];
		tenantId: string | null;
		ontenantchange?: (tenantId: string) => void;
		onopen: (tenantId: string, jobId: string) => void;
		access: AdminAccess;
	}

	let { client, tenants, tenantId = $bindable(), ontenantchange, onopen, access }: Props = $props();

	const canRead = $derived(hasPermission(access, 'admin:jobs:read'));

	let status = $state('');
	let kind = $state('');
	let rows = $state.raw<AdminJob[]>([]);
	let next = $state<string | null>(null);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');
	let loadingMore = $state(false);
	let moreFailed = $state(false);

	const query = (cursor?: string) => ({
		status: (status || undefined) as JobStatus | undefined,
		type: kind || undefined,
		cursor
	});

	let generation = 0;
	async function load(): Promise<void> {
		const mine = ++generation;
		loadingMore = false;
		moreFailed = false;
		if (!canRead) {
			phase = 'forbidden';
			return;
		}
		if (!tenantId) return;
		phase = 'loading';
		try {
			const page = await client.list(tenantId, query());
			if (mine !== generation) return;
			rows = page.jobs;
			next = page.next;
			phase = 'ready';
		} catch (error) {
			if (mine !== generation) return;
			phase = error instanceof ApiError && error.forbidden ? 'forbidden' : 'failed';
		}
	}

	async function loadMore(): Promise<void> {
		if (!next || !tenantId) return;
		const mine = generation;
		loadingMore = true;
		moreFailed = false;
		try {
			const page = await client.list(tenantId, query(next));
			if (mine !== generation) return;
			const seen = new Set(rows.map((row) => row.job_id));
			rows = [...rows, ...page.jobs.filter((row) => !seen.has(row.job_id))];
			next = page.next;
		} catch {
			if (mine === generation) moreFailed = true;
		} finally {
			if (mine === generation) loadingMore = false;
		}
	}

	$effect(() => {
		void [canRead, tenantId, status, kind];
		untrack(load);
	});

	function chooseTenant(id: string): void {
		tenantId = id;
		ontenantchange?.(id);
	}

	const kindName = (type: string) => {
		const key = jobKindKey(type, hasMessage);
		return key ? t(key) : type;
	};
</script>

{#if phase === 'forbidden'}
	<EmptyState icon="lock" title={t('access.none.title')} />
{:else if !tenantId}
	<EmptyState icon="stack" title={t('pinf.noTenant')} />
{:else}
	<div class="stack">
		<FilterBar
			active={!!status || !!kind}
			onclear={() => {
				status = '';
				kind = '';
			}}
		>
			<Select
				label={t('pinf.tenant')}
				inline
				size="sm"
				options={tenants.map((tenant) => ({ value: tenant.id, label: tenant.name }))}
				value={tenantId}
				onchange={chooseTenant}
			/>
			<Select
				label={t('pinf.jobs.filter.status')}
				hideLabel
				size="sm"
				options={[
					{ value: '', label: t('pinf.jobs.filter.status.all') },
					...JOB_STATUSES.map((value) => ({ value, label: t(`pinf.jobs.status.${value}`) }))
				]}
				bind:value={status}
			/>
			<Select
				label={t('pinf.jobs.filter.type')}
				hideLabel
				size="sm"
				options={[
					{ value: '', label: t('pinf.jobs.filter.type.all') },
					...JOB_KINDS.map((value) => ({ value, label: kindName(value) }))
				]}
				bind:value={kind}
			/>
		</FilterBar>

		{#if phase === 'loading'}
			<LoadingState label={t('common.loading')} />
		{:else if phase === 'failed'}
			<EmptyState
				icon="warning"
				title={t('pinf.jobs.loadFailed')}
				description={t('load.error.body')}
			>
				{#snippet action()}
					<Button onclick={load}>{t('load.retry')}</Button>
				{/snippet}
			</EmptyState>
		{:else}
			<Card title={t('pinf.jobs.list.title')} info={t('pinf.jobs.list.info')} flush>
				{#snippet actions()}
					<Button size="sm" onclick={load}>{t('pinf.refresh')}</Button>
				{/snippet}
				<DataTable
					caption={t('pinf.jobs.list.title')}
					columns={[
						{ key: 'type', label: t('pinf.jobs.col.type') },
						{ key: 'status', label: t('pinf.jobs.col.status'), width: '14%' },
						{ key: 'progress', label: t('pinf.jobs.col.progress'), width: '16%' },
						{ key: 'error', label: t('pinf.jobs.col.error'), width: '22%' },
						{ key: 'created', label: t('pinf.jobs.col.created'), width: '18%' }
					]}
					{rows}
					rowKey={(row) => row.job_id}
					onrowopen={(row) => tenantId && onopen(tenantId, row.job_id)}
					rowOpenLabel={(row) => t('pinf.jobs.open', { name: kindName(row.type), id: row.job_id })}
				>
					{#snippet cell(row, column)}
						{#if column.key === 'type'}
							<span class="cell-name">{kindName(row.type)}</span>
							<span class="second"><code>{row.job_id}</code></span>
						{:else if column.key === 'status'}
							{#if isJobStatus(row.status)}
								<Badge tone={JOB_STATUS_TONE[row.status]}
									>{t(`pinf.jobs.status.${row.status}`)}</Badge
								>
							{:else}
								<code>{row.status}</code>
							{/if}
						{:else if column.key === 'progress'}
							{@const counts = jobCounts(row)}
							{#if counts}
								{formatNumber(counts.processed, i18n.locale)} / {formatNumber(
									counts.total,
									i18n.locale
								)}
							{:else if row.progress?.stage}
								<code>{row.progress.stage}</code>
							{:else}
								—
							{/if}
						{:else if column.key === 'error'}
							{#if row.error_code}<code>{row.error_code}</code>{:else}—{/if}
						{:else if row.created_at}
							<DateTime value={row.created_at} stacked />
						{:else}
							—
						{/if}
					{/snippet}
					{#snippet empty()}
						<EmptyState
							icon="file"
							title={status || kind ? t('pinf.jobs.noMatch') : t('pinf.jobs.empty')}
						/>
					{/snippet}
				</DataTable>
				{#if next}
					<div class="more">
						{#if moreFailed}
							<Callout tone="danger" live>{t('pinf.jobs.moreFailed')}</Callout>
						{/if}
						<Button size="sm" loading={loadingMore} onclick={loadMore}>{t('pinf.jobs.more')}</Button
						>
					</div>
				{/if}
			</Card>
		{/if}
	</div>
{/if}

<style>
	.stack {
		display: grid;
		gap: var(--space-field);
	}

	.cell-name {
		font-weight: var(--fw-name);
	}

	.second {
		display: block;
		color: var(--text-muted);
		font-size: var(--fs-caption);
		line-height: var(--lh-body);
	}

	.more {
		display: grid;
		justify-items: center;
		gap: var(--space-related);
		padding: var(--box-pad);
	}
</style>
