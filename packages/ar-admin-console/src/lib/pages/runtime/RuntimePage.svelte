<script lang="ts">
	import { settingsLevel, tenantsAccess, widest, type AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import type { CacheModeClient } from '#lib/api/cache-mode.js';
	import type { RuntimeProfilesClient } from '#lib/api/runtime-profiles.js';
	import type { SettingsClient } from '#lib/api/settings.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { categoriesOf, RUNTIME } from '#lib/settings/placement.js';
	import SettingsPage from '#lib/settings/SettingsPage.svelte';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import CacheModeCard from './CacheModeCard.svelte';
	import RuntimeProfilesCards from './RuntimeProfilesCards.svelte';

	/**
	 * Monitoring → Runtime / cache: the platform's cache mode, its audit and residency profiles, and
	 * conformance testing (`RUNTIME`). Everything here holds for the whole deployment, whichever
	 * tenant is open. A tenant's own administrators can use none of it.
	 */
	interface Props {
		cacheMode: CacheModeClient;
		profiles: RuntimeProfilesClient;
		settings: SettingsClient;
		/** Who is looking; the signed-in admin unless given (Storybook). */
		access?: AdminAccess;
	}

	let { cacheMode, profiles, settings, access }: Props = $props();
	const who = $derived(access ?? adminAccess.current);
	// The cache mode and profile routes ask for a system administrator, as the tenant routes do.
	const systemAdmin = $derived(tenantsAccess(who).read);
	const showSettings = $derived(
		widest(categoriesOf(RUNTIME).map((category) => settingsLevel(who, category, 'platform'))) !==
			'none'
	);
</script>

<Page>
	<PageHeader title={t(RUNTIME.title)} />
	{#if systemAdmin}
		<CacheModeCard client={cacheMode} />
		<RuntimeProfilesCards client={profiles} />
	{/if}
	{#if showSettings}
		<SettingsPage
			page={RUNTIME}
			client={settings}
			target={{ level: 'platform' }}
			{access}
			framed={false}
		/>
	{:else if !systemAdmin}
		<EmptyState icon="lock" title={t('access.none.title')} description={t('access.none.body')} />
	{/if}
</Page>
