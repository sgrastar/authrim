<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { authzAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpAdminUsers } from '#lib/api/admin-users.js';
	import { httpCheckResources } from '#lib/api/check-resources.js';
	import { httpEndUserGroups } from '#lib/api/end-user-groups.js';
	import { httpEndUserRebac } from '#lib/api/end-user-rebac.js';
	import { httpEndUserRoles } from '#lib/api/end-user-roles.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import ResourceTypeListPage from '#lib/pages/authz/ResourceTypeListPage.svelte';
	import { RESOURCES_TABS, type ResourcesTab } from '#lib/pages/authz/resource-model.js';

	const BASE = '/admin/access/apis';
	const asked = page.url.searchParams.get('tab');
	const tab: ResourcesTab = RESOURCES_TABS.find((entry) => entry === asked) ?? 'types';
</script>

<svelte:head>
	<title>{t('nav.access.protectedResources')} — {t('app.brand')}</title>
</svelte:head>

{#if tenantScope.tenantId}
	{#key tenantScope.tenantId}
		<ResourceTypeListPage
			client={httpCheckResources(tenantScope.tenantId)}
			users={httpAdminUsers}
			groups={httpEndUserGroups(tenantScope.tenantId)}
			roles={httpEndUserRoles(tenantScope.tenantId)}
			rebac={httpEndUserRebac(tenantScope.tenantId)}
			access={authzAccess(adminAccess.current)}
			accessCheckHref="/admin/access/access-check"
			{tab}
			ontabchange={(next) => void goto(`${BASE}?tab=${next}`, { replaceState: true })}
			onopen={(type) => void goto(`${BASE}/${encodeURIComponent(type)}`)}
		/>
	{/key}
{/if}
