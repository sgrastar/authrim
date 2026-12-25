<script lang="ts">
	import type {
		DatabaseConnection,
		DatabaseConnectionUsage
	} from '#lib/api/database-connections.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Callout from '#lib/ui/patterns/Callout.svelte';
	import Card from '#lib/ui/patterns/Card.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import DetailItem from '#lib/ui/patterns/DetailItem.svelte';
	import DetailList from '#lib/ui/patterns/DetailList.svelte';

	/**
	 * Which tenants keep data on the connection, and what else is registered as using it (only
	 * the latter stops a deletion).
	 */
	interface Props {
		connection: DatabaseConnection;
		/** null: could not be read, or not offered (a setup connection). */
		usage: DatabaseConnectionUsage[] | null;
		usageFailed: boolean;
	}

	let { connection, usage, usageFailed }: Props = $props();

	const tenants = $derived(
		connection.assignments
			.map((item) => (item.kind === 'platform' ? t('dbc.platform') : item.name))
			.join(', ') || t('dbc.none')
	);
	const columns = $derived([
		{ key: 'purpose', label: t('dbc.usage.purpose') },
		{ key: 'resource', label: t('dbc.usage.resource') },
		{ key: 'tenant', label: t('dbc.usage.tenant') }
	]);
</script>

<Card title={t('dbc.usage.title')}>
	<DetailList ruled>
		<DetailItem label={t('dbc.list.col.tenants')}>{tenants}</DetailItem>
		{#if usage && usage.length === 0}
			<DetailItem label={t('dbc.usage.registered')}>{t('dbc.none')}</DetailItem>
		{/if}
	</DetailList>
	{#if usageFailed}
		<Callout tone="warning">{t('dbc.usage.failed')}</Callout>
	{:else if usage && usage.length > 0}
		<DataTable
			caption={t('dbc.usage.registered')}
			{columns}
			rows={usage}
			rowKey={(row) => row.id}
			scrollFocusable
		>
			{#snippet cell(row, column)}
				{#if column.key === 'purpose'}
					{row.purpose}
				{:else if column.key === 'resource'}
					{row.resourceType} / {row.resourceId}
				{:else}
					{row.tenantId ?? t('dbc.none')}
				{/if}
			{/snippet}
		</DataTable>
	{/if}
</Card>
