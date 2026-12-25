<script lang="ts">
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpAdminAttributes } from '#lib/api/admin-attributes.js';
	import { httpAdminTeam } from '#lib/api/admin-team.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { adminAttributesAccess } from '#lib/pages/admin-attributes/admin-attributes-model.js';
	import AttributeListPage from '#lib/pages/admin-attributes/AttributeListPage.svelte';
	import PlatformHome from '#lib/pages/platform-admins/PlatformHome.svelte';

	const access = $derived(adminAttributesAccess(adminAccess.current));
</script>

<svelte:head><title>{t('nav.pa.attributes')} — {t('app.brand')}</title></svelte:head>

{#if tenantScope.tenantId}
	<PlatformHome
		client={httpAdminTeam(tenantScope.tenantId)}
		allowed={access.read}
		title={t('nav.pa.attributes')}
	>
		{#snippet children(home)}
			<AttributeListPage client={httpAdminAttributes(home.defaultTenantId)} {access} />
		{/snippet}
	</PlatformHome>
{/if}
