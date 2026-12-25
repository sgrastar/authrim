import { hasPermission, isCapabilityDisabled, type AdminAccess } from '#lib/access/access.js';
import { ApiError, ReleasePausedError } from '#lib/api/api-error.js';
import {
	DirectoryConfigChangedError,
	type DirectoryConfig,
	type DirectoryConnector,
	type DirectoryHealth
} from '#lib/api/directory-auth.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';

export interface DirectoryAuthAccess {
	/** See the page (`admin:directory_auth:read`). */
	read: boolean;
	/** Switch off, remove a connector, decide on waiting users (`admin:directory_auth:write`). */
	write: boolean;
	/** Also add, edit, switch on, issue secrets, check: needs the capability as well. */
	extend: boolean;
	/** The platform has turned `directory_connectors` off for tenants. */
	capabilityOff: boolean;
}

export function directoryAuthAccess(access: AdminAccess | null): DirectoryAuthAccess {
	const read = access !== null && hasPermission(access, 'admin:directory_auth:read');
	const write = read && hasPermission(access!, 'admin:directory_auth:write');
	const capabilityOff = access !== null && isCapabilityDisabled(access, 'directory_connectors');
	return { read, write, extend: write && !capabilityOff, capabilityOff };
}

/** What the save bar saves; the connectors are saved from their own dialogs. */
export type DirectoryBehaviour = Pick<
	DirectoryConfig,
	'enabled' | 'default_connector_id' | 'auto_provision'
>;

const hasConnector = (config: DirectoryConfig, id: string) =>
	config.connectors.some((c) => c.id === id);

/** What the form shows; a stored default that names no connector reads as "none" (''). */
export const behaviourOf = (config: DirectoryConfig): DirectoryBehaviour => ({
	enabled: config.enabled,
	default_connector_id: hasConnector(config, config.default_connector_id)
		? config.default_connector_id
		: '',
	auto_provision: config.auto_provision
});

/** The document with the form's values; the API takes no empty default, so "none" keeps its own. */
export const withBehaviour = (
	config: DirectoryConfig,
	behaviour: DirectoryBehaviour
): DirectoryConfig => ({
	...config,
	...behaviour,
	default_connector_id: behaviour.default_connector_id || config.default_connector_id
});

/** What is typed but not saved, carried over to settings that were just saved from a dialog. */
export function keepTyped(
	before: DirectoryBehaviour,
	typed: DirectoryBehaviour,
	saved: DirectoryConfig
): DirectoryBehaviour {
	const next = behaviourOf(saved);
	if (typed.enabled !== before.enabled) next.enabled = typed.enabled;
	if (typed.auto_provision !== before.auto_provision) next.auto_provision = typed.auto_provision;
	if (
		typed.default_connector_id !== before.default_connector_id &&
		hasConnector(saved, typed.default_connector_id)
	) {
		next.default_connector_id = typed.default_connector_id;
	}
	return next;
}

/** Sign-in cannot be on without a default connector that exists (the API refuses it). */
export const needsDefault = (
	behaviour: DirectoryBehaviour,
	connectors: readonly DirectoryConnector[]
): boolean => behaviour.enabled && !connectors.some((c) => c.id === behaviour.default_connector_id);

/** The document with a connector added or replaced; the first usable one becomes the default. */
export function withConnector(
	config: DirectoryConfig,
	connector: DirectoryConnector
): DirectoryConfig {
	const known = config.connectors.some((c) => c.id === connector.id);
	const connectors = known
		? config.connectors.map((c) => (c.id === connector.id ? connector : c))
		: [...config.connectors, connector];
	const hasDefault = connectors.some((c) => c.id === config.default_connector_id);
	return {
		...config,
		connectors,
		default_connector_id: hasDefault ? config.default_connector_id : connector.id
	};
}

export const withoutConnector = (config: DirectoryConfig, id: string): DirectoryConfig => ({
	...config,
	connectors: config.connectors.filter((c) => c.id !== id)
});

export const MAX_CONNECTORS = 20;

/** A relay connector needs a key ID before its first secret is issued; issuing replaces it. */
export const UNISSUED_KEY_ID = 'not-issued';

export type SecretState = 'environment' | 'managed' | 'unissued';

export function secretStateOf(connector: DirectoryConnector): SecretState {
	if (!connector.secret_ref.startsWith('managed:')) return 'environment';
	return connector.key_id === UNISSUED_KEY_ID ? 'unissued' : 'managed';
}

export type HealthState = 'ok' | 'notConnected' | 'unhealthy' | 'unreachable';

/** The relay answers "ok" for itself: only a signed-in connection says the connector is there. */
export function healthState(connector: DirectoryConnector, health: DirectoryHealth): HealthState {
	if (!health.ok) return health.status === null ? 'unreachable' : 'unhealthy';
	if (connector.transport === 'relay' && !health.connections) return 'notConnected';
	return 'ok';
}

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

const BY_CODE: Readonly<Record<string, MessageKey>> = {
	lite_mode_unsupported: 'da.error.lite',
	lite_mode_change_in_progress: 'da.error.liteBusy',
	directory_connector_not_found: 'da.error.connectorGone',
	directory_pending_user_not_found: 'da.error.pendingDecided',
	directory_pending_user_not_pending: 'da.error.pendingDecided',
	directory_pending_link_user_not_found: 'da.error.userNotFound',
	directory_identity_link_conflict: 'da.error.linkConflict'
};

export function directoryRefusal(error: unknown, t: Translate): string {
	if (error instanceof DirectoryConfigChangedError) return t('da.error.changed');
	if (error instanceof ReleasePausedError) return t('common.releasePaused');
	if (!(error instanceof ApiError)) return t('da.error.generic');
	if (error.capabilityDisabled) return t('da.error.capabilityOff');
	// A 409 always carries the code `conflict`; what the API said is in the body.
	const code = String(error.body.error ?? '');
	if (code === 'invalid_directory_connector_config') {
		return t('da.error.config', { reason: error.message });
	}
	if (Object.hasOwn(BY_CODE, code)) return t(BY_CODE[code]);
	if (error.status === 400) return t('da.error.invalid');
	if (error.status === 403) return t('da.error.forbidden');
	return t('da.error.generic');
}
