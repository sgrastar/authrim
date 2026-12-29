<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { hasPermission, isCapabilityDisabled } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import { httpAuthenticationMethodProfiles } from '#lib/api/authentication-method-profiles.js';
	import { httpSessionProfiles } from '#lib/api/session-profiles.js';
	import { readAppliedThemeValues } from '#lib/api/login-ui-themes.js';
	import { httpScreens } from '#lib/api/screens.js';
	import { httpExternalProviders } from '#lib/api/external-providers.js';
	import { httpFederationSources } from '#lib/api/federation-sources.js';
	import { httpClients } from '#lib/api/clients.js';
	import { httpConsentStatements } from '#lib/api/consent-statements.js';
	import { httpFlows } from '#lib/api/flows.js';
	import { httpSamlProviders, httpSamlMetadata } from '#lib/api/saml-providers.js';
	import { httpSettings } from '#lib/api/settings.js';
	import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import AccountServiceFlowsPage from '#lib/pages/service-flows/AccountServiceFlowsPage.svelte';
	import { issuerForNewApp } from '#lib/pages/service-flows/tenant-issuer.js';
	import { loadFederationMappingSets } from '#lib/pages/service-flows/federation-mapping-sets.js';
	import { provideFlowResources } from '#lib/pages/service-flows/flow-resources-context.js';
	import { httpSchemaSetting } from '#lib/api/schema-setting.js';
	import { loadSchemas } from '#lib/pages/customization/screens/schema-choices.svelte.js';

	// The flows choose from the tenant's screens and sign-in method profiles, and can add profiles.
	provideFlowResources({
		connectionCreation: {
			previewMetadata: (input, kind, signal) => httpSamlMetadata.preview(input, kind, signal),
			clients: httpClients,
			issuer: () => issuerForNewApp(),
			samlProviders: httpSamlProviders,
			externalProviders: httpExternalProviders,
			samlIdentityProviders: httpSamlProviders,
			federationSources: httpFederationSources,
			federationMappingSets: loadFederationMappingSets,
			canList: (kind) =>
				hasPermission(
					adminAccess.current,
					kind === 'rp'
						? 'admin:clients:read'
						: kind === 'op'
							? 'admin:external_providers:read'
							: kind === 'federation'
								? 'admin:settings:read'
								: 'admin:saml_providers:list'
				),
			canCreate: (kind) =>
				hasPermission(
					adminAccess.current,
					kind === 'rp'
						? 'admin:clients:create'
						: kind === 'op'
							? 'admin:external_providers:write'
							: kind === 'federation'
								? 'admin:settings:write'
								: 'admin:saml_providers:create'
				) &&
				(kind !== 'op' || !isCapabilityDisabled(adminAccess.current, 'external_identity_providers'))
		},
		methodProfiles: httpAuthenticationMethodProfiles,
		sessionProfiles: httpSessionProfiles,
		screens: httpScreens,
		clients: httpClients,
		flows: httpFlows,
		samlProviders: httpSamlProviders,
		consentStatements: httpConsentStatements,
		canCreateProfile: () => hasPermission(adminAccess.current, 'admin:settings:write'),
		canCreateStatement: () => hasPermission(adminAccess.current, 'admin:settings:write'),
		loadTheme: (signal) => readAppliedThemeValues(tenantScope.tenantId, signal),
		userAttributes: (signal) => {
			const tenantId = tenantScope.tenantId;
			if (!tenantId) return Promise.reject(new Error('tenant_unknown'));
			return loadSchemas(httpSchemaSetting, tenantId, signal);
		},
		failedSignInLimit: async (signal) => {
			const tenantId = tenantScope.tenantId;
			if (!tenantId) throw new Error('tenant_unknown');
			const { values } = await httpSettings.get(
				{ level: 'tenant', tenantId },
				'rate-limit',
				signal
			);
			const limit = values['rate_limit.auth_max_failed_attempts'];
			if (typeof limit !== 'number') throw new Error('rate_limit_unreadable');
			return limit;
		}
	});

	// From social connections: "Add service flow" opens at the choice of a social provider. The
	// address is put back, so that a reload or another tenant shows the list.
	let startSocial = $state(page.url.searchParams.get('add') === 'social');
	onMount(() => {
		if (!startSocial) return;
		// Used once: the page below has opened with it.
		startSocial = false;
		void goto(page.url.pathname, { replaceState: true });
	});
</script>

<svelte:head>
	<title>{t('nav.apps.all')} — {t('app.brand')}</title>
</svelte:head>

{#key tenantScope.tenantId}
	<AccountServiceFlowsPage showConnections {startSocial} />
{/key}
