<script lang="ts">
	import { goto } from '$app/navigation';
	import { hasPermission } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpAdminRoles } from '#lib/api/admin-roles.js';
	import { httpAdminTeam } from '#lib/api/admin-team.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import PlatformHome from '#lib/pages/platform-admins/PlatformHome.svelte';
	import { platformRolesAccess } from '#lib/pages/platform-admins/platform-admin-model.js';
	import RoleListPage from '#lib/pages/team/RoleListPage.svelte';

	const BASE = '/admin/platform/admins/roles';
	const access = $derived(platformRolesAccess(adminAccess.current));
	const refusedNote = $derived(
		hasPermission(adminAccess.current, 'admin:admin_users:read')
			? undefined
			: t('pa.roles.needsUsersRead')
	);
</script>

<svelte:head><title>{t('nav.pa.roles')} — {t('app.brand')}</title></svelte:head>

{#if tenantScope.tenantId}
	<PlatformHome
		client={httpAdminTeam(tenantScope.tenantId)}
		allowed={access.roles}
		title={t('nav.pa.roles')}
		{refusedNote}
	>
		{#snippet children(home)}
			<RoleListPage
				client={httpAdminRoles(home.defaultTenantId)}
				{access}
				newHref={`${BASE}/new`}
				onopen={(roleId) => void goto(`${BASE}/${encodeURIComponent(roleId)}`)}
				platform
			/>
		{/snippet}
	</PlatformHome>
{/if}
