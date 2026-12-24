<script lang="ts">
	import { tenantsAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpEndUserRoles } from '#lib/api/end-user-roles.js';
	import { httpTenantInvitations } from '#lib/api/tenant-invitations.js';
	import { httpTenants } from '#lib/api/tenants.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import TenantInvitationsPage from '#lib/pages/platform-admins/TenantInvitationsPage.svelte';

	const access = $derived(tenantsAccess(adminAccess.current));
	const tenants = httpTenants();
</script>

<svelte:head><title>{t('nav.pt.invitations')} — {t('app.brand')}</title></svelte:head>

<TenantInvitationsPage
	client={httpTenantInvitations}
	{tenants}
	rolesOf={(tenantId) => httpEndUserRoles(tenantId).list()}
	{access}
	tenantHref={(id) => `/admin/platform/tenants/list/${encodeURIComponent(id)}`}
/>
