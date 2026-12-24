<script lang="ts">
	import { page } from '$app/state';
	import { httpPlatformJobs } from '#lib/api/platform-jobs.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import JobDetailPage from '#lib/pages/jobs/JobDetailPage.svelte';

	const tenantId = $derived(page.url.searchParams.get('tenant') ?? tenantScope.tenantId);
	const tenant = $derived(tenantScope.tenants.find((item) => item.id === tenantId) ?? null);
</script>

<svelte:head><title>{t('nav.pi.jobs')} — {t('app.brand')}</title></svelte:head>

<JobDetailPage
	client={httpPlatformJobs}
	{tenant}
	jobId={page.params.id ?? ''}
	backHref="/admin/platform/infra/jobs?tenant={encodeURIComponent(tenantId ?? '')}"
/>
