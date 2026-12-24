import { describe, expect, it } from 'vitest';
import { LISTED_SETTINGS } from '#lib/settings/all-settings.js';
import type { Entry, Loaded } from '#lib/settings/settings-model.js';
import { effectiveOf, groupsToOpen, handlingNow, matchesQuery, shorten } from './all-settings-view';

describe('matchesQuery', () => {
	const texts = ['デバイスフロー：コードの有効期間', undefined, 'device_flow.expires_in'];

	it('finds every word, in any of the texts and any case', () => {
		expect(matchesQuery(texts, 'DEVICE コード')).toBe(true);
		expect(matchesQuery(texts, 'device パスキー')).toBe(false);
	});

	it('takes full-width letters as the same', () => {
		expect(matchesQuery(texts, 'ｅｘｐｉｒｅｓ')).toBe(true);
	});

	it('does not match across two texts', () => {
		expect(matchesQuery(['ab', 'cd'], 'bc')).toBe(false);
	});
});

describe('groupsToOpen', () => {
	it('opens from the top while the settings stay within the limit', () => {
		const groups = [
			{ id: 'a', size: 5 },
			{ id: 'b', size: 5 },
			{ id: 'c', size: 5 }
		];
		expect([...groupsToOpen(groups, 10)]).toEqual(['a', 'b']);
	});

	it('always opens the first, however large', () => {
		expect([...groupsToOpen([{ id: 'a', size: 50 }], 10)]).toEqual(['a']);
	});
});

describe('effectiveOf', () => {
	const entry = { v: 60 } as Entry;
	const loadedWith = (extra: object) => ({ oauth: { sources: {}, ...extra } }) as unknown as Loaded;

	it('says where the value comes from', () => {
		for (const [source, expected] of [
			['kv', 'tenant'],
			['platform', 'platform'],
			['env', 'deployment'],
			['default', 'builtIn']
		]) {
			const loaded = loadedWith({ sources: { 'oauth.auth_code_ttl': source } });
			expect(effectiveOf('oauth.auth_code_ttl', 'oauth', loaded, entry)).toEqual({
				value: 60,
				source: expected
			});
		}
	});

	it('takes what holds once the platform’s profile rules are counted in', () => {
		const loaded = loadedWith({
			sources: { 'oauth.sso_enabled': 'kv' },
			default_profile: { effective: { 'oauth.sso_enabled': { value: 30, source: 'platform' } } }
		});
		expect(effectiveOf('oauth.sso_enabled', 'oauth', loaded, entry)).toEqual({
			value: 30,
			source: 'platform'
		});
	});
});

describe('handlingNow', () => {
	const now = (key: string, saved: Entry, value: Entry = saved) => {
		const field = key.replaceAll('.', ':');
		const setting = LISTED_SETTINGS.find((listed) => listed.key === key)!;
		return handlingNow(setting, { [field]: value }, { [field]: saved });
	};
	const onItsPageOnceSet = 'session.backchannel_logout_token_exp';

	it('leaves a search setting to its built page once it is set', () => {
		expect(now(onItsPageOnceSet, { v: 120, here: false })).toBe('here');
		expect(now(onItsPageOnceSet, { v: 60, here: true })).toBe('page');
	});

	it('keeps an unsaved edit in the list', () => {
		expect(now(onItsPageOnceSet, { v: 120, here: false }, { v: 60, here: true })).toBe('here');
		// Someone else set it meanwhile, and the admin kept their own edit.
		expect(now(onItsPageOnceSet, { v: 90, here: true }, { v: 60, here: true })).toBe('here');
	});

	it('always changes a setting without a built page here', () => {
		expect(now('oauth.auth_code_ttl', { v: 120, here: true })).toBe('here');
	});
});

it('cuts a long value without splitting a character', () => {
	expect(shorten('😀😀😀', 2)).toBe('😀😀…');
	expect(shorten('short')).toBe('short');
});
