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
	import ResourceTypePage from '#lib/pages/authz/ResourceTypePage.svelte';

	const BASE = '/admin/access/apis';
	const type = $derived(page.params.id ?? '');
</script>

<svelte:head>
	<title>{t('nav.access.protectedResources')} — {t('app.brand')}</title>
</svelte:head>

{#if tenantScope.tenantId}
	{#key `${tenantScope.tenantId}:${type}`}
		<ResourceTypePage
			client={httpCheckResources(tenantScope.tenantId)}
			users={httpAdminUsers}
			groups={httpEndUserGroups(tenantScope.tenantId)}
			roles={httpEndUserRoles(tenantScope.tenantId)}
			rebac={httpEndUserRebac(tenantScope.tenantId)}
			resourceType={type}
			access={authzAccess(adminAccess.current)}
			listHref={BASE}
			ondeleted={() => void goto(BASE)}
		/>
	{/key}
{/if}
