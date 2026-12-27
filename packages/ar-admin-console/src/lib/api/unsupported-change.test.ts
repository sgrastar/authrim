import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ar } from '#lib/i18n/messages/ar.js';
import { de } from '#lib/i18n/messages/de.js';
import { en } from '#lib/i18n/messages/en.js';
import { ja } from '#lib/i18n/messages/ja.js';
import { ApiError, errorFromResponse } from './api-error';
import { unsupportedChangeKey } from './unsupported-change';

/** The error the console makes of the API's answer. */
const answer = (status: number, body: Record<string, unknown>) =>
	errorFromResponse(new Response(JSON.stringify(body), { status }));
const refusal = (error_description: unknown) => ({ error: 'invalid_request', error_description });

/** Every `aws_admin_*_unsupported` code in the Admin API's code (comments and tests left out). */
function answeredCodes(): string[] {
	// Tests run with the package as the working directory.
	const source = resolve(process.cwd(), '../ar-management/src');
	const codes = new Set<string>();
	for (const file of readdirSync(source, { recursive: true, encoding: 'utf8' })) {
		if (!file.endsWith('.ts') || file.endsWith('.test.ts') || file.includes('__tests__')) continue;
		const code = readFileSync(join(source, file), 'utf8')
			.replace(/\/\*[\s\S]*?\*\//gu, '')
			.replace(/^\s*\/\/.*$/gmu, '');
		for (const match of code.matchAll(/['"`](aws_admin_[a-z0-9_]+_unsupported)['"`]/gu)) {
			codes.add(match[1]);
		}
	}
	return [...codes].sort();
}

describe('unsupportedChangeKey', () => {
	it('has a message in every language for every such code the Admin API answers with', async () => {
		const codes = answeredCodes();
		expect(codes).toEqual(
			expect.arrayContaining([
				'aws_admin_human_verification_settings_unsupported',
				'aws_admin_user_custom_fields_unsupported',
				'aws_admin_user_email_change_unsupported',
				'aws_admin_user_type_unsupported'
			])
		);
		const keys = new Map<string, string | null>();
		for (const code of codes) {
			keys.set(code, unsupportedChangeKey(await answer(400, refusal(code))));
		}
		expect([...keys].filter(([, key]) => key === null).map(([code]) => code)).toEqual([]);
		// Each says what it is about, in words and not as the code.
		expect(new Set(keys.values()).size).toBe(codes.length);
		for (const messages of [ja, en, de, ar] as Record<string, string>[]) {
			for (const key of keys.values()) {
				expect(messages[key ?? '']).toBeTruthy();
				expect(messages[key ?? '']).not.toMatch(/aws_/u);
			}
		}
	});

	it('leaves every other error alone', async () => {
		const code = 'aws_admin_user_type_unsupported';
		for (const error of [
			await answer(400, refusal('aws_admin_settings_would_stop_sign_in')),
			await answer(400, refusal('constructor')),
			await answer(400, refusal(undefined)),
			await answer(400, { ...refusal(code), error: 'validation_failed' }),
			await answer(403, refusal(code)),
			await answer(500, refusal(code)),
			new ApiError(400, 'invalid_request', code),
			new Error(code),
			undefined
		]) {
			expect(unsupportedChangeKey(error)).toBeNull();
		}
	});
});
