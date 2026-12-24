/**
 * How the all-settings list narrows and opens: which settings a search finds, which groups open
 * on their own, and what a setting shown for reading says.
 */
import type { SettingMeta } from '@authrim/ar-lib-core/utils/settings-manager';
import { i18n } from '#lib/i18n/i18n.svelte.js';
import { formatSetting } from '#lib/settings/setting-format.js';
import type { ListedSetting, SettingHandling } from '#lib/settings/all-settings.js';
import type { Entry, Loaded } from '#lib/settings/settings-model.js';
import { fieldOf, type Values } from '#lib/settings/settings-model.js';
import { sameValue } from '#lib/ui/save/draft.svelte.js';

/** Settings drawn by opening groups for a search; past this, groups stay closed. */
export const AUTO_OPEN_LIMIT = 40;
/** Fields drawn at a time in one group (each is a form control; all of them at once is slow). */
export const FIELDS_AT_A_TIME = 30;

const normal = (text: string) => text.normalize('NFKC').toLowerCase();

/** Every word of the query is somewhere in the setting's texts. */
export function matchesQuery(texts: readonly (string | undefined)[], query: string): boolean {
	const haystack = normal(texts.filter(Boolean).join('\n'));
	return normal(query)
		.split(/\s+/)
		.every((word) => haystack.includes(word));
}

/** The groups a search opens: from the top, while what they hold stays within the limit. */
export function groupsToOpen(
	groups: readonly { id: string; size: number }[],
	limit: number = AUTO_OPEN_LIMIT
): Set<string> {
	const open = new Set<string>();
	let drawn = 0;
	for (const { id, size } of groups) {
		drawn += size;
		if (drawn > limit && open.size > 0) break;
		open.add(id);
	}
	return open;
}

export function isChanged(key: string, values: Values, saved: Values): boolean {
	const field = fieldOf(key);
	return !sameValue(values[field], saved[field]);
}

/**
 * How the list offers a setting now. One that its page shows once set is changed there from the
 * save that sets it; an edit not saved yet stays in the list.
 */
export function handlingNow(
	{ key, handling, pageOnceSet }: Pick<ListedSetting, 'key' | 'handling' | 'pageOnceSet'>,
	values: Values,
	saved: Values
): SettingHandling {
	return pageOnceSet && saved[fieldOf(key)]?.here && !isChanged(key, values, saved)
		? 'page'
		: handling;
}

/** Where a value shown for reading comes from. */
export type ReadSource = 'tenant' | 'platform' | 'deployment' | 'builtIn';

const SOURCES: Readonly<Record<string, ReadSource>> = {
	kv: 'tenant',
	tenant: 'tenant',
	platform: 'platform',
	env: 'deployment'
};

/**
 * The value that applies and where it comes from. For the settings of a Default profile the API
 * adds what holds once the platform's rules are counted in (`default_profile.effective`): the
 * platform may set the tenant's own value aside.
 */
export function effectiveOf(
	key: string,
	category: string,
	loaded: Loaded,
	entry: Entry
): { value: unknown; source: ReadSource } {
	const result = loaded[category] as
		| (NonNullable<Loaded[string]> & {
				default_profile?: { effective?: Record<string, { value: unknown; source: string }> };
		  })
		| undefined;
	const layered = result?.default_profile?.effective?.[key];
	if (layered) return { value: layered.value, source: SOURCES[layered.source] ?? 'builtIn' };
	return { value: entry.v, source: SOURCES[result?.sources[key] ?? 'default'] ?? 'builtIn' };
}

/** Long values (an image as text, a list of blocks) are cut: this is a list, not their editor. */
export function shorten(text: string, max = 160): string {
	const characters = [...text];
	return characters.length > max ? `${characters.slice(0, max).join('')}…` : text;
}

/** A value for reading. A language code reads as its name, in the console's language. */
export function readValue(key: string, meta: SettingMeta, value: unknown): string {
	if (key === 'login-ui.default_locale' && typeof value === 'string') {
		return new Intl.DisplayNames([i18n.locale], { type: 'language' }).of(value) ?? value;
	}
	return shorten(formatSetting(key, meta, value));
}
