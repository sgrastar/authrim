import { describe, expect, it } from 'vitest';
import { FAKE_EXTERNAL_PROVIDERS } from '#lib/api/fake/external-providers-fake.js';
import {
	brandOf,
	callbackUri,
	createInput,
	emptyProvider,
	freeSlug,
	isSocial,
	newProviderProblems,
	socialKind
} from './social-model';

const byId = (id: string) => FAKE_EXTERNAL_PROVIDERS.find((provider) => provider.id === id)!;

describe('which providers are social ones', () => {
	it('shows known brands and OAuth 2.0 providers, not other OpenID Connect ones', () => {
		expect(FAKE_EXTERNAL_PROVIDERS.filter(isSocial).map((p) => p.id)).toEqual([
			'google',
			'github',
			'apple'
		]);
	});

	it('does not take a look-alike host for a brand', () => {
		expect(brandOf({ ...byId('google'), issuer: 'https://evilfacebook.com' })).toBeNull();
		expect(brandOf({ ...byId('google'), issuer: 'https://www.facebook.com' })).toBe('facebook');
	});

	it('names what kind each one is', () => {
		expect(['github', 'apple', 'corp'].map((id) => socialKind(byId(id)))).toEqual([
			'GitHub',
			'Apple',
			null
		]);
		expect(
			socialKind({
				...byId('github'),
				advanced: { authorizationEndpoint: 'https://login.example/authorize' }
			})
		).toBe('OAuth 2.0');
	});
});

describe('adding a provider', () => {
	it('builds the callback address the bridge serves', () => {
		expect(callbackUri('https://acme.example/', 'google')).toBe(
			'https://acme.example/auth/external/google/callback'
		);
		expect(callbackUri('', 'google')).toBe('');
	});

	it('suggests a name in the address that is not taken', () => {
		expect(freeSlug('google', ['Google', 'google-2'])).toBe('google-3');
	});

	it('says what is missing', () => {
		const form = emptyProvider('oauth2', []);
		expect(Object.keys(newProviderProblems(form, [])).sort()).toEqual([
			'authorizationEndpoint',
			'clientId',
			'clientSecret',
			'name',
			'scopes',
			'slug',
			'tokenEndpoint',
			'userinfoEndpoint'
		]);
		expect(
			newProviderProblems({ ...emptyProvider('google', []), slug: 'google' }, ['google']).slug
		).toBe('slugTaken');
	});

	it('creates turned off, naming the protocol and the template', () => {
		const input = createInput({
			...emptyProvider('github', []),
			clientId: ' id ',
			clientSecret: 's'
		});
		expect(input).toMatchObject({
			template: 'github',
			provider_type: 'oauth2',
			client_id: 'id',
			enabled: false,
			auto_link_email: false
		});
		expect(input.provider_quirks).toBeUndefined();
	});

	it('sends what X and Facebook need to sign anyone in', () => {
		const x = createInput({ ...emptyProvider('twitter', []), clientId: 'id', clientSecret: 's' });
		expect(x.token_endpoint_auth_method).toBe('client_secret_basic');
		expect(x.require_email_verified).toBe(false);
		const facebook = createInput({
			...emptyProvider('facebook', []),
			clientId: 'id',
			clientSecret: 's'
		});
		expect(facebook.require_email_verified).toBe(false);
		expect(facebook.token_endpoint_auth_method).toBeUndefined();
		expect(
			createInput({ ...emptyProvider('github', []), clientId: 'id', clientSecret: 's' })
		).toMatchObject({ require_email_verified: true });
	});

	it('sends Apple’s signing key as the field the server encrypts', () => {
		const input = createInput({
			...emptyProvider('apple', []),
			teamId: 'ABCDE12345',
			keyId: 'KEY1234567',
			privateKey: 'PEM'
		});
		expect(input.provider_quirks).toEqual({
			teamId: 'ABCDE12345',
			keyId: 'KEY1234567',
			privateKeyEncrypted: 'PEM'
		});
		expect(input.client_secret).not.toBe('');
	});

	it('maps another OAuth 2.0 provider’s ID field', () => {
		const input = createInput({ ...emptyProvider('oauth2', []), subjectClaim: 'id' });
		expect(input.template).toBeUndefined();
		expect(input.attribute_mapping).toEqual({ sub: 'id' });
	});
});
