<script lang="ts">
	import { ApiError } from '#lib/api/api-error.js';
	import type { FlowRecord, FlowsClient } from '#lib/api/flows.js';
	import { createFakeAuthenticationMethodProfiles } from '#lib/api/fake/authentication-method-profiles-fake.js';
	import {
		createFakeConsentStatements,
		MOCK_CONSENT_STATEMENTS
	} from '#lib/api/fake/consent-statements-fake.js';
	import { createFakeClients, MOCK_CLIENTS } from '#lib/api/fake/clients-fake.js';
	import type { ClientOption } from '#lib/api/clients.js';
	import type { FederationSourcesClient } from '#lib/api/federation-sources.js';
	import {
		createFakeSamlProviders,
		MOCK_SAML_SERVICE_PROVIDERS
	} from '#lib/api/fake/saml-providers-fake.js';
	import type { SamlServiceProviderOption } from '#lib/api/saml-providers.js';
	import { createFakeScreens } from '#lib/api/fake/screens-fake.js';
	import { createFakeSessionProfiles } from '#lib/api/fake/session-profiles-fake.js';
	import { MOCK_SCREENS } from '#lib/mock/fixtures/screens.js';
	import AccountServiceFlowsPage from './AccountServiceFlowsPage.svelte';
	import { provideFlowResources } from './flow-resources-context';
	import { SEEDED_LOGIN_EDITOR } from './seeded-login-flow.fixture';

	/**
	 * The account service flows with the tenant's Flows behind them (Storybook): the standard
	 * sign-in every tenant is given, or a read that fails. What is saved is kept in `saves`.
	 *
	 * `no-completion`: the sign-in has no completion, so consent cannot be set in it.
	 *
	 * `race`: the first read of the sign-up fails while that of the sign-in is held (an older
	 * sign-in, answered only when `control.release()` is called); a retry reads the current one.
	 */
	interface Props {
		answer: 'seeded' | 'failed' | 'unexposed' | 'race' | 'no-completion';
		saves?: { kind: string; editor: unknown }[];
		control?: { release?: () => void };
		/** With the tenant's connections listed under the flows (the live console's page). */
		showConnections?: boolean;
		clients?: readonly ClientOption[];
		samlServiceProviders?: readonly SamlServiceProviderOption[];
		/** With federations listed among the connections. */
		federationSources?: FederationSourcesClient;
	}

	let {
		answer,
		saves = [],
		control = {},
		showConnections = false,
		clients = MOCK_CLIENTS,
		samlServiceProviders = MOCK_SAML_SERVICE_PROVIDERS,
		federationSources
	}: Props = $props();
	let reads = 0;

	/** A sign-in with nowhere to put consent: no completion step. */
	const initialEditor = () => {
		if (answer !== 'no-completion') return structuredClone(SEEDED_LOGIN_EDITOR);
		const editor = structuredClone(SEEDED_LOGIN_EDITOR);
		editor.nodes = editor.nodes.filter((node) => node.type !== 'complete');
		editor.edges = editor.edges.filter((edge) =>
			editor.nodes.some((node) => node.id === edge.target)
		);
		return editor;
	};
	const seededLogin: FlowRecord = {
		id: 'flow-default-login-no-consent',
		displayName: 'Authentication-only Login',
		kind: 'login',
		status: 'published',
		editor: initialEditor(),
		publishedVersionId: 'v1',
		createdAt: 1_790_000_000,
		updatedAt: 1_790_000_000
	};
	const flows: FlowsClient = {
		async tenantFlow(kind) {
			if (answer === 'unexposed') throw new ApiError(404, 'not_found', 'Not found');
			if (answer === 'failed') throw new Error('unavailable');
			if (answer === 'race' && reads++ < 2) {
				if (kind === 'registration') throw new Error('unavailable');
				await new Promise<void>((resolve) => (control.release = resolve));
				return { ...structuredClone(seededLogin), displayName: 'Old sign-in' };
			}
			return kind === 'login' ? structuredClone(seededLogin) : null;
		},
		async create(input) {
			saves.push({ kind: input.kind, editor: input.editor });
			return { ...seededLogin, id: `flow-${input.kind}`, kind: input.kind, editor: input.editor };
		},
		async update(id, input) {
			saves.push({ kind: 'update', editor: input.editor });
			return { ...seededLogin, id, displayName: input.displayName, editor: input.editor };
		},
		async publish() {},
		async assignToTenant() {}
	};
	// The fake is built once from the story's clients, on purpose.
	// svelte-ignore state_referenced_locally
	provideFlowResources({
		connectionCreation:
			answer === 'unexposed'
				? {
						clients: { create: async () => ({ id: 'unused' }) },
						samlProviders: { createServiceProvider: async () => ({ id: 'unused' }) },
						canList: () => true,
						canCreate: () => true
					}
				: federationSources
					? {
							clients: { create: async () => ({ id: 'unused' }) },
							samlProviders: { createServiceProvider: async () => ({ id: 'unused' }) },
							federationSources,
							canList: () => true,
							canCreate: () => false
						}
					: undefined,
		methodProfiles: createFakeAuthenticationMethodProfiles(),
		sessionProfiles: createFakeSessionProfiles(),
		screens: createFakeScreens({ screens: MOCK_SCREENS }),
		clients: createFakeClients(clients),
		samlProviders:
			answer === 'unexposed'
				? {
						...createFakeSamlProviders([]),
						async listServiceProviders() {
							throw new ApiError(404, 'not_found', 'Not found');
						}
					}
				: createFakeSamlProviders(samlServiceProviders),
		consentStatements: createFakeConsentStatements(MOCK_CONSENT_STATEMENTS),
		flows,
		canCreateProfile: () => false
	});
</script>

<AccountServiceFlowsPage {showConnections} />
