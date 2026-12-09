<script lang="ts">
	import { untrack } from 'svelte';
	import { hasPermission, type AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import {
		type AdminSessionRow,
		type AdminSessionsClient,
		type SessionStatus
	} from '#lib/api/admin-sessions.js';
	import { ApiError } from '#lib/api/api-error.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import FilterBar from '#lib/ui/patterns/FilterBar.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import SearchField from '#lib/ui/primitives/SearchField.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { deviceText } from './user-model';

	/**
	 * Users → Sessions: who is signed in to this tenant, newest first, a page at a time ("Load
	 * more"). Narrowed to the sessions still valid (the default), the ones that ended, or both, and
	 * to one user by exact user ID. A row opens the user's page, where the sessions can be ended.
	 * Admins without `admin:sessions:read` see that they cannot, nothing else.
	 */
	interface Props {
		client: AdminSessionsClient;
		/** Who is looking; the signed-in admin unless given (Storybook). */
		access?: AdminAccess;
		/** Rows per request; the API's default when omitted. */
		pageSize?: number;
		/** Opens the page of the user a session belongs to. */
		onopen?: (userId: string) => void;
	}

	let { client, access, pageSize, onopen }: Props = $props();

	const who = $derived(access ?? adminAccess.current);
	const canRead = $derived(hasPermission(who, 'admin:sessions:read'));

	let sessions = $state<AdminSessionRow[]>([]);
	let page = $state(1);
	let hasNext = $state(false);
	let total = $state<number | undefined>(undefined);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');
	let loadingMore = $state(false);
	let moreFailed = $state(false);

	let status = $state<SessionStatus>('active');
	/** What is typed, and the user ID it was confirmed as (Enter or clear). */
	let typed = $state('');
	let userId = $state('');

	const statusChoices = $derived([
		{ value: 'active', label: t('sess.status.active') },
		{ value: 'expired', label: t('sess.status.expired') },
		{ value: 'all', label: t('sess.status.all') }
	]);

	let generation = 0;
	async function load(): Promise<void> {
		const mine = ++generation;
		if (!canRead) {
			phase = 'forbidden';
			return;
		}
		phase = 'loading';
		loadingMore = false;
		moreFailed = false;
		try {
			const result = await client.list({ status, userId: userId || undefined, limit: pageSize });
			if (mine !== generation) return;
			sessions = result.sessions;
			page = result.page;
			hasNext = result.hasNext;
			total = result.total;
			phase = 'ready';
		} catch (error) {
			if (mine !== generation) return;
			phase = error instanceof ApiError && error.forbidden ? 'forbidden' : 'failed';
		}
	}

	async function loadMore(): Promise<void> {
		if (!hasNext) return;
		const mine = generation;
		loadingMore = true;
		moreFailed = false;
		try {
			const result = await client.list({
				status,
				userId: userId || undefined,
				limit: pageSize,
				page: page + 1
			});
			if (mine !== generation) return;
			// New sessions shift the pages while reading: a session seen twice is shown once.
			const seen = new Set(sessions.map((row) => row.id));
			sessions = [...sessions, ...result.sessions.filter((row) => !seen.has(row.id))];
			page = result.page;
			hasNext = result.hasNext;
			total = result.total;
		} catch {
			if (mine === generation) moreFailed = true;
		} finally {
			if (mine === generation) loadingMore = false;
		}
	}

	// The filters (and who is looking) decide the list: read it again from the top when they change.
	$effect(() => {
		void [status, userId, canRead];
		untrack(load);
	});

	const filtered = $derived(status !== 'active' || !!userId);
	function clear(): void {
		status = 'active';
		typed = '';
		userId = '';
	}

	/** The name when there is one, else the email address, else the user ID. */
	const personOf = (row: AdminSessionRow) => row.userName ?? row.userEmail ?? row.userId;

	const columns = $derived([
		{ key: 'user', label: t('sess.col.user') },
		{ key: 'active', label: t('usr.d.col.lastActive'), width: '18%' },
		{ key: 'expires', label: t('usr.d.col.expires'), width: '18%' },
		{ key: 'ip', label: t('usr.d.col.ip'), width: '15%' },
		{ key: 'agent', label: t('usr.d.col.agent'), width: '20%' }
	]);
</script>

<Page>
	<PageHeader title={t('nav.users.sessions')} description={t('sess.page.desc')} />

	{#if phase === 'forbidden'}
		<EmptyState icon="lock" title={t('sess.noAccess')} />
	{:else}
		<FilterBar results={phase === 'ready' ? total : undefined} active={filtered} onclear={clear}>
			{#snippet search()}
				<!-- An exact match means a partial ID finds nothing, so a request goes out only on Enter or clear. -->
				<SearchField
					label={t('sess.search')}
					placeholder={t('sess.search')}
					size="sm"
					delay={2_000_000_000}
					bind:value={typed}
					onsearch={(value) => (userId = value.trim())}
				/>
			{/snippet}
			<Select
				label={t('sess.filter.status')}
				hideLabel
				size="sm"
				options={statusChoices}
				bind:value={
					() => status,
					(value) => (status = value === 'expired' || value === 'all' ? value : 'active')
				}
			/>
		</FilterBar>

		{#if phase === 'loading'}
			<LoadingState label={t('common.loading')} />
		{:else if phase === 'failed'}
			<EmptyState icon="warning" title={t('sess.loadFailed')} description={t('load.error.body')}>
				{#snippet action()}
					<Button onclick={load}>{t('common.retry')}</Button>
				{/snippet}
			</EmptyState>
		{:else}
			<Card title={t('sess.list.title')} description={t('sess.search.exact')} flush>
				<DataTable
					caption={t('sess.list.title')}
					{columns}
					rows={sessions}
					rowKey={(row) => row.id}
					onrowopen={onopen && sessions.every((row) => row.userId)
						? (row) => onopen(row.userId)
						: undefined}
					rowOpenLabel={(row) => t('usr.row.open', { name: personOf(row) })}
				>
					{#snippet cell(row, column)}
						{#if column.key === 'user'}
							{#if row.userName}
								<span class="name">{row.userName}</span>
								{#if row.userEmail}<span class="second"><bdi>{row.userEmail}</bdi></span>{/if}
							{:else if row.userEmail}
								<span class="name"><bdi>{row.userEmail}</bdi></span>
							{:else}
								<span class="name"><code>{row.userId}</code></span>
							{/if}
						{:else if column.key === 'active'}
							{#if row.lastActiveAt}
								<DateTime value={row.lastActiveAt} stacked />
							{:else}
								<span class="muted">—</span>
							{/if}
						{:else if column.key === 'expires'}
							{#if row.expiresAt}
								<DateTime value={row.expiresAt} stacked />
							{:else}
								<span class="muted">—</span>
							{/if}
						{:else if column.key === 'ip'}
							{#if row.ipAddress}<bdi>{row.ipAddress}</bdi>{:else}<span class="muted">—</span>{/if}
						{:else}
							{deviceText(row.userAgent) ?? '—'}
						{/if}
					{/snippet}
					{#snippet empty()}
						{#if filtered}
							<EmptyState
								icon="search"
								title={t('sess.noMatch')}
								description={t('sess.noMatch.body')}
							/>
						{:else}
							<EmptyState icon="users" title={t('sess.empty')} />
						{/if}
					{/snippet}
				</DataTable>
				{#if hasNext || moreFailed}
					<div class="more">
						{#if moreFailed}
							<Callout tone="danger" live>{t('sess.moreFailed')}</Callout>
						{/if}
						{#if hasNext}
							<Button size="sm" loading={loadingMore} onclick={loadMore}>{t('usr.more')}</Button>
						{/if}
					</div>
				{/if}
			</Card>
		{/if}
	{/if}
</Page>

<style>
	.name {
		display: block;
		font-weight: var(--fw-name);
	}

	.second {
		display: block;
		color: var(--text-muted);
		font-size: var(--fs-caption);
		line-height: var(--lh-body);
	}

	.muted {
		color: var(--text-muted);
	}

	.more {
		display: grid;
		justify-items: center;
		gap: var(--space-related);
		padding: var(--box-pad);
	}
</style>
