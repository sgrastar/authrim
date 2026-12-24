<script lang="ts">
	import { httpAccountLifecycle } from '#lib/api/account-lifecycle.js';
	import { httpSettings } from '#lib/api/settings.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import LifecyclePage from '#lib/pages/lifecycle/LifecyclePage.svelte';
</script>

<svelte:head>
	<title>{t('nav.users.lifecycle')} — {t('app.brand')}</title>
</svelte:head>

{#if tenantScope.tenantId}
	{#key tenantScope.tenantId}
		<LifecyclePage
			lifecycle={httpAccountLifecycle}
			settings={httpSettings}
			tenantId={tenantScope.tenantId}
			userHref={(userId) => `/admin/users/all/${encodeURIComponent(userId)}`}
		/>
	{/key}
{/if}
