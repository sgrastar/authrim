<script lang="ts">
	import { goto } from '$app/navigation';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpDatabaseConnections } from '#lib/api/database-connections.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { databaseConnectionsAccess } from '#lib/pages/database-connections/database-connections-model.js';
	import DatabaseConnectionListPage from '#lib/pages/database-connections/DatabaseConnectionListPage.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';

	const BASE = '/admin/platform/infra/database-connections';
	const access = $derived(databaseConnectionsAccess(adminAccess.current));
</script>

<svelte:head><title>{t('nav.data.sources')} — {t('app.brand')}</title></svelte:head>

{#if !access.list}
	<EmptyState icon="lock" title={t('access.none.title')} description={t('access.none.body')} />
{:else}
	<DatabaseConnectionListPage
		client={httpDatabaseConnections()}
		{access}
		onopen={(id) => void goto(`${BASE}/${encodeURIComponent(id)}`)}
	/>
{/if}
