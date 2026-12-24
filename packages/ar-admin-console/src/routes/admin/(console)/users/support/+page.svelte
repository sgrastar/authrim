<script lang="ts">
	import { httpAdminTeam } from '#lib/api/admin-team.js';
	import { httpSettings } from '#lib/api/settings.js';
	import { httpSupportOps } from '#lib/api/support-ops.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import SupportPage from '#lib/pages/support/SupportPage.svelte';
</script>

<svelte:head>
	<title>{t('nav.users.support')} — {t('app.brand')}</title>
</svelte:head>

{#if tenantScope.tenantId}
	{#key tenantScope.tenantId}
		<SupportPage
			support={httpSupportOps(tenantScope.tenantId)}
			team={httpAdminTeam(tenantScope.tenantId)}
			settings={httpSettings}
			tenantId={tenantScope.tenantId}
		/>
	{/key}
{/if}
