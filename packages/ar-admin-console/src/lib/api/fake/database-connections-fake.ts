/**
 * In-memory database connections for Storybook and tests. Follows the Admin API's rules that the
 * pages react to: setup connections are read-only and have no stored row (404 on changes), a
 * connection in use cannot be deleted (409), and without full permissions or a grant a credential
 * change or deletion is refused (403 `approval_required`). Credentials are never kept.
 */
import { ApiError, ConflictError } from '../api-error';
import type {
	ConnectionTestResult,
	DatabaseConnection,
	DatabaseConnectionUsage,
	DatabaseConnectionsClient
} from '../database-connections';

export type FakeDatabaseCall = keyof DatabaseConnectionsClient;

export interface FakeDatabaseConnectionsOptions {
	connections?: DatabaseConnection[];
	usage?: Record<string, DatabaseConnectionUsage[]>;
	delay?: number;
	failOn?: Partial<Record<FakeDatabaseCall, 403 | 404 | 500>>;
	testResult?: ConnectionTestResult;
	/** Replacing a credential and deleting answer 403 `approval_required`. */
	approvalRequired?: boolean;
}

const NOW = Date.UTC(2026, 11, 1, 2, 0, 0);
const DAY = 86_400_000;

export function sampleDatabaseConnections(): DatabaseConnection[] {
	const base = {
		description: null,
		readOnly: false,
		hasCredential: false,
		credentialUpdatedAt: null,
		status: 'active' as const,
		createdAt: NOW - 30 * DAY,
		updatedAt: NOW - 2 * DAY,
		assignments: []
	};
	return [
		{
			...base,
			id: 'setup-d1-core',
			name: 'setup-d1-core',
			displayName: 'Core D1',
			description: 'Made when the environment was set up.',
			provider: 'd1',
			config: { bindingRef: 'DB', role: 'core' },
			readOnly: true,
			createdAt: 0,
			updatedAt: 0
		},
		{
			...base,
			id: 'conn_reports',
			name: 'reports',
			displayName: 'Reports database',
			description: 'Read-only copy for reports.',
			provider: 'postgres',
			config: { schema: 'reports' },
			hasCredential: true,
			credentialUpdatedAt: NOW - 5 * DAY,
			assignments: [{ id: 'acme', name: 'Acme', kind: 'tenant' }]
		},
		{
			...base,
			id: 'conn_archive',
			name: 'archive',
			displayName: 'Archive',
			provider: 'hyperdrive',
			config: { bindingRef: 'HYPERDRIVE_ARCHIVE', dialect: 'postgres' },
			status: 'disabled'
		}
	];
}

export function sampleDatabaseUsage(): Record<string, DatabaseConnectionUsage[]> {
	return {
		conn_reports: [
			{
				id: 'use_1',
				purpose: 'reporting',
				resourceType: 'report_export',
				resourceId: 'monthly',
				tenantId: 'acme'
			}
		]
	};
}

export function fakeDatabaseConnections(
	options: FakeDatabaseConnectionsOptions = {}
): DatabaseConnectionsClient {
	const connections = structuredClone(options.connections ?? sampleDatabaseConnections());
	const usage = structuredClone(options.usage ?? sampleDatabaseUsage());
	let sequence = 0;

	async function begin(call: FakeDatabaseCall): Promise<void> {
		if (options.delay) await new Promise((resolve) => setTimeout(resolve, options.delay));
		const status = options.failOn?.[call];
		if (status) throw new ApiError(status, status === 403 ? 'access_denied' : '', 'refused');
	}
	/** A stored connection: setup ones have no row. */
	function stored(id: string): DatabaseConnection {
		const found = connections.find((item) => item.id === id);
		if (!found || found.readOnly) throw new ApiError(404, 'not_found', 'Resource not found');
		return found;
	}
	function approve(): void {
		if (options.approvalRequired) {
			throw new ApiError(403, 'approval_required', 'Additional approval is required.');
		}
	}

	return {
		async list() {
			await begin('list');
			return structuredClone(connections);
		},
		async get(id) {
			await begin('get');
			const found = connections.find((item) => item.id === id);
			if (!found) throw new ApiError(404, 'not_found', 'Resource not found');
			return structuredClone(found);
		},
		async create(input) {
			await begin('create');
			sequence += 1;
			const created: DatabaseConnection = {
				id: `conn_new_${sequence}`,
				name: input.name.trim(),
				displayName: input.displayName?.trim() || input.name.trim(),
				description: input.description?.trim() || null,
				provider: input.provider,
				config: structuredClone(input.config),
				readOnly: false,
				hasCredential: input.credential !== undefined,
				credentialUpdatedAt: input.credential ? NOW : null,
				status: input.status,
				createdAt: NOW,
				updatedAt: NOW,
				assignments: []
			};
			connections.push(created);
			return structuredClone(created);
		},
		async update(id, patch) {
			await begin('update');
			const found = stored(id);
			if (patch.displayName !== undefined) found.displayName = patch.displayName.trim();
			if (patch.description !== undefined) found.description = patch.description?.trim() || null;
			if (patch.config !== undefined) found.config = structuredClone(patch.config);
			if (patch.status !== undefined) found.status = patch.status;
			found.updatedAt += 1;
		},
		async replaceCredential(id) {
			await begin('replaceCredential');
			const found = stored(id);
			approve();
			found.hasCredential = true;
			found.credentialUpdatedAt = NOW;
			found.updatedAt += 1;
		},
		async test(id) {
			await begin('test');
			if (!connections.some((item) => item.id === id)) {
				throw new ApiError(404, 'not_found', 'Resource not found');
			}
			return (
				options.testResult ?? {
					status: 'ok',
					message: 'SQL SELECT 1 probe succeeded.',
					latencyMs: 42
				}
			);
		},
		async usage(id) {
			await begin('usage');
			stored(id);
			return structuredClone(usage[id] ?? []);
		},
		async remove(id) {
			await begin('remove');
			const found = stored(id);
			approve();
			if (usage[id]?.length) throw new ConflictError('Conflict', {});
			connections.splice(connections.indexOf(found), 1);
		}
	};
}
