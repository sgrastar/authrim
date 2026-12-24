<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { hasPermission } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpAdminRoles } from '#lib/api/admin-roles.js';
	import { httpAdminTeam } from '#lib/api/admin-team.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import PlatformHome from '#lib/pages/platform-admins/PlatformHome.svelte';
	import {
		platformAdminsAccess,
		platformRolesAccess
	} from '#lib/pages/platform-admins/platform-admin-model.js';
	import RolePage from '#lib/pages/team/RolePage.svelte';

	const BASE = '/admin/platform/admins/roles';
	const ADMINS = '/admin/platform/admins/users';
	const id = $derived(page.params.id ?? 'new');
	const access = $derived(platformRolesAccess(adminAccess.current));
	const refusedNote = $derived(
		hasPermission(adminAccess.current, 'admin:admin_users:read')
			? undefined
			: t('pa.roles.needsUsersRead')
	);
	const openAdmin = $derived(
		platformAdminsAccess(adminAccess.current).read
			? (adminId: string) => void goto(`${ADMINS}/${encodeURIComponent(adminId)}`)
			: undefined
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
			{#key id}
				<RolePage
					client={httpAdminRoles(home.defaultTenantId)}
					roleId={id}
					{access}
					who={adminAccess.current}
					listHref={BASE}
					oncreated={(roleId) =>
						void goto(`${BASE}/${encodeURIComponent(roleId)}`, { replaceState: true })}
					ondeleted={() => void goto(BASE)}
					onopenadmin={openAdmin}
					platform
				/>
			{/key}
		{/snippet}
	</PlatformHome>
{/if}
