import { Draft } from '#lib/ui/save/draft.svelte.js';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { emptyAnswers, callbackOrigins } from './connection-model';
import { rpCreateInput } from './connection-creation';
import { basicSettingsAnswers, clientBasicUpdate } from './connection-basic-settings';
import type { ClientDetail } from '#lib/api/clients.js';
import { t } from '#lib/i18n/i18n.svelte.js';
import RpSteps from './RpSteps.svelte';

afterEach(cleanup);
const detail: ClientDetail = {
	id: 'app',
	name: 'App',
	enabled: false,
	redirectUris: ['https://app.example.com/callback'],
	enableBlockers: [],
	applicationType: 'spa',
	authMethod: 'none',
	pkce: true,
	updatedAt: 1
};
const resources = () => ({
	kind: 'rp' as const,
	detail,
	client: {
		get: async () => detail,
		updateBasics: async () => detail,
		setEnabled: async () => detail
	}
});

describe('RP related origin settings', () => {
	it.each([false, true])(
		'is off by default and pre-fills callback origins on opt-in (editing=%s)',
		async (editing) => {
			const form = new Draft(emptyAnswers(true)).value.rp;
			form.redirectUris = [
				'https://app.example.com/callback',
				'https://app.example.com/other',
				'https://app.example.com:8443/callback'
			];
			const view = render(RpSteps, { step: 'rp-redirect', form, live: true, editing });
			const checkbox = view.getByRole('checkbox');
			expect(checkbox).not.toBeChecked();
			expect(view.queryByText(t('sf.rp.relatedDomains'))).toBeNull();
			await fireEvent.click(checkbox);
			expect(view.getByDisplayValue('https://app.example.com')).toBeVisible();
			expect(view.getByDisplayValue('https://app.example.com:8443')).toBeVisible();
			await fireEvent.click(checkbox);
			expect(view.queryByText(t('sf.rp.relatedDomains'))).toBeNull();
		}
	);
	it('creates opt-ins only when explicitly enabled and normalizes editable domains', () => {
		const form = new Draft(emptyAnswers(true)).value.rp;
		form.name = 'App';
		expect(rpCreateInput(form)).not.toHaveProperty('webauthn_related_origins');
		form.relatedOriginsEnabled = true;
		form.relatedOrigins = ['rp.example.com'];
		expect(rpCreateInput(form).webauthn_related_origins).toEqual(['https://rp.example.com']);
		form.relatedOrigins = [];
		expect(() => rpCreateInput(form)).toThrow();
	});
	it('reopens saved configuration, changes it, and clears it when switched off', () => {
		const source = { ...detail, relatedOrigins: ['https://rp.example.com'] };
		const answers = basicSettingsAnswers({ ...resources(), detail: source });
		expect(answers.rp.relatedOriginsEnabled).toBe(true);
		expect(clientBasicUpdate(source, answers)).not.toHaveProperty('webauthn_related_origins');
		answers.rp.relatedOriginsEnabled = false;
		expect(clientBasicUpdate(source, answers).webauthn_related_origins).toEqual([]);
	});
	it('never derives a related origin from a native custom scheme', () => {
		expect(callbackOrigins(['com.example.app:/callback', 'https://rp.example.com/path'])).toEqual([
			'https://rp.example.com'
		]);
	});
});
