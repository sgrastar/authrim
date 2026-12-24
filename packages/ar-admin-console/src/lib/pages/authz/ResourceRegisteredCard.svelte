<script lang="ts">
	import { untrack } from 'svelte';
	import type { AuthzAccess } from '#lib/access/access.js';
	import type { CheckResourcesClient, RegisteredResource } from '#lib/api/check-resources.js';
	import type { EndUserGroupsClient } from '#lib/api/end-user-groups.js';
	import type { EndUserRolesClient } from '#lib/api/end-user-roles.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import FilterBar from '#lib/ui/patterns/FilterBar.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import SearchField from '#lib/ui/primitives/SearchField.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { HolderNames } from './resource-holder-names.svelte';
	import { ResourceCursorList } from './resource-list.svelte';
	import { isResourceId, isResourceName } from './resource-model';
	import ResourceDetailDialog from './ResourceDetailDialog.svelte';

	/**
	 * The resources the applications' servers registered (owner, group, attributes), of one type
	 * or of all. Read only: they are registered with a Check API key, not here. The API finds them
	 * by exact type and ID, and gives no total. A row shows everything known about the resource.
	 */
	interface Props {
		client: CheckResourcesClient;
		groups: Pick<EndUserGroupsClient, 'get'>;
		roles: Pick<EndUserRolesClient, 'list'>;
		access: AuthzAccess;
		/** Only this type's. */
		type?: string;
		pageSize?: number;
	}

	let { client, groups, roles, access, type, pageSize = 50 }: Props = $props();

	let typeQuery = $state('');
	let idQuery = $state('');
	let opened = $state<RegisteredResource | null>(null);
	const names = untrack(() => new HolderNames(groups, roles));

	const list = new ResourceCursorList<RegisteredResource>(async (cursor) => {
		// A value no resource can have matches nothing (the API would refuse it).
		if ((typeQuery && !isResourceName(typeQuery)) || (idQuery && !isResourceId(idQuery)))
			return { items: [], next: null };
		return client.listResources({
			resource_type: type ?? (typeQuery || undefined),
			resource_id: idQuery || undefined,
			cursor,
			limit: pageSize
		});
	});

	$effect(() => {
		void [type, typeQuery, idQuery];
		untrack(() => void list.load());
	});

	const filtered = $derived(Boolean(typeQuery || idQuery));
	const columns = $derived([
		...(type ? [] : [{ key: 'type', label: t('res.col.type'), width: '18%' }]),
		{ key: 'id', label: t('res.col.id') },
		{ key: 'owner', label: t('res.col.owner'), width: '20%' },
		{ key: 'group', label: t('res.col.group'), width: '18%' },
		{ key: 'updated', label: t('res.col.updated'), width: '22%' }
	]);
</script>

<Card title={t('res.tab.resources')} info={t('res.reg.info')} flush>
	<div class="filter">
		<FilterBar
			label={t('res.tab.resources')}
			active={filtered}
			onclear={() => {
				typeQuery = '';
				idQuery = '';
			}}
		>
			{#snippet search()}
				<SearchField
					size="sm"
					latinOnly
					label={t('res.filter.id')}
					placeholder={t('res.filter.id')}
					value={idQuery}
					onsearch={(value) => (idQuery = value)}
				/>
			{/snippet}
			{#if !type}
				<SearchField
					size="sm"
					latinOnly
					label={t('res.filter.type')}
					placeholder={t('res.filter.type')}
					value={typeQuery}
					onsearch={(value) => (typeQuery = value)}
				/>
			{/if}
		</FilterBar>
	</div>
	{#if list.phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if list.phase === 'forbidden'}
		<EmptyState icon="lock" title={t('res.noAccess')} />
	{:else if list.phase === 'failed'}
		<EmptyState icon="warningCircle" title={t('res.reg.loadFailed')}>
			{#snippet action()}
				<Button size="sm" onclick={list.load}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else}
		<DataTable
			caption={t('res.tab.resources')}
			{columns}
			rows={list.items}
			rowKey={(row) => `${row.resource_type}:${row.resource_id}`}
			onrowopen={(row) => (opened = row)}
			rowOpenLabel={(row) => t('res.reg.open', { name: `${row.resource_type}:${row.resource_id}` })}
			minWidth="640px"
		>
			{#snippet cell(row, column)}
				{#if column.key === 'type'}
					<code>{row.resource_type}</code>
				{:else if column.key === 'id'}
					<code>{row.resource_id}</code>
				{:else if column.key === 'owner'}
					{#if row.owner_id}<code>{row.owner_id}</code>{:else}<span class="muted">—</span>{/if}
				{:else if column.key === 'group'}
					{@const name = row.group_id ? names.group(row.group_id) : undefined}
					{#if name}{name}
					{:else if row.group_id}<code>{row.group_id}</code>
					{:else}<span class="muted">—</span>{/if}
				{:else if row.updated_at !== null}
					<DateTime value={row.updated_at} />
				{/if}
			{/snippet}
			{#snippet empty()}
				<EmptyState
					icon="database"
					title={t(filtered ? 'res.reg.noMatch' : 'res.reg.empty')}
					description={filtered ? undefined : t('res.reg.emptyBody')}
				/>
			{/snippet}
		</DataTable>
		{#if list.moreFailed}
			<Callout tone="danger" live>{t('res.moreFailed')}</Callout>
		{/if}
		{#if list.next}
			<div class="more">
				<Button size="sm" loading={list.loadingMore} onclick={list.more}>{t('res.more')}</Button>
			</div>
		{/if}
	{/if}
</Card>

{#if opened}
	<ResourceDetailDialog
		{client}
		{names}
		{access}
		resource={opened}
		onclose={() => (opened = null)}
	/>
{/if}

<style>
	.filter {
		padding: var(--box-head-pad-y) var(--box-pad);
	}

	.more {
		padding: var(--box-head-pad-y) var(--box-pad);
	}

	.muted {
		color: var(--text-muted);
	}
</style>
