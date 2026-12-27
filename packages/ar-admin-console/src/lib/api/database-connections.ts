/**
 * Database connections (`/api/admin/database-connections`): the databases the platform can keep
 * data in. Platform-wide, so every route needs platform authority. Connections made when the
 * environment was set up come back as `read_only`. A credential is write-only: the API says only
 * whether one is set (`has_credential`), and it is never read back.
 *
 * Replacing a credential and deleting need full permissions (`*`) or an approved elevation grant;
 * without either the API answers 403 `approval_required` (not a step-up challenge).
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { errorFromResponse } from './api-error';

export const DATABASE_PROVIDERS = ['d1', 'hyperdrive', 'postgres', 'mysql', 'custom'] as const;
export type DatabaseProvider = (typeof DATABASE_PROVIDERS)[number];
export type DatabaseConnectionStatus = 'active' | 'disabled';

export interface DatabaseConnectionAssignment {
	id: string;
	name: string;
	kind: 'tenant' | 'platform';
}

export interface DatabaseConnection {
	id: string;
	name: string;
	displayName: string;
	description: string | null;
	provider: DatabaseProvider;
	config: Record<string, unknown>;
	/** Made when the environment was set up: it cannot be changed here. */
	readOnly: boolean;
	hasCredential: boolean;
	credentialUpdatedAt: number | null;
	status: DatabaseConnectionStatus;
	createdAt: number;
	updatedAt: number;
	/** Only on the list and on one connection, not on the answer to a change. */
	assignments: DatabaseConnectionAssignment[];
}

export interface DatabaseConnectionUsage {
	id: string;
	purpose: string;
	resourceType: string;
	resourceId: string;
	tenantId: string | null;
}

export type ConnectionTestStatus = 'ok' | 'error' | 'unsupported';

export interface ConnectionTestResult {
	status: ConnectionTestStatus;
	message: string;
	latencyMs: number;
}

export interface DatabaseConnectionInput {
	name: string;
	displayName?: string;
	description?: string;
	provider: DatabaseProvider;
	config: Record<string, unknown>;
	/** Sent once; the caller keeps no copy. */
	credential?: Record<string, unknown>;
	status: DatabaseConnectionStatus;
}

export interface DatabaseConnectionPatch {
	displayName?: string;
	description?: string | null;
	/** Replaces the whole configuration. */
	config?: Record<string, unknown>;
	status?: DatabaseConnectionStatus;
}

export interface DatabaseConnectionsClient {
	list(signal?: AbortSignal): Promise<DatabaseConnection[]>;
	get(id: string, signal?: AbortSignal): Promise<DatabaseConnection>;
	create(input: DatabaseConnectionInput): Promise<DatabaseConnection>;
	update(id: string, patch: DatabaseConnectionPatch): Promise<void>;
	replaceCredential(id: string, credential: Record<string, unknown>): Promise<void>;
	/** A test that fails is a result (`status: 'error'`), not a thrown error. */
	test(id: string): Promise<ConnectionTestResult>;
	/** What uses the connection (stored connections only); it cannot be deleted while any does. */
	usage(id: string, signal?: AbortSignal): Promise<DatabaseConnectionUsage[]>;
	/** A connection in use answers 409. */
	remove(id: string): Promise<void>;
}

type Row = Record<string, unknown>;

const record = (value: unknown): Row =>
	value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const rows = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const textOrNull = (value: unknown): string | null =>
	typeof value === 'string' && value !== '' ? value : null;
const countOrNull = (value: unknown): number | null =>
	typeof value === 'number' && Number.isFinite(value) ? value : null;

export function databaseConnectionFromRow(value: unknown): DatabaseConnection {
	const row = record(value);
	const provider = text(row.provider) as DatabaseProvider;
	return {
		id: text(row.id),
		name: text(row.name),
		displayName: text(row.display_name) || text(row.name),
		description: textOrNull(row.description),
		provider: DATABASE_PROVIDERS.includes(provider) ? provider : 'custom',
		config: record(row.config),
		readOnly: row.read_only === true,
		hasCredential: row.has_credential === true,
		credentialUpdatedAt: countOrNull(row.credential_updated_at),
		status: row.status === 'disabled' ? 'disabled' : 'active',
		createdAt: countOrNull(row.created_at) ?? 0,
		updatedAt: countOrNull(row.updated_at) ?? 0,
		assignments: rows(row.tenant_assignments)
			.map(record)
			.map((item) => ({
				id: text(item.id),
				name: text(item.name) || text(item.id),
				kind: item.kind === 'platform' ? 'platform' : 'tenant'
			}))
	};
}

async function readJson(response: Response): Promise<Row> {
	if (!response.ok) throw await errorFromResponse(response);
	return record(await response.json().catch(() => ({})));
}

export function httpDatabaseConnections(): DatabaseConnectionsClient {
	const base = `${API_BASE_URL}/api/admin/database-connections`;
	const one = (id: string) => `${base}/${encodeURIComponent(id)}`;
	const send = (url: string, method: string, body?: unknown) =>
		adminFetch(url, {
			method,
			...(body === undefined ? {} : { includeJsonContentType: true, body: JSON.stringify(body) })
		});

	return {
		async list(signal) {
			const body = await readJson(await adminFetch(base, { signal }));
			return rows(body.items).map(databaseConnectionFromRow);
		},
		async get(id, signal) {
			return databaseConnectionFromRow(await readJson(await adminFetch(one(id), { signal })));
		},
		async create(input) {
			const description = input.description?.trim();
			const displayName = input.displayName?.trim();
			const response = await send(base, 'POST', {
				name: input.name.trim(),
				...(displayName ? { display_name: displayName } : {}),
				...(description ? { description } : {}),
				provider: input.provider,
				config: input.config,
				...(input.credential ? { credential: input.credential } : {}),
				status: input.status
			});
			return databaseConnectionFromRow(await readJson(response));
		},
		async update(id, patch) {
			await readJson(
				await send(one(id), 'PATCH', {
					...(patch.displayName !== undefined ? { display_name: patch.displayName.trim() } : {}),
					...(patch.description !== undefined
						? { description: patch.description?.trim() || null }
						: {}),
					...(patch.config !== undefined ? { config: patch.config } : {}),
					...(patch.status !== undefined ? { status: patch.status } : {})
				})
			);
		},
		async replaceCredential(id, credential) {
			await readJson(await send(`${one(id)}/credentials`, 'PUT', { credential }));
		},
		async test(id) {
			const response = await send(`${one(id)}/test`, 'POST');
			// A failed test answers 400 with the result in the body; any other 400 is an error.
			if (response.ok || response.status === 400) {
				const body = record(
					await response
						.clone()
						.json()
						.catch(() => ({}))
				);
				const status = body.status;
				if (status === 'ok' || status === 'error' || status === 'unsupported') {
					return {
						status,
						message: text(body.message),
						latencyMs: countOrNull(body.latency_ms) ?? 0
					};
				}
			}
			throw await errorFromResponse(response);
		},
		async usage(id, signal) {
			const body = await readJson(await adminFetch(`${one(id)}/usage`, { signal }));
			return rows(body.items)
				.map(record)
				.map((item) => ({
					id: text(item.id),
					purpose: text(item.purpose),
					resourceType: text(item.resource_type),
					resourceId: text(item.resource_id),
					tenantId: textOrNull(item.tenant_id)
				}));
		},
		async remove(id) {
			await readJson(await send(one(id), 'DELETE'));
		}
	};
}
