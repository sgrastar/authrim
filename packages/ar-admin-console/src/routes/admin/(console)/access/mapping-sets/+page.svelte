<script lang="ts">
	import { goto } from '$app/navigation';
	import { hasPermission } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpIdentityMapping } from '#lib/api/identity-mapping.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import MappingSetList from '#lib/pages/mapping/MappingSetList.svelte';
	const BASE = '/admin/access/mapping-sets';
	const tenantId = $derived(tenantScope.tenantId);
	const canRead = $derived(hasPermission(adminAccess.current, 'admin:settings:read'));
	const canWrite = $derived(hasPermission(adminAccess.current, 'admin:settings:write'));
	const hrefOf = (id: string) => `${BASE}/${encodeURIComponent(id)}`;
</script>

<svelte:head><title>{t('nav.data.mappingSets')} — {t('app.brand')}</title></svelte:head>
{#if !canRead}<EmptyState icon="lock" title={t('access.none.title')} />
{:else if tenantId}{#key tenantId}<MappingSetList
			client={httpIdentityMapping()}
			{tenantId}
			{canWrite}
			{hrefOf}
			onopen={(id) => goto(hrefOf(id))}
		/>{/key}{/if}
