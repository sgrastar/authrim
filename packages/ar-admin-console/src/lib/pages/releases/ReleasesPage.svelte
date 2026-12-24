<script lang="ts">
	import { untrack } from 'svelte';
	import { hasPermission, type AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { ApiError } from '#lib/api/api-error.js';
	import type {
		DriftFinding,
		PlatformReleasesClient,
		ReleaseRollout
	} from '#lib/api/platform-releases.js';
	import { hasMessage } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import ProgressBar from '#lib/ui/primitives/ProgressBar.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';

	/**
	 * Platform → Infrastructure → Control plane, read only: how far the current release's database
	 * updates have got, which databases are blocked, and which Workers exist at the provider
	 * without being part of the deployment. The two halves load and fail on their own.
	 */
	interface Props {
		client: PlatformReleasesClient;
		access?: AdminAccess;
	}

	let { client, access }: Props = $props();

	const who = $derived(access ?? adminAccess.current);
	const canRead = $derived(who.platform && hasPermission(who, 'admin:control_plane:read'));

	type Loaded<T> = { phase: 'loading' | 'forbidden' | 'failed' } | { phase: 'ready'; value: T };
	let rollout = $state.raw<Loaded<ReleaseRollout>>({ phase: 'loading' });
	let drift = $state.raw<Loaded<DriftFinding[]>>({ phase: 'loading' });

	const failure = (error: unknown) => ({
		phase:
			error instanceof ApiError && error.forbidden ? ('forbidden' as const) : ('failed' as const)
	});

	let rolloutRun = 0;
	async function loadRollout(): Promise<void> {
		const mine = ++rolloutRun;
		rollout = { phase: 'loading' };
		const read: Loaded<ReleaseRollout> = await client
			.rollout()
			.then((value) => ({ phase: 'ready' as const, value }), failure);
		if (mine === rolloutRun) rollout = read;
	}

	let driftRun = 0;
	async function loadDrift(): Promise<void> {
		const mine = ++driftRun;
		drift = { phase: 'loading' };
		const read: Loaded<DriftFinding[]> = await client
			.drift()
			.then((value) => ({ phase: 'ready' as const, value }), failure);
		if (mine === driftRun) drift = read;
	}

	$effect(() => {
		if (!canRead) return;
		untrack(() => {
			void loadRollout();
			void loadDrift();
		});
	});

	const PHASE_TONE = {
		idle: 'neutral',
		database_rollout: 'info',
		blocked: 'danger',
		awaiting_setup: 'warning',
		verifying: 'info',
		completed: 'success'
	} as const;
	const REVIEW_TONE = { unreviewed: 'warning', reviewed: 'success', dismissed: 'neutral' } as const;
</script>

{#snippet unavailable(title: string, phase: 'forbidden' | 'failed', retry: () => void)}
	{#if phase === 'forbidden'}
		<EmptyState icon="lock" title={t('access.none.title')} />
	{:else}
		<EmptyState icon="warning" {title} description={t('load.error.body')}>
			{#snippet action()}
				<Button onclick={retry}>{t('load.retry')}</Button>
			{/snippet}
		</EmptyState>
	{/if}
{/snippet}

<Page>
	<PageHeader title={t('nav.pi.releases')} />

	{#if !canRead}
		<EmptyState icon="lock" title={t('access.none.title')} />
	{:else}
		<Card title={t('pinf.rel.title')} info={t('pinf.rel.info')}>
			{#snippet actions()}
				{#if rollout.phase === 'ready'}
					<Button size="sm" onclick={loadRollout}>{t('pinf.refresh')}</Button>
				{/if}
			{/snippet}
			{#if rollout.phase === 'loading'}
				<LoadingState label={t('common.loading')} />
			{:else if rollout.phase !== 'ready'}
				{@render unavailable(t('pinf.rel.loadFailed'), rollout.phase, loadRollout)}
			{:else}
				{@const status = rollout.value}
				<div class="stack">
					{#if status.adminMutationMode === 'read_only'}
						<Callout tone="warning">{t('pinf.rel.paused')}</Callout>
					{/if}
					<DetailList ruled>
						<DetailItem label={t('pinf.rel.phase')}>
							{#if hasMessage(`pinf.rel.phase.${status.phase}`)}
								<Badge tone={PHASE_TONE[status.phase]}>{t(`pinf.rel.phase.${status.phase}`)}</Badge>
							{:else}
								<code>{status.phase}</code>
							{/if}
						</DetailItem>
						{#if status.sourceVersion}
							<DetailItem label={t('pinf.rel.version.from')}
								><code>{status.sourceVersion}</code></DetailItem
							>
						{/if}
						{#if status.targetVersion}
							<DetailItem label={t('pinf.rel.version.to')}
								><code>{status.targetVersion}</code></DetailItem
							>
						{/if}
						{#if status.totalTargets > 0}
							<DetailItem label={t('pinf.rel.databases')}>
								{t('pinf.rel.databases.of', {
									n: status.completedTargets,
									total: status.totalTargets
								})}
								{#if status.phase !== 'completed'}
									<div class="bar">
										<ProgressBar
											label={t('pinf.rel.databases')}
											value={Math.floor((status.completedTargets / status.totalTargets) * 100)}
											tone={status.phase === 'blocked' ? 'danger' : 'default'}
											size="sm"
										/>
									</div>
								{/if}
							</DetailItem>
						{/if}
						{#if status.lastErrorCode}
							<DetailItem label={t('pinf.rel.error')}
								><code>{status.lastErrorCode}</code></DetailItem
							>
						{/if}
						{#if status.operationId}
							<DetailItem label={t('pinf.rel.operation')}
								><code>{status.operationId}</code></DetailItem
							>
						{/if}
						{#if status.updatedAt}
							<DetailItem label={t('pinf.rel.updated')}
								><DateTime value={status.updatedAt} showSecondary stacked /></DetailItem
							>
						{/if}
					</DetailList>
				</div>
			{/if}
		</Card>

		{#if rollout.phase === 'ready' && rollout.value.blockedTargetCount > 0}
			<Callout tone="danger"
				>{t('pinf.rel.blocked.body', { n: rollout.value.blockedTargetCount })}</Callout
			>
			<Card title={t('pinf.rel.blocked.title')} flush>
				<DataTable
					caption={t('pinf.rel.blocked.title')}
					scrollFocusable
					columns={[
						{ key: 'target', label: t('pinf.rel.blocked.target') },
						{ key: 'stream', label: t('pinf.rel.blocked.stream'), width: '14%' },
						{ key: 'attempts', label: t('pinf.rel.blocked.attempts'), width: '12%' },
						{ key: 'error', label: t('pinf.rel.error'), width: '28%' },
						{ key: 'updated', label: t('pinf.rel.updated'), width: '18%' }
					]}
					rows={rollout.value.blockedTargets}
					rowKey={(row) => `${row.streamId}/${row.targetId}`}
				>
					{#snippet cell(row, column)}
						{#if column.key === 'target'}
							<code>{row.targetId}</code>
						{:else if column.key === 'stream'}
							<code>{row.streamId}</code>
						{:else if column.key === 'attempts'}
							{row.attemptCount}
						{:else if column.key === 'error'}
							<code>{row.lastErrorCode}</code>
						{:else if row.updatedAt}
							<DateTime value={row.updatedAt} stacked />
						{:else}
							—
						{/if}
					{/snippet}
				</DataTable>
			</Card>
		{/if}

		<Card title={t('pinf.drift.title')} info={t('pinf.drift.info')} flush={drift.phase === 'ready'}>
			{#if drift.phase === 'loading'}
				<LoadingState label={t('common.loading')} />
			{:else if drift.phase !== 'ready'}
				{@render unavailable(t('pinf.drift.loadFailed'), drift.phase, loadDrift)}
			{:else}
				<DataTable
					caption={t('pinf.drift.title')}
					scrollFocusable
					columns={[
						{ key: 'worker', label: t('pinf.drift.col.worker') },
						{ key: 'review', label: t('pinf.drift.col.review'), width: '16%' },
						{ key: 'first', label: t('pinf.drift.col.first'), width: '20%' },
						{ key: 'last', label: t('pinf.drift.col.last'), width: '20%' }
					]}
					rows={drift.value}
					rowKey={(row) => row.findingId}
				>
					{#snippet cell(row, column)}
						{#if column.key === 'worker'}
							<code>{row.workerScriptName}</code>
						{:else if column.key === 'review'}
							<Badge tone={REVIEW_TONE[row.reviewState]}
								>{t(`pinf.drift.review.${row.reviewState}`)}</Badge
							>
						{:else}
							{@const time = column.key === 'first' ? row.firstObservedAt : row.lastObservedAt}
							{#if time}<DateTime value={time} stacked />{:else}—{/if}
						{/if}
					{/snippet}
					{#snippet empty()}
						<EmptyState icon="check" title={t('pinf.drift.empty')} />
					{/snippet}
				</DataTable>
			{/if}
		</Card>
	{/if}
</Page>

<style>
	.stack {
		display: grid;
		gap: var(--space-field);
	}

	.bar {
		flex: 1 0 100%;
	}
</style>
