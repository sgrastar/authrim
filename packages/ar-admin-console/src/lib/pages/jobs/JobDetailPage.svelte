<script lang="ts">
	import { untrack } from 'svelte';
	import { hasPermission, type AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { ApiError } from '#lib/api/api-error.js';
	import type { AdminJob, JobResult, PlatformJobsClient } from '#lib/api/platform-jobs.js';
	import type { TenantRef } from '#lib/auth/tenant-scope.svelte.js';
	import { hasMessage, i18n, t } from '#lib/i18n/i18n.svelte.js';
	import CodeField from '#lib/ui/code/CodeField.svelte';
	import { formatNumber } from '#lib/ui/format.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import BackLink from '#lib/ui/primitives/BackLink.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import CopyButton from '#lib/ui/primitives/CopyButton.svelte';
	import ProgressBar from '#lib/ui/primitives/ProgressBar.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { JOB_STATUS_TONE, hasJobResult, isJobStatus, jobCounts, jobKindKey } from './job-labels';

	/** One job in full: where it stands, its attempts and error, what it was given, its result. */
	interface Props {
		client: PlatformJobsClient;
		tenant: TenantRef | null;
		jobId: string;
		backHref: string;
		access?: AdminAccess;
	}

	let { client, tenant, jobId, backHref, access }: Props = $props();

	const canRead = $derived(hasPermission(access ?? adminAccess.current, 'admin:jobs:read'));
	const tenantId = $derived(tenant?.id ?? null);

	let job = $state.raw<AdminJob | null>(null);
	let result = $state.raw<JobResult | null>(null);
	let resultFailed = $state(false);
	let phase = $state<'loading' | 'ready' | 'missing' | 'forbidden' | 'failed'>('loading');

	let generation = 0;
	async function load(): Promise<void> {
		const mine = ++generation;
		if (!canRead) {
			phase = 'forbidden';
			return;
		}
		if (!tenantId) {
			phase = 'missing';
			return;
		}
		phase = 'loading';
		result = null;
		resultFailed = false;
		try {
			const found = await client.get(tenantId, jobId);
			if (mine !== generation) return;
			job = found;
			phase = 'ready';
			if (hasJobResult(found)) await loadResult(tenantId, mine);
		} catch (error) {
			if (mine !== generation) return;
			phase =
				error instanceof ApiError && error.forbidden
					? 'forbidden'
					: error instanceof ApiError && error.notFound
						? 'missing'
						: 'failed';
		}
	}

	/** The job itself stays on screen when only its result cannot be read. */
	async function loadResult(tenant: string, mine: number): Promise<void> {
		try {
			const read = await client.result(tenant, jobId);
			if (mine === generation) result = read;
		} catch {
			if (mine === generation) resultFailed = true;
		}
	}

	$effect(() => {
		void [canRead, tenantId, jobId];
		untrack(load);
	});

	const title = $derived.by(() => {
		if (!job) return t('pinf.jobs.detail.title');
		const key = jobKindKey(job.type, hasMessage);
		return key ? t(key) : job.type;
	});
	const counts = $derived(job ? jobCounts(job) : null);
	const parameters = $derived(
		job?.parameters && Object.keys(job.parameters).length
			? JSON.stringify(job.parameters, null, 2)
			: null
	);
	const times = $derived(
		job
			? ([
					['pinf.jobs.col.created', job.created_at],
					['pinf.jobs.detail.started', job.started_at],
					['pinf.jobs.detail.updated', job.updated_at],
					['pinf.jobs.detail.completed', job.completed_at],
					['pinf.jobs.detail.estimated', job.completed_at ? null : job.estimated_completion],
					['pinf.jobs.detail.next', job.completed_at ? null : job.next_run_at]
				] as const)
			: []
	);
	const summary = $derived(
		result?.summary
			? ([
					['pinf.jobs.result.total', result.summary.total],
					['pinf.jobs.result.succeeded', result.summary.succeeded],
					['pinf.jobs.result.failed', result.summary.failed],
					['pinf.jobs.result.skipped', result.summary.skipped]
				] as const)
			: []
	);
</script>

<Page>
	<PageHeader {title}>
		{#snippet back()}
			<BackLink href={backHref}>{t('pinf.jobs.back')}</BackLink>
		{/snippet}
		{#snippet badges()}
			{#if phase === 'ready' && job && isJobStatus(job.status)}
				<Badge tone={JOB_STATUS_TONE[job.status]}>{t(`pinf.jobs.status.${job.status}`)}</Badge>
			{/if}
		{/snippet}
		{#snippet actions()}
			{#if phase === 'ready'}
				<Button onclick={load}>{t('pinf.refresh')}</Button>
			{/if}
		{/snippet}
	</PageHeader>

	{#if phase === 'forbidden'}
		<EmptyState icon="lock" title={t('access.none.title')} />
	{:else if phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if phase === 'missing'}
		<EmptyState
			icon="search"
			title={t('pinf.jobs.detail.notFound')}
			description={t('pinf.jobs.detail.notFound.body')}
		/>
	{:else if phase === 'failed' || !job}
		<EmptyState icon="warning" title={t('pinf.jobs.loadFailed')} description={t('load.error.body')}>
			{#snippet action()}
				<Button onclick={load}>{t('load.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else}
		{#if job.dead_lettered_at}
			<Callout tone="danger">{t('pinf.jobs.detail.gaveUp')}</Callout>
		{/if}
		<Card title={t('pinf.jobs.detail.title')}>
			<DetailList ruled>
				<DetailItem label={t('pinf.jobs.detail.id')}>
					<code>{job.job_id}</code>
					{#snippet end()}
						<CopyButton
							variant="icon"
							text={jobId}
							label={t('pinf.copy', { label: t('pinf.jobs.detail.id') })}
						/>
					{/snippet}
				</DetailItem>
				<DetailItem label={t('pinf.tenant')}>{tenant?.name}</DetailItem>
				{#if counts}
					<DetailItem label={t('pinf.jobs.col.progress')}>
						{formatNumber(counts.processed, i18n.locale)} / {formatNumber(
							counts.total,
							i18n.locale
						)}
						{#if job.status === 'processing'}
							<div class="bar">
								<ProgressBar label={t('pinf.jobs.col.progress')} value={counts.percent} size="sm" />
							</div>
						{/if}
					</DetailItem>
				{/if}
				{#if job.progress?.stage}
					<DetailItem label={t('pinf.jobs.detail.stage')}
						><code>{job.progress.stage}</code></DetailItem
					>
				{/if}
				<DetailItem label={t('pinf.jobs.detail.attempts')}
					>{t('pinf.jobs.detail.attempts.of', {
						n: job.attempts,
						max: job.max_attempts
					})}</DetailItem
				>
				{#if job.error_code || job.error_message}
					<DetailItem label={t('pinf.jobs.col.error')}>
						{#if job.error_code}<code>{job.error_code}</code>{/if}
						{#if job.error_message}<span class="second">{job.error_message}</span>{/if}
					</DetailItem>
				{/if}
				<DetailItem label={t('pinf.jobs.detail.by')}><code>{job.created_by}</code></DetailItem>
				{#each times as [label, value] (label)}
					{#if value}
						<DetailItem label={t(label)}
							><DateTime {value} seconds showSecondary stacked /></DetailItem
						>
					{/if}
				{/each}
			</DetailList>
		</Card>

		{#if hasJobResult(job)}
			<Card title={t('pinf.jobs.result.title')}>
				{#if resultFailed}
					<Callout tone="danger" live>{t('pinf.jobs.result.loadFailed')}</Callout>
				{:else if !result}
					<LoadingState label={t('common.loading')} />
				{:else}
					{#if summary.length}
						<DetailList ruled>
							{#each summary as [label, value] (label)}
								{#if typeof value === 'number'}
									<DetailItem label={t(label)}>{formatNumber(value, i18n.locale)}</DetailItem>
								{/if}
							{/each}
						</DetailList>
					{:else}
						<p class="note">{t('pinf.jobs.result.empty')}</p>
					{/if}
					{#if result.hasFile}
						<p class="note">{t('pinf.jobs.result.file')}</p>
					{/if}
				{/if}
			</Card>
			{#if result?.failures.length}
				<Card title={t('pinf.jobs.failures.title')} flush>
					<DataTable
						caption={t('pinf.jobs.failures.title')}
						scrollFocusable
						columns={[
							{ key: 'row', label: t('pinf.jobs.failures.row'), width: '12%' },
							{ key: 'field', label: t('pinf.jobs.failures.field'), width: '24%' },
							{ key: 'reason', label: t('pinf.jobs.failures.reason') }
						]}
						rows={result.failures.map((failure, index) => ({ ...failure, index }))}
						rowKey={(row) => String(row.index)}
					>
						{#snippet cell(row, column)}
							{#if column.key === 'row'}
								{row.row ?? '—'}
							{:else if column.key === 'field'}
								{#if row.field}<code>{row.field}</code>{:else}—{/if}
							{:else}
								<code>{row.error_code}</code>
								{#if row.message}<span class="second">{row.message}</span>{/if}
							{/if}
						{/snippet}
					</DataTable>
				</Card>
			{/if}
		{/if}

		{#if parameters}
			<Card title={t('pinf.jobs.detail.parameters')}>
				<CodeField
					label={t('pinf.jobs.detail.parameters')}
					language="json"
					value={parameters}
					rows={Math.min(16, parameters.split('\n').length)}
					readonly
					copyable
					wrap
				/>
			</Card>
		{/if}
	{/if}
</Page>

<style>
	.second {
		display: block;
		color: var(--text-muted);
		font-size: var(--fs-caption);
		line-height: var(--lh-body);
	}

	.note {
		margin: 0;
		padding-block-start: var(--space-related);
		color: var(--text-muted);
	}

	.bar {
		flex: 1 0 100%;
	}
</style>
