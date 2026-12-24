<script lang="ts">
	import { untrack } from 'svelte';
	import type { AdminAccess } from '#lib/access/access.js';
	import { ApiError } from '#lib/api/api-error.js';
	import type { MaintenanceSchedule, PlatformJobsClient } from '#lib/api/platform-jobs.js';
	import { hasMessage, t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { SCHEDULE_STATUS_TONE, scheduleNameKey } from './job-labels';

	/** The deployment's scheduled maintenance: how each task last went and when it runs next. */
	interface Props {
		client: PlatformJobsClient;
		access: AdminAccess;
	}

	let { client, access }: Props = $props();

	let rows = $state.raw<MaintenanceSchedule[]>([]);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');

	let generation = 0;
	async function load(): Promise<void> {
		const mine = ++generation;
		if (!access.platform) {
			phase = 'forbidden';
			return;
		}
		phase = 'loading';
		try {
			const schedules = await client.schedules();
			if (mine !== generation) return;
			rows = schedules;
			phase = 'ready';
		} catch (error) {
			if (mine !== generation) return;
			phase = error instanceof ApiError && error.forbidden ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		void access.platform;
		untrack(load);
	});
</script>

{#if phase === 'forbidden'}
	<EmptyState icon="lock" title={t('access.none.title')} />
{:else if phase === 'loading'}
	<LoadingState label={t('common.loading')} />
{:else if phase === 'failed'}
	<EmptyState icon="warning" title={t('pinf.sched.loadFailed')} description={t('load.error.body')}>
		{#snippet action()}
			<Button onclick={load}>{t('load.retry')}</Button>
		{/snippet}
	</EmptyState>
{:else}
	<Card title={t('pinf.jobs.tab.schedules')} info={t('pinf.sched.info')} flush>
		{#snippet actions()}
			<Button size="sm" onclick={load}>{t('pinf.refresh')}</Button>
		{/snippet}
		<DataTable
			caption={t('pinf.jobs.tab.schedules')}
			scrollFocusable
			columns={[
				{ key: 'name', label: t('pinf.sched.col.name') },
				{ key: 'status', label: t('pinf.jobs.col.status'), width: '24%' },
				{ key: 'last', label: t('pinf.sched.col.last'), width: '18%' },
				{ key: 'next', label: t('pinf.sched.col.next'), width: '18%' }
			]}
			{rows}
			rowKey={(row) => row.id}
		>
			{#snippet cell(row, column)}
				{#if column.key === 'name'}
					{@const key = scheduleNameKey(row, hasMessage)}
					<span class="cell-name">{key ? t(key) : row.name}</span>
					<span class="second"><code>{row.cron}</code></span>
				{:else if column.key === 'status'}
					{@const label = `pinf.sched.status.${row.status}` as const}
					{#if hasMessage(label)}
						<Badge tone={SCHEDULE_STATUS_TONE[row.status]}>{t(label)}</Badge>
					{:else}
						<code>{row.status}</code>
					{/if}
					{#if row.lastErrorCode}
						<span class="second"><code>{row.lastErrorCode}</code></span>
					{/if}
				{:else}
					{@const time = column.key === 'last' ? row.lastStartedAt : row.nextRunAt}
					{#if time}<DateTime value={time} stacked />{:else}—{/if}
				{/if}
			{/snippet}
			{#snippet empty()}
				<EmptyState icon="file" title={t('pinf.sched.empty')} />
			{/snippet}
		</DataTable>
	</Card>
{/if}

<style>
	.cell-name {
		font-weight: var(--fw-name);
	}

	.second {
		display: block;
		color: var(--text-muted);
		font-size: var(--fs-caption);
		line-height: var(--lh-body);
	}
</style>
