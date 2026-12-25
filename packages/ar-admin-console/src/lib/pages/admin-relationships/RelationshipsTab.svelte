<script lang="ts">
	import { untrack } from 'svelte';
	import {
		ADMIN_USER_TYPE,
		type AdminRelationship,
		type AdminRelationshipInput,
		type AdminRelationshipsClient,
		type AdminRelationshipType
	} from '#lib/api/admin-relationships.js';
	import { ApiError } from '#lib/api/api-error.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import CellText from '#lib/ui/patterns/CellText.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import FilterBar from '#lib/ui/patterns/FilterBar.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import Pagination from '#lib/ui/patterns/Pagination.svelte';
	import ActionMenu from '#lib/ui/primitives/ActionMenu.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Select from '#lib/ui/primitives/Select.svelte';
	import DateTime from '#lib/ui/time/DateTime.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import type { PickerSearch } from '../authz/user-picker';
	import { relationshipErrorKey, type AdminRelationshipsAccess } from './admin-relationships-model';
	import RelationshipCreateDialog from './RelationshipCreateDialog.svelte';

	/**
	 * The relationships: from whom to what, with which type and how much it allows. Filtered by
	 * type. A relationship cannot be changed: a row's menu deletes it.
	 */
	interface Props {
		client: AdminRelationshipsClient;
		access: AdminRelationshipsAccess;
		types: readonly AdminRelationshipType[];
		/** Names of administrators by ID; an ID not in it is shown as it is. */
		names: ReadonlyMap<string, string>;
		searchAdmins: PickerSearch;
		pageSize?: number;
	}

	let { client, access, types, names, searchAdmins, pageSize = 20 }: Props = $props();

	let relationships = $state<AdminRelationship[]>([]);
	let total = $state(0);
	let page = $state(1);
	let type = $state('');
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');
	let adding = $state(false);
	let removing = $state<AdminRelationship | null>(null);
	let busy = $state(false);

	let generation = 0;
	async function load() {
		const mine = ++generation;
		phase = 'loading';
		try {
			const result = await client.list({
				type: type || undefined,
				limit: pageSize,
				offset: (page - 1) * pageSize
			});
			if (mine !== generation) return;
			// The page asked for is past the end (the last row of it was deleted): the one before.
			if (result.items.length === 0 && page > 1 && result.total > 0) {
				page -= 1;
				return;
			}
			relationships = result.items;
			total = result.total;
			phase = 'ready';
		} catch (failure) {
			if (mine !== generation) return;
			phase = failure instanceof ApiError && failure.status === 403 ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		void [type, page];
		untrack(() => void load());
	});

	async function add(input: AdminRelationshipInput) {
		await client.create(input);
		adding = false;
		toast.success(t('arl.toast.created'));
		if (page !== 1) page = 1;
		else await load();
	}

	async function remove() {
		const target = removing;
		if (!target) return;
		busy = true;
		try {
			await client.remove(target.id);
			removing = null;
			toast.success(t('arl.toast.removed'));
			await load();
		} catch (failure) {
			removing = null;
			toast.error(t(relationshipErrorKey(failure, 'relationship')));
		} finally {
			busy = false;
		}
	}

	const endName = (endType: string, id: string) =>
		endType === ADMIN_USER_TYPE ? (names.get(id) ?? id) : id;
	const typeName = (name: string) =>
		types.find((entry) => entry.relation_name === name)?.display_name ?? name;
	const summary = (row: AdminRelationship) => ({
		from: endName(row.from_type, row.from_id),
		type: typeName(row.relationship_type),
		to: endName(row.to_type, row.to_id)
	});

	const columns = $derived([
		{ key: 'type', label: t('arl.col.type'), width: '18%' },
		{ key: 'from', label: t('arl.col.from') },
		{ key: 'to', label: t('arl.col.to') },
		{ key: 'level', label: t('arl.col.level'), width: '14%' },
		{ key: 'flags', label: t('arl.col.flags'), width: '14%' },
		{ key: 'ends', label: t('arl.col.ends'), width: '16%' },
		...(access.remove
			? [{ key: 'actions', label: t('arl.col.actions'), width: '56px', hideLabel: true }]
			: [])
	]);
	const typeOptions = $derived([
		{ value: '', label: t('arl.filter.allTypes') },
		...types.map((entry) => ({ value: entry.relation_name, label: entry.relation_name }))
	]);
</script>

{#snippet end(endType: string, id: string)}
	<CellText title={endName(endType, id)} description={endType} />
{/snippet}

<FilterBar
	results={phase === 'ready' ? total : undefined}
	active={Boolean(type)}
	onclear={() => ((type = ''), (page = 1))}
>
	<Select
		size="sm"
		label={t('arl.filter.type')}
		options={typeOptions}
		bind:value={() => type, (value) => ((type = value), (page = 1))}
	/>
</FilterBar>

<Card title={t('arl.list.title')} flush>
	{#snippet actions()}
		{#if access.write}
			<Button size="sm" variant="primary" icon="plus" onclick={() => (adding = true)}>
				{t('arl.create')}
			</Button>
		{/if}
	{/snippet}
	{#if phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if phase === 'forbidden'}
		<EmptyState icon="lock" title={t('arl.noAccess')} />
	{:else if phase === 'failed'}
		<EmptyState icon="warningCircle" title={t('arl.list.loadFailed')}>
			{#snippet action()}
				<Button size="sm" onclick={load}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else}
		<DataTable
			caption={t('arl.list.title')}
			{columns}
			rows={relationships}
			rowKey={(row) => row.id}
			scrollFocusable={!access.remove}
		>
			{#snippet cell(row, column)}
				{#if column.key === 'type'}
					<CellText title={typeName(row.relationship_type)} description={row.relationship_type} />
				{:else if column.key === 'from'}
					{@render end(row.from_type, row.from_id)}
				{:else if column.key === 'to'}
					{@render end(row.to_type, row.to_id)}
				{:else if column.key === 'level'}
					{row.permission_level ? t(`arl.level.${row.permission_level}`) : '—'}
				{:else if column.key === 'flags'}
					<span class="flags">
						{#if row.is_transitive}<Badge tone="info">{t('arl.flag.transitive')}</Badge>{/if}
						{#if row.is_bidirectional}
							<Badge tone="info">{t('arl.flag.bidirectional')}</Badge>
						{/if}
						{#if !row.is_transitive && !row.is_bidirectional}—{/if}
					</span>
				{:else if column.key === 'ends'}
					{#if row.expires_at !== null}
						<DateTime value={row.expires_at} stacked />
					{:else}
						<span class="muted">{t('arl.noEnd')}</span>
					{/if}
				{:else}
					<ActionMenu
						size="sm"
						label={t('arl.actions', summary(row))}
						actions={[
							{
								label: t('arl.delete'),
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
					icon="link"
					title={type ? t('arl.list.noMatch') : t('arl.list.empty')}
					description={access.write && !type ? t('arl.list.emptyBody') : undefined}
				/>
			{/snippet}
		</DataTable>
		{#if total > pageSize}
			<Pagination {total} {pageSize} {page} onchange={(next) => (page = next)} />
		{/if}
	{/if}
</Card>

<RelationshipCreateDialog
	open={adding}
	{types}
	{searchAdmins}
	onsubmit={add}
	oncancel={() => (adding = false)}
/>

<ConfirmDialog
	open={removing !== null}
	title={t('arl.delete.title')}
	body={removing ? t('arl.delete.body', summary(removing)) : ''}
	confirmLabel={t('arl.delete')}
	tone="danger"
	{busy}
	onconfirm={remove}
	oncancel={() => (removing = null)}
/>

<style>
	.flags {
		display: inline-flex;
		flex-wrap: wrap;
		gap: 6px;
	}

	.muted {
		color: var(--text-muted);
	}
</style>
