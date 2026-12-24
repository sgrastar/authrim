<script lang="ts">
	import { goto } from '$app/navigation';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpAdminTeam } from '#lib/api/admin-team.js';
	import { httpApprovals } from '#lib/api/approvals.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import ApprovalQueuePage from '#lib/pages/approvals/ApprovalQueuePage.svelte';
	import { approvalsAccess, requestHref } from '#lib/pages/approvals/approvals-model.js';

	const access = $derived(approvalsAccess(adminAccess.current));
</script>

<svelte:head><title>{t('nav.pv.queue')} — {t('app.brand')}</title></svelte:head>

{#if tenantScope.tenantId}
	{#key tenantScope.tenantId}
		<ApprovalQueuePage
			client={httpApprovals}
			{access}
			tenants={tenantScope.workableTenants}
			currentTenantId={tenantScope.tenantId}
			teamOf={httpAdminTeam}
			onopen={(request) => void goto(requestHref(request))}
		/>
	{/key}
{/if}
