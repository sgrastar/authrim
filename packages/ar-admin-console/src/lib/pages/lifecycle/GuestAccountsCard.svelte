<script lang="ts">
	import { onMount } from 'svelte';
	import type { AccountLifecycleClient, GuestAccount } from '#lib/api/account-lifecycle.js';
	import { ApiError } from '#lib/api/api-error.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Link from '#lib/ui/primitives/Link.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import LoadFailed from '../runtime/LoadFailed.svelte';
	import { loadFailure, type LoadFailure } from '../runtime/load-state';
	import { ageDays, PHASE_LABEL, PHASE_TONE } from './lifecycle-model';

	/**
	 * The open tenant's guest accounts, a page at a time, with their age and deletion date. The
	 * API gives no total, so the count is of what is loaded.
	 */
	interface Props {
		client: AccountLifecycleClient;
		/** Where an account's user page is; absent for an admin who may not read users. */
		userHref?: (userId: string) => string;
		pageSize?: number;
	}

	let { client, userHref, pageSize = 50 }: Props = $props();

	let guests = $state<GuestAccount[]>([]);
	let next = $state<string | null>(null);
	let observedAt = $state(0);
	let phase = $state<'loading' | 'ready' | LoadFailure>('loading');
	let loadingMore = $state(false);
	let moreFailed = $state(false);

	async function load(): Promise<void> {
		phase = 'loading';
		moreFailed = false;
		try {
			const page = await client.listGuests({ limit: pageSize });
			guests = page.items;
			next = page.nextCursor;
			observedAt = page.observedAt;
			phase = 'ready';
		} catch (error) {
			phase = loadFailure(error);
		}
	}

	async function loadMore(): Promise<void> {
		if (!next) return;
		loadingMore = true;
		moreFailed = false;
		try {
			const page = await client.listGuests({ cursor: next, limit: pageSize });
			guests = [...guests, ...page.items];
			next = page.nextCursor;
			observedAt = page.observedAt;
		} catch (error) {
			// The cursor expired (15 minutes): read the list again from the top.
			if (error instanceof ApiError && error.status === 409) await load();
			else moreFailed = true;
		} finally {
			loadingMore = false;
		}
	}

	onMount(load);

	const columns = $derived([
		{ key: 'account', label: t('lc.col.account') },
		{ key: 'status', label: t('lc.col.status'), width: '18%' },
		{ key: 'created', label: t('lc.col.created'), width: '22%' },
		{ key: 'age', label: t('lc.col.age'), width: '12%' },
		{ key: 'due', label: t('lc.col.due'), width: '24%' }
	]);
</script>

{#if phase === 'loading'}
	<Card title={t('lc.guests.title')}><LoadingState label={t('common.loading')} /></Card>
{:else if phase !== 'ready'}
	<LoadFailed title={t('lc.guests.title')} failure={phase} onretry={load} />
{:else}
	<Card
		title={t('lc.guests.title')}
		description={guests.length > 0
			? t(next ? 'lc.guests.countMore' : 'lc.guests.count', { n: guests.length })
			: undefined}
		flush
	>
		{#if guests.length === 0 && !next}
			<EmptyState icon="users" title={t('lc.guests.empty')} />
		{:else}
			<DataTable
				caption={t('lc.guests.title')}
				{columns}
				rows={guests}
				rowKey={(row) => row.userId}
				minWidth="640px"
				scrollFocusable={!userHref}
			>
				{#snippet cell(row, column)}
					{#if column.key === 'account'}
						{#if userHref && row.phase !== 'deleted'}
							<Link href={userHref(row.userId)}>{row.userId}</Link>
						{:else}<span dir="ltr">{row.userId}</span>{/if}
					{:else if column.key === 'status'}
						<Badge tone={PHASE_TONE[row.phase]} dot>{t(PHASE_LABEL[row.phase])}</Badge>
						{#if row.retrying}<Badge tone="warning">{t('lc.retrying')}</Badge>{/if}
					{:else if column.key === 'created'}
						<DateTime value={row.createdAt} />
					{:else if column.key === 'age'}
						{t('lc.age', { n: ageDays(row.createdAt, observedAt) })}
					{:else if row.deletionDueAt === null}
						{t('lc.due.none')}
					{:else}
						<DateTime value={row.deletionDueAt} />
						{#if row.overdueSeconds > 0}<Badge tone="warning">{t('lc.due.passed')}</Badge>{/if}
					{/if}
				{/snippet}
			</DataTable>
			{#if moreFailed}
				<Callout tone="danger" live>{t('lc.guests.moreFailed')}</Callout>
			{/if}
		{/if}
		{#snippet footer()}
			{#if next}
				<Button size="sm" loading={loadingMore} onclick={loadMore}>{t('lc.guests.more')}</Button>
			{:else}
				<Button size="sm" variant="ghost" icon="reset" onclick={load}>{t('lc.refresh')}</Button>
			{/if}
		{/snippet}
	</Card>
{/if}
