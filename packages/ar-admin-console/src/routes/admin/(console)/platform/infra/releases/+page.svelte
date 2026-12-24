<script lang="ts">
	import { httpPlatformReleases } from '#lib/api/platform-releases.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import ReleasesPage from '#lib/pages/releases/ReleasesPage.svelte';
</script>

<svelte:head><title>{t('nav.pi.releases')} — {t('app.brand')}</title></svelte:head>

<ReleasesPage client={httpPlatformReleases} />
