import { describe, expect, it } from 'vitest';
import { i18nObject } from '$i18n/i18n-util';
import { loadAllLocales } from '$i18n/i18n-util.sync';
import {
	accountReleaseRows,
	formatReleaseValue,
	keepOfferedChoices,
	recordedReleaseItemLabel,
	releaseClaimLabel,
	releaseDefaultChecked,
	releaseItemLabel,
	releaseSelectedNames
} from './consent-release';

loadAllLocales();

describe('releaseClaimLabel', () => {
	it('labels the standard claims in the page language', () => {
		expect(releaseClaimLabel(i18nObject('en'), 'email')).toBe('Email address');
		expect(releaseClaimLabel(i18nObject('en'), 'family_name')).toBe('Last name');
		expect(releaseClaimLabel(i18nObject('ja'), 'email')).toBe('メールアドレス');
		expect(releaseClaimLabel(i18nObject('ja'), 'birthdate')).toBe('生年月日');
	});

	it('shows any other claim, even one named like an object property, by its name', () => {
		expect(releaseClaimLabel(i18nObject('en'), 'employee_number')).toBe('employee_number');
		expect(releaseClaimLabel(i18nObject('en'), 'constructor')).toBe('constructor');
		expect(releaseClaimLabel(i18nObject('en'), '__proto__')).toBe('__proto__');
	});
});

describe('formatReleaseValue', () => {
	it('writes values compactly as text', () => {
		expect(formatReleaseValue('Ada')).toBe('Ada');
		expect(formatReleaseValue(true)).toBe('true');
		expect(formatReleaseValue(42)).toBe('42');
		expect(formatReleaseValue(['a', 'b'])).toBe('a, b');
		expect(formatReleaseValue({ locality: 'Tokyo', country: 'JP' })).toBe(
			'locality: Tokyo; country: JP'
		);
	});

	it('returns null when there is nothing to show', () => {
		expect(formatReleaseValue(undefined)).toBeNull();
		expect(formatReleaseValue(null)).toBeNull();
		expect(formatReleaseValue('')).toBeNull();
		expect(formatReleaseValue([])).toBeNull();
	});

	it('keeps markup as plain text and cuts long values', () => {
		expect(formatReleaseValue('<img src=x onerror=alert(1)>')).toBe('<img src=x onerror=alert(1)>');
		const cut = formatReleaseValue('x'.repeat(1000))!;
		expect(cut.length).toBeLessThan(400);
		expect(cut.endsWith('…')).toBe(true);
	});
});

describe('optional items', () => {
	const release = {
		items: [
			{ name: 'sub', required: true },
			{ name: 'email', required: false, previously_approved: true },
			{ name: 'phone_number', required: false, previously_approved: false },
			{ name: 'birthdate', required: false }
		]
	};

	it('keep what the user decided across a redraw, for the items still offered', () => {
		const choices = { email: false, phone_number: true, birthdate: false };
		// phone_number dropped, address new: email's and birthdate's choices stay, nothing else.
		const kept = keepOfferedChoices(choices, [
			{ name: 'sub' },
			{ name: 'email' },
			{ name: 'birthdate' },
			{ name: 'address' }
		]);
		expect(kept).toEqual({ email: false, birthdate: false });
		// What is sent afterwards: the kept "no" is honoured, the new item starts checked.
		expect(
			releaseSelectedNames(
				{
					items: [
						{ name: 'sub', required: true },
						{ name: 'email', required: false },
						{ name: 'birthdate', required: false },
						{ name: 'address', required: false }
					]
				},
				kept
			)
		).toEqual(['address']);
	});

	it('start checked, whatever was approved last time', () => {
		expect(releaseDefaultChecked({ previously_approved: true })).toBe(true);
		expect(releaseDefaultChecked({ previously_approved: false })).toBe(true);
		expect(releaseDefaultChecked({})).toBe(true);
	});

	it('send the optional names still checked, never the required ones', () => {
		expect(releaseSelectedNames(release, {})).toEqual(['email', 'phone_number', 'birthdate']);
		expect(releaseSelectedNames(release, { email: false, birthdate: true })).toEqual([
			'phone_number',
			'birthdate'
		]);
		expect(releaseSelectedNames(release, { sub: false })).toEqual([
			'email',
			'phone_number',
			'birthdate'
		]);
	});
});

describe('accountReleaseRows', () => {
	const LL = i18nObject('en');

	it('lists what the user approved and declined, by label', () => {
		expect(
			accountReleaseRows(LL, {
				basis: 'user',
				approved: ['email', 'custom_claim'],
				declined: ['picture'],
				decidedAt: 1
			})
		).toEqual([
			{ label: 'Information provided', value: 'Email address, custom_claim' },
			{ label: 'Not provided', value: LL.consent_claim_picture() }
		]);
	});

	it('says "none" when the user approved nothing, and leaves out an empty declined row', () => {
		expect(
			accountReleaseRows(LL, { basis: 'user', approved: [], declined: [], decidedAt: 1 })
		).toEqual([{ label: 'Information provided', value: 'None' }]);
	});

	it('says how it was decided for the user, and when nothing was decided', () => {
		expect(accountReleaseRows(LL, { basis: 'trust' })[0].value).toBe(
			LL.account_consentInformationTrusted()
		);
		expect(accountReleaseRows(LL, { basis: 'not_asked' })[0].value).toBe(
			LL.account_consentInformationRequiredOnly()
		);
		// Made by a policy that no longer decides: still shown, with the next sign-in asking.
		expect(accountReleaseRows(LL, { basis: 'trust', superseded: true })[0].value).toBe(
			`${LL.account_consentInformationTrusted()} ${LL.account_consentInformationSuperseded()}`
		);
		for (const value of [undefined, null, 'user', { basis: 'other' }]) {
			expect(accountReleaseRows(LL, value)).toEqual([
				{ label: 'Information provided', value: LL.account_consentInformationNotRecorded() }
			]);
		}
	});

	it('ignores names that are not strings', () => {
		expect(
			accountReleaseRows(LL, { basis: 'user', approved: ['email', 3, null, ''], declined: 'x' })
		).toEqual([{ label: 'Information provided', value: 'Email address' }]);
	});
});

describe('releaseItemLabel', () => {
	it("uses a SAML attribute's own label and names the NameID by what it is", () => {
		const en = i18nObject('en');
		expect(releaseItemLabel(en, { name: 'k', kind: 'attribute', label: 'Affiliation' })).toBe(
			'Affiliation'
		);
		expect(
			releaseItemLabel(en, {
				name: 'k',
				kind: 'nameid',
				label: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress'
			})
		).toBe(en.consent_release_saml_nameid_email());
		expect(
			releaseItemLabel(en, {
				name: 'k',
				kind: 'nameid',
				label: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent'
			})
		).toBe(en.consent_release_saml_nameid());
		expect(releaseItemLabel(en, { name: 'email' })).toBe('Email address');
	});

	it('names a recorded SAML item key by its attribute name', () => {
		const en = i18nObject('en');
		expect(recordedReleaseItemLabel(en, '["attribute","mail",null]')).toBe('mail');
		expect(recordedReleaseItemLabel(en, 'email')).toBe('Email address');
		expect(recordedReleaseItemLabel(en, '[not json')).toBe('[not json');
	});

	it('names a recorded SAML attribute by the label the consent screen showed, when kept', () => {
		const en = i18nObject('en');
		const oid = '["attribute","urn:oid:1.3.6.1.4.1.5923.1.1.1.6",null]';
		const labels = { [oid]: 'eduPersonPrincipalName', '["attribute","mail",null]': '   ' };
		expect(recordedReleaseItemLabel(en, oid, labels)).toBe('eduPersonPrincipalName');
		// A blank or missing label falls back to the attribute name.
		expect(recordedReleaseItemLabel(en, '["attribute","mail",null]', labels)).toBe('mail');
		// Without a kept label, a well-known OID is named by its friendly name; an unknown one as is.
		expect(recordedReleaseItemLabel(en, oid, null)).toBe('eduPersonPrincipalName');
		expect(
			recordedReleaseItemLabel(en, '["attribute","urn:oid:1.3.6.1.4.1.32264.1.1.2",null]')
		).toBe('jaGivenName');
		// Every OID the built-in SAML templates define is named.
		expect(
			recordedReleaseItemLabel(en, '["attribute","urn:oid:1.3.6.1.4.1.14305.1.10.1.4.10",null]')
		).toBe('koOrganizationName');
		expect(recordedReleaseItemLabel(en, '["attribute","urn:oid:2.16.756.1.2.5.1.1.4",null]')).toBe(
			'swissEduPersonHomeOrganization'
		);
		expect(recordedReleaseItemLabel(en, '["attribute","urn:oid:1.2.3.4",null]')).toBe(
			'urn:oid:1.2.3.4'
		);
		// The NameID is named by what it is, whatever label was kept.
		const nameId = '["nameid","urn:oasis:names:tc:SAML:2.0:nameid-format:persistent"]';
		expect(recordedReleaseItemLabel(en, nameId, { [nameId]: 'urn:oasis:...:persistent' })).toBe(
			en.consent_release_saml_nameid()
		);
		expect(
			accountReleaseRows(en, {
				basis: 'user',
				approved: [oid, nameId],
				declined: ['["attribute","mail",null]'],
				decidedAt: 1,
				labels: { ...labels, [oid]: 'Principal name', bogus: 3 }
			})
		).toEqual([
			{
				label: en.account_consentInformationRelease(),
				value: `Principal name, ${en.consent_release_saml_nameid()}`
			},
			{ label: en.account_consentInformationDeclined(), value: 'mail' }
		]);
	});

	it('shows a refused SAML SP as refused on the account page', () => {
		const en = i18nObject('en');
		expect(
			accountReleaseRows(en, {
				basis: 'user',
				approved: [],
				declined: [],
				decidedAt: 1,
				refused: true
			})
		).toEqual([
			{
				label: en.account_consentInformationRelease(),
				value: en.account_consentInformationRefused()
			}
		]);
	});
});
