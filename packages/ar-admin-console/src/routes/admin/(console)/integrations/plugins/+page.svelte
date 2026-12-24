<script lang="ts">
	import { goto } from '$app/navigation';
	import { httpPlugins } from '#lib/api/plugins.js';
	import { httpSettings } from '#lib/api/settings.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import PluginListPage from '#lib/pages/plugins/PluginListPage.svelte';
</script>

<svelte:head>
	<title>{t('nav.int.plugins')} — {t('app.brand')}</title>
</svelte:head>

{#if tenantScope.tenantId}
	{#key tenantScope.tenantId}
		<PluginListPage
			client={httpPlugins(tenantScope.tenantId)}
			settings={httpSettings}
			tenantId={tenantScope.tenantId}
			onopen={(id) => void goto(`/admin/integrations/plugins/${encodeURIComponent(id)}`)}
		/>
	{/key}
{/if}
