<script lang="ts">
	import { httpCacheMode } from '#lib/api/cache-mode.js';
	import { httpRuntimeProfiles } from '#lib/api/runtime-profiles.js';
	import { httpSettings } from '#lib/api/settings.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import RuntimePage from '#lib/pages/runtime/RuntimePage.svelte';
</script>

<svelte:head>
	<title>{t('nav.set.runtime')} — {t('app.brand')}</title>
</svelte:head>

<RuntimePage cacheMode={httpCacheMode()} profiles={httpRuntimeProfiles()} settings={httpSettings} />
