import { normalizeWebAuthnRelatedOrigins } from '@authrim/ar-lib-core/utils/webauthn-related-origins';
import { metadataInput } from './metadata-draft';
import { publicKeyInput } from './public-client-keys';
import type { ClientCreationClient, CreateClientInput } from '#lib/api/clients.js';
import type { FederationSourcesClient } from '#lib/api/federation-sources.js';
import type {
	ExternalProvidersClient,
	ExternalProviderCreate,
	ExternalProviderWrite,
	OidcDiscovery
} from '#lib/api/external-providers.js';
import type {
	SamlIdentityProvidersClient,
	CreateIdentityProviderInput,
	IdentityProviderConfig,
	SamlCreationClient,
	CreateServiceProviderInput,
	SamlMetadataClient
} from '#lib/api/saml-providers.js';
import { t } from '#lib/i18n/i18n.svelte.js';
import { federationCreateInput, type FederationMappingOption } from './federation-model';
import {
	entityIdProblem,
	httpsUrlProblem,
	redirectUriProblem,
	rpRelatedOriginsReady,
	type Answers,
	type OpForm,
	type IdpForm,
	type ConnectionKind,
	type RpForm
} from './connection-model';

export interface CreatedConnection {
	kind: ConnectionKind;
	id: string;
	clientSecret?: string;
}
export interface ConnectionCreationResources {
	previewMetadata?: SamlMetadataClient['preview'];
	clients: ClientCreationClient;
	samlProviders: SamlCreationClient;
	externalProviders?: ExternalProvidersClient;
	samlIdentityProviders?: SamlIdentityProvidersClient;
	/** SAML federations (aggregate metadata); absent where the tenant's settings cannot be written. */
	federationSources?: FederationSourcesClient;
	/** The mapping sets a federation's roles can be given. */
	federationMappingSets?: () => Promise<FederationMappingOption[]>;
	/**
	 * The tenant's own issuer, or null when it cannot be read. It rejects only when the creation
	 * must not go on: the tenant in view changed while the issuer was read, so the app would be
	 * created in another tenant than the one whose issuer it got. A new app gets it as the default
	 * target of its access tokens: without one, the token endpoint refuses an app that names no
	 * `resource`.
	 */
	issuer?: () => Promise<string | null>;
	canList?: (kind: ConnectionKind) => boolean;
	canCreate: (kind: ConnectionKind) => boolean;
}
export interface LiveConnectionCreation {
	previewMetadata?: SamlMetadataClient['preview'];
	kinds: ConnectionKind[];
	discover?: (issuer: string, signal?: AbortSignal) => Promise<OidcDiscovery>;
	/** What the federation steps need: where it is created, refreshed and its sets chosen. */
	federation?: {
		client: FederationSourcesClient;
		mappingSets: () => Promise<FederationMappingOption[]>;
	};
	create: (answers: Answers, serviceName: string) => Promise<CreatedConnection>;
	navigate: (connection: CreatedConnection) => void | Promise<void>;
	/** Where social providers are added from a template; absent when they cannot be. */
	social?: {
		client: ExternalProvidersClient;
		/** The tenant's issuer, for the callback address; null when it cannot be read. */
		issuer: () => Promise<string | null>;
	};
}

export function rpRedirectsReady(form: RpForm): boolean {
	if (!rpRelatedOriginsReady(form)) return false;
	if (form.skipped) return true;
	return (
		new Set(form.redirectUris.map((uri) => uri.trim())).size === form.redirectUris.length &&
		form.redirectUris.every((uri) => !!uri.trim() && !redirectUriProblem(uri))
	);
}

export function rpCreateInput(form: RpForm, issuer?: string | null): CreateClientInput {
	const method = form.authMethod;
	const publicClient = form.appType !== 'web';
	if (
		!form.name.trim() ||
		!rpRedirectsReady(form) ||
		(publicClient
			? method !== 'none' || !form.pkce
			: method !== 'client_secret_basic' &&
				method !== 'client_secret_post' &&
				method !== 'private_key_jwt') ||
		(method !== 'none' &&
			method !== 'client_secret_basic' &&
			method !== 'client_secret_post' &&
			method !== 'private_key_jwt')
	) {
		throw new Error(t('sf.create.invalid'));
	}
	return {
		enabled: false,
		...(form.relatedOriginsEnabled
			? { webauthn_related_origins: normalizeWebAuthnRelatedOrigins(form.relatedOrigins) }
			: {}),
		client_name: form.name.trim(),
		// The Admin API accepts SPA separately from native redirect and browser policies.
		application_type: form.appType,
		redirect_uris: form.skipped ? [] : form.redirectUris.map((uri) => uri.trim()),
		grant_types: ['authorization_code'],
		response_types: ['code'],
		scope: 'openid',
		...(issuer ? { default_resource: issuer } : {}),
		token_endpoint_auth_method: method,
		require_pkce: form.pkce,
		...(method === 'private_key_jwt' ? publicKeyInput(form, true) : {})
	};
}

export function spCreateInput(answers: Answers, name: string): CreateServiceProviderInput {
	const form = answers.sp;
	if (form.skipped) {
		if (!name.trim()) throw new Error(t('sf.create.invalid'));
		return { name: name.trim(), providerType: 'saml_sp', enabled: false };
	}
	const metadata = metadataInput(form);
	if (metadata) {
		if (!name.trim() || form.metadata?.preview?.providerType !== 'saml_sp')
			throw new Error(t('sf.create.invalid'));
		return { name: name.trim(), providerType: 'saml_sp', enabled: false, ...metadata };
	}
	if (
		!name.trim() ||
		form.importMode !== 'manual' ||
		entityIdProblem(form.entityId) ||
		httpsUrlProblem(form.acsUrl)
	) {
		throw new Error(t('sf.create.invalid'));
	}
	return {
		name: name.trim(),
		providerType: 'saml_sp',
		enabled: false,
		config: {
			entityId: form.entityId.trim(),
			acsUrl: form.acsUrl.trim(),
			allowedBindings: ['post'],
			signAssertions: true,
			signResponses: true
		}
	};
}

export function opWriteInput(form: OpForm, hasSecret = false): ExternalProviderWrite {
	const oauth2 = form.protocol === 'oauth2';
	const authorization = form.authorizationEndpoint?.trim() ?? '';
	const token = form.tokenEndpoint?.trim() ?? '';
	const userinfo = form.userinfoEndpoint?.trim() ?? '';
	if (
		!form.name.trim() ||
		!form.clientId.trim() ||
		(!hasSecret && !form.clientSecret) ||
		!form.scopes?.trim() ||
		(oauth2
			? httpsUrlProblem(authorization) ||
				httpsUrlProblem(token) ||
				(userinfo && httpsUrlProblem(userinfo))
			: httpsUrlProblem(form.issuer) || !form.scopes.trim().split(/\s+/).includes('openid'))
	)
		throw new Error(t('sf.create.invalid'));
	return {
		name: form.name.trim(),
		...(oauth2
			? {
					authorization_endpoint: authorization,
					token_endpoint: token,
					...(userinfo ? { userinfo_endpoint: userinfo } : {})
				}
			: { issuer: form.issuer.trim() }),
		client_id: form.clientId.trim(),
		...(form.clientSecret ? { client_secret: form.clientSecret } : {}),
		scopes: form.scopes.trim(),
		auto_link_email: form.link === 'verified-email',
		require_email_verified: form.requireEmailVerified !== false,
		trust_email: form.trustEmail === true,
		jit_provisioning: form.jitProvisioning === true,
		...(!oauth2 && form.discovery && form.discovered && form.discovery.issuer === form.issuer.trim()
			? {
					authorization_endpoint: form.discovery.authorization_endpoint,
					token_endpoint: form.discovery.token_endpoint,
					jwks_uri: form.discovery.jwks_uri,
					userinfo_endpoint: form.discovery.userinfo_endpoint ?? ''
				}
			: {})
	};
}
export function opCreateInput(form: OpForm): ExternalProviderCreate {
	if (
		!form.discovered ||
		!form.discovery ||
		form.discovery.issuer !== form.issuer.trim() ||
		!form.clientSecret
	)
		throw new Error(t('sf.create.invalid'));
	return {
		...opWriteInput(form),
		provider_type: 'oidc',
		client_secret: form.clientSecret,
		enabled: false
	};
}
export function idpConfig(form: IdpForm): IdentityProviderConfig {
	if (
		!form.name.trim() ||
		form.importMode !== 'manual' ||
		entityIdProblem(form.entityId) ||
		httpsUrlProblem(form.acsUrl) ||
		!form.certificate?.trim()
	)
		throw new Error(t('sf.create.invalid'));
	return {
		entityId: form.entityId.trim(),
		ssoUrl: form.acsUrl.trim(),
		certificate: form.certificate.trim()
	};
}
export function idpCreateInput(form: IdpForm): CreateIdentityProviderInput {
	const safeConfig: NonNullable<CreateIdentityProviderInput['config']> = {
		jitEmailLinkingPolicy: 'disabled',
		allowSyntheticEmailFallback: false
	};
	if (form.skipped) {
		if (!form.name.trim()) throw new Error(t('sf.create.invalid'));
		return { name: form.name.trim(), providerType: 'saml_idp', enabled: false, config: safeConfig };
	}
	const metadata = metadataInput(form);
	if (metadata) {
		if (!form.name.trim() || form.metadata?.preview?.providerType !== 'saml_idp')
			throw new Error(t('sf.create.invalid'));
		return {
			name: form.name.trim(),
			providerType: 'saml_idp',
			enabled: false,
			...metadata,
			config: safeConfig
		};
	}
	return {
		name: form.name.trim(),
		providerType: 'saml_idp',
		enabled: false,
		config: {
			...idpConfig(form),
			...safeConfig
		}
	};
}

export async function createConnection(
	resources: ConnectionCreationResources,
	answers: Answers,
	name: string
): Promise<CreatedConnection> {
	const kind = answers.kind;
	if (
		!kind ||
		!resources.canCreate(kind) ||
		(kind === 'federation'
			? answers.direction === ''
			: kind === 'rp' || kind === 'sp'
				? answers.direction !== 'out'
				: answers.direction !== 'in')
	) {
		throw new Error(t('sf.create.unavailable'));
	}
	switch (kind) {
		case 'rp': {
			// Checked before the issuer is read, so an incomplete form fails without a request.
			rpCreateInput(answers.rp);
			// Not caught: it rejects only to stop the creation (the tenant changed while it was read).
			const issuer = (await resources.issuer?.()) ?? null;
			return { kind, ...(await resources.clients.create(rpCreateInput(answers.rp, issuer))) };
		}
		case 'sp':
			return {
				kind,
				...(await resources.samlProviders.createServiceProvider(spCreateInput(answers, name)))
			};
		case 'op':
			if (resources.externalProviders)
				return { kind, ...(await resources.externalProviders.create(opCreateInput(answers.op))) };
			break;
		case 'federation':
			if (resources.federationSources)
				return {
					kind,
					...(await resources.federationSources.create(federationCreateInput(answers.federation)))
				};
			break;
		case 'idp':
			if (resources.samlIdentityProviders)
				return {
					kind,
					...(await resources.samlIdentityProviders.createIdentityProvider(
						idpCreateInput(answers.idp)
					))
				};
	}
	throw new Error(t('sf.create.unavailable'));
}

export function connectionPath(connection: CreatedConnection): string {
	return `/admin/applications/all/${connection.kind}/${encodeURIComponent(connection.id)}`;
}
