<script lang="ts">
	import type { SupportActionInfo } from '#lib/api/support-ops.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import { actionEffect, actionLabel } from './support-model';

	/** The support actions that can be requested: what each does and what it needs. */
	interface Props {
		actions: readonly SupportActionInfo[];
	}

	let { actions }: Props = $props();
</script>

<Card title={t('sop.actions.title')} description={t('sop.actions.desc')} flush>
	<DataTable
		caption={t('sop.actions.title')}
		columns={[
			{ key: 'action', label: t('sop.col.action') },
			{ key: 'approval', label: t('sop.col.approval'), width: '20%' },
			{ key: 'min', label: t('sop.col.minimum'), width: '22%' }
		]}
		rows={actions}
		rowKey={(row) => row.name}
		scrollFocusable
	>
		{#snippet cell(row, column)}
			{#if column.key === 'action'}
				{@const label = actionLabel(row.name)}
				{@const effect = actionEffect(row.name)}
				{#if label}<span class="name">{t(label)}</span>{:else}<code>{row.name}</code>{/if}
				{#if effect}<span class="effect">{t(effect)}</span>{/if}
			{:else if column.key === 'approval'}
				{row.approvalRequired ? t('sop.approval.needed') : t('sop.approval.none')}
			{:else}
				{t('sop.accounts', { count: row.minCount })}
			{/if}
		{/snippet}
		{#snippet empty()}
			<EmptyState icon="users" title={t('sop.actions.empty')} />
		{/snippet}
	</DataTable>
</Card>

<style>
	.name {
		font-weight: var(--fw-name);
	}

	.effect {
		display: block;
		color: var(--text-muted);
		font-size: var(--fs-caption);
		line-height: var(--lh-body);
	}
</style>
