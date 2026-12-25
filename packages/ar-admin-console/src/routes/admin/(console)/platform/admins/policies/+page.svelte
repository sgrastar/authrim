<script lang="ts">
	import { goto } from '$app/navigation';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpAdminPolicies } from '#lib/api/admin-policies.js';
	import { httpAdminTeam } from '#lib/api/admin-team.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { adminPoliciesAccess } from '#lib/pages/admin-policies/admin-policies-model.js';
	import PlatformHome from '#lib/pages/platform-admins/PlatformHome.svelte';
	import AdminPolicyListPage from '#lib/pages/admin-policies/AdminPolicyListPage.svelte';

	const BASE = '/admin/platform/admins/policies';
	const access = $derived(adminPoliciesAccess(adminAccess.current));
</script>

<svelte:head><title>{t('nav.pa.policies')} — {t('app.brand')}</title></svelte:head>

{#if tenantScope.tenantId}
	<!-- The platform's administrators belong to the default tenant, whichever tenant is selected. -->
	<PlatformHome
		client={httpAdminTeam(tenantScope.tenantId)}
		allowed={access.read}
		title={t('nav.pa.policies')}
	>
		{#snippet children(home)}
			<AdminPolicyListPage
				client={httpAdminPolicies(home.defaultTenantId)}
				{access}
				newHref={`${BASE}/new`}
				onopen={(id) => void goto(`${BASE}/${encodeURIComponent(id)}`)}
			/>
		{/snippet}
	</PlatformHome>
{/if}
