import {
	ALL_CATEGORY_META,
	CATEGORY_SCOPE_CONFIG
} from '@authrim/ar-lib-core/types/settings/catalog';
import type { SettingMeta } from '@authrim/ar-lib-core/utils/settings-manager';
import { describe, expect, it } from 'vitest';
import type { AdminAccess } from '#lib/access/access.js';
import { hasMessage } from '#lib/i18n/i18n.svelte.js';
import { LISTED_SETTINGS, needsOwnEditor, settingsListFor, settingsListPage } from './all-settings';
import { DRAFT } from './inventory';
import { SETTINGS_PAGES } from './placement';

const EVERYONE: AdminAccess = { platform: true, roles: ['ar_super_admin'], permissions: ['*'] };
const TENANT_ADMIN: AdminAccess = {
	platform: false,
	roles: ['ar_tenant_admin'],
	permissions: ['*']
};

const byHandling = (handling: string) =>
	LISTED_SETTINGS.filter((setting) => setting.handling === handling).map(({ key }) => key);

describe('the all-settings list', () => {
	it('lists every setting a tenant can read once, and no hidden one', () => {
		const hidden = new Set(
			[
				...SETTINGS_PAGES.flatMap((page) => page.sections.flatMap((section) => section.settings)),
				...DRAFT
			]
				.filter((setting) => setting.depth === 'hidden')
				.map((setting) => setting.key)
		);
		const readable = Object.entries(ALL_CATEGORY_META).flatMap(([category, meta]) =>
			CATEGORY_SCOPE_CONFIG[category as keyof typeof CATEGORY_SCOPE_CONFIG].allowedScopes.includes(
				'tenant'
			)
				? Object.entries(meta.settings as Record<string, SettingMeta>)
						.filter(([key, setting]) => !hidden.has(key) && setting.visibility !== 'internal')
						.map(([key]) => key)
				: []
		);
		expect(LISTED_SETTINGS.map(({ key }) => key).sort()).toEqual(readable.sort());
	});

	it('names every setting and every choice', () => {
		const missing = LISTED_SETTINGS.flatMap(({ key, category }) => {
			const meta = ALL_CATEGORY_META[category].settings[key] as SettingMeta;
			// Languages are named by the browser (all-settings-view.ts).
			const choices = key === 'login-ui.default_locale' ? [] : (meta.enum ?? []);
			return [`set.k.${key}`, ...choices.map((choice) => `set.k.${key}.${choice}`)];
		}).filter((message) => !hasMessage(message));
		expect(missing).toEqual([]);
	});

	it('leaves only structured data without a field uneditable', () => {
		expect(byHandling('manual').sort()).toEqual(
			[
				'assurance.ial_assurance_values',
				'assurance.ida_profile',
				'assurance.outbound_acr_mappings',
				'assurance.saml_authn_context_aal',
				'assurance.scope_aal_requirements',
				'assurance.scope_ial_requirements',
				'assurance.upstream_acr_mappings',
				'authentication-methods.external_provider_usage',
				'authentication-methods.external_providers',
				'authentication-methods.totp.requirement_policy',
				'diagnostic-logging.storage_mode.by_client',
				'oauth.response_types_supported',
				'oauth.token_endpoint_auth_methods_supported',
				'tokens.id_jag_allowed_issuers'
			].sort()
		);
		expect(byHandling('here').filter(needsOwnEditor)).toEqual([]);
	});

	it('never edits a setting that a built page edits', () => {
		const built = new Set(
			SETTINGS_PAGES.flatMap((page) =>
				page.sections.flatMap((section) =>
					section.settings.filter((s) => s.depth !== 'search').map((s) => s.key)
				)
			)
		);
		expect(byHandling('here').filter((key) => built.has(key))).toEqual([]);
	});

	it('leaves the search settings of built pages, and only those, to their page once set', () => {
		const search = SETTINGS_PAGES.flatMap((page) =>
			page.sections.flatMap((section) =>
				section.settings.filter((s) => s.depth === 'search').map((s) => s.key)
			)
		);
		expect(LISTED_SETTINGS.filter((setting) => setting.pageOnceSet).map(({ key }) => key)).toEqual(
			byHandling('here').filter((key) => search.includes(key))
		);
		expect(search).toContain('session.backchannel_logout_token_exp');
	});

	it('groups every setting under a page', () => {
		const groups = settingsListFor(EVERYONE);
		expect(groups.flatMap((group) => group.settings)).toHaveLength(LISTED_SETTINGS.length);
		expect(settingsListPage(groups).sections.map((section) => section.id)).toEqual(
			groups.map((group) => group.id)
		);
		for (const group of groups) expect(hasMessage(group.label), group.id).toBe(true);
	});

	it('leaves the platform’s settings out for a tenant admin', () => {
		const settings = settingsListFor(TENANT_ADMIN).flatMap((group) => group.settings);
		expect(settings.length).toBeGreaterThan(0);
		expect(settings.filter((setting) => setting.handling === 'platform')).toEqual([]);
	});
});
