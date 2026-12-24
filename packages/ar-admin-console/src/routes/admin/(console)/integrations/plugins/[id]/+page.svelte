<script lang="ts">
	import { page } from '$app/state';
	import { httpPlugins } from '#lib/api/plugins.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import PluginPage from '#lib/pages/plugins/PluginPage.svelte';

	const id = $derived(page.params.id ?? '');
</script>

<svelte:head>
	<title>{t('nav.int.plugins')} — {t('app.brand')}</title>
</svelte:head>

{#if tenantScope.tenantId}
	{#key `${tenantScope.tenantId}:${id}`}
		<PluginPage
			client={httpPlugins(tenantScope.tenantId)}
			pluginId={id}
			listHref="/admin/integrations/plugins"
		/>
	{/key}
{/if}
