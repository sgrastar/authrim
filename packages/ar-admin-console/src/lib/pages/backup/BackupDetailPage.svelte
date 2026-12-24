<script lang="ts">
	import { untrack } from 'svelte';
	import type { AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { ApiError } from '#lib/api/api-error.js';
	import type { BackupOperationDetail, PlatformBackupClient } from '#lib/api/platform-backup.js';
	import type { TenantRef } from '#lib/auth/tenant-scope.svelte.js';
	import { i18n, t } from '#lib/i18n/i18n.svelte.js';
	import { formatBytes, formatNumber } from '#lib/ui/format.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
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
	import Page from '#lib/ui/templates/Page.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import {
		BACKUP_STATE_TONE,
		backupAccess,
		backupErrorKey,
		canDownload,
		canStop,
		includesLogs,
		isBackupState,
		selectedParts
	} from './backup-model';

	/**
	 * One backup or restore. A backup can be stopped while it runs and downloaded once it is
	 * done; a restore is shown only, with what it waits for and what it holds back.
	 */
	interface Props {
		client: PlatformBackupClient;
		tenant: TenantRef | null;
		operationId: string;
		backHref: string;
		access?: AdminAccess;
	}

	let { client, tenant, operationId, backHref, access }: Props = $props();

	const can = $derived(backupAccess(access ?? adminAccess.current));
	const tenantId = $derived(tenant?.id ?? null);

	let item = $state.raw<BackupOperationDetail | null>(null);
	let phase = $state<'loading' | 'ready' | 'missing' | 'forbidden' | 'failed'>('loading');
	/** What the open stop dialog is about, taken when it opened; only this is ever stopped. */
	let stopTarget = $state.raw<{
		tenantId: string;
		tenantName: string;
		operationId: string;
		kind: BackupOperationDetail['kind'];
	} | null>(null);
	let busy = $state<'stop' | 'download' | null>(null);
	let actionError = $state('');

	let generation = 0;
	async function load(): Promise<void> {
		const mine = ++generation;
		if (!can.read) {
			phase = 'forbidden';
			return;
		}
		if (!tenantId) {
			phase = 'missing';
			return;
		}
		phase = 'loading';
		try {
			const found = await client.get(tenantId, operationId);
			if (mine !== generation) return;
			item = found;
			phase = 'ready';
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

	$effect(() => {
		void [can.read, tenantId, operationId];
		untrack(() => {
			actionError = '';
			stopTarget = null;
			void load();
		});
	});

	function askToStop(): void {
		if (!tenant || !item) return;
		stopTarget = {
			tenantId: tenant.id,
			tenantName: tenant.name,
			operationId: item.id,
			kind: item.kind
		};
	}

	async function stop(): Promise<void> {
		const target = stopTarget;
		if (!target || target.kind !== 'export' || busy) return;
		busy = 'stop';
		actionError = '';
		try {
			await client.stopExport(target.tenantId, target.operationId);
			toast.success(t('pinf.bk.cancel.done'));
			void load();
		} catch (error) {
			actionError = t(backupErrorKey(error));
		} finally {
			busy = null;
			stopTarget = null;
		}
	}

	async function download(): Promise<void> {
		if (!tenantId || busy) return;
		busy = 'download';
		actionError = '';
		try {
			if (await client.download(tenantId, operationId)) {
				toast.success(t('pinf.bk.download.done'));
			}
		} catch (error) {
			actionError = t(backupErrorKey(error));
		} finally {
			busy = null;
		}
	}

	const discardKey = $derived(
		item?.discard?.decision === 'discard'
			? ('pinf.bk.rs.discard.yes' as const)
			: item?.discard?.decision === 'none'
				? ('pinf.bk.rs.discard.no' as const)
				: ('pinf.bk.rs.discard.pending' as const)
	);
</script>

<Page>
	<PageHeader title={item ? t(`pinf.bk.kind.${item.kind}`) : t('nav.pi.backup')}>
		{#snippet back()}
			<BackLink href={backHref}>{t('pinf.bk.back')}</BackLink>
		{/snippet}
		{#snippet badges()}
			{#if phase === 'ready' && item && isBackupState(item.state)}
				<Badge tone={BACKUP_STATE_TONE[item.state]}>{t(`pinf.bk.state.${item.state}`)}</Badge>
			{/if}
		{/snippet}
		{#snippet actions()}
			{#if phase === 'ready' && item}
				<Button disabled={busy !== null} onclick={load}>{t('pinf.refresh')}</Button>
				{#if canStop(can, item)}
					<Button disabled={busy !== null} onclick={askToStop}>{t('pinf.bk.cancel')}</Button>
				{/if}
				{#if canDownload(can, item) && item.publication?.downloadAvailable}
					<Button variant="primary" loading={busy === 'download'} onclick={download}
						>{t('pinf.bk.download')}</Button
					>
				{/if}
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
			title={t('pinf.bk.detail.notFound')}
			description={t('pinf.bk.detail.notFound.body')}
		/>
	{:else if phase === 'failed' || !item}
		<EmptyState icon="warning" title={t('pinf.bk.loadFailed')} description={t('load.error.body')}>
			{#snippet action()}
				<Button onclick={load}>{t('load.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else}
		{#if actionError}
			<Callout tone="danger" live>{actionError}</Callout>
		{/if}
		{#if item.kind === 'import'}
			<Callout title={t('pinf.bk.restore.title')}>{t('pinf.bk.restore.body')}</Callout>
		{/if}

		<Card title={t('pinf.bk.detail.title')}>
			<DetailList ruled>
				<DetailItem label={t('pinf.bk.detail.id')}>
					<code>{item.id}</code>
					{#snippet end()}
						<CopyButton
							variant="icon"
							text={operationId}
							label={t('pinf.copy', { label: t('pinf.bk.detail.id') })}
						/>
					{/snippet}
				</DetailItem>
				<DetailItem label={t('pinf.tenant')}>{tenant?.name}</DetailItem>
				<DetailItem label={t('pinf.bk.detail.phase')}><code>{item.phase}</code></DetailItem>
				{#if item.lastErrorCode}
					<DetailItem label={t('pinf.bk.col.error')}><code>{item.lastErrorCode}</code></DetailItem>
				{/if}
				{#if item.failureReason}
					<DetailItem label={t('pinf.bk.detail.reason')}>{item.failureReason}</DetailItem>
				{/if}
				<DetailItem label={t('pinf.bk.col.created')}
					><DateTime value={item.createdAt} seconds showSecondary stacked /></DetailItem
				>
				<DetailItem label={t('pinf.bk.col.updated')}
					><DateTime value={item.updatedAt} seconds showSecondary stacked /></DetailItem
				>
				<DetailItem label={t('pinf.bk.detail.data')}>
					{#each selectedParts(item.selection) as part (part)}
						<span class="line">{t(part)}</span>
					{/each}
				</DetailItem>
				{#if includesLogs(item.selection)}
					<DetailItem label={t('pinf.bk.period')}
						>{item.selection.logs.period === 'all'
							? t('pinf.bk.period.all')
							: t('pinf.bk.period.days', { n: item.selection.logs.period })}</DetailItem
					>
				{/if}
				{#if item.publication}
					<DetailItem label={t('pinf.bk.detail.file')}>
						<DateTime value={item.publication.expiresAt} showSecondary stacked />
						{#if !item.publication.downloadAvailable}
							<Badge>{t('pinf.bk.detail.expired')}</Badge>
						{/if}
					</DetailItem>
				{/if}
			</DetailList>
		</Card>

		{#if item.kind === 'import' && (item.progress || item.preview || item.adminMapping || item.discard)}
			<Card title={t('pinf.bk.rs.title')}>
				<DetailList ruled>
					{#if item.progress}
						<DetailItem label={t('pinf.bk.rs.rows')}
							>{formatNumber(item.progress.rows, i18n.locale)}</DetailItem
						>
						<DetailItem label={t('pinf.bk.rs.bytes')}
							>{formatBytes(item.progress.bytes, i18n.locale)}</DetailItem
						>
					{/if}
					{#if item.preview}
						<DetailItem label={t('pinf.bk.rs.planned')}
							>{formatNumber(item.preview.recordCount, i18n.locale)}</DetailItem
						>
						<DetailItem label={t('pinf.bk.rs.approval')}>
							<Badge tone={item.preview.canApprove ? 'success' : 'warning'}
								>{t(
									item.preview.canApprove
										? 'pinf.bk.rs.approval.ready'
										: 'pinf.bk.rs.approval.blocked'
								)}</Badge
							>
						</DetailItem>
						{#if item.preview.blockers.length}
							<DetailItem label={t('pinf.bk.rs.blocker')}>
								{#each item.preview.blockers as blocker, index (index)}
									<span class="line">
										<code>{blocker.code}</code>
										{#if blocker.subjectId}<code>{blocker.subjectId}</code>{/if}
									</span>
								{/each}
							</DetailItem>
						{/if}
					{/if}
					{#if item.adminMapping}
						<DetailItem label={t('pinf.bk.rs.mapping')}
							>{t('pinf.bk.rs.mapping.of', {
								n: item.adminMapping.mappedCount,
								total: item.adminMapping.sourceCount
							})}</DetailItem
						>
					{/if}
					{#if item.discard}
						<DetailItem label={t('pinf.bk.rs.discard')}>{t(discardKey)}</DetailItem>
						{#if item.discard.blocker}
							<DetailItem label={t('pinf.bk.rs.discard.blocker')}
								><code>{item.discard.blocker.kind}</code></DetailItem
							>
						{/if}
					{/if}
				</DetailList>
			</Card>
		{/if}

		{#if item.heldRecords.length}
			<Card title={t('pinf.bk.held.title')} info={t('pinf.bk.held.info')} flush>
				<DataTable
					caption={t('pinf.bk.held.title')}
					scrollFocusable
					columns={[
						{ key: 'data', label: t('pinf.bk.held.data') },
						{ key: 'reason', label: t('pinf.bk.held.reason'), width: '36%' },
						{ key: 'count', label: t('pinf.bk.held.count'), width: '16%' }
					]}
					rows={item.heldRecords}
					rowKey={(row) => `${row.datasetId}/${row.reason}`}
				>
					{#snippet cell(row, column)}
						{#if column.key === 'data'}
							<code>{row.datasetId}</code>
						{:else if column.key === 'reason'}
							<code>{row.reason}</code>
						{:else}
							{formatNumber(row.count, i18n.locale)}
						{/if}
					{/snippet}
				</DataTable>
			</Card>
		{/if}
	{/if}
</Page>

<ConfirmDialog
	open={stopTarget !== null}
	title={t('pinf.bk.cancel.title', { name: stopTarget?.tenantName ?? '' })}
	body={t('pinf.bk.cancel.body', { id: stopTarget?.operationId ?? '' })}
	confirmLabel={t('pinf.bk.cancel')}
	tone="danger"
	busy={busy === 'stop'}
	onconfirm={stop}
	oncancel={() => (stopTarget = null)}
/>

<style>
	.line {
		flex: 1 0 100%;
	}
</style>
