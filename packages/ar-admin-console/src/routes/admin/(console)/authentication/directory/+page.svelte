<script lang="ts">
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpDirectoryAuth } from '#lib/api/directory-auth.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { directoryAuthAccess } from '#lib/pages/directory-auth/directory-auth-model.js';
	import DirectoryAuthPage from '#lib/pages/directory-auth/DirectoryAuthPage.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';

	const access = $derived(directoryAuthAccess(adminAccess.current));
</script>

<svelte:head><title>{t('nav.auth.directory')} — {t('app.brand')}</title></svelte:head>

{#if !access.read}
	<EmptyState icon="lock" title={t('access.none.title')} description={t('access.none.body')} />
{:else if tenantScope.tenantId}
	{#key tenantScope.tenantId}
		<DirectoryAuthPage client={httpDirectoryAuth(tenantScope.tenantId)} />
	{/key}
{/if}
