/**
 * The plugins of the open tenant (`/api/admin/plugins`): the built-in ones (email providers, bot
 * protection) and the external ones whose code the platform's operator approved.
 *
 * Reading takes `admin:settings:read`, every change `admin:settings:write`. The API keeps no
 * version of a configuration, so a save takes `lastCheck`, run right before each send.
 *
 * Secrets: the API answers a stored secret in a masked form that still shows its first and last
 * characters. That form is dropped here, so no page ever holds it: a page learns only which
 * secrets are set.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { stepUpHeaders, withStepUp } from './admin-step-up';
import { errorFromResponse } from './api-error';
import { MalformedResponseError } from './end-user-groups';

export type PluginHealthStatus = 'healthy' | 'degraded' | 'unhealthy';

export interface PluginHealth {
	status: PluginHealthStatus;
	/** Milliseconds. */
	at: number | null;
	message: string;
}

/** Storage of an external plugin being prepared or removed. */
export interface PluginProvisioning {
	kind: 'provisioning' | 'cleanup';
	state: 'pending' | 'blocked';
}

export interface PluginSummary {
	id: string;
	name: string;
	description: string;
	version: string;
	/** `external`: code from outside Authrim, run in a Worker of its own. */
	kind: 'builtin' | 'external';
	/** From outside Authrim, by where it came from and not by what it says of itself. */
	thirdParty: boolean;
	/** What it provides, in the API's codes (`notifier.email`). */
	capabilities: string[];
	stability: string;
	enabled: boolean;
	/** Every required setting has a value. */
	configured: boolean;
	missing: string[];
	provisioning: PluginProvisioning | null;
	/** External only: whether the tenant lets external plugin code run; null when not said. */
	executionAllowed: boolean | null;
	health: PluginHealth | null;
}

export interface PluginResource {
	id: string;
	binding: string;
	/** `d1`, `kv_namespace`, `r2_bucket`. */
	kind: string;
	access: string;
}

/** The plugin's configuration schema (JSON Schema), as far as a form reads it. */
export interface PluginSchema {
	properties: Record<string, Record<string, unknown>>;
	required: string[];
}

export interface PluginDetail extends PluginSummary {
	/** Only an `https:` address; '' otherwise. */
	documentationUrl: string;
	author: string;
	/** What the operator approved it to store data in (external only). */
	resources: PluginResource[];
	/** The credentials it was approved to use (external only). */
	credentials: { key: string; required: boolean }[];
	schema: PluginSchema | null;
	/** The values in effect, secrets left out. */
	config: Record<string, unknown>;
	/** The secrets that are set. Their values are never here. */
	secretsSet: string[];
	/** The configuration is this tenant's own; otherwise the platform's applies. */
	hasTenantConfig: boolean;
	/** Stands for the configuration as read: equal when nobody changed it meanwhile. */
	revision: string;
	/** The server's revision of the stored configuration; sent back with a save or a reset. */
	configRevision?: string;
}

export interface PluginSwitchResult {
	enabled: boolean;
	provisioning: PluginProvisioning | null;
}

export interface PluginsClient {
	list(signal?: AbortSignal): Promise<PluginSummary[]>;
	get(id: string, signal?: AbortSignal): Promise<PluginDetail>;
	/**
	 * Saves the given fields. A built-in plugin keeps the others as they are; an external one has
	 * ALL its credentials replaced by what is sent. `lastCheck` runs right before each send (after
	 * a step-up prompt too): when it throws, nothing is written.
	 */
	saveConfig(
		id: string,
		changes: Record<string, unknown>,
		lastCheck?: () => Promise<void>,
		/** The `config_revision` read: the server answers 409 when the stored one is another. */
		expected?: string
	): Promise<void>;
	/** Drops the tenant's own configuration, back to the platform's (built-in only). */
	resetConfig(id: string, expected?: string): Promise<void>;
	/** `lastCheck` as for `saveConfig`: the API turns on whatever is approved at that moment. */
	setEnabled(
		id: string,
		enabled: boolean,
		lastCheck?: () => Promise<void>
	): Promise<PluginSwitchResult>;
}

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row =>
	value !== null && typeof value === 'object' && !Array.isArray(value);
const record = (value: unknown): Row => (isRow(value) ? value : {});
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const strings = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(isRow) : []);

/** The names the API masks and encrypts (`DEFAULT_SECRET_PATTERNS` in ar-lib-plugin). */
const SECRET_NAME = /apikey|apisecret|secretkey|password|token|privatekey|clientsecret|credential/i;
/** What the API's masking makes of a value, whatever the field is called. */
const MASKED = /^(?:.{4})?\*{4}(?:.{4})?$/su;

export function isSecretName(name: string): boolean {
	return SECRET_NAME.test(name);
}

function healthOf(value: unknown): PluginHealth | null {
	const row = record(value);
	const status = (['healthy', 'degraded', 'unhealthy'] as const).find((s) => s === row.status);
	if (!status) return null;
	return {
		status,
		at: typeof row.timestamp === 'number' ? row.timestamp : null,
		message: text(row.message)
	};
}

function provisioningOf(value: unknown): PluginProvisioning | null {
	if (!isRow(value)) return null;
	return {
		kind: value.kind === 'cleanup' ? 'cleanup' : 'provisioning',
		state: value.state === 'blocked' ? 'blocked' : 'pending'
	};
}

/** A plugin from its registry entry and its status (one object in a list, two in a detail). */
export function summaryFromRows(entry: unknown, state: unknown = entry): PluginSummary {
	const row = record(entry);
	const status = record(state);
	const meta = record(row.meta);
	const id = text(row.id);
	if (!id) throw new MalformedResponseError('plugin id is missing');
	if (typeof status.enabled !== 'boolean') throw new MalformedResponseError('enabled is missing');
	return {
		id,
		name: text(meta.name) || id,
		description: text(meta.description),
		version: text(row.version),
		kind:
			row.backendKind !== 'dynamic_worker' && record(row.source).type === 'builtin'
				? 'builtin'
				: 'external',
		thirdParty: row.trustLevel !== 'official',
		capabilities: strings(row.capabilities),
		stability: text(meta.stability),
		enabled: status.enabled,
		configured: status.configured !== false,
		missing: strings(status.missingRequiredFields),
		provisioning: provisioningOf(status.provisioning),
		executionAllowed:
			typeof status.externalExecutionAllowed === 'boolean' ? status.externalExecutionAllowed : null,
		health: healthOf(status.lastHealthCheck)
	};
}

/** The same text for the same content, whatever the order of keys. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
	if (isRow(value))
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
			.join(',')}}`;
	return JSON.stringify(value) ?? 'null';
}

/** Stands for what the operator approved an external plugin to be and to access. */
export function approvalOf(
	plugin: Pick<PluginDetail, 'version' | 'capabilities' | 'resources' | 'credentials'>
): string {
	const sorted = (list: readonly unknown[]) => list.map(canonical).sort();
	return canonical([
		plugin.version,
		sorted(plugin.capabilities),
		sorted(plugin.resources),
		sorted(plugin.credentials)
	]);
}

/** A digest, so that the masked secrets it also covers are not kept. */
async function digest(value: unknown): Promise<string> {
	const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(value)));
	return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** `configuredFields`: the credentials that are set, which the API names only for external ones. */
export async function detailFromBody(
	value: unknown,
	configuredFields: readonly string[] = []
): Promise<PluginDetail> {
	const body = record(value);
	const entry = record(body.plugin);
	const status = record(body.status);
	const meta = record(entry.meta);
	const answered = record(body.config);
	const config: Record<string, unknown> = {};
	const secretsSet = new Set(configuredFields);
	for (const [key, held] of Object.entries(answered)) {
		if (isSecretName(key) || (typeof held === 'string' && MASKED.test(held))) {
			if (held !== null && held !== '') secretsSet.add(key);
		} else config[key] = held;
	}
	const schema = record(body.configSchema);
	const documentationUrl = text(meta.documentationUrl);
	const hasTenantConfig = status.hasTenantOverride === true;
	return {
		...summaryFromRows(entry, status),
		documentationUrl: documentationUrl.startsWith('https://') ? documentationUrl : '',
		author: text(record(meta.author).name),
		resources: rows(entry.resources).map((resource) => ({
			id: text(resource.logicalResourceId),
			binding: text(resource.binding),
			kind: text(resource.kind),
			access: text(resource.access)
		})),
		credentials: rows(entry.credentialSlots).map((slot) => ({
			key: text(slot.configKey),
			required: slot.required === true
		})),
		schema: isRow(schema.properties)
			? {
					properties: Object.fromEntries(
						Object.entries(schema.properties).map(([key, property]) => [key, record(property)])
					),
					required: strings(schema.required)
				}
			: null,
		config,
		secretsSet: [...secretsSet].sort(),
		hasTenantConfig,
		configRevision: text(body.config_revision),
		revision: await digest([
			text(entry.version),
			answered,
			hasTenantConfig,
			[...configuredFields].sort()
		])
	};
}

async function readJson(response: Response): Promise<Row> {
	if (!response.ok) throw await errorFromResponse(response);
	try {
		return record(await response.json());
	} catch {
		throw new MalformedResponseError('not JSON');
	}
}

export function httpPlugins(tenantId: string): PluginsClient {
	const base = `${API_BASE_URL}/api/admin/plugins`;
	const url = (id: string, action = '') => `${base}/${encodeURIComponent(id)}${action}`;
	const get = async (address: string, signal?: AbortSignal) =>
		readJson(await adminFetch(address, { signal, tenantId }));
	const write = (
		address: string,
		method: string,
		body?: unknown,
		lastCheck?: () => Promise<void>
	) =>
		withStepUp(
			async (receipt) => {
				await lastCheck?.();
				return readJson(
					await adminFetch(address, {
						method,
						tenantId,
						headers: stepUpHeaders(receipt),
						...(body === undefined
							? {}
							: { includeJsonContentType: true, body: JSON.stringify(body) })
					})
				);
			},
			undefined,
			{ tenantId }
		);
	return {
		async list(signal) {
			const body = await get(base, signal);
			if (!Array.isArray(body.plugins)) throw new MalformedResponseError('plugins is missing');
			return body.plugins.map((row) => summaryFromRows(row));
		},
		async get(id, signal) {
			const body = await get(url(id), signal);
			// An external plugin's detail does not say which credentials are set; its configuration does.
			const external = record(body.plugin).backendKind === 'dynamic_worker';
			const config = external ? await get(url(id, '/config'), signal) : {};
			return detailFromBody(body, strings(config.configuredFields));
		},
		async saveConfig(id, changes, lastCheck, expected) {
			await write(
				url(id, '/config'),
				'PUT',
				{ config: changes, ...(expected ? { expected_config_revision: expected } : {}) },
				lastCheck
			);
		},
		async resetConfig(id, expected) {
			const query = expected ? `?expected_config_revision=${encodeURIComponent(expected)}` : '';
			await write(`${url(id, '/config')}${query}`, 'DELETE');
		},
		async setEnabled(id, enabled, lastCheck) {
			const action = enabled ? '/enable' : '/disable';
			const body = await write(url(id, action), 'PUT', {}, lastCheck);
			return {
				enabled: body.enabled === true,
				provisioning: provisioningOf(body.provisioning)
			};
		}
	};
}
