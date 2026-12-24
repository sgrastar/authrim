import { describe, expect, it } from 'vitest';
import { FAKE_EXTERNAL_PROVIDERS } from '#lib/api/fake/external-providers-fake.js';
import { opWriteInput } from './connection-creation';
import { emptyAnswers, type OpForm } from './connection-model';
import { opEditReady, opFormOf, opOwnChanges } from './op-provider';

const saved = (id: string) => FAKE_EXTERNAL_PROVIDERS.find((provider) => provider.id === id)!;
const formOf = (id: string, changes: Partial<OpForm> = {}): OpForm => ({
	...emptyAnswers(true).op,
	...opFormOf(saved(id)),
	...changes
});

describe('an OAuth 2.0 provider', () => {
	it('is written with its own addresses, and no issuer or openid scope', () => {
		const input = opWriteInput(formOf('github'), true);
		expect(input).not.toHaveProperty('issuer');
		expect(input).toMatchObject({
			token_endpoint: 'https://github.com/login/oauth/access_token',
			scopes: 'read:user user:email'
		});
		expect(() => opWriteInput(formOf('github', { tokenEndpoint: 'http://x' }), true)).toThrow();
		expect(() => opWriteInput(formOf('github', { scopes: ' ' }), true)).toThrow();
	});

	it('sends its mapping only when a field changed, keeping the ones the console does not name', () => {
		const form = formOf('github');
		expect(opOwnChanges(form, saved('github'))).toEqual({});
		form.claims = { ...form.claims, email: ' ', locale: 'lang' };
		expect(opOwnChanges(form, saved('github')).attribute_mapping).toEqual({
			sub: 'id',
			name: 'name',
			preferred_username: 'login',
			picture: 'avatar_url',
			profile: 'html_url',
			locale: 'lang'
		});
	});

	it('takes a mapping without a user ID as `sub`', () => {
		const provider = { ...saved('github'), attributeMapping: {} };
		const form = { ...emptyAnswers(true).op, ...opFormOf(provider) };
		expect(form.claims?.sub).toBe('sub');
		expect(opOwnChanges(form, provider)).toEqual({});
	});

	it('needs a user ID, and an address that was there', () => {
		expect(opEditReady(formOf('github'), saved('github'))).toBe(true);
		expect(opEditReady(formOf('github', { claims: { sub: ' ' } }), saved('github'))).toBe(false);
		expect(opEditReady(formOf('github', { userinfoEndpoint: '' }), saved('github'))).toBe(false);
	});
});

describe('Apple', () => {
	it('leaves the key out unless a new one is typed, so the stored one is kept', () => {
		expect(opOwnChanges(formOf('apple', { name: 'Other' }), saved('apple'))).toEqual({});
		const renamed = opOwnChanges(formOf('apple', { keyId: 'OTHERKEY00' }), saved('apple'));
		expect(renamed.provider_quirks).toEqual({
			teamId: 'ABCDE12345',
			keyId: 'OTHERKEY00',
			useFormPost: true
		});
		expect(
			opOwnChanges(formOf('apple', { privateKey: '  ' }), saved('apple')).provider_quirks
		).toBeUndefined();
		expect(
			opOwnChanges(formOf('apple', { privateKey: ' PEM ' }), saved('apple')).provider_quirks
		).toMatchObject({ privateKeyEncrypted: 'PEM' });
	});

	it('needs a key when none is stored', () => {
		const bare = { ...saved('apple'), hasPrivateKey: false };
		const form = { ...emptyAnswers(true).op, ...opFormOf(bare) };
		expect(opEditReady(form, bare)).toBe(false);
		expect(opEditReady({ ...form, privateKey: 'PEM' }, bare)).toBe(true);
	});
});

it('leaves a plain OpenID Connect provider as it was', () => {
	const form = opFormOf(saved('corp'));
	expect(form).not.toHaveProperty('protocol');
	expect(form).not.toHaveProperty('signingKey');
	expect(opOwnChanges(formOf('corp'), saved('corp'))).toEqual({});
});
