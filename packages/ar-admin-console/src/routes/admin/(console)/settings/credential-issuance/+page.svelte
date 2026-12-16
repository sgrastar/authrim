<script lang="ts">
	import { credentialIssuanceAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpCredentialIssuance, readFapiEnabled } from '#lib/api/credential-issuance.js';
	import { httpEndUserRoles } from '#lib/api/end-user-roles.js';
	import { httpSettings } from '#lib/api/settings.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import CredentialIssuancePage from '#lib/pages/credential-issuance/CredentialIssuancePage.svelte';
</script>

<svelte:head>
	<title>{t('nav.set.credentialIssuance')} — {t('app.brand')}</title>
</svelte:head>

{#if tenantScope.tenantId}
	{#key tenantScope.tenantId}
		{@const tenantId = tenantScope.tenantId}
		<CredentialIssuancePage
			client={httpCredentialIssuance(tenantId)}
			access={credentialIssuanceAccess(adminAccess.current)}
			listRoles={async (signal) =>
				(await httpEndUserRoles(tenantId).list(signal)).map((role) => ({
					id: role.id,
					name: role.name
				}))}
			readFapi={() => readFapiEnabled(httpSettings, tenantId)}
		/>
	{/key}
{/if}
