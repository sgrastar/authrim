<script lang="ts">
	import { page } from '$app/state';
	import { httpPlatformBackup } from '#lib/api/platform-backup.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import BackupDetailPage from '#lib/pages/backup/BackupDetailPage.svelte';

	const tenantId = $derived(page.url.searchParams.get('tenant') ?? tenantScope.tenantId);
	const tenant = $derived(tenantScope.tenants.find((item) => item.id === tenantId) ?? null);
	const operationId = $derived(page.params.id ?? '');
</script>

<svelte:head><title>{t('nav.pi.backup')} — {t('app.brand')}</title></svelte:head>

<!-- A fresh page per backup: no dialog or message carries over through browser history. -->
{#key `${tenantId}/${operationId}`}
	<BackupDetailPage
		client={httpPlatformBackup}
		{tenant}
		{operationId}
		backHref="/admin/platform/infra/backup?tenant={encodeURIComponent(tenantId ?? '')}"
	/>
{/key}
