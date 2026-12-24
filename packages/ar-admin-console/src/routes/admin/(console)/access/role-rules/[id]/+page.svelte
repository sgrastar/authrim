<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { authzAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpEndUserGroups } from '#lib/api/end-user-groups.js';
	import { httpEndUserRoles } from '#lib/api/end-user-roles.js';
	import { httpExternalProviders } from '#lib/api/external-providers.js';
	import { httpRoleRules } from '#lib/api/role-assignment-rules.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import RoleRulePage from '#lib/pages/authz/RoleRulePage.svelte';

	const BASE = '/admin/access/role-rules';
	const id = $derived(page.params.id ?? 'new');
</script>

<svelte:head>
	<title>{t('nav.access.roleRules')} — {t('app.brand')}</title>
</svelte:head>

{#if tenantScope.tenantId}
	{#key `${tenantScope.tenantId}:${id}`}
		<RoleRulePage
			client={httpRoleRules(tenantScope.tenantId)}
			roles={httpEndUserRoles(tenantScope.tenantId)}
			groups={httpEndUserGroups(tenantScope.tenantId)}
			providers={() => httpExternalProviders.list()}
			ruleId={id}
			access={authzAccess(adminAccess.current)}
			listHref={BASE}
			oncreated={(ruleId) =>
				void goto(`${BASE}/${encodeURIComponent(ruleId)}`, { replaceState: true })}
			ondeleted={() => void goto(BASE)}
		/>
	{/key}
{/if}
