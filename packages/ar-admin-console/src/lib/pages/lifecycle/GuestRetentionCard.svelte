<script lang="ts">
	import { untrack } from 'svelte';
	import type {
		AccountLifecycleClient,
		RetentionPreview,
		RetentionResult
	} from '#lib/api/account-lifecycle.js';
	import { ApiError } from '#lib/api/api-error.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Link from '#lib/ui/primitives/Link.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { isStalePreview, retentionEffect } from './lifecycle-model';

	/**
	 * Gives the guests who already exist the deletion date the saved setting means (the setting
	 * alone covers new guests only). A preview shows one page of accounts and their dates; only
	 * that page can then be applied, after a confirmation, and the next page is previewed and
	 * applied on its own. Accounts past their new date are deleted by scheduled maintenance.
	 */
	interface Props {
		client: AccountLifecycleClient;
		/** Offer applying (settings write); previewing needs read only. */
		canApply: boolean;
		userHref?: (userId: string) => string;
		/** The settings on the page have unsaved changes: the preview would not show them. */
		unsaved?: boolean;
		/** Changes when the settings were saved; an open preview is then out of date. */
		revision?: number;
		/** Dates were changed: the account list is out of date. */
		onapplied?: () => void;
	}

	let { client, canApply, userHref, unsaved = false, revision = 0, onapplied }: Props = $props();

	let preview = $state<RetentionPreview | null>(null);
	/** When the preview arrived: "already past" is judged against this. */
	let seenAt = $state(0);
	let result = $state<RetentionResult | null>(null);
	let problem = $state('');
	let previewing = $state(false);
	let confirming = $state(false);
	let applying = $state(false);
	/** Bumped when an answer in flight no longer belongs to what is on screen. */
	let generation = 0;

	const outcome = $derived(preview ? retentionEffect(preview, seenAt) : null);

	function close(): void {
		generation += 1;
		preview = null;
		result = null;
		problem = '';
		confirming = false;
		previewing = false;
	}

	$effect(() => {
		void revision;
		untrack(close);
	});

	async function run(cursor?: string): Promise<void> {
		close();
		const mine = generation;
		previewing = true;
		try {
			const page = await client.previewRetention({ cursor, limit: 100 });
			if (mine !== generation) return;
			preview = page;
			seenAt = Date.now();
		} catch (error) {
			if (mine !== generation) return;
			problem = isStalePreview(error)
				? t('lc.retention.expired')
				: error instanceof ApiError && error.forbidden
					? t('access.none.title')
					: t('lc.retention.previewFailed');
		} finally {
			if (mine === generation) previewing = false;
		}
	}

	async function apply(): Promise<void> {
		if (!preview) return;
		const mine = generation;
		problem = '';
		if (preview.expiresAt <= Date.now()) {
			close();
			problem = t('lc.retention.expired');
			return;
		}
		applying = true;
		try {
			const done = await client.applyRetention(preview.token);
			confirming = false;
			onapplied?.();
			if (mine !== generation) return;
			result = done;
		} catch (error) {
			confirming = false;
			if (mine !== generation) return;
			if (isStalePreview(error)) {
				close();
				problem = t('lc.retention.expired');
			} else {
				// The same preview can be applied again: what already changed is not done twice.
				problem =
					error instanceof ApiError && error.forbidden
						? t('access.none.title')
						: t('lc.retention.applyFailed');
			}
		} finally {
			applying = false;
		}
	}

	const confirmBody = $derived.by(() => {
		if (!preview || !outcome) return '';
		if (preview.days === null) return t('lc.confirm.keepBody', { n: outcome.changed });
		return outcome.deletedNext > 0
			? t('lc.confirm.deleteNowBody', { n: outcome.changed, due: outcome.deletedNext })
			: t('lc.confirm.deleteBody', { n: outcome.changed });
	});

	const columns = $derived([
		{ key: 'account', label: t('lc.col.account') },
		{ key: 'created', label: t('lc.col.created'), width: '22%' },
		{ key: 'now', label: t('lc.col.dueNow'), width: '22%' },
		{ key: 'after', label: t('lc.col.dueAfter'), width: '26%' }
	]);
</script>

<Card title={t('lc.retention.title')} description={t('lc.retention.desc')}>
	<div class="retention">
		{#if unsaved}
			<Callout>{t('lc.retention.unsaved')}</Callout>
		{/if}
		{#if problem}
			<Callout tone="danger" live>{problem}</Callout>
		{/if}
		{#if result}
			<Callout live
				>{t('lc.retention.done', {
					applied: result.applied,
					unchanged: result.unchanged,
					skipped: result.skipped
				})}</Callout
			>
		{/if}
		{#if preview && outcome}
			<DetailList columns={3}>
				<DetailItem label={t('lc.retention.setting')}>
					{preview.days === null
						? t('lc.retention.off')
						: t('lc.retention.days', { n: preview.days })}
				</DetailItem>
				<DetailItem label={t('lc.retention.changed')}>
					{outcome.changed} / {preview.items.length}
				</DetailItem>
				<DetailItem label={t('lc.retention.dueNow')}>{preview.dueNow}</DetailItem>
			</DetailList>
			{#if preview.items.length === 0}
				<p class="retention__note">{t('lc.retention.none')}</p>
			{:else}
				<DataTable
					caption={t('lc.retention.title')}
					{columns}
					rows={preview.items}
					rowKey={(row) => row.userId}
					minWidth="640px"
					scrollFocusable={!userHref}
					dense
				>
					{#snippet cell(row, column)}
						{#if column.key === 'account'}
							{#if userHref}<Link href={userHref(row.userId)}>{row.userId}</Link>
							{:else}<span dir="ltr">{row.userId}</span>{/if}
						{:else if column.key === 'created'}
							<DateTime value={row.createdAt} />
						{:else if column.key === 'now'}
							{#if row.previousDueAt === null}{t('lc.due.none')}
							{:else}<DateTime value={row.previousDueAt} />{/if}
						{:else if row.newDueAt === null}
							{t('lc.due.none')}
						{:else}
							<DateTime value={row.newDueAt} />
							{#if row.newDueAt <= seenAt}<Badge tone="warning">{t('lc.due.passed')}</Badge>{/if}
						{/if}
					{/snippet}
				</DataTable>
			{/if}
		{/if}
		<div class="retention__actions">
			<Button loading={previewing} disabled={unsaved || applying} onclick={() => run()}
				>{t(preview ? 'lc.retention.again' : 'lc.retention.preview')}</Button
			>
			{#if preview?.nextCursor}
				<Button
					disabled={unsaved || applying || previewing}
					onclick={() => run(preview!.nextCursor!)}>{t('lc.retention.nextPage')}</Button
				>
			{/if}
			{#if preview && outcome && canApply && !result && outcome.changed > 0}
				<Button
					variant={preview.days === null ? 'primary' : 'danger'}
					disabled={unsaved || applying}
					onclick={() => (confirming = true)}>{t('lc.retention.apply')}</Button
				>
			{/if}
			{#if preview}
				<Button variant="ghost" disabled={applying} onclick={close}
					>{t('lc.retention.close')}</Button
				>
			{/if}
		</div>
		{#if preview && !canApply}
			<p class="retention__note">{t('lc.retention.cannotApply')}</p>
		{/if}
	</div>
</Card>

<ConfirmDialog
	open={confirming}
	title={t(preview?.days === null ? 'lc.confirm.keepTitle' : 'lc.confirm.deleteTitle')}
	body={confirmBody}
	confirmLabel={t('lc.retention.apply')}
	tone={preview?.days === null ? 'default' : 'danger'}
	busy={applying}
	onconfirm={apply}
	oncancel={() => (confirming = false)}
/>

<style>
	.retention {
		display: grid;
		gap: var(--space-related);
	}

	.retention__actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-related);
	}

	.retention__note {
		margin: 0;
		color: var(--text-secondary);
		font-size: var(--fs-caption);
	}
</style>
