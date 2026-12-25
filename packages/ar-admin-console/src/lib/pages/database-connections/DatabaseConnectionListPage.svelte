<script lang="ts">
	import { untrack } from 'svelte';
	import { ApiError } from '#lib/api/api-error.js';
	import type {
		DatabaseConnection,
		DatabaseConnectionsClient
	} from '#lib/api/database-connections.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Card from '#lib/ui/patterns/Card.svelte';
	import CellText from '#lib/ui/patterns/CellText.svelte';
	import DataTable from '#lib/ui/patterns/DataTable.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import LoadingState from '#lib/ui/patterns/LoadingState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';
	import Button from '#lib/ui/primitives/Button.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import { toast } from '#lib/ui/toast/toast.svelte.js';
	import { providerKey, type DatabaseConnectionsAccess } from './database-connections-model';
	import DatabaseConnectionCreateDialog from './DatabaseConnectionCreateDialog.svelte';

	/**
	 * Platform → Infrastructure → Database connections: the databases the platform can use. A row
	 * opens its connection.
	 */
	interface Props {
		client: DatabaseConnectionsClient;
		access: DatabaseConnectionsAccess;
		onopen: (id: string) => void;
	}

	let { client, access, onopen }: Props = $props();

	let connections = $state<DatabaseConnection[]>([]);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');
	let creating = $state(false);

	async function load() {
		phase = 'loading';
		try {
			connections = await client.list();
			phase = 'ready';
		} catch (failure) {
			phase = failure instanceof ApiError && failure.status === 403 ? 'forbidden' : 'failed';
		}
	}

	$effect(() => {
		untrack(() => void load());
	});

	const columns = $derived([
		{ key: 'name', label: t('dbc.list.col.name') },
		{ key: 'provider', label: t('dbc.f.provider'), width: '14%' },
		{ key: 'status', label: t('dbc.list.col.status'), width: '12%' },
		{ key: 'credential', label: t('dbc.list.col.credential'), width: '13%' },
		{ key: 'tenants', label: t('dbc.list.col.tenants'), width: '24%' }
	]);

	const tenantsText = (row: DatabaseConnection) =>
		row.assignments
			.map((item) => (item.kind === 'platform' ? t('dbc.platform') : item.name))
			.join(', ') || t('dbc.none');
</script>

<Page>
	<PageHeader title={t('nav.data.sources')}>
		{#snippet actions()}
			{#if access.create && phase === 'ready'}
				<Button variant="primary" icon="plus" onclick={() => (creating = true)}>
					{t('dbc.create')}
				</Button>
			{/if}
		{/snippet}
	</PageHeader>

	{#if phase === 'forbidden'}
		<EmptyState icon="lock" title={t('access.none.title')} description={t('access.none.body')} />
	{:else}
		<Card title={t('dbc.list.title')} flush>
			{#if phase === 'loading'}
				<LoadingState label={t('common.loading')} />
			{:else if phase === 'failed'}
				<EmptyState icon="warningCircle" title={t('dbc.list.loadFailed')}>
					{#snippet action()}
						<Button size="sm" onclick={load}>{t('common.retry')}</Button>
					{/snippet}
				</EmptyState>
			{:else}
				<DataTable
					caption={t('dbc.list.title')}
					{columns}
					rows={connections}
					rowKey={(row) => row.id}
					onrowopen={access.read ? (row) => onopen(row.id) : undefined}
					rowOpenLabel={(row) => t('dbc.list.open', { name: row.displayName })}
					scrollFocusable={!access.read}
				>
					{#snippet cell(row, column)}
						{#if column.key === 'name'}
							<CellText title={row.displayName} description={row.name}>
								{#if row.readOnly}<Badge>{t('dbc.readOnly')}</Badge>{/if}
							</CellText>
						{:else if column.key === 'provider'}
							{t(providerKey(row.provider))}
						{:else if column.key === 'status'}
							<Badge tone={row.status === 'active' ? 'success' : 'neutral'} dot>
								{t(`dbc.status.${row.status}`)}
							</Badge>
						{:else if column.key === 'credential'}
							{t(row.hasCredential ? 'dbc.credential.set' : 'dbc.credential.notSet')}
						{:else}
							{tenantsText(row)}
						{/if}
					{/snippet}
					{#snippet empty()}
						<EmptyState icon="stack" title={t('dbc.list.empty')} />
					{/snippet}
				</DataTable>
			{/if}
		</Card>
	{/if}
</Page>

<DatabaseConnectionCreateDialog
	open={creating}
	{client}
	names={connections.map((item) => item.name)}
	credentials={access.credentials}
	oncreated={(connection) => {
		creating = false;
		toast.success(t('dbc.toast.created', { name: connection.displayName }));
		if (access.read) onopen(connection.id);
		else void load();
	}}
	onclose={() => (creating = false)}
/>
