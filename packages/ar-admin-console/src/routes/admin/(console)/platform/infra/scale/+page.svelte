<script lang="ts">
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpPlatformCapacity } from '#lib/api/platform-capacity.js';
	import { httpPlatformReplication } from '#lib/api/platform-replication.js';
	import { httpPlatformScale } from '#lib/api/platform-scale.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import PlatformScalePage from '#lib/pages/platform-scale/PlatformScalePage.svelte';
	import { platformScaleAccess } from '#lib/pages/platform-scale/platform-scale-model.js';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';

	const access = $derived(platformScaleAccess(adminAccess.current));
	// For the whole environment: made once, not again for each tenant.
	const replication = httpPlatformReplication();
	const capacity = httpPlatformCapacity();
	/** The tenant in view first: the card offers the first one. */
	const tenants = $derived(
		[...tenantScope.workableTenants].sort(
			(a, b) => Number(b.id === tenantScope.tenantId) - Number(a.id === tenantScope.tenantId)
		)
	);
</script>

<svelte:head><title>{t('nav.pi.scale')} — {t('app.brand')}</title></svelte:head>

{#if !access.read}
	<EmptyState icon="lock" title={t('access.none.title')} />
{:else if tenantScope.tenantId}
	{#key tenantScope.tenantId}
		<PlatformScalePage
			client={httpPlatformScale(tenantScope.tenantId)}
			{replication}
			{capacity}
			{tenants}
			{access}
		/>
	{/key}
{/if}
