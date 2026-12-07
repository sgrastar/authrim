import { describe, expect, it } from 'vitest';
import { tIn } from './i18n.svelte';
import { ar } from './messages/ar';
import { de } from './messages/de';
import { en } from './messages/en';
import { ja } from './messages/ja';

const locales = { en, de, ar };

describe('message catalogs', () => {
	it('provide every source key in every locale, with no extras', () => {
		const source = Object.keys(ja).sort();
		for (const [name, catalog] of Object.entries(locales)) {
			expect(Object.keys(catalog).sort(), name).toEqual(source);
		}
	});

	it('keep the same placeholders as the source text', () => {
		const placeholders = (value: string) => (value.match(/\{\w+\}/g) ?? []).sort();
		for (const [key, value] of Object.entries(ja)) {
			for (const [name, catalog] of Object.entries(locales)) {
				expect(placeholders(catalog[key as keyof typeof ja]), `${name}:${key}`).toEqual(
					placeholders(value)
				);
			}
		}
	});

	it('contain plain text only (messages are never rendered as HTML)', () => {
		for (const catalog of [ja, en, de, ar]) {
			for (const value of Object.values(catalog)) {
				expect(value).not.toMatch(/<[a-z/]/i);
			}
		}
	});

	it('localizes the previously untranslated service flow, access, team and notice screens', () => {
		const keys = [
			'sf.wizard.title',
			'sf.wizard.description',
			'tm.page.desc',
			'eur.page.desc',
			'nt.page.desc',
			'notify.short.critical'
		] as const;
		for (const key of keys) {
			expect(ar[key], `ar:${key}`).not.toBe(en[key]);
			expect(ar[key], `ar:${key}`).toMatch(/[\u0600-\u06ff]/);
			expect(de[key], `de:${key}`).not.toBe(en[key]);
		}
	});

	it('preserves technical literals in authorization and identity help text', () => {
		const examples = {
			'az.grant.scopeResourceHint': ['documents:42'],
			'acc.form.permissionHint': ['resource:action', 'documents:read'],
			'acc.form.rebacObjectHint': ['type:id', 'document:42'],
			'acc.form.rebacRelationHint': ['viewer'],
			'rb.expr.tuplesetHint': ['parent'],
			'rb.expr.computedHint': ['viewer'],
			'tg.tenant.issuerHint': ['iss'],
			'cs.hint.subjectType': ['sub'],
			'sf.error.entityId': ['https://', 'urn:']
		} as const;
		for (const [key, literals] of Object.entries(examples)) {
			for (const [name, catalog] of Object.entries(locales)) {
				for (const literal of literals) {
					expect(catalog[key as keyof typeof ja], `${name}:${key}:${literal}`).toContain(literal);
				}
			}
		}
	});

	it('translates into a given locale regardless of the console language', () => {
		expect(tIn('ja', 'th.screen.signIn')).toBe(ja['th.screen.signIn']);
		expect(tIn('en', 'th.screen.signIn')).toBe(en['th.screen.signIn']);
		expect(tIn('ja', 'th.screen.signIn')).not.toBe(tIn('en', 'th.screen.signIn'));
	});
});
