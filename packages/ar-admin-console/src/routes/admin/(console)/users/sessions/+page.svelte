<script lang="ts">
	import { goto } from '$app/navigation';
	import { httpAdminSessions } from '#lib/api/admin-sessions.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import SessionList from '#lib/pages/users/SessionList.svelte';
</script>

<svelte:head>
	<title>{t('nav.users.sessions')} — {t('app.brand')}</title>
</svelte:head>

{#if tenantScope.tenantId}
	{#key tenantScope.tenantId}
		<SessionList
			client={httpAdminSessions}
			onopen={(userId) => void goto(`/admin/users/all/${encodeURIComponent(userId)}`)}
		/>
	{/key}
{/if}
