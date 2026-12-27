/**
 * Console agents: AI agents that use the Admin API on an administrator's behalf. Each holds a
 * grant (`/api/admin/agent-grants`) saying for whom it acts and with what permissions; the
 * tenant's settings (`/api/admin/settings/agent`) switch the whole feature and set its limits.
 *
 * None of these requests asks for step-up. A write to the settings replaces all of them and the
 * API takes no version, so every field that was read is sent back, also those the page does not
 * show, and an answer that lacks one is refused instead of being filled in with a guess.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { errorFromResponse } from './api-error';

export const AGENT_GRANT_STATUSES = ['active', 'suspended', 'revoked'] as const;
export type AgentGrantStatus = (typeof AGENT_GRANT_STATUSES)[number];

export interface AgentGrant {
	id: string;
	clientId: string;
	/** The machine the agent signs in as; null when only its OAuth client is known. */
	machinePrincipalId: string | null;
	grantorId: string;
	/** The administrator the agent acts for. */
	delegatorId: string;
	permissions: string[];
	scopes: string[];
	purpose: string | null;
	managementMode: string;
	delegationMode: string;
	consentVersion: number;
	generation: number;
	status: AgentGrantStatus;
	taskSetId: string | null;
	taskSetVersion: number | null;
	scopePolicyId: string | null;
	scopePolicyVersion: number | null;
	expiresAt: number | null;
	lastUsedAt: number | null;
	createdAt: number;
	updatedAt: number;
	revokedAt: number | null;
	/** `admin_user:<id>` or another caller. */
	revokedBy: string | null;
	/** The consent for the current version is there; null in a list, which does not say. */
	consentCurrent: boolean | null;
}

export interface AgentGrantPage {
	grants: AgentGrant[];
	total: number;
}

export interface AgentGrantEvent {
	id: string;
	action: string;
	result: string;
	/** `admin_user:<id>`, `client:<id>`, `machine:<id>`… */
	actor: string | null;
	createdAt: number;
}

export interface AgentGrantHistory {
	events: AgentGrantEvent[];
	/** Where older events start; null when there are none, or the API cannot page. */
	next: string | null;
	/** The API gave as many as asked and no way to read on: older ones may exist. */
	cut: boolean;
	/** The newest events may not be readable yet. */
	mayLag: boolean;
}

export const AGENT_ELEVATION_MODES = ['self_reauth', 'approval', 'both'] as const;
export type AgentElevationMode = (typeof AGENT_ELEVATION_MODES)[number];

export interface AgentSettings {
	enabled: boolean;
	maxTokenTtlSeconds: number;
	/** Not shown on the page (nothing reads it yet); sent back as read. */
	elevationMode: AgentElevationMode;
	/** Not shown on the page (nothing reads it yet); sent back as read. */
	elevationTtlSeconds: number;
	requestRateLimitPerMinute: number;
	sessionInitializationRateLimitPerMinute: number;
	maxConcurrentSessions: number;
	rateLimitPerMinute: number;
	publicClientStandardRateLimitPerMinute: number;
	/** Not shown on the page; sent back as read. */
	highRiskPermissionsAdditional: string[];
	/** Not shown on the page; sent back as read. */
	publicClientStandardToolIds: string[];
	/** Not shown on the page; sent back as read. */
	bulkCanaryProtected: boolean;
}

/** What the API accepts for each number (`agent-settings.ts`, `parseBody`). */
export const AGENT_SETTING_LIMITS = {
	maxTokenTtlSeconds: { min: 60, max: 900 },
	requestRateLimitPerMinute: { min: 10, max: 10_000 },
	sessionInitializationRateLimitPerMinute: { min: 1, max: 1_000 },
	maxConcurrentSessions: { min: 1, max: 1_000 },
	rateLimitPerMinute: { min: 1, max: 1_000 },
	publicClientStandardRateLimitPerMinute: { min: 1, max: 60 }
} as const;
export type AgentSettingNumber = keyof typeof AGENT_SETTING_LIMITS;

export interface AgentGrantQuery {
	status?: AgentGrantStatus;
	/** 1-based. */
	page: number;
	/** At most 100. */
	pageSize: number;
}

export interface ConsoleAgentsClient {
	listGrants(query: AgentGrantQuery, signal?: AbortSignal): Promise<AgentGrantPage>;
	getGrant(grantId: string, signal?: AbortSignal): Promise<AgentGrant>;
	history(grantId: string, cursor?: string, signal?: AbortSignal): Promise<AgentGrantHistory>;
	/** Active grants only (409 otherwise). */
	suspend(grantId: string): Promise<void>;
	/**
	 * Suspended grants only. The API checks everything about the grant again, gives it a new
	 * expiry, and the consent has to be given again before the agent gets a token.
	 */
	resume(grantId: string): Promise<void>;
	/** Active grants only: the API refuses a suspended one. It cannot be brought back. */
	revoke(grantId: string): Promise<void>;
	getSettings(signal?: AbortSignal): Promise<AgentSettings>;
	saveSettings(settings: AgentSettings): Promise<AgentSettings>;
}

export const HISTORY_PAGE_SIZE = 50;

type Row = Record<string, unknown>;

const record = (value: unknown): Row =>
	value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const rows = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const textOrNull = (value: unknown): string | null =>
	typeof value === 'string' && value !== '' ? value : null;
const isNumber = (value: unknown): value is number =>
	typeof value === 'number' && Number.isFinite(value);
const count = (value: unknown): number => (isNumber(value) ? value : 0);
const countOrNull = (value: unknown): number | null => (isNumber(value) ? value : null);
const strings = (value: unknown): string[] =>
	rows(value).filter((item): item is string => typeof item === 'string');

/** A status this console does not know is not shown as active. */
function grantStatus(value: unknown): AgentGrantStatus {
	return value === 'active' || value === 'suspended' ? value : 'revoked';
}

export function agentGrantFromRow(value: unknown): AgentGrant {
	const row = record(value);
	return {
		id: text(row.id),
		clientId: text(row.client_id),
		machinePrincipalId: textOrNull(row.machine_principal_id),
		grantorId: text(row.grantor_id),
		delegatorId: text(row.delegator_id),
		permissions: strings(row.permissions),
		scopes: strings(row.scopes),
		purpose: textOrNull(row.purpose),
		managementMode: text(row.management_mode),
		delegationMode: text(row.delegation_mode),
		consentVersion: count(row.consent_version),
		generation: count(row.generation),
		status: grantStatus(row.status),
		taskSetId: textOrNull(row.task_set_id),
		taskSetVersion: countOrNull(row.task_set_version),
		scopePolicyId: textOrNull(row.scope_policy_id),
		scopePolicyVersion: countOrNull(row.scope_policy_version),
		expiresAt: countOrNull(row.expires_at),
		lastUsedAt: countOrNull(row.last_used_at),
		createdAt: count(row.created_at),
		updatedAt: count(row.updated_at),
		revokedAt: countOrNull(row.revoked_at),
		revokedBy: textOrNull(row.revoked_by),
		consentCurrent: typeof row.consent_current === 'boolean' ? row.consent_current : null
	};
}

export function agentHistoryFrom(value: unknown, limit = HISTORY_PAGE_SIZE): AgentGrantHistory {
	const body = record(value);
	const events = rows(body.events)
		.map(record)
		.map((row) => ({
			id: text(row.id),
			action: text(row.action),
			result: text(row.result),
			actor: textOrNull(row.actor_sub),
			createdAt: count(row.created_at)
		}));
	const coverage = record(body.coverage);
	// Only a read from the log archive pages; one from the database gives the newest and stops.
	const paged = body.pagination !== undefined;
	const pagination = record(body.pagination);
	return {
		events,
		next: pagination.has_more === true ? textOrNull(pagination.next_cursor) : null,
		cut: !paged && events.length >= limit,
		mayLag: coverage.consistency === 'eventual' || count(coverage.pending_deliveries) > 0
	};
}

const isStrings = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((item) => typeof item === 'string');

/** Throws when a field is missing: a save sends every one, and a guess would overwrite it. */
export function agentSettingsFrom(value: unknown): AgentSettings {
	const row = record(value);
	const numbers = Object.keys(AGENT_SETTING_LIMITS) as AgentSettingNumber[];
	const mode = AGENT_ELEVATION_MODES.find((known) => known === row.elevationMode);
	if (
		typeof row.enabled !== 'boolean' ||
		typeof row.bulkCanaryProtected !== 'boolean' ||
		mode === undefined ||
		!isNumber(row.elevationTtlSeconds) ||
		numbers.some((name) => !isNumber(row[name])) ||
		!isStrings(row.highRiskPermissionsAdditional) ||
		!isStrings(row.publicClientStandardToolIds)
	) {
		throw new Error('Unexpected agent settings');
	}
	return {
		enabled: row.enabled,
		maxTokenTtlSeconds: count(row.maxTokenTtlSeconds),
		elevationMode: mode,
		elevationTtlSeconds: count(row.elevationTtlSeconds),
		requestRateLimitPerMinute: count(row.requestRateLimitPerMinute),
		sessionInitializationRateLimitPerMinute: count(row.sessionInitializationRateLimitPerMinute),
		maxConcurrentSessions: count(row.maxConcurrentSessions),
		rateLimitPerMinute: count(row.rateLimitPerMinute),
		publicClientStandardRateLimitPerMinute: count(row.publicClientStandardRateLimitPerMinute),
		highRiskPermissionsAdditional: [...row.highRiskPermissionsAdditional],
		publicClientStandardToolIds: [...row.publicClientStandardToolIds],
		bulkCanaryProtected: row.bulkCanaryProtected
	};
}

async function readJson(response: Response): Promise<Row> {
	if (!response.ok) throw await errorFromResponse(response);
	return record(await response.json());
}

export function httpConsoleAgents(tenantId?: string): ConsoleAgentsClient {
	const grants = `${API_BASE_URL}/api/admin/agent-grants`;
	const settings = `${API_BASE_URL}/api/admin/settings/agent`;
	const grantUrl = (id: string) => `${grants}/${encodeURIComponent(id)}`;
	const get = async (url: string, signal?: AbortSignal) =>
		readJson(await adminFetch(url, { signal, tenantId }));
	const act = async (id: string, action: 'suspend' | 'resume' | 'revoke') => {
		await readJson(await adminFetch(`${grantUrl(id)}/${action}`, { method: 'POST', tenantId }));
	};

	return {
		async listGrants({ status, page, pageSize }, signal) {
			const params = new URLSearchParams();
			if (status) params.set('status', status);
			params.set('limit', String(pageSize));
			params.set('offset', String((page - 1) * pageSize));
			const body = await get(`${grants}?${params}`, signal);
			return {
				grants: rows(body.grants).map(agentGrantFromRow),
				total: count(record(body.pagination).total)
			};
		},
		async getGrant(grantId, signal) {
			return agentGrantFromRow((await get(grantUrl(grantId), signal)).grant);
		},
		async history(grantId, cursor, signal) {
			const params = new URLSearchParams({ limit: String(HISTORY_PAGE_SIZE) });
			if (cursor) params.set('cursor', cursor);
			return agentHistoryFrom(await get(`${grantUrl(grantId)}/audit?${params}`, signal));
		},
		suspend: (grantId) => act(grantId, 'suspend'),
		resume: (grantId) => act(grantId, 'resume'),
		revoke: (grantId) => act(grantId, 'revoke'),
		async getSettings(signal) {
			return agentSettingsFrom((await get(settings, signal)).settings);
		},
		async saveSettings(next) {
			const response = await adminFetch(settings, {
				method: 'PUT',
				tenantId,
				includeJsonContentType: true,
				body: JSON.stringify(next)
			});
			return agentSettingsFrom((await readJson(response)).settings);
		}
	};
}
