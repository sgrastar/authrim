<script lang="ts">
	import { httpSettings } from '#lib/api/settings.js';
	import { httpOwnTenantDomains } from '#lib/api/tenant-domains.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import DomainSettingsPage from '#lib/pages/domains/DomainSettingsPage.svelte';
</script>

<svelte:head>
	<title>{t('set.page.domains')} — {t('app.brand')}</title>
</svelte:head>

{#if tenantScope.tenantId}
	{#key tenantScope.tenantId}
		<DomainSettingsPage
			domains={httpOwnTenantDomains(tenantScope.tenantId)}
			settings={httpSettings}
			tenantId={tenantScope.tenantId}
		/>
	{/key}
{/if}
