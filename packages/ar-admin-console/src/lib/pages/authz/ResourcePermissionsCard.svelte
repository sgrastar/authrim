<script lang="ts">
	import { untrack } from 'svelte';
	import type { AuthzAccess } from '#lib/access/access.js';
	import type { AdminUsersClient } from '#lib/api/admin-users.js';
	import { ApiError } from '#lib/api/api-error.js';
	import {
		PERMISSION_SUBJECTS,
		type CheckResourcesClient,
		type PermissionSubject,
		type ResourcePermission,
		type ResourcePermissionInput
	} from '#lib/api/check-resources.js';
	import type { EndUserGroupsClient } from '#lib/api/end-user-groups.js';
	import type { EndUserRolesClient } from '#lib/api/end-user-roles.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import FilterBar from '#lib/ui/patterns/FilterBar.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import Pagination from '#lib/ui/patterns/Pagination.svelte';
	import ActionMenu from '#lib/ui/primitives/ActionMenu.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import SearchField from '#lib/ui/primitives/SearchField.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import { HolderNames } from './resource-holder-names.svelte';
	import { permissionState, resourceRefusalText, STATE_LABEL } from './resource-model';
	import ResourceHolder from './ResourceHolder.svelte';
	import ResourcePermissionDialog from './ResourcePermissionDialog.svelte';
	import { groupSearch, userSearch } from './user-picker';

	/**
	 * Permissions given on single resources ("Aiko may read document doc_1"), of one type or of
	 * all. Added and deleted, never edited: the API has no update. A row the Check API does not
	 * read says why; an entitlement kept by provisioning in the same table is shown, not deleted.
	 */
	interface Props {
		client: CheckResourcesClient;
		users: Pick<AdminUsersClient, 'list'>;
		groups: Pick<EndUserGroupsClient, 'list' | 'get'>;
		roles: Pick<EndUserRolesClient, 'list'>;
		access: AuthzAccess;
		/** Only this type's. */
		type?: string;
		/** The known resource types, offered when adding. */
		types: readonly string[];
		pageSize?: number;
	}

	let { client, users, groups, roles, access, type, types, pageSize = 20 }: Props = $props();

	let rows = $state<ResourcePermission[]>([]);
	let total = $state(0);
	let page = $state(1);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');
	let typeQuery = $state('');
	let holder = $state<PermissionSubject | ''>('');
	let adding = $state(false);
	let removing = $state<ResourcePermission | null>(null);
	let busy = $state(false);
	const names = untrack(() => new HolderNames(groups, roles));

	let generation = 0;
	async function load() {
		const mine = ++generation;
		phase = 'loading';
		try {
			const result = await client.listPermissions({
				resource_type: type ?? (typeQuery || undefined),
				subject_type: holder || undefined,
				page,
				limit: pageSize
			});
			if (mine !== generation) return;
			// The last row of the last page was deleted: show the page before.
			if (result.items.length === 0 && page > 1 && result.total > 0) {
				page = Math.ceil(result.total / pageSize);
				return;
			}
			rows = result.items;
			total = result.total;
			phase = 'ready';
		} catch (failure) {
			if (mine !== generation) return;
			phase = failure instanceof ApiError && failure.status === 403 ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		void [type, typeQuery, holder, page];
		untrack(() => void load());
	});

	const searchUsers = $derived(
		userSearch(users, {
			typedAsId: t('az.picker.typedId'),
			searchRefused: t('az.picker.searchRefused'),
			canSearch: access.usersRead
		})
	);
	const searchGroups = $derived(
		groupSearch(groups, {
			typedAsId: t('az.picker.groupTypedId'),
			searchRefused: t('az.picker.groupSearchRefused')
		})
	);

	async function add(input: ResourcePermissionInput) {
		await client.createPermission(input);
		adding = false;
		toast.success(t('res.perm.toast.added'));
		if (page === 1) await load();
		else page = 1;
	}

	async function remove() {
		const target = removing;
		if (!target) return;
		busy = true;
		try {
			await client.removePermission(target.id);
			toast.success(t('res.perm.toast.removed'));
			await load();
		} catch (failure) {
			toast.error(resourceRefusalText(failure, 'permission', t));
		} finally {
			removing = null;
			busy = false;
		}
	}

	const filtered = $derived(Boolean(typeQuery || holder));
	const editable = $derived(access.rolesWrite);
	const target = (row: ResourcePermission) => `${row.resource_type}:${row.resource_id}`;
	const nameOf = (row: ResourcePermission) => names.of(row) ?? row.subject_id;
	const HOLDER_LABEL = {
		user: 'res.holder.user',
		group: 'res.holder.group',
		role: 'res.holder.role'
	} as const;
	const holderOptions = $derived([
		{ value: '', label: t('res.filter.allHolders') },
		...PERMISSION_SUBJECTS.map((kind) => ({ value: kind, label: t(HOLDER_LABEL[kind]) }))
	]);
	const columns = $derived([
		{ key: 'holder', label: t('res.perm.col.holder'), width: '28%' },
		{ key: 'resource', label: t(type ? 'res.col.id' : 'res.perm.col.resource') },
		{ key: 'actions', label: t('res.type.col.actions'), width: '18%' },
		{ key: 'ends', label: t('res.perm.col.ends'), width: '20%' },
		...(editable
			? [{ key: 'menu', label: t('res.perm.col.menu'), width: '56px', hideLabel: true }]
			: [])
	]);
</script>

<Card title={t('res.tab.permissions')} info={t('res.perm.info')} flush>
	{#snippet actions()}
		{#if editable}
			<Button size="sm" variant="primary" icon="plus" onclick={() => (adding = true)}>
				{t('res.perm.add')}
			</Button>
		{/if}
	{/snippet}
	<div class="filter">
		<FilterBar
			label={t('res.tab.permissions')}
			results={phase === 'ready' ? total : undefined}
			active={filtered}
			onclear={() => {
				typeQuery = '';
				holder = '';
				page = 1;
			}}
		>
			{#if !type}
				<SearchField
					size="sm"
					latinOnly
					label={t('res.filter.type')}
					placeholder={t('res.filter.type')}
					value={typeQuery}
					onsearch={(value) => {
						typeQuery = value;
						page = 1;
					}}
				/>
			{/if}
			<Select
				size="sm"
				label={t('res.perm.col.holder')}
				options={holderOptions}
				bind:value={() => holder, (value) => ((holder = value as typeof holder), (page = 1))}
			/>
		</FilterBar>
	</div>
	{#if phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if phase === 'forbidden'}
		<EmptyState icon="lock" title={t('res.noAccess')} />
	{:else if phase === 'failed'}
		<EmptyState icon="warningCircle" title={t('res.perm.loadFailed')}>
			{#snippet action()}
				<Button size="sm" onclick={load}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else}
		<DataTable
			caption={t('res.tab.permissions')}
			{columns}
			{rows}
			rowKey={(row) => row.id}
			minWidth="640px"
			scrollFocusable={!editable || rows.every((row) => row.entitlement)}
		>
			{#snippet cell(row, column)}
				{#if column.key === 'holder'}
					<ResourceHolder {row} name={names.of(row)} />
				{:else if column.key === 'resource'}
					<code>{type ? row.resource_id : target(row)}</code>
				{:else if column.key === 'actions'}
					<code>{row.actions.join(', ') || '—'}</code>
				{:else if column.key === 'ends'}
					{@const state = permissionState(row)}
					{#if row.expires_at !== null}
						<DateTime value={row.expires_at} stacked />
					{:else}
						<span class="muted">{t('rb.tuple.noEnd')}</span>
					{/if}
					{#if state !== 'effective'}
						<Badge tone={state === 'entitlement' ? 'neutral' : 'warning'}>
							{t(STATE_LABEL[state])}
						</Badge>
					{/if}
				{:else if !row.entitlement}
					<ActionMenu
						size="sm"
						label={t('res.perm.menu', { name: nameOf(row), resource: target(row) })}
						actions={[
							{
								label: t('res.perm.remove'),
								icon: 'trash',
								danger: true,
								disabled: busy,
								onselect: () => (removing = row)
							}
						]}
					/>
				{/if}
			{/snippet}
			{#snippet empty()}
				<EmptyState
					icon="key"
					title={t(filtered ? 'res.perm.noMatch' : 'res.perm.empty')}
					description={editable && !filtered ? t('res.perm.emptyBody') : undefined}
				/>
			{/snippet}
		</DataTable>
		{#if total > pageSize}
			<Pagination {total} {pageSize} {page} onchange={(next) => (page = next)} />
		{/if}
	{/if}
</Card>

<ResourcePermissionDialog
	open={adding}
	{type}
	{types}
	roles={names.roles}
	{searchUsers}
	{searchGroups}
	onsubmit={add}
	oncancel={() => (adding = false)}
/>

<ConfirmDialog
	open={removing !== null}
	title={t('res.perm.remove.title')}
	body={removing
		? t('res.perm.remove.body', {
				name: nameOf(removing),
				resource: target(removing),
				actions: removing.actions.join(', ')
			})
		: ''}
	confirmLabel={t('res.perm.remove')}
	tone="danger"
	{busy}
	onconfirm={remove}
	oncancel={() => (removing = null)}
/>

<style>
	.filter {
		padding: var(--box-head-pad-y) var(--box-pad);
	}

	.muted {
		color: var(--text-muted);
	}
</style>
