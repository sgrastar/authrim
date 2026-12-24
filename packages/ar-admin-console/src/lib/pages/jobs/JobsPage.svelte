<script lang="ts">
	import type { AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import type { PlatformJobsClient } from '#lib/api/platform-jobs.js';
	import type { TenantRef } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Tabs from '#lib/ui/patterns/Tabs.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import JobList from './JobList.svelte';
	import MaintenanceSchedules from './MaintenanceSchedules.svelte';

	/**
	 * Platform → Infrastructure → Jobs: one tenant's background jobs, and the maintenance that
	 * runs on a schedule for the whole deployment. Both are read only: the API neither retries
	 * nor cancels a job.
	 */
	interface Props {
		client: PlatformJobsClient;
		tenants: readonly TenantRef[];
		tenantId: string | null;
		ontenantchange?: (tenantId: string) => void;
		onopen: (tenantId: string, jobId: string) => void;
		/** Who is looking; the signed-in admin unless given (Storybook). */
		access?: AdminAccess;
	}

	let { client, tenants, tenantId, ontenantchange, onopen, access }: Props = $props();

	const who = $derived(access ?? adminAccess.current);
	const tabs = $derived([
		{ id: 'jobs', label: t('pinf.jobs.tab.jobs') },
		{ id: 'schedules', label: t('pinf.jobs.tab.schedules') }
	]);
</script>

<Page>
	<PageHeader title={t('nav.pi.jobs')} />
	<Tabs label={t('pinf.jobs.tabs')} items={tabs}>
		{#snippet panel(id)}
			{#if id === 'schedules'}
				<MaintenanceSchedules {client} access={who} />
			{:else}
				<JobList {client} {tenants} {tenantId} {ontenantchange} {onopen} access={who} />
			{/if}
		{/snippet}
	</Tabs>
</Page>
