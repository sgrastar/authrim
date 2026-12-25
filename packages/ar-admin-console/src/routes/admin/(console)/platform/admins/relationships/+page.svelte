<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpAdminRelationships } from '#lib/api/admin-relationships.js';
	import { httpAdminTeam } from '#lib/api/admin-team.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import PlatformHome from '#lib/pages/platform-admins/PlatformHome.svelte';
	import AdminRelationshipsPage from '#lib/pages/admin-relationships/AdminRelationshipsPage.svelte';
	import {
		adminRelationshipsAccess,
		RELATIONSHIP_PAGE_TABS,
		type RelationshipPageTab
	} from '#lib/pages/admin-relationships/admin-relationships-model.js';

	const BASE = '/admin/platform/admins/relationships';
	const asked = page.url.searchParams.get('tab');
	const tab: RelationshipPageTab =
		RELATIONSHIP_PAGE_TABS.find((entry) => entry === asked) ?? 'relationships';
	const access = $derived(adminRelationshipsAccess(adminAccess.current));
</script>

<svelte:head><title>{t('nav.pa.relationships')} — {t('app.brand')}</title></svelte:head>

{#if tenantScope.tenantId}
	<!-- The platform's administrators belong to the default tenant, whichever tenant is selected. -->
	<PlatformHome
		client={httpAdminTeam(tenantScope.tenantId)}
		allowed={access.read}
		title={t('nav.pa.relationships')}
	>
		{#snippet children(home)}
			<AdminRelationshipsPage
				client={httpAdminRelationships(home.defaultTenantId)}
				admins={httpAdminTeam(home.defaultTenantId)}
				{access}
				{tab}
				ontabchange={(next) => void goto(`${BASE}?tab=${next}`, { replace: true, reset: false })}
			/>
		{/snippet}
	</PlatformHome>
{/if}
