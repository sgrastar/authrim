<script lang="ts">
	import { httpSettings } from '#lib/api/settings.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import AllSettingsPage from '#lib/pages/all-settings/AllSettingsPage.svelte';
</script>

<svelte:head>
	<title>{t('nav.set.tenantConfig')} — {t('app.brand')}</title>
</svelte:head>

{#if tenantScope.tenantId}
	{#key tenantScope.tenantId}
		<AllSettingsPage client={httpSettings} tenantId={tenantScope.tenantId} />
	{/key}
{/if}
