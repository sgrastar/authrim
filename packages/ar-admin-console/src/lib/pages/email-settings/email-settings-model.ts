import { hasPermission, isCapabilityDisabled, type AdminAccess } from '#lib/access/access.js';
import { ApiError } from '#lib/api/api-error.js';
import type { EmailSettings } from '#lib/api/email-settings.js';
import type { PluginSummary } from '#lib/api/plugins.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';

export interface EmailSettingsAccess {
	/** See the page (`admin:settings:read`). */
	read: boolean;
	/** Change the order (`admin:settings:write`, with the capability). */
	write: boolean;
	/** The platform has turned `email_provider_config` off for tenants. */
	capabilityOff: boolean;
}

export function emailSettingsAccess(access: AdminAccess | null): EmailSettingsAccess {
	const read = access !== null && hasPermission(access, 'admin:settings:read');
	const capabilityOff = access !== null && isCapabilityDisabled(access, 'email_provider_config');
	return {
		read,
		write: read && !capabilityOff && hasPermission(access!, 'admin:settings:write'),
		capabilityOff
	};
}

/**
 * The saved order as it can be sent back: only providers that can be chosen, each once. (With no
 * provider to choose, the API answers the stored ids as they are.)
 */
export function chosenOrder(settings: EmailSettings): string[] {
	const known = new Set(settings.providers.map((provider) => provider.id));
	return [...new Set(settings.order)].filter((id) => known.has(id));
}

/** `id` one place earlier (-1) or later (1); unchanged at the ends. */
export function moveProvider(order: readonly string[], id: string, step: -1 | 1): string[] {
	const from = order.indexOf(id);
	const to = from + step;
	const next = [...order];
	if (from < 0 || to < 0 || to >= next.length) return next;
	[next[from], next[to]] = [next[to], next[from]];
	return next;
}

export type UnavailableReason = 'off' | 'missing' | 'other';

export interface UnavailableProvider {
	plugin: PluginSummary;
	reason: UnavailableReason;
}

/** The console's development sender, which the API never offers. */
const HIDDEN = 'notifier-console';

/** The email plugins the settings do not offer, and why. */
export function unavailableProviders(
	plugins: readonly PluginSummary[],
	settings: EmailSettings
): UnavailableProvider[] {
	const offered = new Set(settings.providers.map((provider) => provider.id));
	return plugins
		.filter(
			(plugin) =>
				plugin.capabilities.includes('notifier.email') &&
				plugin.id !== HIDDEN &&
				!offered.has(plugin.id)
		)
		.map((plugin) => ({
			plugin,
			reason: !plugin.configured ? 'missing' : !plugin.enabled ? 'off' : 'other'
		}));
}

export function emailSettingsErrorKey(error: unknown): MessageKey {
	if (error instanceof ApiError) {
		if (error.capabilityDisabled) return 'es.error.capabilityOff';
		if (error.status === 403) return 'es.error.forbidden';
		if (error.code === 'invalid_provider') return 'es.error.invalidProvider';
	}
	return 'es.error.generic';
}
