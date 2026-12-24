<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { httpPlatformJobs } from '#lib/api/platform-jobs.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import JobsPage from '#lib/pages/jobs/JobsPage.svelte';

	const BASE = '/admin/platform/infra/jobs';
	const asked = $derived(page.url.searchParams.get('tenant'));
	const tenantId = $derived(
		tenantScope.tenants.some((tenant) => tenant.id === asked) ? asked : tenantScope.tenantId
	);
	const query = (tenant: string) => `?tenant=${encodeURIComponent(tenant)}`;
</script>

<svelte:head><title>{t('nav.pi.jobs')} — {t('app.brand')}</title></svelte:head>

<JobsPage
	client={httpPlatformJobs}
	tenants={tenantScope.tenants}
	{tenantId}
	ontenantchange={(tenant) => void goto(BASE + query(tenant), { replace: true, reset: false })}
	onopen={(tenant, id) => void goto(`${BASE}/${encodeURIComponent(id)}${query(tenant)}`)}
/>
