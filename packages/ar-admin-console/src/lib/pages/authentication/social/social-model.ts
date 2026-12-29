/**
 * What a social provider is, wherever it is shown (the social connections page, service flows):
 * which upstream providers are social ones, the callback address to register, and what adding one
 * from a template needs. A provider itself is edited in service flows.
 */
import type {
	ExternalProvider,
	ExternalProviderCreate,
	ProviderProtocol
} from '#lib/api/external-providers.js';

export type Brand =
	| 'google'
	| 'microsoft'
	| 'github'
	| 'apple'
	| 'linkedin'
	| 'facebook'
	| 'twitter'
	| 'line';

export const BRAND_NAMES: Record<Brand, string> = {
	google: 'Google',
	microsoft: 'Microsoft',
	github: 'GitHub',
	apple: 'Apple',
	linkedin: 'LinkedIn',
	facebook: 'Facebook',
	twitter: 'X',
	line: 'LINE'
};

const BRAND_HOSTS: Record<Brand, readonly string[]> = {
	google: ['accounts.google.com'],
	microsoft: ['login.microsoftonline.com', 'login.live.com'],
	github: ['github.com'],
	apple: ['appleid.apple.com'],
	linkedin: ['linkedin.com'],
	facebook: ['facebook.com'],
	twitter: ['twitter.com', 'x.com'],
	line: ['access.line.me']
};

export function hostOf(url: string): string {
	try {
		return new URL(url).hostname.toLowerCase();
	} catch {
		return '';
	}
}

/** The address that says where the provider is: its issuer, or else where people sign in. */
export function addressOf(provider: ExternalProvider): string {
	const signIn = provider.advanced?.authorizationEndpoint;
	return provider.issuer || (typeof signIn === 'string' ? signIn : '');
}

export function brandOf(provider: ExternalProvider): Brand | null {
	const host = hostOf(addressOf(provider));
	if (!host) return null;
	const found = (Object.keys(BRAND_HOSTS) as Brand[]).find((brand) =>
		BRAND_HOSTS[brand].some((known) => host === known || host.endsWith(`.${known}`))
	);
	return found ?? null;
}

/**
 * The known consumer providers and every OAuth 2.0 one. Any other OpenID Connect provider is taken
 * for an organisation's own.
 */
export const isSocial = (provider: ExternalProvider) =>
	provider.providerType === 'oauth2' || brandOf(provider) !== null;

/** What kind of social provider it is, by name ("Google", "OAuth 2.0"); null when it is not one. */
export function socialKind(provider: ExternalProvider): string | null {
	const brand = brandOf(provider);
	if (brand) return BRAND_NAMES[brand];
	return provider.providerType === 'oauth2' ? 'OAuth 2.0' : null;
}

export function callbackUri(issuer: string, identifier: string): string {
	const base = issuer.trim().replace(/\/+$/, '');
	return base && identifier ? `${base}/auth/external/${identifier}/callback` : '';
}

export type TemplateId =
	| 'google'
	| 'microsoft'
	| 'github'
	| 'apple'
	| 'linkedin'
	| 'facebook'
	| 'twitter'
	| 'oauth2';
/** In the order they are offered; the generic one last. */
export const SOCIAL_TEMPLATE_IDS: readonly TemplateId[] = [
	'google',
	'microsoft',
	'github',
	'apple',
	'linkedin',
	'facebook',
	'twitter',
	'oauth2'
];

interface Template {
	protocol: ProviderProtocol;
	scopes: string;
	name: string;
}
/** The addresses of each are the server's (its `template`); only these are suggested here. */
export const TEMPLATES: Record<TemplateId, Template> = {
	google: { protocol: 'oidc', scopes: 'openid email profile', name: 'Google' },
	microsoft: { protocol: 'oidc', scopes: 'openid email profile', name: 'Microsoft' },
	github: { protocol: 'oauth2', scopes: 'read:user user:email', name: 'GitHub' },
	apple: { protocol: 'oidc', scopes: 'openid name email', name: 'Apple' },
	linkedin: { protocol: 'oidc', scopes: 'openid profile email', name: 'LinkedIn' },
	facebook: { protocol: 'oauth2', scopes: 'email public_profile', name: 'Facebook' },
	twitter: { protocol: 'oauth2', scopes: 'users.read tweet.read offline.access', name: 'X' },
	oauth2: { protocol: 'oauth2', scopes: '', name: '' }
};

/** The provider's own name; empty for the generic one, which has none. */
export const templateName = (template: TemplateId): string => TEMPLATES[template].name;

export interface NewProvider {
	template: TemplateId;
	name: string;
	slug: string;
	clientId: string;
	clientSecret: string;
	scopes: string;
	/** Microsoft: `common`, `organizations`, `consumers`, a directory ID or a domain. */
	directory: string;
	teamId: string;
	keyId: string;
	privateKey: string;
	authorizationEndpoint: string;
	tokenEndpoint: string;
	userinfoEndpoint: string;
	/** The name of the person's ID in an OAuth 2.0 user info answer. */
	subjectClaim: string;
	autoLinkEmail: boolean;
	jitProvisioning: boolean;
	requireEmailVerified: boolean;
}

/** A slug not taken yet: `google`, `google-2`… */
export function freeSlug(wanted: string, taken: readonly string[]): string {
	const used = new Set(taken.map((slug) => slug.toLowerCase()));
	if (!used.has(wanted)) return wanted;
	let number = 2;
	while (used.has(`${wanted}-${number}`)) number++;
	return `${wanted}-${number}`;
}

export function emptyProvider(template: TemplateId, taken: readonly string[]): NewProvider {
	const known = TEMPLATES[template];
	return {
		template,
		name: known.name,
		slug: template === 'oauth2' ? '' : freeSlug(template, taken),
		clientId: '',
		clientSecret: '',
		scopes: known.scopes,
		directory: 'common',
		teamId: '',
		keyId: '',
		privateKey: '',
		authorizationEndpoint: '',
		tokenEndpoint: '',
		userinfoEndpoint: '',
		subjectClaim: 'sub',
		autoLinkEmail: false,
		jitProvisioning: true,
		// Facebook and X give no verified flag: requiring one would refuse every sign-in.
		requireEmailVerified: template !== 'facebook' && template !== 'twitter'
	};
}

export type Problem = 'required' | 'slug' | 'slugTaken' | 'url' | 'appleId';
export type Problems = Partial<Record<keyof NewProvider, Problem>>;

export function isHttpsUrl(value: string): boolean {
	try {
		return new URL(value.trim()).protocol === 'https:';
	} catch {
		return false;
	}
}
/** Apple's team and key IDs are ten characters. */
export const isAppleId = (value: string) => value.trim().length === 10;

export function newProviderProblems(form: NewProvider, taken: readonly string[]): Problems {
	const problems: Problems = {};
	const required: (keyof NewProvider)[] = ['name', 'slug', 'clientId'];
	if (form.template === 'apple') required.push('teamId', 'keyId', 'privateKey');
	else required.push('clientSecret');
	if (form.template === 'microsoft') required.push('directory');
	if (form.template === 'oauth2') required.push('scopes', 'subjectClaim');
	for (const key of required) if (!String(form[key]).trim()) problems[key] = 'required';
	const slug = form.slug.trim();
	if (slug && !/^[a-z0-9][a-z0-9-]*$/.test(slug)) problems.slug = 'slug';
	else if (taken.some((other) => other.toLowerCase() === slug)) problems.slug = 'slugTaken';
	if (form.template === 'apple') {
		for (const key of ['teamId', 'keyId'] as const)
			if (form[key].trim() && !isAppleId(form[key])) problems[key] = 'appleId';
	}
	if (form.template === 'oauth2') {
		for (const key of ['authorizationEndpoint', 'tokenEndpoint', 'userinfoEndpoint'] as const)
			if (!isHttpsUrl(form[key])) problems[key] = 'url';
	}
	return problems;
}

/** Created turned off: the callback address has to be registered at the provider first. */
export function createInput(form: NewProvider): ExternalProviderCreate {
	const input: ExternalProviderCreate = {
		provider_type: TEMPLATES[form.template].protocol,
		name: form.name.trim(),
		slug: form.slug.trim(),
		client_id: form.clientId.trim(),
		client_secret: form.clientSecret,
		scopes: form.scopes.trim(),
		enabled: false,
		auto_link_email: form.autoLinkEmail,
		jit_provisioning: form.jitProvisioning,
		require_email_verified: form.requireEmailVerified,
		trust_email: false
	};
	if (form.template !== 'oauth2') input.template = form.template;
	// X accepts the client only in the Authorization header; the stored method wins over the
	// template's own setting, and it is `client_secret_post` unless sent.
	if (form.template === 'twitter') input.token_endpoint_auth_method = 'client_secret_basic';
	if (form.template === 'microsoft')
		input.provider_quirks = { tenantType: form.directory.trim() || 'common' };
	if (form.template === 'apple') {
		// Apple's client secret is made from the key at each sign-in; the API still wants a value.
		input.client_secret = 'generated-from-the-signing-key';
		input.provider_quirks = {
			teamId: form.teamId.trim(),
			keyId: form.keyId.trim(),
			privateKeyEncrypted: form.privateKey.trim()
		};
	}
	if (form.template === 'oauth2') {
		input.authorization_endpoint = form.authorizationEndpoint.trim();
		input.token_endpoint = form.tokenEndpoint.trim();
		input.userinfo_endpoint = form.userinfoEndpoint.trim();
		const claim = form.subjectClaim.trim();
		if (claim !== 'sub') input.attribute_mapping = { sub: claim };
	}
	return input;
}
