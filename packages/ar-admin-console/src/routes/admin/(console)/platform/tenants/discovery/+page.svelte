<script lang="ts">
	import { httpSettings } from '#lib/api/settings.js';
	import { httpTenantDomains } from '#lib/api/tenant-domains.js';
	import { httpTenantInfo } from '#lib/api/tenant-info.js';
	import { httpTenants } from '#lib/api/tenants.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import TenantDiscoveryPage from '#lib/pages/tenant-discovery/TenantDiscoveryPage.svelte';
</script>

<svelte:head><title>{t('nav.auth.discovery')} — {t('app.brand')}</title></svelte:head>

<TenantDiscoveryPage
	settings={httpSettings}
	tenants={httpTenants()}
	domains={httpTenantDomains()}
	info={httpTenantInfo}
/>
