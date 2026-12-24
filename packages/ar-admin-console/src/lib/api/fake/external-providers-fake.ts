/**
 * In-memory upstream providers API for Storybook and tests: the same checks the server makes that
 * a page has to answer to (a changed version, a missing provider), and no secret ever returned.
 */
import { ApiError } from '../api-error';
import type { ExternalProvider, ExternalProvidersClient } from '../external-providers';

export interface FakeExternalProvidersOptions {
	providers?: ExternalProvider[];
	/** Every call fails with this status. */
	fail?: 403 | 404 | 500;
	/** Only changes fail. */
	failWrites?: 403 | 409 | 500;
}

const row = (
	value: Partial<ExternalProvider> & Pick<ExternalProvider, 'id' | 'name' | 'providerType'>
): ExternalProvider => ({
	slug: value.id,
	enabled: true,
	issuer: '',
	clientId: `${value.id}-client`,
	hasSecret: true,
	scopes: 'openid email profile',
	autoLinkEmail: false,
	jitProvisioning: true,
	requireEmailVerified: true,
	trustEmail: false,
	attributeMapping: {},
	quirks: {},
	hasPrivateKey: false,
	updatedAt: 1,
	advanced: {},
	...value
});

export const FAKE_EXTERNAL_PROVIDERS: ExternalProvider[] = [
	row({
		id: 'google',
		name: 'Google',
		providerType: 'oidc',
		issuer: 'https://accounts.google.com'
	}),
	row({
		id: 'github',
		name: 'GitHub',
		providerType: 'oauth2',
		enabled: false,
		advanced: {
			authorizationEndpoint: 'https://github.com/login/oauth/authorize',
			tokenEndpoint: 'https://github.com/login/oauth/access_token',
			userinfoEndpoint: 'https://api.github.com/user',
			tokenEndpointAuthMethod: 'client_secret_post'
		},
		scopes: 'read:user user:email',
		attributeMapping: {
			sub: 'id',
			email: 'email',
			name: 'name',
			preferred_username: 'login',
			picture: 'avatar_url',
			profile: 'html_url'
		}
	}),
	row({
		id: 'apple',
		name: 'Apple',
		providerType: 'oidc',
		issuer: 'https://appleid.apple.com',
		scopes: 'openid name email',
		quirks: { teamId: 'ABCDE12345', keyId: 'KEY1234567', useFormPost: true },
		hasPrivateKey: true
	}),
	// A company's own provider, not a social one.
	row({
		id: 'corp',
		name: 'Corporate IdP',
		providerType: 'oidc',
		issuer: 'https://id.corp.example'
	})
];

export function createFakeExternalProviders(
	options: FakeExternalProvidersOptions = {}
): ExternalProvidersClient {
	let providers = structuredClone(options.providers ?? FAKE_EXTERNAL_PROVIDERS);
	let created = 0;
	const failRead = () => {
		if (options.fail) throw new ApiError(options.fail, '', 'fake failure');
	};
	const failWrite = () => {
		failRead();
		if (options.failWrites) throw new ApiError(options.failWrites, '', 'fake failure');
	};
	const find = (id: string) => {
		const provider = providers.find((candidate) => candidate.id === id);
		if (!provider) throw new ApiError(404, 'not_found', 'not found');
		return provider;
	};
	return {
		async list() {
			failRead();
			return structuredClone(providers);
		},
		async get(id) {
			failRead();
			return structuredClone(find(id));
		},
		async create(input) {
			failWrite();
			const { privateKeyEncrypted, ...quirks } = input.provider_quirks ?? {};
			const provider = row({
				id: `new-${++created}`,
				slug: input.slug ?? '',
				name: input.name,
				providerType: input.provider_type,
				enabled: input.enabled ?? true,
				clientId: input.client_id,
				scopes: input.scopes,
				issuer: input.template === 'google' ? 'https://accounts.google.com' : (input.issuer ?? ''),
				attributeMapping: input.attribute_mapping ?? {},
				quirks,
				hasPrivateKey: !!privateKeyEncrypted,
				advanced: {
					authorizationEndpoint: input.authorization_endpoint ?? null,
					tokenEndpoint: input.token_endpoint ?? null,
					userinfoEndpoint: input.userinfo_endpoint ?? null
				}
			});
			providers = [...providers, provider];
			return { id: provider.id };
		},
		async update(id, input) {
			failWrite();
			const current = find(id);
			if (
				input.expected_updated_at !== undefined &&
				input.expected_updated_at !== current.updatedAt
			)
				throw new ApiError(409, 'conflict', 'changed');
			// Like the server: all the settings are replaced, and only a key left out is kept.
			const { privateKeyEncrypted, ...quirks } = input.provider_quirks ?? current.quirks;
			const next: ExternalProvider = {
				...current,
				name: input.name ?? current.name,
				issuer: input.issuer ?? current.issuer,
				clientId: input.client_id ?? current.clientId,
				scopes: input.scopes ?? current.scopes,
				enabled: input.enabled ?? current.enabled,
				autoLinkEmail: input.auto_link_email ?? current.autoLinkEmail,
				jitProvisioning: input.jit_provisioning ?? current.jitProvisioning,
				requireEmailVerified: input.require_email_verified ?? current.requireEmailVerified,
				trustEmail: input.trust_email ?? current.trustEmail,
				attributeMapping: input.attribute_mapping ?? current.attributeMapping,
				advanced: {
					...current.advanced,
					...(input.authorization_endpoint !== undefined
						? { authorizationEndpoint: input.authorization_endpoint }
						: {}),
					...(input.token_endpoint !== undefined ? { tokenEndpoint: input.token_endpoint } : {}),
					...(input.userinfo_endpoint !== undefined
						? { userinfoEndpoint: input.userinfo_endpoint }
						: {}),
					...input.advanced
				},
				hasSecret: current.hasSecret || !!input.client_secret,
				quirks,
				hasPrivateKey:
					privateKeyEncrypted === undefined ? current.hasPrivateKey : !!privateKeyEncrypted,
				updatedAt: (current.updatedAt ?? 0) + 1
			};
			providers = providers.map((candidate) => (candidate.id === id ? next : candidate));
			return structuredClone(next);
		},
		async remove(id) {
			failWrite();
			find(id);
			providers = providers.filter((candidate) => candidate.id !== id);
		},
		async discover(issuer) {
			failRead();
			return {
				issuer,
				authorization_endpoint: `${issuer}/authorize`,
				token_endpoint: `${issuer}/token`,
				jwks_uri: `${issuer}/keys.json`
			};
		}
	};
}
