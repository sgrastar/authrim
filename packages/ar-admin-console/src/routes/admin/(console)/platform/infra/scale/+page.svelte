<script lang="ts">
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpPlatformScale } from '#lib/api/platform-scale.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import PlatformScalePage from '#lib/pages/platform-scale/PlatformScalePage.svelte';
	import { platformScaleAccess } from '#lib/pages/platform-scale/platform-scale-model.js';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';

	const access = $derived(platformScaleAccess(adminAccess.current));
</script>

<svelte:head><title>{t('nav.pi.scale')} — {t('app.brand')}</title></svelte:head>

{#if !access.read}
	<EmptyState icon="lock" title={t('access.none.title')} />
{:else if tenantScope.tenantId}
	{#key tenantScope.tenantId}
		<PlatformScalePage client={httpPlatformScale(tenantScope.tenantId)} {access} />
	{/key}
{/if}
