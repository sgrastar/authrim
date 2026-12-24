<script lang="ts">
	import { httpEndUserGroups } from '#lib/api/end-user-groups.js';
	import { httpEndUserRoles } from '#lib/api/end-user-roles.js';
	import { httpTenantInvitations } from '#lib/api/tenant-invitations.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import SignupInvitationsPage from '#lib/pages/invitations/SignupInvitationsPage.svelte';
</script>

<svelte:head><title>{t('nav.users.invitations')} — {t('app.brand')}</title></svelte:head>

{#if tenantScope.tenantId}
	{#key tenantScope.tenantId}
		<SignupInvitationsPage
			client={httpTenantInvitations}
			roles={httpEndUserRoles(tenantScope.tenantId)}
			groups={httpEndUserGroups(tenantScope.tenantId)}
			tenantId={tenantScope.tenantId}
		/>
	{/key}
{/if}
