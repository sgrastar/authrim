<script lang="ts">
	import { untrack } from 'svelte';
	import type { AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { ApiError } from '#lib/api/api-error.js';
	import type { BackupOperation, PlatformBackupClient } from '#lib/api/platform-backup.js';
	import type { TenantRef } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import FilterBar from '#lib/ui/patterns/FilterBar.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import BackupExportDialog from './BackupExportDialog.svelte';
	import { BACKUP_STATE_TONE, backupAccess, isBackupState } from './backup-model';

	/**
	 * Platform → Infrastructure → DR backup: one tenant's newest backups and restores, and
	 * starting a backup. Restoring is not offered here, and the page says where it is done.
	 */
	interface Props {
		client: PlatformBackupClient;
		tenants: readonly TenantRef[];
		tenantId: string | null;
		ontenantchange?: (tenantId: string) => void;
		onopen: (tenantId: string, operationId: string) => void;
		access?: AdminAccess;
	}

	let { client, tenants, tenantId = $bindable(), ontenantchange, onopen, access }: Props = $props();

	const can = $derived(backupAccess(access ?? adminAccess.current));
	const tenant = $derived(tenants.find((item) => item.id === tenantId) ?? null);

	let rows = $state.raw<BackupOperation[]>([]);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');
	/** The tenant the open export dialog is for, taken when it opened. */
	let creating = $state.raw<TenantRef | null>(null);

	let generation = 0;
	async function load(): Promise<void> {
		const mine = ++generation;
		if (!can.read) {
			phase = 'forbidden';
			return;
		}
		if (!tenantId) return;
		phase = 'loading';
		try {
			const operations = await client.list(tenantId);
			if (mine !== generation) return;
			rows = operations;
			phase = 'ready';
		} catch (error) {
			if (mine !== generation) return;
			phase = error instanceof ApiError && error.forbidden ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		void [can.read, tenantId];
		untrack(() => {
			// A dialog asked about one tenant never carries over to another.
			creating = null;
			void load();
		});
	});

	function chooseTenant(id: string): void {
		tenantId = id;
		ontenantchange?.(id);
	}

	function started(): void {
		creating = null;
		toast.success(t('pinf.bk.create.done'));
		void load();
	}
</script>

<Page>
	<PageHeader title={t('nav.pi.backup')}>
		{#snippet actions()}
			{#if can.start && tenant && phase === 'ready'}
				<Button variant="primary" icon="plus" onclick={() => (creating = tenant)}
					>{t('pinf.bk.create')}</Button
				>
			{/if}
		{/snippet}
	</PageHeader>

	{#if phase === 'forbidden'}
		<EmptyState icon="lock" title={t('access.none.title')} />
	{:else if !tenantId}
		<EmptyState icon="stack" title={t('pinf.noTenant')} />
	{:else}
		<Callout title={t('pinf.bk.restore.title')}>{t('pinf.bk.restore.body')}</Callout>
		<FilterBar>
			<Select
				label={t('pinf.tenant')}
				inline
				size="sm"
				options={tenants.map((item) => ({ value: item.id, label: item.name }))}
				value={tenantId}
				onchange={chooseTenant}
			/>
		</FilterBar>

		{#if phase === 'loading'}
			<LoadingState label={t('common.loading')} />
		{:else if phase === 'failed'}
			<EmptyState icon="warning" title={t('pinf.bk.loadFailed')} description={t('load.error.body')}>
				{#snippet action()}
					<Button onclick={load}>{t('load.retry')}</Button>
				{/snippet}
			</EmptyState>
		{:else}
			<Card title={t('pinf.bk.list.title')} info={t('pinf.bk.list.info')} flush>
				{#snippet actions()}
					<Button size="sm" onclick={load}>{t('pinf.refresh')}</Button>
				{/snippet}
				<DataTable
					caption={t('pinf.bk.list.title')}
					columns={[
						{ key: 'kind', label: t('pinf.bk.col.kind') },
						{ key: 'state', label: t('pinf.bk.col.state'), width: '14%' },
						{ key: 'error', label: t('pinf.bk.col.error'), width: '22%' },
						{ key: 'created', label: t('pinf.bk.col.created'), width: '20%' },
						{ key: 'updated', label: t('pinf.bk.col.updated'), width: '20%' }
					]}
					{rows}
					rowKey={(row) => row.id}
					onrowopen={(row) => tenantId && onopen(tenantId, row.id)}
					rowOpenLabel={(row) =>
						t('pinf.bk.open', { kind: t(`pinf.bk.kind.${row.kind}`), id: row.id })}
				>
					{#snippet cell(row, column)}
						{#if column.key === 'kind'}
							<span class="cell-name">{t(`pinf.bk.kind.${row.kind}`)}</span>
							<span class="second"><code>{row.id}</code></span>
						{:else if column.key === 'state'}
							{#if isBackupState(row.state)}
								<Badge tone={BACKUP_STATE_TONE[row.state]}>{t(`pinf.bk.state.${row.state}`)}</Badge>
							{:else}
								<code>{row.state}</code>
							{/if}
						{:else if column.key === 'error'}
							{#if row.lastErrorCode}<code>{row.lastErrorCode}</code>{:else}—{/if}
						{:else}
							<DateTime value={column.key === 'created' ? row.createdAt : row.updatedAt} stacked />
						{/if}
					{/snippet}
					{#snippet empty()}
						<EmptyState icon="file" title={t('pinf.bk.empty')} />
					{/snippet}
				</DataTable>
			</Card>
		{/if}
	{/if}
</Page>

{#if creating}
	<BackupExportDialog
		{client}
		tenant={creating}
		sensitive={can.sensitive}
		onstarted={started}
		onclose={() => {
			creating = null;
			// A start that failed half-way leaves a stopped backup in the list.
			void load();
		}}
	/>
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
