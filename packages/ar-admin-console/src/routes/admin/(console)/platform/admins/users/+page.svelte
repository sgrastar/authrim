<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpAdminRoles } from '#lib/api/admin-roles.js';
	import { httpAdminTeam } from '#lib/api/admin-team.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import PlatformHome from '#lib/pages/platform-admins/PlatformHome.svelte';
	import { platformAdminsAccess } from '#lib/pages/platform-admins/platform-admin-model.js';
	import { platformAdminTeam } from '#lib/pages/platform-admins/platform-admin-team.js';
	import PlatformAdminsPage from '#lib/pages/platform-admins/PlatformAdminsPage.svelte';

	const BASE = '/admin/platform/admins/users';
	const access = $derived(platformAdminsAccess(adminAccess.current));
	const teamOf = (tenantId: string) =>
		platformAdminTeam(httpAdminTeam(tenantId), httpAdminRoles(tenantId));
</script>

<svelte:head><title>{t('nav.pa.users')} — {t('app.brand')}</title></svelte:head>

{#if tenantScope.tenantId}
	<PlatformHome
		client={httpAdminTeam(tenantScope.tenantId)}
		allowed={access.read}
		title={t('nav.pa.users')}
	>
		{#snippet children(home)}
			<PlatformAdminsPage
				team={teamOf(home.defaultTenantId)}
				{access}
				elsewhere={home.elsewhere}
				inviteHref={`${BASE}/invite`}
				onopen={(adminId) => void goto(`${BASE}/${encodeURIComponent(adminId)}`)}
				tenantHref={(id) => `/admin/platform/tenants/list/${encodeURIComponent(id)}`}
				initialTab={page.url.searchParams.get('tab') === 'invitations' ? 'invitations' : 'admins'}
			/>
		{/snippet}
	</PlatformHome>
{/if}
