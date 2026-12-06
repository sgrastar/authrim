<script lang="ts">
	import { httpLogPlatform } from '#lib/api/log-platform.js';
	import { httpSettings } from '#lib/api/settings.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import StorageTopology from '#lib/pages/platform/StorageTopology.svelte';
</script>

<svelte:head><title>{t('nav.pi.storage')} — {t('app.brand')}</title></svelte:head>

{#if tenantScope.tenantId}
	{#key tenantScope.tenantId}
		<StorageTopology logPlatform={httpLogPlatform} settings={httpSettings} />
	{/key}
{/if}
