<script lang="ts">
	import { page } from '$app/state';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpAdminTeam } from '#lib/api/admin-team.js';
	import { httpConsoleAgents } from '#lib/api/console-agents.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { consoleAgentsAccess } from '#lib/pages/console-agents/console-agents-model.js';
	import GrantPage from '#lib/pages/console-agents/GrantPage.svelte';

	const id = $derived(page.params.id ?? '');
	const access = $derived(consoleAgentsAccess(adminAccess.current));
</script>

<svelte:head><title>{t('nav.pa.agents')} — {t('app.brand')}</title></svelte:head>

{#if tenantScope.tenantId}
	{#key `${tenantScope.tenantId}:${id}`}
		<GrantPage
			client={httpConsoleAgents(tenantScope.tenantId)}
			admins={httpAdminTeam(tenantScope.tenantId)}
			grantId={id}
			{access}
			listHref="/admin/platform/admins/agents"
			elevationsHref="/admin/platform/approvals/elevations"
		/>
	{/key}
{/if}
