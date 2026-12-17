import { describe, expect, it } from 'vitest';
import { parseEnrolmentFragment } from './fragment';

const TOKEN = 'A'.repeat(43);

describe('parseEnrolmentFragment', () => {
	it('reads the user id and the token', () => {
		expect(parseEnrolmentFragment(`#u=user-1&t=${TOKEN}`)).toEqual({
			userId: 'user-1',
			token: TOKEN
		});
		expect(parseEnrolmentFragment(`t=${TOKEN}&u=user-1`)).toEqual({
			userId: 'user-1',
			token: TOKEN
		});
	});

	it('decodes a percent-encoded user id', () => {
		expect(parseEnrolmentFragment(`#u=a%2Fb&t=${TOKEN}`)?.userId).toBe('a/b');
	});

	it('refuses an empty or missing fragment', () => {
		expect(parseEnrolmentFragment('')).toBeNull();
		expect(parseEnrolmentFragment('#')).toBeNull();
	});

	it('refuses a missing key, a repeated key and an extra key', () => {
		expect(parseEnrolmentFragment(`#u=user-1`)).toBeNull();
		expect(parseEnrolmentFragment(`#t=${TOKEN}`)).toBeNull();
		expect(parseEnrolmentFragment(`#u=a&u=b&t=${TOKEN}`)).toBeNull();
		expect(parseEnrolmentFragment(`#u=a&t=${TOKEN}&t=${TOKEN}`)).toBeNull();
		expect(parseEnrolmentFragment(`#u=a&t=${TOKEN}&x=1`)).toBeNull();
	});

	it('refuses a pair without a key or a separator', () => {
		expect(parseEnrolmentFragment(`#u=a&t=${TOKEN}&`)).toBeNull();
		expect(parseEnrolmentFragment(`#=a&t=${TOKEN}`)).toBeNull();
		expect(parseEnrolmentFragment(`#ua&t=${TOKEN}`)).toBeNull();
	});

	it('refuses a token that is not 43 base64url characters', () => {
		expect(parseEnrolmentFragment(`#u=a&t=${'A'.repeat(42)}`)).toBeNull();
		expect(parseEnrolmentFragment(`#u=a&t=${'A'.repeat(44)}`)).toBeNull();
		expect(parseEnrolmentFragment(`#u=a&t=${'A'.repeat(42)}+`)).toBeNull();
		expect(parseEnrolmentFragment(`#u=a&t=${'A'.repeat(42)}=`)).toBeNull();
	});

	it('refuses an empty, too long or badly encoded user id', () => {
		expect(parseEnrolmentFragment(`#u=&t=${TOKEN}`)).toBeNull();
		expect(parseEnrolmentFragment(`#u=${'a'.repeat(256)}&t=${TOKEN}`)).toBeNull();
		expect(parseEnrolmentFragment(`#u=${'a'.repeat(255)}&t=${TOKEN}`)).not.toBeNull();
		expect(parseEnrolmentFragment(`#u=%E0%A4%A&t=${TOKEN}`)).toBeNull();
	});
});
