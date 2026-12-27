/**
 * A setting's value as people read it ("1 day", "On", "Write it to the log"), for read-only
 * pages and for "Default: …" lines. Durations take the largest unit that shows a whole number.
 */
import type { SettingMeta } from '@authrim/ar-lib-core/utils/settings-manager';
import { i18n, t } from '#lib/i18n/i18n.svelte.js';
import { formatNumber } from '#lib/ui/format.js';
import { settingText } from './setting-text';
import { parseDiscoveryMethods } from '#lib/pages/tenant-discovery/resolution-preview.js';

const UNITS = [
	{ unit: 'day', ms: 86_400_000 },
	{ unit: 'hour', ms: 3_600_000 },
	{ unit: 'minute', ms: 60_000 },
	{ unit: 'second', ms: 1000 },
	{ unit: 'millisecond', ms: 1 }
] as const;

/** Milliseconds of a duration setting's value. */
export function durationMs(meta: SettingMeta, value: number): number {
	return meta.unit === 'ms' ? value : value * 1000;
}

export function formatDuration(ms: number, locale: string): string {
	const { unit, ms: size } = UNITS.find((u) => ms !== 0 && ms % u.ms === 0) ?? UNITS[3];
	return new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'long' }).format(
		ms / size
	);
}

function isEmptyObject(value: unknown): boolean {
	return (
		typeof value === 'object' &&
		value !== null &&
		!Array.isArray(value) &&
		Object.keys(value).length === 0
	);
}

export function formatSetting(key: string, meta: SettingMeta, value: unknown): string {
	const locale = i18n.locale;
	if (value === null || value === undefined || value === '') return t('settings.value.empty');
	// The allowed second-factor kinds read as the names people know, not as the stored labels.
	if (key === 'security.admin_second_factor_allowed_kinds' && Array.isArray(value)) {
		return value
			.map((kind) => (kind === 'totp' ? t('set.kind.totp') : t('set.kind.hardware')))
			.join(', ');
	}
	// The roles two-person approval applies to: `*` is every role.
	if (key === 'security.admin_step_up_l3_applies_to_roles' && Array.isArray(value)) {
		if (value.includes('*')) return t('set.roles.all');
		return value.length === 0 ? t('set.roles.none') : value.join(', ');
	}
	// So do the ways an admin can sign in.
	if (key === 'security.admin_sign_in_methods' && Array.isArray(value)) {
		return value
			.map((method) => (method === 'vc' ? t('set.method.vc') : t('set.method.passkey')))
			.join(', ');
	}
	// The ways of finding a tenant are a JSON list in a string: read as their names.
	if (key === 'login-entry.discovery_methods' && typeof value === 'string') {
		const methods = parseDiscoveryMethods(value);
		return methods.length === 0
			? t('settings.value.empty')
			: methods.map((method) => t(`td.method.${method}`)).join(', ');
	}
	// An empty map (no operation raised, say) reads as nothing set, not as `{}`.
	if (meta.type === 'json' && isEmptyObject(value)) return t('settings.value.empty');
	switch (meta.type) {
		case 'duration':
			return typeof value === 'number'
				? formatDuration(durationMs(meta, value), locale)
				: String(value);
		case 'number':
			return typeof value === 'number' ? formatNumber(value, locale) : String(value);
		case 'boolean':
			return value === true ? t('settings.value.on') : t('settings.value.off');
		case 'enum':
			return typeof value === 'string' ? t(settingText(key).choice(value)) : String(value);
		default:
			return typeof value === 'string' ? value : JSON.stringify(value);
	}
}
