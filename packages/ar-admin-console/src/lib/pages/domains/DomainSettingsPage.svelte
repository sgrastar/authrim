<script lang="ts">
	import { hasPermission, settingsLevel, widest, type AdminAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import type { SettingsClient } from '#lib/api/settings.js';
	import type { OwnTenantDomainsClient } from '#lib/api/tenant-domains.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { categoriesOf, DOMAINS } from '#lib/settings/placement.js';
	import SettingsPage from '#lib/settings/SettingsPage.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import DomainsCard from './DomainsCard.svelte';

	/**
	 * Settings → Custom domains: the open tenant's hostnames, then which hosts, identifiers and
	 * origins the tenant accepts (`DOMAINS`). The list needs `admin:tenant_domains:read` (writing
	 * and removing have their own permissions); the settings follow the Settings API's roles.
	 */
	interface Props {
		domains: OwnTenantDomainsClient;
		settings: SettingsClient;
		tenantId: string;
		/** Who is looking; the signed-in admin unless given (Storybook). */
		access?: AdminAccess;
	}

	let { domains, settings, tenantId, access }: Props = $props();
	const who = $derived(access ?? adminAccess.current);
	const canRead = $derived(hasPermission(who, 'admin:tenant_domains:read'));
	// With neither, the settings part says the page cannot be used.
	const showSettings = $derived(
		!canRead ||
			widest(categoriesOf(DOMAINS).map((category) => settingsLevel(who, category, 'tenant'))) !==
				'none'
	);
</script>

<Page>
	<PageHeader title={t(DOMAINS.title)} />
	{#if canRead}
		<DomainsCard
			client={domains}
			{tenantId}
			title={t('dom.addresses')}
			canEdit={hasPermission(who, 'admin:tenant_domains:write')}
			canRemove={hasPermission(who, 'admin:tenant_domains:delete')}
		/>
	{/if}
	{#if showSettings}
		<SettingsPage
			page={DOMAINS}
			client={settings}
			target={{ level: 'tenant', tenantId }}
			{access}
			framed={false}
		/>
	{/if}
</Page>
