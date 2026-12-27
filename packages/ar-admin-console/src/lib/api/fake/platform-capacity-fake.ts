/** In-memory D1 capacity planning for Storybook and tests. */
import { ApiError } from '../api-error';
import type { CapacityPreview, PlatformCapacityClient } from '../platform-capacity';

export interface FakePlatformCapacityOptions {
	preview?: Partial<CapacityPreview>;
	failOn?: Partial<Record<keyof PlatformCapacityClient, 403 | 409 | 500 | 503>>;
}

export function fakePlatformCapacity(
	options: FakePlatformCapacityOptions = {}
): PlatformCapacityClient {
	const preview: CapacityPreview = {
		available: true,
		capacityUnitsAdded: 1,
		d1DatabasesAdded: 2,
		projectedEnvironmentD1Count: 9,
		targets: [
			{
				operationId: 'capacity-core-2',
				dataRole: 'tenant_core/default',
				residencyPartition: 'apac',
				databaseName: 'authrim-core-apac-2',
				bindingRef: 'DB_CORE_APAC_2',
				workerScripts: ['ar-auth', 'ar-token']
			},
			{
				operationId: 'capacity-pii-2',
				dataRole: 'tenant_pii',
				residencyPartition: 'apac',
				databaseName: 'authrim-pii-apac-2',
				bindingRef: 'DB_PII_APAC_2',
				workerScripts: ['ar-userinfo']
			}
		],
		...options.preview
	};

	function check(name: keyof PlatformCapacityClient): void {
		const status = options.failOn?.[name];
		if (status !== undefined) throw new ApiError(status, 'error', `Failed (${status})`);
	}

	return {
		async preview() {
			check('preview');
			return structuredClone(preview);
		},
		async request() {
			check('request');
			return {
				preview: structuredClone(preview),
				operations: preview.targets.map((target) => ({
					operationId: target.operationId,
					status: 'queued',
					lastErrorCode: null
				}))
			};
		}
	};
}
