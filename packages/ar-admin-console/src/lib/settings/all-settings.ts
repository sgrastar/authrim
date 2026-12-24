/**
 * Every setting a tenant has, with its place in the console: what the all-settings list
 * (Settings → Behavior) shows. Built from the placement of the built pages (`placement.ts`) and
 * the draft of the rest (`inventory.ts`), so a setting the API adds appears once it has a place.
 *
 * Each setting is listed under the console page it belongs to, and changed in one place only:
 *   here     — no built page offers it: changed in the list. A `search` setting of a built page
 *              is on that page while it is set, so then it is changed there (`pageOnceSet`)
 *   page     — a built page changes it: shown, with the way to that page
 *   platform — set for the whole deployment: shown to admins who may see platform settings
 *   manual   — structured data no field can edit yet: shown only
 */
import {
	ALL_CATEGORY_META,
	CATEGORY_SCOPE_CONFIG,
	type CategoryName
} from '@authrim/ar-lib-core/types/settings/catalog';
import { LOGIN_UI_THEME_KEYS } from '@authrim/ar-lib-core/types/settings/login-ui';
import type { SettingMeta } from '@authrim/ar-lib-core/utils/settings-manager';
import { settingsLevel, type AdminAccess } from '#lib/access/access.js';
import { OIDC_DEFAULT_SET_KEY } from '#lib/api/identity-mapping.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';
import { PROFILE_METHOD_KEYS } from '#lib/pages/authentication/authentication-method-fields.js';
import { SESSION_PROFILE_KEYS } from '#lib/pages/authentication/session-profile-fields.js';
import { KEYS as LOGIN_UI_PAGE_KEYS } from '#lib/pages/customization/login-ui-languages.js';
import { PLATFORM_AREAS, TENANT_AREAS } from '#lib/shell/nav-data.js';
import type { NavItem, ScopeKind } from '#lib/shell/nav-types.js';
import { DRAFT } from './inventory';
import { categoryOf, SETTINGS_PAGES, type SettingsPageDef } from './placement';

export type SettingHandling = 'here' | 'page' | 'platform' | 'manual';

export interface ListedSetting {
	key: string;
	category: CategoryName;
	/** `<area>/<item>` of the page it is listed under. */
	page: string;
	handling: SettingHandling;
	/** A built page shows it, so the list can lead there. */
	onPage: boolean;
	/** Changed in the list only until it is set: from then on its built page shows it. */
	pageOnceSet?: boolean;
	decimal?: boolean;
}

export interface SettingsListGroup {
	/** `<area>/<item>`. */
	id: string;
	kind: ScopeKind;
	/** Header category of the page. */
	area: string;
	areaLabel: MessageKey;
	label: MessageKey;
	/** The navigation item; absent for a page the navigation does not have yet. */
	item?: NavItem;
	settings: ListedSetting[];
}

/**
 * Settings that a page with its own UI changes, by page. The Settings API placement does not
 * know these pages, so they are named here, from the lists of keys the pages themselves use.
 */
const DEDICATED_PAGES: Readonly<Record<string, readonly string[]>> = {
	'authentication/session-profiles': SESSION_PROFILE_KEYS,
	'authentication/methods': PROFILE_METHOD_KEYS,
	'customization/branding': LOGIN_UI_THEME_KEYS,
	// The lite mode has its own route; the settings PATCH refuses it.
	'customization/login-ui': [...Object.values(LOGIN_UI_PAGE_KEYS), 'login-ui.lite_mode'],
	'access/mapping-sets': [OIDC_DEFAULT_SET_KEY]
};

const DEDICATED_PAGE_OF: ReadonlyMap<string, string> = new Map(
	Object.entries(DEDICATED_PAGES).flatMap(([page, keys]) => keys.map((key) => [key, page] as const))
);

/** Pages the draft proposes that the navigation does not have yet. */
const PROPOSED_LABELS: Readonly<Record<string, MessageKey>> = {
	'monitoring/diagnostics': 'allset.page.diagnostics',
	'monitoring/destinations': 'allset.page.destinations'
};

/** Text whose default is written as JSON but which also takes a comma-separated list. */
const PLAIN_LISTS: ReadonlySet<string> = new Set(['security.trusted_redirect_origins']);

const metaOf = (key: string): SettingMeta =>
	ALL_CATEGORY_META[categoryOf(key)].settings[key] as SettingMeta;

/**
 * Structured data no settings field can edit: a JSON list (the JSON field takes an object), or
 * JSON kept as text (typing it into a one-line text field invites mistakes).
 */
export function needsOwnEditor(key: string): boolean {
	if (PLAIN_LISTS.has(key)) return false;
	const { type, default: value } = metaOf(key);
	if (type === 'json') return value === null || typeof value !== 'object' || Array.isArray(value);
	return type === 'string' && typeof value === 'string' && /^\s*[[{]/.test(value);
}

function listed(
	key: string,
	page: string,
	options: { built: boolean; platform: boolean; pageOnceSet?: boolean; decimal?: boolean }
): ListedSetting | null {
	const category = categoryOf(key);
	const meta = metaOf(key);
	if (!CATEGORY_SCOPE_CONFIG[category].allowedScopes.includes('tenant')) return null;
	if (meta.visibility === 'internal') return null;
	const dedicated = DEDICATED_PAGE_OF.get(key);
	const handling: SettingHandling =
		options.platform || (meta.scopes && !meta.scopes.includes('tenant'))
			? 'platform'
			: options.built || dedicated
				? 'page'
				: needsOwnEditor(key)
					? 'manual'
					: 'here';
	return {
		key,
		category,
		page: dedicated ?? page,
		handling,
		onPage: options.built || dedicated !== undefined,
		...(options.pageOnceSet && handling === 'here' ? { pageOnceSet: true } : {}),
		...(options.decimal ? { decimal: true } : {})
	};
}

/** Every setting of the tenant that is not hidden, in placement order. */
export const LISTED_SETTINGS: readonly ListedSetting[] = [
	...SETTINGS_PAGES.flatMap((page) =>
		page.sections.flatMap((section) =>
			section.settings
				.filter((setting) => setting.depth !== 'hidden')
				.map((setting) =>
					listed(setting.key, page.nav, {
						// A `search` setting is on its page only while it is set; until then the list offers it.
						built: setting.depth !== 'search',
						pageOnceSet: setting.depth === 'search',
						platform: section.level === 'platform',
						decimal: setting.decimal
					})
				)
		)
	),
	...DRAFT.filter((entry) => entry.depth !== 'hidden').map((entry) =>
		listed(entry.key, entry.page, { built: false, platform: entry.page.startsWith('plat-') })
	)
].filter((setting) => setting !== null);

const AREAS = [
	...TENANT_AREAS.map((area) => ({ area, kind: 'tenant' as const })),
	...PLATFORM_AREAS.map((area) => ({ area, kind: 'platform' as const }))
];

/** The settings by the page they belong to, pages in the order of the navigation. */
export function groupByPage(settings: readonly ListedSetting[]): SettingsListGroup[] {
	const byPage = new Map<string, ListedSetting[]>();
	for (const setting of settings) {
		byPage.set(setting.page, [...(byPage.get(setting.page) ?? []), setting]);
	}
	return AREAS.flatMap(({ area, kind }) => {
		const ids = [
			...area.children.map((item) => `${area.id}/${item.id}`),
			...Object.keys(PROPOSED_LABELS).filter((id) => id.startsWith(`${area.id}/`))
		];
		return [...new Set(ids)].flatMap((id): SettingsListGroup[] => {
			const own = byPage.get(id);
			if (!own) return [];
			const item = area.children.find((child) => `${area.id}/${child.id}` === id);
			return [
				{
					id,
					kind,
					area: area.id,
					areaLabel: area.label,
					label: item?.label ?? PROPOSED_LABELS[id],
					item,
					settings: own
				}
			];
		});
	});
}

/** What this admin's list holds: the deployment's own settings only for those who may see them. */
export function settingsListFor(access: AdminAccess): SettingsListGroup[] {
	return groupByPage(
		LISTED_SETTINGS.filter(
			(setting) =>
				settingsLevel(access, setting.category, 'tenant') !== 'none' &&
				(setting.handling !== 'platform' ||
					settingsLevel(access, setting.category, 'platform') !== 'none')
		)
	);
}

/** The list as a settings page, so SettingsPage loads and saves it like any other. */
export function settingsListPage(groups: readonly SettingsListGroup[]): SettingsPageDef {
	return {
		id: 'tenant-config',
		nav: 'settings/tenant-config',
		title: 'nav.set.tenantConfig',
		sections: groups.map((group) => ({
			id: group.id,
			title: group.label,
			settings: group.settings.map(({ key, decimal }) => ({ key, depth: 'primary', decimal }))
		}))
	};
}
