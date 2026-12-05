<script lang="ts">
	import { untrack } from 'svelte';
	import { hasPermission, type AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import type {
		AdminAuditClient,
		AdminAuditEntry,
		AuditPosition,
		AuditResult,
		AuditSeverity
	} from '#lib/api/admin-audit.js';
	import { ApiError } from '#lib/api/api-error.js';
	import { hasMessage, t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import DateRangeField from '#lib/ui/patterns/DateRangeField.svelte';
	import { isReversed, resolveRange, type DateRange } from '#lib/ui/patterns/date-range.js';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import FilterBar from '#lib/ui/patterns/FilterBar.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import TagInput from '#lib/ui/patterns/TagInput.svelte';
	import { MAX_FILTER_VALUES } from '#lib/api/list-filter.js';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import SearchField from '#lib/ui/primitives/SearchField.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import AuditEntryDetail from './AuditEntryDetail.svelte';
	import {
		RESULT_LABEL,
		RESULT_TONE,
		SEVERITY_LABEL,
		actionLabelKey,
		actorKindKey,
		actorName,
		isStepUp,
		stepUpFacts
	} from './audit-labels';
	import { SEVERITIES } from './system-log-labels';

	/**
	 * Monitoring → Admin activity: what administrators did in the selected tenant, newest first,
	 * narrowed by period, operation, result and admin, with one entry in full above the list.
	 * Step-ups read as words (which operation was checked, at which level), not only as their
	 * action name. Admins without `admin:admin_audit:read` see that they cannot, nothing else.
	 */
	interface Props {
		client: AdminAuditClient;
		/** Who is looking; the signed-in admin unless given (Storybook). */
		access?: AdminAccess;
		/** The period first shown. */
		initialRange?: DateRange;
		/** The time "now" for recent periods (Storybook pins it to its sample data). */
		now?: () => Date;
	}

	let { client, access, initialRange = { preset: '7d' }, now = () => new Date() }: Props = $props();

	const who = $derived(access ?? adminAccess.current);
	const canRead = $derived(hasPermission(who, 'admin:admin_audit:read'));
	const canReadChanges = $derived(hasPermission(who, 'admin:admin_audit:detail:read'));

	// svelte-ignore state_referenced_locally
	let range = $state<DateRange>(initialRange);
	let actionFilter = $state<string[]>([]);
	let result = $state<AuditResult[]>([]);
	let severity = $state<AuditSeverity[]>([]);
	let actor = $state('');

	/** The filters as edited in the bar. */
	function edited() {
		return $state.snapshot({
			range,
			actions: actionFilter,
			results: result,
			severities: severity,
			actor: actor.trim()
		});
	}
	/**
	 * The filters of the list being shown: what the last search used. Editing the bar changes
	 * `edited()` only; the list reads again when the search button (or Enter) is pressed.
	 */
	let applied = $state.raw(edited());
	const dirty = $derived(JSON.stringify(edited()) !== JSON.stringify(applied));

	let actions = $state<string[]>([]);
	let rows = $state<AdminAuditEntry[]>([]);
	let total = $state<number | null>(null);
	let next = $state<AuditPosition | null>(null);
	let mayLag = $state(false);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed' | 'incomplete'>('loading');
	let loadingMore = $state(false);
	let moreFailed = $state(false);
	/** The pinned snapshot is gone (410 `cursor_expired`): the list must start again. */
	let moreExpired = $state(false);
	let selectedId = $state<string | null>(null);
	const selected = $derived(rows.find((row) => row.id === selectedId) ?? null);

	const filtered = $derived(
		range.preset !== '7d' ||
			actionFilter.length > 0 ||
			result.length > 0 ||
			severity.length > 0 ||
			!!actor
	);

	/**
	 * The period of the list being shown, fixed when it is read from the top: the next pages must
	 * ask with the same bounds (a cursor is bound to the query it came from).
	 */
	let bounds: { from?: Date; to?: Date } = {};

	function query(at?: AuditPosition) {
		const { from, to } = bounds;
		return {
			actor: applied.actor || undefined,
			action: applied.actions.length ? applied.actions : undefined,
			result: applied.results.length ? applied.results : undefined,
			severity: applied.severities.length ? applied.severities : undefined,
			from,
			to,
			at
		};
	}

	let generation = 0;
	async function load(): Promise<void> {
		const mine = ++generation;
		if (!canRead) {
			phase = 'forbidden';
			return;
		}
		if (isReversed(applied.range)) {
			// The field says the period is the wrong way round; nothing is listed for it, and
			// nothing of the previous list (its next page) may be asked for with these filters.
			rows = [];
			total = null;
			next = null;
			mayLag = false;
			loadingMore = false;
			moreFailed = false;
			moreExpired = false;
			selectedId = null;
			phase = 'ready';
			return;
		}
		phase = 'loading';
		moreFailed = false;
		moreExpired = false;
		loadingMore = false;
		bounds = resolveRange(applied.range, now());
		try {
			const page = await client.list(query());
			if (mine !== generation) return;
			rows = page.items;
			total = page.total;
			next = page.next;
			mayLag = page.mayLag;
			if (selectedId && !rows.some((row) => row.id === selectedId)) selectedId = null;
			phase = 'ready';
		} catch (error) {
			if (mine !== generation) return;
			phase =
				error instanceof ApiError && error.forbidden
					? 'forbidden'
					: error instanceof ApiError && error.code === 'log_query_incomplete'
						? 'incomplete'
						: 'failed';
		}
	}

	async function loadMore(): Promise<void> {
		if (!next) return;
		const mine = generation;
		loadingMore = true;
		moreFailed = false;
		moreExpired = false;
		try {
			const page = await client.list(query(next));
			if (mine !== generation) return;
			const seen = new Set(rows.map((row) => row.id));
			rows = [...rows, ...page.items.filter((row) => !seen.has(row.id))];
			next = page.next;
			mayLag = mayLag || page.mayLag;
		} catch (error) {
			if (mine === generation) {
				if (error instanceof ApiError && error.code === 'cursor_expired') moreExpired = true;
				else moreFailed = true;
			}
		} finally {
			if (mine === generation) loadingMore = false;
		}
	}

	// The list is read when the page opens (and when who is looking changes), then only on a search.
	$effect(() => {
		void canRead;
		untrack(load);
	});

	function runSearch(): void {
		applied = edited();
		void load();
	}

	$effect(() => {
		if (!canRead) return;
		let current = true;
		client
			.actions()
			.then((list) => current && (actions = list))
			.catch(() => current && (actions = []));
		return () => (current = false);
	});

	const actionOptions = $derived(
		[...new Set([...actions, ...actionFilter])].map((name) => {
			const key = actionLabelKey(name, hasMessage);
			return { value: name, label: key ? `${t(key)} (${name})` : name };
		})
	);

	const resultChoices = $derived(
		(['success', 'failure'] as const).map((value) => ({ value, label: t(RESULT_LABEL[value]) }))
	);

	const severityChoices = $derived(
		SEVERITIES.map((level) => ({ value: level, label: t(SEVERITY_LABEL[level]) }))
	);

	function clear(): void {
		range = { preset: '7d' };
		actionFilter = [];
		result = [];
		severity = [];
		actor = '';
		runSearch();
	}
</script>

<Page>
	<PageHeader title={t('nav.mon.adminActivity')} description={t('aud.page.desc')} />

	{#if phase === 'forbidden'}
		<EmptyState icon="lock" title={t('aud.noAccess')} />
	{:else}
		<FilterBar
			results={total ?? undefined}
			active={filtered}
			onclear={clear}
			onsubmit={runSearch}
			stacked
			{dirty}
			searching={phase === 'loading'}
		>
			{#snippet search()}
				<SearchField
					label={t('aud.filter.actor')}
					placeholder={t('aud.filter.actor')}
					size="sm"
					bind:value={actor}
				/>
			{/snippet}
			<DateRangeField label={t('aud.filter.range')} hideLabel size="sm" bind:value={range} />
			<TagInput
				label={t('aud.filter.action')}
				width="100%"
				rows={2}
				hideLabel
				size="sm"
				max={MAX_FILTER_VALUES}
				placeholder={t('aud.filter.action.all')}
				options={actionOptions}
				bind:value={actionFilter}
			/>
			<TagInput
				label={t('aud.filter.result')}
				width="50%"
				hideLabel
				size="sm"
				max={MAX_FILTER_VALUES}
				placeholder={t('aud.filter.result.all')}
				options={resultChoices}
				bind:value={() => result, (value) => (result = value as AuditResult[])}
			/>
			<TagInput
				label={t('aud.filter.severity')}
				width="100%"
				hideLabel
				size="sm"
				max={MAX_FILTER_VALUES}
				placeholder={t('aud.filter.severity.all')}
				options={severityChoices}
				bind:value={() => severity, (value) => (severity = value as AuditSeverity[])}
			/>
		</FilterBar>

		{#if phase === 'loading'}
			<LoadingState label={t('common.loading')} />
		{:else if phase === 'incomplete'}
			<EmptyState
				icon="warning"
				title={t('aud.incomplete.title')}
				description={t('aud.incomplete.body')}
			/>
		{:else if phase === 'failed'}
			<EmptyState icon="warning" title={t('aud.loadFailed')} description={t('load.error.body')}>
				{#snippet action()}
					<Button onclick={load}>{t('load.retry')}</Button>
				{/snippet}
			</EmptyState>
		{:else}
			{#if mayLag}
				<Callout icon="info" title={t('aud.lag.title')}>{t('aud.lag.body')}</Callout>
			{/if}

			{#if selected}
				{#key selected.id}
					<AuditEntryDetail
						entry={selected}
						{client}
						{canReadChanges}
						onclose={() => (selectedId = null)}
					/>
				{/key}
			{/if}

			<Card title={t('aud.list.title')} info={t('aud.list.info')} flush>
				<DataTable
					caption={t('aud.list.title')}
					columns={[
						{ key: 'time', label: t('aud.col.time'), width: '20%' },
						{ key: 'actor', label: t('aud.col.actor'), width: '22%' },
						{ key: 'action', label: t('aud.col.action') },
						{ key: 'target', label: t('aud.col.target'), width: '20%' },
						{ key: 'result', label: t('aud.col.result'), width: '12%' }
					]}
					{rows}
					rowKey={(row) => row.id}
					onrowopen={(row) => (selectedId = row.id)}
					rowOpenLabel={(row) => t('aud.row.open', { name: actorName(row, t) })}
				>
					{#snippet cell(row, column)}
						{#if column.key === 'time'}
							<DateTime value={row.created_at} stacked />
						{:else if column.key === 'actor'}
							{@const kind = actorKindKey(row)}
							<span class="cell-name">{actorName(row, t)}</span>
							{#if kind}<Badge>{t(kind)}</Badge>{/if}
						{:else if column.key === 'action'}
							{@const key = actionLabelKey(row.action, hasMessage)}
							{@const stepUp = stepUpFacts(row)}
							<span class="action">
								{#if isStepUp(row.action)}<Badge tone="info">{t('aud.stepUp.badge')}</Badge>{/if}
								{#if key}{t(key)}{:else}<code>{row.action}</code>{/if}
							</span>
							{#if stepUp}
								<span class="second"
									>{t('aud.stepUp.summary', {
										level: t(`aud.level.${stepUp.level}`),
										operation: stepUp.operation
									})}</span
								>
							{:else if key}
								<span class="second"><code>{row.action}</code></span>
							{/if}
						{:else if column.key === 'target'}
							{#if row.resource_id || row.resource_type}
								<code>{row.resource_id ?? row.resource_type}</code>
								{#if row.resource_id && row.resource_type}
									<span class="second">{row.resource_type}</span>
								{/if}
							{:else}
								—
							{/if}
						{:else}
							<Badge tone={RESULT_TONE[row.result]}>{t(RESULT_LABEL[row.result])}</Badge>
						{/if}
					{/snippet}
					{#snippet empty()}
						<EmptyState icon="file" title={t('aud.empty')} />
					{/snippet}
				</DataTable>
				{#if next || moreFailed || moreExpired}
					<div class="more">
						{#if moreExpired}
							<Callout tone="warning" live>{t('aud.moreExpired')}</Callout>
							<Button size="sm" onclick={load}>{t('aud.reload')}</Button>
						{:else if moreFailed}
							<Callout tone="danger" live>{t('aud.moreFailed')}</Callout>
						{/if}
						{#if next && !moreExpired}
							<Button size="sm" loading={loadingMore} onclick={loadMore}>{t('aud.more')}</Button>
						{/if}
					</div>
				{/if}
			</Card>
		{/if}
	{/if}
</Page>

<style>
	.cell-name {
		font-weight: var(--fw-name);
	}

	.action {
		display: inline-flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px;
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
