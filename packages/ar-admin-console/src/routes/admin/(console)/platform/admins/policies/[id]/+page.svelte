<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpAdminPolicies } from '#lib/api/admin-policies.js';
	import { httpAdminTeam } from '#lib/api/admin-team.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { adminPoliciesAccess } from '#lib/pages/admin-policies/admin-policies-model.js';
	import PlatformHome from '#lib/pages/platform-admins/PlatformHome.svelte';
	import AdminPolicyPage from '#lib/pages/admin-policies/AdminPolicyPage.svelte';

	const BASE = '/admin/platform/admins/policies';
	const id = $derived(page.params.id ?? 'new');
	const access = $derived(adminPoliciesAccess(adminAccess.current));
</script>

<svelte:head><title>{t('nav.pa.policies')} — {t('app.brand')}</title></svelte:head>

{#if tenantScope.tenantId}
	<PlatformHome
		client={httpAdminTeam(tenantScope.tenantId)}
		allowed={access.read}
		title={t('nav.pa.policies')}
	>
		{#snippet children(home)}
			{#key `${home.defaultTenantId}:${id}`}
				<AdminPolicyPage
					client={httpAdminPolicies(home.defaultTenantId)}
					policyId={id}
					{access}
					listHref={BASE}
					oncreated={(policyId) =>
						void goto(`${BASE}/${encodeURIComponent(policyId)}`, { replaceState: true })}
					ondeleted={() => void goto(BASE)}
				/>
			{/key}
		{/snippet}
	</PlatformHome>
{/if}
