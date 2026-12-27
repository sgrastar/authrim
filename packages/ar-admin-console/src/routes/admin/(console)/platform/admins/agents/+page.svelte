<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpAdminTeam } from '#lib/api/admin-team.js';
	import { httpConsoleAgents } from '#lib/api/console-agents.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import {
		CONSOLE_AGENTS_TABS,
		consoleAgentsAccess,
		type ConsoleAgentsTab
	} from '#lib/pages/console-agents/console-agents-model.js';
	import ConsoleAgentsPage from '#lib/pages/console-agents/ConsoleAgentsPage.svelte';

	const BASE = '/admin/platform/admins/agents';
	const asked = page.url.searchParams.get('tab');
	const tab: ConsoleAgentsTab = CONSOLE_AGENTS_TABS.find((entry) => entry === asked) ?? 'grants';
	const access = $derived(consoleAgentsAccess(adminAccess.current));
</script>

<svelte:head><title>{t('nav.pa.agents')} — {t('app.brand')}</title></svelte:head>

{#if tenantScope.tenantId}
	{#key tenantScope.tenantId}
		<ConsoleAgentsPage
			client={httpConsoleAgents(tenantScope.tenantId)}
			admins={httpAdminTeam(tenantScope.tenantId)}
			{access}
			{tab}
			ontabchange={(next) => void goto(`${BASE}?tab=${next}`, { replace: true, reset: false })}
			onopen={(id) => void goto(`${BASE}/${encodeURIComponent(id)}`)}
			elevationsHref="/admin/platform/approvals/elevations"
		/>
	{/key}
{/if}
