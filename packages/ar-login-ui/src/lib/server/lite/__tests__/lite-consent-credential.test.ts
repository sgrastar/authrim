/** The lite consent page's reading of an identity credential consent (`protocol: 'credential'`). */
import { describe, expect, it } from 'vitest';
import {
	liteConsentAllow,
	liteConsentShown,
	readLiteConsent,
	readLiteConsentShown
} from '../consent';
import { readLiteCredential } from '../consent-credential';

const CREDENTIAL = {
	wallet_name: 'Keyring',
	issuer: 'https://id.example.com',
	validity_days: 365,
	presentation_key: 'key-1',
	claims: [
		{ name: 'given_name', value: 'Ada', included: true },
		{ name: 'email', included: false }
	]
};

const ANSWER = {
	challenge_id: 'challenge-1',
	protocol: 'credential',
	client: { client_id: 'wallet', client_name: 'Keyring' },
	scopes: [],
	user: { id: 'u1', email: 'ada@example.com' },
	credential_consent: CREDENTIAL
};

describe('readLiteCredential', () => {
	it('reads the wallet, issuer and claims', () => {
		const view = readLiteCredential(CREDENTIAL);
		expect(view?.walletName).toBe('Keyring');
		expect(view?.claims).toEqual([
			{ name: 'given_name', value: 'Ada', included: true },
			{ name: 'email', value: null, included: false }
		]);
		expect(view?.refusal).toBeNull();
		expect(view?.presentationKey).toBe('key-1');
	});

	it('reads a refusal with no claims', () => {
		const view = readLiteCredential({
			...CREDENTIAL,
			claims: [],
			refusal: 'no_claims',
			presentation_key: undefined
		});
		expect(view?.refusal).toBe('no_claims');
	});

	it.each([
		['an unknown claim', { ...CREDENTIAL, claims: [{ name: 'ssn', value: '1', included: true }] }],
		[
			'an included claim without a value',
			{ ...CREDENTIAL, claims: [{ name: 'given_name', included: true }] }
		],
		[
			'a repeated claim',
			{
				...CREDENTIAL,
				claims: [
					{ name: 'given_name', value: 'A', included: true },
					{ name: 'given_name', value: 'B', included: true }
				]
			}
		],
		['no claims and no refusal', { ...CREDENTIAL, claims: [] }],
		['claims together with a refusal', { ...CREDENTIAL, refusal: 'no_claims' }],
		['no presentation key with the values', { ...CREDENTIAL, presentation_key: undefined }],
		['a presentation key with a refusal', { ...CREDENTIAL, claims: [], refusal: 'no_claims' }],
		['an unknown refusal', { ...CREDENTIAL, claims: [], refusal: 'other' }],
		['no wallet name', { ...CREDENTIAL, wallet_name: '' }],
		['a bad validity', { ...CREDENTIAL, validity_days: 0 }],
		['a non-object', 'x']
	])('refuses %s', (_label, raw) => {
		expect(readLiteCredential(raw)).toBeNull();
	});
});

describe('readLiteConsent for a credential', () => {
	it('draws a credential answer from its own block', () => {
		const view = readLiteConsent(ANSWER);
		expect(view?.credential?.walletName).toBe('Keyring');
		expect(view?.scopes).toEqual([]);
	});

	it('does not draw a credential answer whose block is bad', () => {
		expect(readLiteConsent({ ...ANSWER, credential_consent: undefined })).toBeNull();
		expect(
			readLiteConsent({ ...ANSWER, credential_consent: { ...CREDENTIAL, claims: [] } })
		).toBeNull();
	});

	it('leaves other answers without a credential', () => {
		const view = readLiteConsent({
			...ANSWER,
			protocol: undefined,
			credential_consent: undefined,
			scopes: [{ name: 'openid' }]
		});
		expect(view?.credential).toBeNull();
	});

	it('sends the presentation key of the screen with the approval', () => {
		const view = readLiteConsent(ANSWER)!;
		const shown = liteConsentShown(view, 'op-1');
		expect(shown.credentialKey).toBe('key-1');
		const allowed = liteConsentAllow(shown, new Map());
		expect(allowed.ok && allowed.body.credential_presentation_key).toBe('key-1');
		expect(readLiteConsentShown({ consent: shown }, 'challenge-1', 'op-1')?.credentialKey).toBe(
			'key-1'
		);
	});

	it('allows with no items and no claim values in the decision', () => {
		const view = readLiteConsent(ANSWER)!;
		const shown = liteConsentShown(view, 'op-1');
		const allowed = liteConsentAllow(shown, new Map());
		expect(allowed.ok).toBe(true);
		expect(JSON.stringify(allowed)).not.toContain('Ada');
	});
});
