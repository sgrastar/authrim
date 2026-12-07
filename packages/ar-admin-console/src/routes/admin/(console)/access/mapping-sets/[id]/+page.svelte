<script lang="ts">
	import { beforeNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import { hasPermission } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpIdentityMapping } from '#lib/api/identity-mapping.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import MappingSetPage from '#lib/pages/mapping/MappingSetPage.svelte';
	import LeaveConfirm from '#lib/ui/save/LeaveConfirm.svelte';

	const BASE = '/admin/access/mapping-sets';
	const id = $derived(page.params.id ?? 'new');
	const tenantId = $derived(tenantScope.tenantId);
	const canRead = $derived(hasPermission(adminAccess.current, 'admin:settings:read'));
	const canWrite = $derived(hasPermission(adminAccess.current, 'admin:settings:write'));
	let dirty = $state(false);
	let pending = $state<URL | null>(null);
	let leaving = false;

	beforeNavigate((navigation) => {
		if (!dirty || leaving) return;
		if (navigation.type === 'leave') {
			navigation.cancel();
			return;
		}
		navigation.cancel();
		pending = navigation.to?.url ?? null;
	});
	function leave() {
		const target = pending;
		pending = null;
		if (!target) return;
		leaving = true;
		void goto(target).finally(() => (leaving = false));
	}
	function created(profileId: string) {
		leaving = true;
		void goto(`${BASE}/${encodeURIComponent(profileId)}`, { replaceState: true }).finally(
			() => (leaving = false)
		);
	}
	function deleted() {
		leaving = true;
		void goto(BASE, { replaceState: true }).finally(() => (leaving = false));
	}
</script>

<svelte:head><title>{t('nav.data.mappingSets')} — {t('app.brand')}</title></svelte:head>

{#if !canRead}
	<EmptyState icon="lock" title={t('access.none.title')} />
{:else if tenantId}
	{#key `${tenantId}:${id}`}
		<MappingSetPage
			client={httpIdentityMapping()}
			{tenantId}
			{id}
			{canWrite}
			listHref={BASE}
			oncreated={created}
			ondeleted={deleted}
			bind:dirty
		/>
	{/key}
{/if}

<LeaveConfirm open={pending !== null} onleave={leave} onstay={() => (pending = null)} />
