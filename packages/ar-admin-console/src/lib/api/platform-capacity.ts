/**
 * Adding D1 databases (`/api/admin/platform/control-plane/capacity/preview` and `/requests`).
 *
 * Platform-wide, so no tenant header is sent; the tenant of a dedicated scope is in the body.
 * Neither route asks for a step-up; the Idempotency-Key a request requires is added by
 * `adminFetch`.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { errorFromResponse } from './api-error';

export const CAPACITY_PROFILES = ['minimum', 'recommended', 'extra_headroom'] as const;
export type CapacityProfile = (typeof CAPACITY_PROFILES)[number];
export type CapacityScope = 'shared_pool' | 'tenant_exclusive';

export interface CapacityRequest {
	profile: CapacityProfile;
	scope: CapacityScope;
	/** Set for `tenant_exclusive` only. */
	tenantId: string | null;
}

export interface CapacityTarget {
	operationId: string;
	dataRole: string;
	residencyPartition: string;
	databaseName: string;
	bindingRef: string;
	workerScripts: string[];
}

export interface CapacityPreview {
	available: boolean;
	capacityUnitsAdded: number;
	d1DatabasesAdded: number;
	projectedEnvironmentD1Count: number;
	targets: CapacityTarget[];
}

export interface CapacityOperation {
	operationId: string;
	status: string;
	lastErrorCode: string | null;
}

export interface CapacityResult {
	preview: CapacityPreview;
	operations: CapacityOperation[];
}

export interface PlatformCapacityClient {
	preview(request: CapacityRequest): Promise<CapacityPreview>;
	request(request: CapacityRequest): Promise<CapacityResult>;
}

type Row = Record<string, unknown>;

function invalid(): never {
	throw new Error('Unexpected capacity answer');
}

function record(value: unknown): Row {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Row)
		: invalid();
}

function text(value: unknown): string {
	return typeof value === 'string' && value ? value : invalid();
}

function count(value: unknown): number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : invalid();
}

function list(value: unknown): unknown[] {
	return Array.isArray(value) ? value : invalid();
}

/** The preview for exactly what was asked; anything else is not shown, so it cannot be added. */
export function capacityPreviewFromRow(value: unknown, asked: CapacityRequest): CapacityPreview {
	const row = record(value);
	if (
		row.profile !== asked.profile ||
		row.scope !== asked.scope ||
		row.tenantId !== asked.tenantId ||
		typeof row.available !== 'boolean'
	) {
		invalid();
	}
	const targets = list(row.targets).map((entry) => {
		const target = record(entry);
		return {
			operationId: text(target.operationId),
			dataRole: text(target.dataRole),
			residencyPartition: text(target.residencyPartition),
			databaseName: text(target.databaseName),
			bindingRef: text(target.bindingRef),
			workerScripts: list(target.workerScripts).map(text)
		};
	});
	const added = count(row.d1DatabasesAdded);
	if (added !== targets.length) invalid();
	return {
		available: row.available as boolean,
		capacityUnitsAdded: count(row.capacityUnitsAdded),
		d1DatabasesAdded: added,
		projectedEnvironmentD1Count: count(row.projectedEnvironmentD1Count),
		targets
	};
}

export function capacityResultFromRow(value: unknown, asked: CapacityRequest): CapacityResult {
	const result = record(record(value).result);
	return {
		preview: capacityPreviewFromRow(result.preview, asked),
		operations: list(result.operations).map((entry) => {
			const operation = record(entry);
			return {
				operationId: text(operation.operationId),
				status: text(operation.status),
				lastErrorCode: typeof operation.lastErrorCode === 'string' ? operation.lastErrorCode : null
			};
		})
	};
}

export function httpPlatformCapacity(): PlatformCapacityClient {
	const base = `${API_BASE_URL}/api/admin/platform/control-plane/capacity`;
	async function post(path: string, asked: CapacityRequest): Promise<unknown> {
		const response = await adminFetch(`${base}/${path}`, {
			method: 'POST',
			skipTenantHeader: true,
			includeJsonContentType: true,
			// The API accepts these three keys and no others.
			body: JSON.stringify({
				profile: asked.profile,
				scope: asked.scope,
				tenantId: asked.tenantId
			})
		});
		if (!response.ok) throw await errorFromResponse(response);
		return response.json();
	}

	return {
		async preview(asked) {
			return capacityPreviewFromRow(record(await post('preview', asked)).preview, asked);
		},
		async request(asked) {
			return capacityResultFromRow(await post('requests', asked), asked);
		}
	};
}
