<script lang="ts">
	import { tenantsAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpTenantDomains } from '#lib/api/tenant-domains.js';
	import { httpTenants } from '#lib/api/tenants.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import DomainMappingsPage from '#lib/pages/domains/DomainMappingsPage.svelte';

	const access = $derived(tenantsAccess(adminAccess.current));
	const domains = httpTenantDomains();
	const tenants = httpTenants();
</script>

<svelte:head><title>{t('nav.pt.domains')} — {t('app.brand')}</title></svelte:head>

<DomainMappingsPage
	{domains}
	{tenants}
	{access}
	tenantHref={(id) => `/admin/platform/tenants/list/${encodeURIComponent(id)}`}
/>
