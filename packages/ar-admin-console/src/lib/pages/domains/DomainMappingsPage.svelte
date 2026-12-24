<script lang="ts">
	import type { TenantsAccess } from '#lib/access/access.js';
	import type { TenantDomainsClient } from '#lib/api/tenant-domains.js';
	import type { TenantsClient } from '#lib/api/tenants.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import DomainsCard from './DomainsCard.svelte';

	/**
	 * Platform → Tenants → Custom domains: every tenant's hostnames and where each one goes
	 * (`/api/admin/platform/tenant-vanity-domains`), for platform super administrators.
	 */
	interface Props {
		domains: TenantDomainsClient;
		tenants: Pick<TenantsClient, 'list'>;
		access: TenantsAccess;
		tenantHref: (tenantId: string) => string;
	}

	let { domains, tenants, access, tenantHref }: Props = $props();
</script>

<Page>
	<PageHeader title={t('set.page.domains')} />
	{#if access.read}
		<DomainsCard
			client={domains}
			{tenants}
			{tenantHref}
			canEdit={access.manage}
			canRemove={access.manage}
		/>
	{:else}
		<EmptyState icon="lock" title={t('access.none.title')} />
	{/if}
</Page>
