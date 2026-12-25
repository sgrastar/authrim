<script lang="ts">
	import { untrack } from 'svelte';
	import type { AgentGrantEvent, ConsoleAgentsClient } from '#lib/api/console-agents.js';
	import { hasMessage, t, type MessageKey } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import CellText from '#lib/ui/patterns/CellText.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { actorName } from './console-agents-model';

	/** What happened to a grant and what its agent did, newest first, from the audit log. */
	interface Props {
		client: ConsoleAgentsClient;
		grantId: string;
		names: ReadonlyMap<string, string>;
		/** Changes after an action on the grant: the history is read again. */
		revision?: number;
	}

	let { client, grantId, names, revision = 0 }: Props = $props();

	let events = $state<AgentGrantEvent[]>([]);
	let next = $state<string | null>(null);
	let cut = $state(false);
	let mayLag = $state(false);
	let phase = $state<'loading' | 'ready' | 'failed'>('loading');
	let loadingMore = $state(false);
	let moreFailed = $state(false);
	/** Only the answer to the last read is shown. */
	let request = 0;

	async function load() {
		const mine = ++request;
		phase = 'loading';
		loadingMore = moreFailed = false;
		try {
			const page = await client.history(grantId);
			if (mine !== request) return;
			({ events, next, cut, mayLag } = page);
			phase = 'ready';
		} catch {
			if (mine === request) phase = 'failed';
		}
	}

	async function more() {
		if (!next || loadingMore) return;
		const mine = request;
		loadingMore = true;
		moreFailed = false;
		try {
			const page = await client.history(grantId, next);
			if (mine !== request) return;
			const known = new Set(events.map((event) => event.id));
			events = [...events, ...page.events.filter((event) => !known.has(event.id))];
			next = page.next;
		} catch {
			if (mine === request) moreFailed = true;
		} finally {
			if (mine === request) loadingMore = false;
		}
	}

	$effect(() => {
		void grantId;
		void revision;
		untrack(() => void load());
	});

	/** In words for the events people look for; any other by its code alone. */
	function actionText(action: string): string {
		const key = `cag.action.${action}`;
		return hasMessage(key) ? t(key as MessageKey) : '';
	}

	const columns = $derived([
		{ key: 'action', label: t('cag.h.col.action') },
		{ key: 'actor', label: t('cag.h.col.actor'), width: '28%' },
		{ key: 'result', label: t('cag.h.col.result'), width: '14%' },
		{ key: 'at', label: t('cag.h.col.at'), width: '22%' }
	]);
</script>

{#snippet foot()}
	{#if next}
		<Button size="sm" loading={loadingMore} onclick={() => void more()}>{t('cag.h.more')}</Button>
		{#if moreFailed}<span role="alert">{t('cag.h.moreFailed')}</span>{/if}
	{:else}
		{t('cag.h.cut', { n: events.length })}
	{/if}
{/snippet}

<Card title={t('cag.h.title')} flush footer={phase === 'ready' && (next || cut) ? foot : undefined}>
	{#if phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if phase === 'failed'}
		<EmptyState icon="warningCircle" title={t('cag.h.failed')}>
			{#snippet action()}
				<Button size="sm" onclick={() => void load()}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else}
		{#if mayLag}<Callout>{t('cag.h.mayLag')}</Callout>{/if}
		<DataTable
			caption={t('cag.h.title')}
			{columns}
			rows={events}
			rowKey={(row) => row.id}
			minWidth="720px"
			scrollFocusable
		>
			{#snippet cell(row, column)}
				{#if column.key === 'action'}
					{@const words = actionText(row.action)}
					<CellText title={words || row.action} description={words ? row.action : undefined} />
				{:else if column.key === 'actor'}
					{row.actor === null ? t('cag.none') : actorName(names, row.actor)}
				{:else if column.key === 'result'}
					{#if row.result === 'success' || row.result === 'failure'}
						<Badge tone={row.result === 'success' ? 'success' : 'danger'}>
							{t(`cag.h.result.${row.result}`)}
						</Badge>
					{:else}
						{row.result}
					{/if}
				{:else}
					<DateTime value={row.createdAt} seconds />
				{/if}
			{/snippet}
			{#snippet empty()}<EmptyState icon="history" title={t('cag.h.empty')} />{/snippet}
		</DataTable>
	{/if}
</Card>
