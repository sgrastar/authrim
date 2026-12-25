<script lang="ts">
	import { untrack } from 'svelte';
	import type {
		AdminAttributeDefinition,
		AdminAttributesClient
	} from '#lib/api/admin-attributes.js';
	import { ApiError, ConflictError } from '#lib/api/api-error.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import ConfirmDialog from '#lib/ui/patterns/ConfirmDialog.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import IconButton from '#lib/ui/primitives/IconButton.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import {
		attributeErrorKey,
		attributeInput,
		attributePatch,
		isAttributeType,
		withAttribute,
		type AdminAttributesAccess,
		type AttributeDraft
	} from './admin-attributes-model';
	import AttributeFormDialog from './AttributeFormDialog.svelte';
	import AttributeViewDialog from './AttributeViewDialog.svelte';

	/**
	 * Platform → Administrators → Admin attributes: the attribute definitions. A row opens the
	 * attribute, to change it where the admin may, otherwise to read it.
	 */
	interface Props {
		client: AdminAttributesClient;
		access: AdminAttributesAccess;
	}

	let { client, access }: Props = $props();

	let attributes = $state<AdminAttributeDefinition[]>([]);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');

	/** `null`: closed; `attribute: null`: a new one. */
	let form = $state<{ attribute: AdminAttributeDefinition | null } | null>(null);
	let viewing = $state<AdminAttributeDefinition | null>(null);
	let removing = $state<AdminAttributeDefinition | null>(null);
	let busy = $state(false);
	let error = $state('');
	let nameTaken = $state(false);

	async function load() {
		phase = 'loading';
		try {
			attributes = await client.list();
			phase = 'ready';
		} catch (failure) {
			phase = failure instanceof ApiError && failure.status === 403 ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		untrack(() => void load());
	});

	function openForm(attribute: AdminAttributeDefinition | null) {
		error = '';
		nameTaken = false;
		form = { attribute };
	}

	function open(attribute: AdminAttributeDefinition) {
		if (access.write && !attribute.system) openForm(attribute);
		else viewing = attribute;
	}

	async function save(draft: AttributeDraft) {
		const before = form?.attribute ?? null;
		error = '';
		nameTaken = false;
		const patch = before ? attributePatch(before, draft) : null;
		if (patch && Object.keys(patch).length === 0) {
			form = null;
			return;
		}
		busy = true;
		try {
			const saved =
				before && patch
					? await client.update(before.id, patch)
					: await client.create(attributeInput(draft));
			attributes = withAttribute(attributes, saved);
			form = null;
			toast.success(t(before ? 'aat.toast.saved' : 'aat.toast.created', { name: saved.name }));
		} catch (failure) {
			if (failure instanceof ConflictError && !before) nameTaken = true;
			else error = t(attributeErrorKey(failure));
		} finally {
			busy = false;
		}
	}

	async function remove() {
		const target = removing;
		if (!target) return;
		busy = true;
		try {
			await client.remove(target.id);
			attributes = attributes.filter((item) => item.id !== target.id);
			removing = null;
			toast.success(t('aat.toast.deleted', { name: target.name }));
		} catch (failure) {
			removing = null;
			toast.error(t(attributeErrorKey(failure)));
			// Already gone: read the list again.
			if (failure instanceof ApiError && failure.status === 404) void load();
		} finally {
			busy = false;
		}
	}

	const columns = $derived([
		{ key: 'name', label: t('aat.col.name') },
		{ key: 'displayName', label: t('aat.col.displayName') },
		{ key: 'type', label: t('aat.col.type'), width: '14%' },
		{ key: 'required', label: t('aat.col.required'), width: '11%' },
		{ key: 'multi', label: t('aat.col.multi'), width: '11%' },
		...(access.remove
			? [{ key: 'actions', label: t('aat.col.actions'), width: '64px', hideLabel: true }]
			: [])
	]);
</script>

<Page>
	<PageHeader title={t('nav.pa.attributes')}>
		{#snippet actions()}
			{#if access.write && phase === 'ready'}
				<Button variant="primary" icon="plus" onclick={() => openForm(null)}>
					{t('aat.create')}
				</Button>
			{/if}
		{/snippet}
	</PageHeader>

	{#if phase === 'forbidden'}
		<EmptyState icon="lock" title={t('aat.list.noAccess')} />
	{:else}
		<Callout icon="info">{t('aat.notEnforced')}</Callout>
		<Card title={t('aat.list.title')} flush>
			{#if phase === 'loading'}
				<LoadingState label={t('common.loading')} />
			{:else if phase === 'failed'}
				<EmptyState icon="warningCircle" title={t('aat.list.loadFailed')}>
					{#snippet action()}
						<Button size="sm" onclick={load}>{t('common.retry')}</Button>
					{/snippet}
				</EmptyState>
			{:else}
				<DataTable
					caption={t('aat.list.title')}
					{columns}
					rows={attributes}
					rowKey={(row) => row.id}
					onrowopen={open}
					rowOpenLabel={(row) => t('aat.list.open', { name: row.name })}
					minWidth="640px"
				>
					{#snippet cell(row, column)}
						{#if column.key === 'name'}
							<span class="name">
								{row.name}
								{#if row.system}<Badge tone="neutral">{t('aat.system')}</Badge>{/if}
							</span>
						{:else if column.key === 'displayName'}
							{row.displayName ?? '—'}
						{:else if column.key === 'type'}
							{isAttributeType(row.type) ? t(`aat.type.${row.type}`) : row.type}
						{:else if column.key === 'required'}
							{row.required ? t('aat.yes') : t('aat.no')}
						{:else if column.key === 'multi'}
							{row.multiValued ? t('aat.yes') : t('aat.no')}
						{:else if !row.system}
							<IconButton
								icon="trash"
								size="sm"
								label={t('aat.list.delete', { name: row.name })}
								onclick={() => (removing = row)}
							/>
						{/if}
					{/snippet}
					{#snippet empty()}
						<EmptyState
							icon="clipboardText"
							title={t('aat.list.empty')}
							description={t('aat.list.emptyBody')}
						/>
					{/snippet}
				</DataTable>
			{/if}
		</Card>
	{/if}
</Page>

{#if form}
	<AttributeFormDialog
		attribute={form.attribute}
		{busy}
		{error}
		{nameTaken}
		onsubmit={save}
		oncancel={() => (form = null)}
	/>
{/if}

{#if viewing}
	<AttributeViewDialog attribute={viewing} onclose={() => (viewing = null)} />
{/if}

<ConfirmDialog
	open={!!removing}
	title={t('aat.delete.title')}
	body={t('aat.delete.body', { name: removing?.name ?? '' })}
	confirmLabel={t('aat.delete.confirm')}
	tone="danger"
	{busy}
	onconfirm={remove}
	oncancel={() => (removing = null)}
/>

<style>
	.name {
		display: inline-flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px 8px;
		font-weight: var(--fw-semibold);
	}
</style>
