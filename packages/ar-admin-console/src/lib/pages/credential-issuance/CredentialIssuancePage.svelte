<script lang="ts">
	import type { CredentialIssuanceAccess } from '#lib/access/access.js';
	import type { CredentialIssuanceClient } from '#lib/api/credential-issuance.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import EmptyState from '#lib/ui/patterns/EmptyState.svelte';
	import PageHeader from '#lib/ui/patterns/PageHeader.svelte';
	import Page from '#lib/ui/templates/Page.svelte';
	import EndUserIssuanceCard from './EndUserIssuanceCard.svelte';
	import PreAuthorizedCard from './PreAuthorizedCard.svelte';
	import WalletRevokeCard from './WalletRevokeCard.svelte';

	/**
	 * Settings → Credential issuance (`/admin/settings/credential-issuance`,
	 * `/api/admin/credential-issuance/…`): whether end users may be issued the identity credential
	 * (which roles, the weakest key storage, the FAPI warning), the pre-authorized switch, and
	 * revoking every credential issued to one wallet type. Each card loads and saves on its own.
	 * Saving and revoking need `admin:settings:write` and an L2 step-up; without the permission
	 * the page is read-only.
	 */
	interface Props {
		client: CredentialIssuanceClient;
		access: CredentialIssuanceAccess;
		listRoles: (signal?: AbortSignal) => Promise<Array<{ id: string; name: string }>>;
		readFapi: () => Promise<boolean | null>;
	}

	let { client, access, listRoles, readFapi }: Props = $props();
</script>

<Page>
	<PageHeader title={t('nav.set.credentialIssuance')} description={t('ci.page.desc')} />
	{#if !access.read}
		<EmptyState icon="lock" title={t('ci.noAccess')} />
	{:else}
		<EndUserIssuanceCard {client} {access} {listRoles} {readFapi} />
		<PreAuthorizedCard {client} {access} />
		<WalletRevokeCard {client} {access} />
	{/if}
</Page>
