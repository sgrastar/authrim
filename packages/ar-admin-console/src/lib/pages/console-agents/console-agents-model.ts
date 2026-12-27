/**
 * What the console agents pages work out themselves: what the administrator may do, how a grant
 * stands, whether the settings can be saved, and what a refusal means in plain words.
 */
import { hasPermission, type AdminAccess } from '#lib/access/access.js';
import { ApiError, ReleasePausedError } from '#lib/api/api-error.js';
import {
	AGENT_SETTING_LIMITS,
	type AgentElevationMode,
	type AgentGrant,
	type AgentSettingNumber,
	type AgentSettings
} from '#lib/api/console-agents.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';

export const CONSOLE_AGENTS_TABS = ['grants', 'settings'] as const;
export type ConsoleAgentsTab = (typeof CONSOLE_AGENTS_TABS)[number];

export interface ConsoleAgentsAccess {
	/** See the grants and their history (`admin:agent_grants:read`). */
	read: boolean;
	/** Suspend and resume (`admin:agent_grants:write`). */
	write: boolean;
	/** Revoke: the route asks the write permission, the handler `admin:agent_grants:revoke`. */
	revoke: boolean;
	settingsRead: boolean;
	settingsWrite: boolean;
	/** Look administrators up by name (`admin:admin_users:read`). */
	admins: boolean;
	/** The elevations page has something to show. */
	elevations: boolean;
}

export function consoleAgentsAccess(access: AdminAccess | null): ConsoleAgentsAccess {
	const can = (permission: string) => access !== null && hasPermission(access, permission);
	const read = can('admin:agent_grants:read');
	const write = read && can('admin:agent_grants:write');
	const settingsRead = can('admin:agent_settings:read');
	return {
		read,
		write,
		revoke: write && can('admin:agent_grants:revoke'),
		settingsRead,
		settingsWrite: settingsRead && can('admin:agent_settings:write'),
		admins: can('admin:admin_users:read'),
		elevations: can('admin:approvals:read') || can('admin:agent:use')
	};
}

/** `expired` is worked out here: the API keeps such a grant `active`, and refuses its use. */
export type ShownGrantStatus = AgentGrant['status'] | 'expired';

export function shownStatus(
	grant: Pick<AgentGrant, 'status' | 'expiresAt'>,
	now: number = Date.now()
): ShownGrantStatus {
	return grant.status === 'active' && grant.expiresAt !== null && grant.expiresAt <= now
		? 'expired'
		: grant.status;
}

export const STATUS_TONES = {
	active: 'success',
	suspended: 'warning',
	expired: 'neutral',
	revoked: 'neutral'
} as const satisfies Record<ShownGrantStatus, string>;

/** `admin_user:<id>` names an administrator; any other caller is shown as it is. */
export function adminIdOf(actor: string): string | null {
	const prefix = 'admin_user:';
	return actor.startsWith(prefix) && actor.length > prefix.length
		? actor.slice(prefix.length)
		: null;
}

/** A name where one is known, else the ID as the API gives it. */
export const nameOr = (names: ReadonlyMap<string, string>, id: string): string =>
	names.get(id) ?? id;

export function actorName(names: ReadonlyMap<string, string>, actor: string): string {
	const id = adminIdOf(actor);
	return id === null ? actor : nameOr(names, id);
}

/** The settings on the page; an emptied number field is `null`. */
export type AgentSettingsDraft = {
	enabled: boolean;
	elevationMode: AgentElevationMode;
} & Record<AgentSettingNumber, number | null>;

const NUMBERS = Object.keys(AGENT_SETTING_LIMITS) as AgentSettingNumber[];

export function settingsDraft(settings: AgentSettings): AgentSettingsDraft {
	return {
		enabled: settings.enabled,
		elevationMode: settings.elevationMode,
		...(Object.fromEntries(NUMBERS.map((name) => [name, settings[name]])) as Record<
			AgentSettingNumber,
			number
		>)
	};
}

export type AgentSettingProblem = 'range' | 'overRequests' | 'overActions';

/** Why a number cannot be saved, by field (the API's own rules). */
export function settingsProblems(
	draft: AgentSettingsDraft
): Partial<Record<AgentSettingNumber, AgentSettingProblem>> {
	const problems: Partial<Record<AgentSettingNumber, AgentSettingProblem>> = {};
	for (const name of NUMBERS) {
		const value = draft[name];
		const { min, max } = AGENT_SETTING_LIMITS[name];
		if (value === null || !Number.isSafeInteger(value) || value < min || value > max) {
			problems[name] = 'range';
		}
	}
	const over = (inner: AgentSettingNumber, outer: AgentSettingNumber) =>
		!problems[inner] && !problems[outer] && (draft[inner] ?? 0) > (draft[outer] ?? 0);
	if (over('sessionInitializationRateLimitPerMinute', 'requestRateLimitPerMinute')) {
		problems.sessionInitializationRateLimitPerMinute = 'overRequests';
	}
	if (over('publicClientStandardRateLimitPerMinute', 'rateLimitPerMinute')) {
		problems.publicClientStandardRateLimitPerMinute = 'overActions';
	}
	return problems;
}

/** The whole body of a save: the draft over what was read; null while a number is missing. */
export function settingsToSave(
	loaded: AgentSettings,
	draft: AgentSettingsDraft
): AgentSettings | null {
	if (Object.keys(settingsProblems(draft)).length > 0) return null;
	return { ...loaded, ...(draft as AgentSettings) };
}

/** The API's own code: a 409 becomes a ConflictError, which keeps it only in the body. */
export function refusalCode(error: unknown): string {
	if (!(error instanceof ApiError)) return '';
	return typeof error.body.error === 'string' ? error.body.error : error.code;
}

const REFUSALS: Readonly<Record<string, MessageKey>> = {
	AGENT_MCP_DISABLED: 'cag.error.off',
	AGENT_GRANT_NOT_FOUND: 'cag.error.notFound',
	AGENT_GRANT_NOT_ACTIVE: 'cag.error.changed',
	AGENT_GRANT_NOT_SUSPENDED: 'cag.error.changed',
	AGENT_GRANT_CONCURRENT_MUTATION: 'cag.error.changed',
	AGENT_GRANT_ALREADY_EXISTS: 'cag.error.exists',
	AGENT_GRANT_CONFIGURATION_SNAPSHOT_INVALID: 'cag.error.configuration',
	AGENT_GRANT_CONFIGURATION_SNAPSHOT_INACTIVE: 'cag.error.configuration',
	AGENT_GRANT_PERMISSION_EXCEEDS_UPDATER: 'cag.error.beyondYou',
	AGENT_GRANT_CLIENT_NOT_FOUND: 'cag.error.client',
	AGENT_GRANT_CLIENT_SCOPE_NOT_ALLOWED: 'cag.error.client',
	AGENT_GRANT_PARTICIPANT_NOT_ELIGIBLE: 'cag.error.participant',
	AGENT_PRINCIPAL_INVALID: 'cag.error.machine',
	AGENT_SETTINGS_INVALID_REQUEST: 'cag.error.settingsInvalid'
};

export function consoleAgentsErrorKey(error: unknown): MessageKey {
	if (error instanceof ReleasePausedError) return 'cag.error.paused';
	const code = refusalCode(error);
	if (Object.hasOwn(REFUSALS, code)) return REFUSALS[code];
	if (error instanceof ApiError) {
		if (error.status === 403) return 'cag.error.forbidden';
		if (error.status === 404) return 'cag.error.notFound';
		if (error.status === 400) return 'cag.error.refused';
		if (error.status === 409) return 'cag.error.changed';
	}
	return 'cag.error.generic';
}
