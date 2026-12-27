/**
 * In-memory console agents for Storybook and tests. Follows the Admin API's rules that the pages
 * react to: only an active grant can be suspended or revoked and only a suspended one resumed
 * (409), a resumed grant gets 30 more days and needs its consent again, resuming needs the
 * feature to be on (404 `AGENT_MCP_DISABLED`), and the settings are replaced as a whole.
 */
import { ApiError, ConflictError } from '../api-error';
import type {
	AgentGrant,
	AgentGrantEvent,
	AgentGrantStatus,
	AgentSettings,
	ConsoleAgentsClient
} from '../console-agents';

export type FakeConsoleAgentsCall = keyof ConsoleAgentsClient;

export interface FakeConsoleAgentsOptions {
	grants?: AgentGrant[];
	settings?: Partial<AgentSettings>;
	delay?: number;
	failOn?: Partial<Record<FakeConsoleAgentsCall, 403 | 404 | 500>>;
	/** Someone else changes the settings after the page has read them. */
	settingsChangeElsewhere?: boolean;
}

const DAY = 86_400_000;

const failure = (status: 403 | 404 | 500) =>
	new ApiError(status, status === 404 ? 'not_found' : 'error', `Failed (${status})`);
/** As `errorFromResponse` makes it of the API's `{ error: code }`. */
const conflict = (code: string) => new ConflictError(code, { error: code });

/** A copy without the page's reactive wrappers (the real client sends JSON). */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export const sampleAgentSettings = (over: Partial<AgentSettings> = {}): AgentSettings => ({
	enabled: true,
	maxTokenTtlSeconds: 900,
	elevationMode: 'self_reauth',
	elevationTtlSeconds: 300,
	requestRateLimitPerMinute: 600,
	sessionInitializationRateLimitPerMinute: 30,
	maxConcurrentSessions: 20,
	rateLimitPerMinute: 120,
	publicClientStandardRateLimitPerMinute: 10,
	highRiskPermissionsAdditional: ['admin:users:write'],
	publicClientStandardToolIds: [],
	bulkCanaryProtected: true,
	...over
});

export function sampleAgentGrant(over: Partial<AgentGrant> = {}): AgentGrant {
	const now = Date.now();
	return {
		id: 'agr_ops',
		clientId: 'ops-assistant',
		machinePrincipalId: null,
		grantorId: 'adm_1',
		delegatorId: 'adm_1',
		permissions: ['admin:clients:read', 'admin:settings:read'],
		scopes: ['agent:admin:read'],
		purpose: 'Answers questions about the tenant’s applications.',
		managementMode: 'managed',
		delegationMode: 'user_consent',
		consentVersion: 1,
		generation: 1,
		status: 'active',
		taskSetId: 'read-only',
		taskSetVersion: 1,
		scopePolicyId: 'tenant-only',
		scopePolicyVersion: 2,
		expiresAt: now + 20 * DAY,
		lastUsedAt: now - DAY / 4,
		createdAt: now - 10 * DAY,
		updatedAt: now - 10 * DAY,
		revokedAt: null,
		revokedBy: null,
		consentCurrent: true,
		...over
	};
}

export function sampleAgentGrants(): AgentGrant[] {
	const now = Date.now();
	return [
		sampleAgentGrant(),
		sampleAgentGrant({
			id: 'agr_audit',
			clientId: 'audit-helper',
			machinePrincipalId: 'amp_audit',
			delegatorId: 'adm_2',
			delegationMode: 'admin_pre_authorized',
			purpose: null,
			status: 'suspended',
			lastUsedAt: null,
			consentCurrent: false
		}),
		sampleAgentGrant({
			id: 'agr_past',
			clientId: 'report-writer',
			purpose: 'Monthly report.',
			expiresAt: now - 2 * DAY
		}),
		sampleAgentGrant({
			id: 'agr_old',
			clientId: 'old-assistant',
			status: 'revoked',
			revokedAt: now - 3 * DAY,
			revokedBy: 'admin_user:adm_1',
			consentCurrent: false
		})
	];
}

export function fakeConsoleAgents(options: FakeConsoleAgentsOptions = {}): ConsoleAgentsClient {
	const grants = structuredClone(options.grants ?? sampleAgentGrants());
	let settings = sampleAgentSettings(options.settings);
	let settingsReads = 0;
	const events = new Map<string, AgentGrantEvent[]>();
	let next = 1;

	const note = (grant: AgentGrant, action: string, createdAt = Date.now()) => {
		const event: AgentGrantEvent = {
			id: `audit_${next++}`,
			action,
			result: 'success',
			actor: 'admin_user:adm_1',
			createdAt
		};
		events.set(grant.id, [event, ...(events.get(grant.id) ?? [])]);
	};
	for (const grant of grants) {
		note(grant, 'agent.grant.created', grant.createdAt);
		if (grant.status === 'suspended') note(grant, 'agent.grant.suspended', grant.updatedAt);
		if (grant.status === 'revoked') note(grant, 'agent.grant.revoked', grant.revokedAt ?? 0);
	}

	async function call<T>(name: FakeConsoleAgentsCall, run: () => T): Promise<T> {
		if (options.delay) await new Promise((resolve) => setTimeout(resolve, options.delay));
		const status = options.failOn?.[name];
		if (status !== undefined) throw failure(status);
		return run();
	}
	const find = (id: string) => {
		const grant = grants.find((item) => item.id === id);
		if (!grant) throw new ApiError(404, 'AGENT_GRANT_NOT_FOUND', 'AGENT_GRANT_NOT_FOUND');
		return grant;
	};
	const stop = (id: string, status: Exclude<AgentGrantStatus, 'active'>) => {
		const grant = find(id);
		if (grant.status !== 'active') throw conflict('AGENT_GRANT_NOT_ACTIVE');
		grant.status = status;
		grant.generation += 1;
		grant.consentVersion += 1;
		grant.consentCurrent = false;
		if (status === 'revoked') {
			grant.revokedAt = Date.now();
			grant.revokedBy = 'admin_user:adm_1';
		}
		note(grant, `agent.grant.${status}`);
	};

	return {
		listGrants: ({ status, page, pageSize }) =>
			call('listGrants', () => {
				const found = grants.filter((grant) => !status || grant.status === status);
				return {
					grants: structuredClone(found.slice((page - 1) * pageSize, page * pageSize)),
					total: found.length
				};
			}),
		getGrant: (id) => call('getGrant', () => structuredClone(find(id))),
		history: (id) =>
			call('history', () => ({
				events: structuredClone(events.get(find(id).id) ?? []),
				next: null,
				cut: false,
				mayLag: false
			})),
		suspend: (id) => call('suspend', () => stop(id, 'suspended')),
		revoke: (id) => call('revoke', () => stop(id, 'revoked')),
		resume: (id) =>
			call('resume', () => {
				if (!settings.enabled) {
					throw new ApiError(404, 'AGENT_MCP_DISABLED', 'AGENT_MCP_DISABLED');
				}
				const grant = find(id);
				if (grant.status !== 'suspended') throw conflict('AGENT_GRANT_NOT_SUSPENDED');
				grant.status = 'active';
				grant.expiresAt = Date.now() + 30 * DAY;
				grant.consentCurrent = false;
				note(grant, 'agent.grant.resumed');
			}),
		getSettings: () =>
			call('getSettings', () => {
				settingsReads += 1;
				if (options.settingsChangeElsewhere && settingsReads === 2) {
					settings = { ...settings, maxConcurrentSessions: settings.maxConcurrentSessions + 1 };
				}
				return structuredClone(settings);
			}),
		saveSettings: (value) =>
			call('saveSettings', () => {
				settings = plain(value);
				return structuredClone(settings);
			})
	};
}
