<script lang="ts">
	import { goto } from '$app/navigation';
	import { hasPermission, isCapabilityDisabled } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpExternalProviders } from '#lib/api/external-providers.js';
	import { httpSettings } from '#lib/api/settings.js';
	import { httpTenantInfo } from '#lib/api/tenant-info.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { connectionPath } from '#lib/pages/service-flows/connection-creation.js';
	import SocialProvidersPage from '#lib/pages/authentication/social/SocialProvidersPage.svelte';

	const canRead = $derived(hasPermission(adminAccess.current, 'admin:external_providers:read'));
	const canWrite = $derived(
		hasPermission(adminAccess.current, 'admin:external_providers:write') &&
			!isCapabilityDisabled(adminAccess.current, 'external_identity_providers')
	);
	const canDelete = $derived(hasPermission(adminAccess.current, 'admin:external_providers:delete'));
</script>

<svelte:head><title>{t('nav.auth.social')} — {t('app.brand')}</title></svelte:head>

{#if tenantScope.tenantId}
	{#key tenantScope.tenantId}
		<SocialProvidersPage
			client={httpExternalProviders}
			info={httpTenantInfo}
			settings={httpSettings}
			tenantId={tenantScope.tenantId}
			{canRead}
			{canWrite}
			{canDelete}
			serviceFlowsHref="/admin/applications/all"
			onadd={() => goto('/admin/applications/all?add=social')}
			onopen={(id) => goto(connectionPath({ kind: 'op', id }))}
		/>
	{/key}
{/if}
