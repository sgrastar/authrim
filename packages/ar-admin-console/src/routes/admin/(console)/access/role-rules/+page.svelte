<script lang="ts">
	import { goto } from '$app/navigation';
	import { authzAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpEndUserRoles } from '#lib/api/end-user-roles.js';
	import { httpExternalProviders } from '#lib/api/external-providers.js';
	import { httpRoleRules } from '#lib/api/role-assignment-rules.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import RoleRuleListPage from '#lib/pages/authz/RoleRuleListPage.svelte';

	const BASE = '/admin/access/role-rules';
</script>

<svelte:head>
	<title>{t('nav.access.roleRules')} — {t('app.brand')}</title>
</svelte:head>

{#if tenantScope.tenantId}
	{#key tenantScope.tenantId}
		<RoleRuleListPage
			client={httpRoleRules(tenantScope.tenantId)}
			roles={httpEndUserRoles(tenantScope.tenantId)}
			providers={() => httpExternalProviders.list()}
			access={authzAccess(adminAccess.current)}
			newHref={`${BASE}/new`}
			onopen={(ruleId) => void goto(`${BASE}/${encodeURIComponent(ruleId)}`)}
		/>
	{/key}
{/if}
