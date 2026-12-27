<script lang="ts">
	import type {
		AdminRelationshipsClient,
		AdminRelationshipType,
		RelationshipTypeInput,
		RelationshipTypePatch
	} from '#lib/api/admin-relationships.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import CellText from '#lib/ui/patterns/CellText.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import ActionMenu from '#lib/ui/primitives/ActionMenu.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import { relationshipErrorKey, type AdminRelationshipsAccess } from './admin-relationships-model';
	import TypeDialog from './TypeDialog.svelte';

	/**
	 * The relationship types. A system type is read-only. Deleting a type keeps the
	 * relationships that have it.
	 */
	interface Props {
		client: AdminRelationshipsClient;
		access: AdminRelationshipsAccess;
		types: readonly AdminRelationshipType[];
		phase: 'loading' | 'ready' | 'forbidden' | 'failed';
		/** Read the types again (after a change, or to retry). */
		onreload: () => Promise<void>;
	}

	let { client, access, types, phase, onreload }: Props = $props();

	let dialogOpen = $state(false);
	let editing = $state<AdminRelationshipType | null>(null);
	let removing = $state<AdminRelationshipType | null>(null);
	let busy = $state(false);

	function openDialog(type: AdminRelationshipType | null) {
		editing = type;
		dialogOpen = true;
	}

	async function create(input: RelationshipTypeInput) {
		await client.createType(input);
		dialogOpen = false;
		toast.success(t('arl.type.toast.created'));
		await onreload();
	}

	async function update(typeId: string, patch: RelationshipTypePatch) {
		await client.updateType(typeId, patch);
		dialogOpen = false;
		toast.success(t('arl.type.toast.saved'));
		await onreload();
	}

	async function remove() {
		const target = removing;
		if (!target) return;
		busy = true;
		try {
			await client.deleteType(target.id);
			removing = null;
			toast.success(t('arl.type.toast.removed'));
			await onreload();
		} catch (failure) {
			removing = null;
			toast.error(t(relationshipErrorKey(failure, 'type')));
		} finally {
			busy = false;
		}
	}

	const actionsOf = (row: AdminRelationshipType) => [
		...(access.write
			? [{ label: t('arl.type.edit'), icon: 'pencil' as const, onselect: () => openDialog(row) }]
			: []),
		...(access.remove
			? [
					{
						label: t('arl.delete'),
						icon: 'trash' as const,
						danger: true,
						disabled: busy,
						onselect: () => (removing = row)
					}
				]
			: [])
	];

	const columns = $derived([
		{ key: 'name', label: t('arl.type.col.name') },
		{ key: 'description', label: t('arl.type.col.description') },
		{ key: 'priority', label: t('arl.type.col.priority'), width: '10%', align: 'end' as const },
		{ key: 'kind', label: t('arl.type.col.kind'), width: '14%' },
		...(access.write
			? [{ key: 'actions', label: t('arl.col.actions'), width: '56px', hideLabel: true }]
			: [])
	]);
</script>

<Card title={t('arl.type.title')} flush>
	{#snippet actions()}
		{#if access.write && phase === 'ready'}
			<Button size="sm" variant="primary" icon="plus" onclick={() => openDialog(null)}>
				{t('arl.type.create')}
			</Button>
		{/if}
	{/snippet}
	{#if phase === 'loading'}
		<LoadingState label={t('common.loading')} />
	{:else if phase === 'forbidden'}
		<EmptyState icon="lock" title={t('arl.noAccess')} />
	{:else if phase === 'failed'}
		<EmptyState icon="warningCircle" title={t('arl.type.loadFailed')}>
			{#snippet action()}
				<Button size="sm" onclick={onreload}>{t('common.retry')}</Button>
			{/snippet}
		</EmptyState>
	{:else}
		<DataTable
			caption={t('arl.type.title')}
			{columns}
			rows={types}
			rowKey={(row) => row.id}
			scrollFocusable={!access.write}
		>
			{#snippet cell(row, column)}
				{#if column.key === 'name'}
					<CellText title={row.display_name ?? row.relation_name} description={row.relation_name} />
				{:else if column.key === 'description'}
					{row.description ?? '—'}
				{:else if column.key === 'priority'}
					{row.priority}
				{:else if column.key === 'kind'}
					<Badge tone={row.is_system ? 'neutral' : 'info'}>
						{t(row.is_system ? 'arl.type.system' : 'arl.type.custom')}
					</Badge>
				{:else if !row.is_system}
					<ActionMenu
						size="sm"
						label={t('arl.type.actions', { name: row.relation_name })}
						actions={actionsOf(row)}
					/>
				{/if}
			{/snippet}
			{#snippet empty()}
				<EmptyState
					icon="link"
					title={t('arl.type.empty')}
					description={access.write ? t('arl.type.emptyBody') : undefined}
				/>
			{/snippet}
		</DataTable>
	{/if}
</Card>

<TypeDialog
	open={dialogOpen}
	type={editing}
	oncreate={create}
	onupdate={update}
	oncancel={() => (dialogOpen = false)}
/>

<ConfirmDialog
	open={removing !== null}
	title={t('arl.type.delete.title')}
	body={removing ? t('arl.type.delete.body', { name: removing.relation_name }) : ''}
	confirmLabel={t('arl.delete')}
	tone="danger"
	{busy}
	onconfirm={remove}
	oncancel={() => (removing = null)}
/>
