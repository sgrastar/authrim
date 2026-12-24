import { describe, expect, it } from 'vitest';
import { persona } from '#lib/access/personas.js';
import { ApiError, ConflictError } from '#lib/api/api-error.js';
import { samplePlugins } from '#lib/api/fake/plugins-fake.js';
import { t } from '#lib/i18n/i18n.svelte.js';
import { changesOf, draftOf, fieldsOf, problemsOf } from './plugin-config-model';
import { heldBack, pluginAccess, pluginRefusal, roleOf, stateOf } from './plugin-model';

const plugin = (id: string) => samplePlugins().find((candidate) => candidate.id === id)!;

function form(id: string) {
	const source = plugin(id);
	const fields = fieldsOf(source);
	const saved = draftOf(fields, source);
	const draft = structuredClone(saved);
	const idOf = (key: string) => fields.find((field) => field.key === key)!.id;
	return {
		fields,
		saved,
		draft,
		set: (key: string, value: string | number | null) => (draft.values[idOf(key)] = value),
		problem: (key: string) =>
			problemsOf(fields, saved, draft, source.kind === 'external')[idOf(key)],
		changes: () => changesOf(fields, saved, draft)
	};
}

describe('plugin configuration form', () => {
	it('reads the kinds from the schema and leaves out a setting with one possible value', () => {
		expect(
			form('human-verification-google-recaptcha').fields.map((field) => [field.key, field.kind])
		).toEqual([
			['siteKey', 'text'],
			['secretKey', 'secret'],
			['widgetMode', 'choice'],
			['scoreThreshold', 'number']
		]);
	});

	it('sends only what changed, and never a secret left empty', () => {
		const it = form('notifier-resend');
		expect(it.changes()).toEqual({});
		expect(it.problem('apiKey')).toBeUndefined();
		it.set('fromName', 'Example');
		expect(it.changes()).toEqual({ fromName: 'Example' });
		it.set('apiKey', 'new');
		expect(it.changes()).toEqual({ apiKey: 'new', fromName: 'Example' });
	});

	it('needs a required secret only while none is set', () => {
		const it = form('human-verification-google-recaptcha');
		expect(it.problem('secretKey')).toBe('required');
		it.set('secretKey', '  ');
		expect(it.problem('secretKey')).toBe('blank');
	});

	it('does not empty what the API cannot unset', () => {
		const it = form('notifier-resend');
		it.set('defaultFrom', '');
		expect(it.problem('defaultFrom')).toBe('required');
		it.set('timeoutMs', null);
		expect(it.problem('timeoutMs')).toBe('cannotClear');
		it.set('replyTo', 'nobody');
		expect(it.problem('replyTo')).toBe('email');
	});

	it('asks for every set credential of an external plugin once one is entered', () => {
		const it = form('visitor-badges');
		expect(it.problem('webhookKey')).toBeUndefined();
		it.set('printerKey', 'new');
		expect(it.problem('webhookKey')).toBe('reenter');
		it.set('webhookKey', 'new too');
		expect(it.problem('webhookKey')).toBeUndefined();
	});
});

describe('plugin pages', () => {
	it('lets the viewer read and the tenant administrator write', () => {
		expect(pluginAccess(persona('viewer').access)).toMatchObject({ read: true, write: false });
		expect(pluginAccess(persona('tenant').access)).toMatchObject({ read: true, write: true });
	});

	it('holds back what the platform turned off', () => {
		const off = { read: true, write: true, externalOff: true, emailOff: true };
		expect(heldBack(plugin('visitor-badges'), off)).toBe('external');
		expect(heldBack(plugin('notifier-resend'), off)).toBe('email');
		expect(heldBack(plugin('human-verification-hcaptcha'), off)).toBeNull();
	});

	it('says what a plugin is for and how it stands', () => {
		expect(samplePlugins().map(roleOf)).toEqual(['email', 'human', 'human', 'external']);
		expect(samplePlugins().map(stateOf)).toEqual(['on', 'needsConfig', 'on', 'off']);
		expect(stateOf({ ...plugin('visitor-badges'), enabled: true, executionAllowed: false })).toBe(
			'notAllowed'
		);
	});

	it('names the settings that use a provider, and never repeats the API text', () => {
		const inUse = new ConflictError('x', {
			error: 'human_verification_provider_in_use',
			settings: ['authentication-methods.human_verification.login_enabled']
		});
		expect(pluginRefusal(inUse, t)).toContain(
			t('set.k.authentication-methods.human_verification.login_enabled')
		);
		const typed = new ApiError(400, 'invalid_request', 'apiKey "typed-value" is invalid');
		expect(pluginRefusal(typed, t)).toBe(t('pl.error.invalid'));
	});
});
