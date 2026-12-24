<script lang="ts">
	import { page } from '$app/state';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpAdminTeam } from '#lib/api/admin-team.js';
	import { httpApprovals } from '#lib/api/approvals.js';
	import { httpSettings } from '#lib/api/settings.js';
	import { adminSession } from '#lib/auth/session.svelte.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import ApprovalRequestPage from '#lib/pages/approvals/ApprovalRequestPage.svelte';
	import {
		approvalsAccess,
		GRANTS_HREF,
		QUEUE_HREF
	} from '#lib/pages/approvals/approvals-model.js';

	const access = $derived(approvalsAccess(adminAccess.current));
	const requestId = $derived(page.params.id ?? '');
	// A request's ID says nothing without its tenant, so the link names it.
	const tenantId = $derived(page.url.searchParams.get('tenant') || tenantScope.tenantId);
	const tenant = $derived(
		tenantScope.tenants.find(({ id }) => id === tenantId) ?? {
			id: tenantId ?? '',
			name: tenantId ?? ''
		}
	);
</script>

<svelte:head><title>{t('nav.pv.queue')} — {t('app.brand')}</title></svelte:head>

{#if tenantId && adminSession.current}
	{#key `${tenantId}/${requestId}`}
		<ApprovalRequestPage
			client={httpApprovals}
			team={httpAdminTeam(tenantId)}
			settings={httpSettings}
			{access}
			adminId={adminSession.current.user_id ?? ''}
			{tenant}
			{requestId}
			listHref={QUEUE_HREF}
			grantsHref={GRANTS_HREF}
			supportHref="/admin/users/support"
		/>
	{/key}
{/if}
