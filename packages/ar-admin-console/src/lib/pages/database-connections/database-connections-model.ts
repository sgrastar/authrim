import { hasPermission, type AdminAccess } from '#lib/access/access.js';
import { ApiError } from '#lib/api/api-error.js';
import type {
	DatabaseConnection,
	DatabaseConnectionPatch,
	DatabaseProvider
} from '#lib/api/database-connections.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';

export interface DatabaseConnectionsAccess {
	/** See the list. */
	list: boolean;
	/** Open a connection and see what uses it. */
	read: boolean;
	create: boolean;
	update: boolean;
	/** Write a credential (on create, or replacing one). */
	credentials: boolean;
	replaceCredential: boolean;
	test: boolean;
	remove: boolean;
	/** Full permissions: replacing and deleting need no elevation grant. */
	unrestricted: boolean;
}

/**
 * Database connections are platform-wide, so every route needs a global assignment. The route
 * gate asks for the update permission on every write under `/:id` (testing and credentials
 * included), and the handler then asks for its own.
 */
export function databaseConnectionsAccess(access: AdminAccess): DatabaseConnectionsAccess {
	const may = (action: string) =>
		access.platform && hasPermission(access, `admin:database_connections:${action}`);
	const credentials = may('credentials:write');
	return {
		list: may('list'),
		read: may('read'),
		create: may('create'),
		update: may('update'),
		credentials,
		replaceCredential: may('update') && credentials,
		test: may('update') && may('test'),
		remove: may('delete'),
		unrestricted: hasPermission(access, '*')
	};
}

export type Dialect = 'postgres' | 'mysql';
export type ConfigFieldName = 'bindingRef' | 'dialect';

/** The configuration the API reads (when it tests a connection), by provider. */
export function configFieldsOf(provider: DatabaseProvider): readonly ConfigFieldName[] {
	if (provider === 'hyperdrive') return ['bindingRef', 'dialect'];
	return provider === 'custom' ? [] : ['bindingRef'];
}

export function bindingRequired(provider: DatabaseProvider): boolean {
	return provider === 'd1' || provider === 'hyperdrive';
}

export type CredentialKind = 'connectionString' | 'json' | null;

/** What a credential of this provider looks like; D1 has none. */
export function credentialKind(provider: DatabaseProvider): CredentialKind {
	if (provider === 'd1') return null;
	return provider === 'custom' ? 'json' : 'connectionString';
}

/** The `credential` to send for what was typed; null when it cannot be read. */
export function credentialFrom(
	kind: CredentialKind,
	typed: string
): Record<string, unknown> | null {
	const value = typed.trim();
	if (!kind || !value) return null;
	if (kind === 'connectionString') return { connectionString: value };
	try {
		const parsed: unknown = JSON.parse(value);
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

/** Names the API reads for one field; the first is the one written. */
const ALIASES: Record<ConfigFieldName, readonly string[]> = {
	bindingRef: ['bindingRef', 'binding', 'bindingName', 'database_binding', 'hyperdrive_binding'],
	dialect: ['dialect', 'driver', 'database_type']
};

function configString(config: Record<string, unknown>, name: ConfigFieldName): string {
	for (const key of ALIASES[name]) {
		const value = config[key];
		if (typeof value === 'string' && value.trim()) return value.trim();
	}
	return '';
}

export interface ConnectionDraft {
	displayName: string;
	description: string;
	enabled: boolean;
	bindingRef: string;
	dialect: Dialect;
}

export function draftOf(connection: DatabaseConnection): ConnectionDraft {
	return {
		displayName: connection.displayName,
		description: connection.description ?? '',
		enabled: connection.status === 'active',
		bindingRef: configString(connection.config, 'bindingRef'),
		dialect: configString(connection.config, 'dialect') === 'mysql' ? 'mysql' : 'postgres'
	};
}

/** The configuration for a new connection. */
export function newConfig(
	provider: DatabaseProvider,
	values: { bindingRef: string; dialect: Dialect }
): Record<string, unknown> {
	const config: Record<string, unknown> = {};
	for (const name of configFieldsOf(provider)) {
		const value = values[name].trim();
		if (value) config[name] = value;
	}
	return config;
}

/**
 * Only what changed. The API replaces the whole configuration, so the values it already has that
 * the page does not edit are kept, and it is sent only when an edited field changed.
 */
export function patchOf(
	connection: DatabaseConnection,
	saved: ConnectionDraft,
	draft: ConnectionDraft
): DatabaseConnectionPatch {
	const patch: DatabaseConnectionPatch = {};
	if (draft.displayName.trim() !== saved.displayName) patch.displayName = draft.displayName.trim();
	if (draft.description.trim() !== saved.description) patch.description = draft.description.trim();
	if (draft.enabled !== saved.enabled) patch.status = draft.enabled ? 'active' : 'disabled';
	const changed = configFieldsOf(connection.provider).filter(
		(name) => draft[name].trim() !== saved[name]
	);
	if (changed.length > 0) {
		const config: Record<string, unknown> = { ...connection.config };
		for (const name of changed) {
			for (const alias of ALIASES[name]) delete config[alias];
			const value = draft[name].trim();
			if (value) config[name] = value;
		}
		patch.config = config;
	}
	return patch;
}

const SENSITIVE_KEY = /password|secret|token|credential|connection_?string|url|key/i;
const URL_WITH_AUTHORITY = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"']+/gi;

/** A server message with any address (which may carry a password) left out. */
export function withoutAddresses(message: string): string {
	return message.replace(URL_WITH_AUTHORITY, '…');
}

export interface ConfigEntry {
	key: string;
	/** null: not shown, since it may hold a secret. */
	value: string | null;
}

/** The configuration to show read-only; `editable` leaves out what the form already shows. */
export function configEntries(connection: DatabaseConnection, editable: boolean): ConfigEntry[] {
	const edited = editable
		? configFieldsOf(connection.provider).flatMap((name) => ALIASES[name])
		: [];
	return Object.entries(connection.config)
		.filter(([key]) => !edited.includes(key))
		.map(([key, raw]) => {
			const value = typeof raw === 'string' ? raw : JSON.stringify(raw);
			const hidden = SENSITIVE_KEY.test(key) || typeof raw === 'object' || value.includes('://');
			return { key, value: hidden ? null : value };
		});
}

/** What to tell the admin when a request is refused. */
export function databaseErrorKey(error: unknown): MessageKey {
	if (error instanceof ApiError) {
		if (error.code === 'approval_required') return 'dbc.error.approval';
		if (error.code === 'credential_encryption_not_configured') return 'dbc.error.noEncryption';
		if (error.capabilityDisabled) return 'dbc.error.capabilityOff';
		if (error.status === 400) return 'dbc.error.invalid';
		if (error.status === 403) return 'dbc.error.forbidden';
		if (error.status === 404) return 'dbc.error.notFound';
		if (error.status === 503) return 'dbc.error.paused';
	}
	return 'dbc.error.generic';
}

export const providerKey = (provider: DatabaseProvider): MessageKey =>
	`dbc.provider.${provider}` as MessageKey;
