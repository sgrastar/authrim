<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpDatabaseConnections } from '#lib/api/database-connections.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { databaseConnectionsAccess } from '#lib/pages/database-connections/database-connections-model.js';
	import DatabaseConnectionPage from '#lib/pages/database-connections/DatabaseConnectionPage.svelte';

	const BASE = '/admin/platform/infra/database-connections';
	const id = $derived(page.params.id ?? '');
	const access = $derived(databaseConnectionsAccess(adminAccess.current));
</script>

<svelte:head><title>{t('nav.data.sources')} — {t('app.brand')}</title></svelte:head>

{#key id}
	<DatabaseConnectionPage
		client={httpDatabaseConnections()}
		connectionId={id}
		{access}
		listHref={BASE}
		ondeleted={() => void goto(BASE)}
	/>
{/key}
