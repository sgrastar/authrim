/** What the plugin pages say about a plugin, who may change it, and why a change was refused. */
import { hasPermission, isCapabilityDisabled, type AdminAccess } from '#lib/access/access.js';
import { StepUpCancelledError } from '#lib/api/admin-step-up.js';
import { ApiError, ReleasePausedError } from '#lib/api/api-error.js';
import type { PluginSummary } from '#lib/api/plugins.js';
import { hasMessage, type MessageKey } from '#lib/i18n/i18n.svelte.js';
import { settingText } from '#lib/settings/setting-text.js';

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

/** As the Admin API checks it. */
export interface PluginAccess {
	/** See the plugins and their settings (`admin:settings:read`). */
	read: boolean;
	/** Configure, turn on and off (`admin:settings:write`, with read). */
	write: boolean;
	/** The platform turned external plugins off for tenants. */
	externalOff: boolean;
	/** The platform keeps the choice of email provider to itself. */
	emailOff: boolean;
}

export function pluginAccess(access: AdminAccess): PluginAccess {
	const read = hasPermission(access, 'admin:settings:read');
	return {
		read,
		write: read && hasPermission(access, 'admin:settings:write'),
		externalOff: isCapabilityDisabled(access, 'external_plugins'),
		emailOff: isCapabilityDisabled(access, 'email_provider_config')
	};
}

export type PluginRole = 'email' | 'console' | 'human' | 'external' | 'other';

/** What a plugin is for, which decides what turning it off stops. */
export function roleOf(plugin: Pick<PluginSummary, 'id' | 'kind' | 'capabilities'>): PluginRole {
	if (plugin.kind === 'external') return 'external';
	if (plugin.id === 'notifier-console') return 'console';
	if (plugin.capabilities.includes('notifier.email')) return 'email';
	if (plugin.capabilities.some((name) => name.startsWith('human_verification.'))) return 'human';
	return 'other';
}

/** The platform holds this plugin's configuration back: turning it on and configuring are refused. */
export function heldBack(plugin: PluginSummary, access: PluginAccess): 'external' | 'email' | null {
	if (plugin.kind === 'external') return access.externalOff ? 'external' : null;
	return plugin.id.startsWith('notifier-') && access.emailOff ? 'email' : null;
}

const own = (key: string): MessageKey | null => (hasMessage(key) ? key : null);

/** The console's words for a built-in plugin; an external one is described by itself. */
export function descriptionOf(plugin: PluginSummary, t: Translate): string {
	if (plugin.kind === 'external') return plugin.description || t('pl.external.desc');
	const key = own(`pl.desc.${plugin.id}`);
	return key ? t(key) : plugin.description;
}

export function capabilityLabel(capability: string, t: Translate): string {
	const key = own(
		`pl.cap.${capability.split('.')[0] === 'human_verification' ? 'human' : capability}`
	);
	return key ? t(key) : capability;
}

export function fieldLabel(kind: PluginSummary['kind'], key: string, t: Translate): string {
	const message = kind === 'builtin' ? own(`pl.field.${key}`) : null;
	return message ? t(message) : key;
}

/** The explanation of a field: the console's, else the schema's (English). */
export function fieldInfo(
	kind: PluginSummary['kind'],
	key: string,
	description: string,
	t: Translate
): string | undefined {
	if (kind === 'external') return undefined;
	const info = own(`pl.field.${key}.info`);
	if (info) return t(info);
	return own(`pl.field.${key}`) ? undefined : description || undefined;
}

export function choiceLabel(choice: string, t: Translate): string {
	const key = own(`pl.choice.${choice}`);
	return key ? t(key) : choice;
}

export type PluginState = 'on' | 'off' | 'needsConfig' | 'preparing' | 'blocked' | 'notAllowed';

export function stateOf(plugin: PluginSummary): PluginState {
	if (plugin.provisioning?.kind === 'provisioning')
		return plugin.provisioning.state === 'blocked' ? 'blocked' : 'preparing';
	if (plugin.enabled && plugin.executionAllowed === false) return 'notAllowed';
	if (!plugin.configured) return 'needsConfig';
	return plugin.enabled ? 'on' : 'off';
}

export const STATE_BADGE: Record<
	PluginState,
	{ tone: 'neutral' | 'success' | 'warning' | 'danger' | 'info'; label: MessageKey }
> = {
	on: { tone: 'success', label: 'pl.state.on' },
	off: { tone: 'neutral', label: 'pl.state.off' },
	needsConfig: { tone: 'warning', label: 'pl.state.needsConfig' },
	preparing: { tone: 'info', label: 'pl.state.preparing' },
	blocked: { tone: 'danger', label: 'pl.state.blocked' },
	notAllowed: { tone: 'warning', label: 'pl.state.notAllowed' }
};

/**
 * Why a change was refused, in the console's words. The API's own text is never shown: it is
 * English, and a configuration refusal could repeat what was typed.
 */
export function pluginRefusal(error: unknown, t: Translate): string {
	if (error instanceof StepUpCancelledError) return t('pl.error.cancelled');
	if (error instanceof ReleasePausedError) return t('common.releasePaused');
	if (!(error instanceof ApiError)) return t('pl.error.generic');
	if (error.capabilityDisabled) return t('pl.error.capabilityOff');
	if (error.body.error === 'external_plugin_execution_not_allowed') return t('pl.error.notAllowed');
	if (error.body.error === 'human_verification_provider_in_use') {
		const settings = Array.isArray(error.body.settings) ? error.body.settings : [];
		const names = settings
			.map((key) => settingText(String(key)).label)
			.filter((key) => hasMessage(key))
			.map((key) => t(key));
		return names.length > 0
			? t('pl.error.inUse', { settings: names.join(' / ') })
			: t('pl.error.inUseUnnamed');
	}
	if (error.status === 400) return t('pl.error.invalid');
	if (error.status === 403) return t('pl.error.forbidden');
	if (error.status === 404) return t('pl.error.gone');
	if (error.status === 503) return t('pl.error.unavailable');
	return t('pl.error.generic');
}
