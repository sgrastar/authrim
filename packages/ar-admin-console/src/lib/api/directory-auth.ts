/**
 * Directory authentication: sign-in with a password checked by the customer's own directory,
 * through a connector (Authrim Wordwarden) the customer runs
 * (`/api/admin/tenants/:tenantId/directory-connectors`).
 *
 * The settings are one document that the PUT replaces whole, and the API keeps no version of it.
 * `save` therefore reads it again just before writing and refuses when it is no longer what the
 * page read, so a connector another admin just added is not dropped. (The two requests are not
 * one step: a change landing between them is still overwritten.)
 *
 * Reading takes `admin:directory_auth:read`, writing `admin:directory_auth:write`. While the
 * platform has the tenant capability `directory_connectors` off, secrets and the connection check
 * are refused, and a save may only take something away.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { errorFromResponse } from './api-error';
import { MalformedResponseError } from './end-user-groups';
import { sameValue } from '#lib/ui/save/draft.svelte.js';

/** `direct`: Authrim calls the connector. `relay`: the connector connects out to Authrim. */
export type DirectoryTransport = 'direct' | 'relay';

/** One connector, named as the API names its fields; the document is written back as read. */
export interface DirectoryConnector {
	/** The name used in these settings; a managed secret is stored under it. */
	id: string;
	transport: DirectoryTransport;
	endpoint_url: string;
	auth_mode: 'hmac';
	/** The connector software's own ID (`wwcon_…`). */
	connector_id: string;
	key_id: string;
	/** Where the secret is (`env:NAME` or `managed:<id>`), never the secret itself. */
	secret_ref: string;
	timeouts: { request_ms: number };
	relay: {
		verify_timeout_ms: number;
		max_pending_requests: number;
		challenge_ttl_ms: number;
		auth_failure_rate_limit_per_minute: number;
		auth_failure_block_ms: number;
		secret_rotation_grace_ms: number;
	};
	heartbeat: {
		key_id: string;
		secret_ref: string;
		previous_key_id: string;
		previous_secret_ref: string;
		interval_ms: number;
		stale_after_ms: number;
		retention_days: number;
		version_mismatch_policy: 'warn' | 'block';
		expected_version: string;
		minimum_version: string;
		unhealthy_threshold: number;
		stale_detection_grace_ms: number;
	};
	attribute_names: string[];
}

export interface DirectoryConfig {
	enabled: boolean;
	default_connector_id: string;
	auto_provision: boolean;
	connectors: DirectoryConnector[];
}

/** A secret just made. The API answers it once; keep it only while it is on screen. */
export interface DirectorySecret {
	keyId: string;
	secretRef: string;
	secret: string;
	/** Rotation: when the previous secret stops working (ISO 8601); null when there was none. */
	previousRetireAfter: string | null;
}

export interface DirectoryHealth {
	/** The check reached its target and got a good answer. */
	ok: boolean;
	/** HTTP status the connector answered; null when it was not reached. */
	status: number | null;
	/** Relay only: signed-in connections right now; null when not reported. */
	connections: number | null;
}

/** Someone the directory accepted who has no linked Authrim user yet. */
export interface DirectoryPendingUser {
	id: string;
	/** The connector software's ID (`wwcon_…`), not the name in the settings. */
	connectorId: string;
	directorySubject: string;
	loginIdentifier: string;
	createdAt: number;
	updatedAt: number;
}

/** The API's largest answer; it has no further pages. */
export const PENDING_LIMIT = 100;

export interface DirectoryAuthClient {
	get(signal?: AbortSignal): Promise<DirectoryConfig>;
	/** Replaces the document, unless it is no longer `expected` (DirectoryConfigChangedError). */
	save(expected: DirectoryConfig, next: DirectoryConfig): Promise<DirectoryConfig>;
	/** Relay only. A new secret; the one in use stops being accepted. */
	issueSecret(id: string): Promise<DirectorySecret>;
	/** Relay only. A new secret; the previous one keeps working for the connector's grace time. */
	rotateSecret(id: string): Promise<DirectorySecret>;
	checkHealth(id: string): Promise<DirectoryHealth>;
	/** The users waiting, the last to try first, at most `PENDING_LIMIT`. */
	pendingUsers(signal?: AbortSignal): Promise<DirectoryPendingUser[]>;
	linkPending(pendingId: string, userId: string): Promise<void>;
	rejectPending(pendingId: string, reason?: string): Promise<void>;
}

/** The settings changed since the page read them; nothing was written. */
export class DirectoryConfigChangedError extends Error {
	constructor() {
		super('The directory connector settings changed since they were read');
		this.name = 'DirectoryConfigChangedError';
	}
}

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row =>
	value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const count = (value: unknown): number =>
	typeof value === 'number' && Number.isFinite(value) ? value : 0;

/**
 * Checked, not repaired: what is read is written back, so a gap filled in here would be saved as
 * if the admin had chosen it. Members this console does not know are kept.
 */
function connectorFromRow(value: unknown): DirectoryConnector {
	const good =
		isRow(value) &&
		['id', 'connector_id', 'key_id', 'secret_ref'].every((name) => text(value[name]) !== '') &&
		(value.transport === 'direct' || value.transport === 'relay') &&
		typeof value.endpoint_url === 'string' &&
		isRow(value.timeouts) &&
		isRow(value.relay) &&
		isRow(value.heartbeat) &&
		Array.isArray(value.attribute_names);
	if (!good) throw new MalformedResponseError('directory connector');
	return value as unknown as DirectoryConnector;
}

export function directoryConfigFromBody(body: unknown): DirectoryConfig {
	if (
		!isRow(body) ||
		typeof body.enabled !== 'boolean' ||
		typeof body.auto_provision !== 'boolean' ||
		typeof body.default_connector_id !== 'string' ||
		!Array.isArray(body.connectors)
	) {
		throw new MalformedResponseError('directory connector settings');
	}
	return {
		enabled: body.enabled,
		default_connector_id: body.default_connector_id,
		auto_provision: body.auto_provision,
		connectors: body.connectors.map(connectorFromRow)
	};
}

function secretFromBody(body: unknown): DirectorySecret {
	const row = isRow(body) ? body : {};
	const secret = text(row.secret);
	const keyId = text(row.key_id);
	const secretRef = text(row.secret_ref);
	if (!secret || !keyId || !secretRef) throw new MalformedResponseError('connector secret');
	return { keyId, secretRef, secret, previousRetireAfter: text(row.previous_retire_after) || null };
}

function pendingFromRow(value: unknown): DirectoryPendingUser {
	const row = isRow(value) ? value : {};
	const id = text(row.id);
	if (!id) throw new MalformedResponseError('pending directory user');
	return {
		id,
		connectorId: text(row.connector_id),
		directorySubject: text(row.directory_subject),
		loginIdentifier: text(row.login_identifier),
		createdAt: count(row.created_at),
		updatedAt: count(row.updated_at)
	};
}

async function readJson(response: Response): Promise<unknown> {
	if (!response.ok) throw await errorFromResponse(response);
	return response.json().catch(() => null);
}

export function httpDirectoryAuth(tenantId: string): DirectoryAuthClient {
	const base = `${API_BASE_URL}/api/admin/tenants/${encodeURIComponent(tenantId)}/directory-connectors`;
	const connectorUrl = (id: string) => `${base}/${encodeURIComponent(id)}`;
	const read = (url: string, signal?: AbortSignal) => adminFetch(url, { tenantId, signal });
	const send = (url: string, method: string, body: unknown = {}) =>
		adminFetch(url, {
			method,
			tenantId,
			includeJsonContentType: true,
			body: JSON.stringify(body)
		});
	const get = async (signal?: AbortSignal) =>
		directoryConfigFromBody(await readJson(await read(base, signal)));

	return {
		get,
		async save(expected, next) {
			if (!sameValue(await get(), expected)) throw new DirectoryConfigChangedError();
			return directoryConfigFromBody(await readJson(await send(base, 'PUT', next)));
		},
		async issueSecret(id) {
			return secretFromBody(await readJson(await send(`${connectorUrl(id)}/secret`, 'POST')));
		},
		async rotateSecret(id) {
			return secretFromBody(
				await readJson(await send(`${connectorUrl(id)}/secret/rotate`, 'POST'))
			);
		},
		async checkHealth(id) {
			const response = await send(`${connectorUrl(id)}/health`, 'POST');
			const body: unknown = await response
				.clone()
				.json()
				.catch(() => null);
			// A connector that does not answer is a result (400, 502 or 503 with `ok: false` and the
			// connector's id), not a failed request.
			if (!isRow(body) || typeof body.ok !== 'boolean' || body.connector_id !== id) {
				if (!response.ok) throw await errorFromResponse(response);
				throw new MalformedResponseError('connector health');
			}
			const detail = isRow(body.body) ? body.body : {};
			return {
				ok: response.ok && body.ok,
				status: typeof body.status === 'number' ? body.status : null,
				connections:
					typeof detail.authenticated_connections === 'number'
						? detail.authenticated_connections
						: null
			};
		},
		async pendingUsers(signal) {
			const body = await readJson(
				await read(`${base}/pending-users?status=pending&limit=${PENDING_LIMIT}`, signal)
			);
			if (!isRow(body) || !Array.isArray(body.items))
				throw new MalformedResponseError('pending directory users');
			return body.items.map(pendingFromRow);
		},
		async linkPending(pendingId, userId) {
			await readJson(
				await send(`${base}/pending-users/${encodeURIComponent(pendingId)}`, 'POST', {
					action: 'link',
					user_id: userId.trim()
				})
			);
		},
		async rejectPending(pendingId, reason) {
			const note = reason?.trim();
			await readJson(
				await send(`${base}/pending-users/${encodeURIComponent(pendingId)}`, 'POST', {
					action: 'reject',
					...(note ? { reason: note } : {})
				})
			);
		}
	};
}
