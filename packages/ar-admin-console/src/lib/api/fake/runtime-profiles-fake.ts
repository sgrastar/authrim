/** An in-memory runtime profile registry for Storybook and tests. */
import { StepUpCancelledError } from '../admin-step-up';
import { ApiError } from '../api-error';
import type { RuntimeProfilesClient, RuntimeProfilesState } from '../runtime-profiles';

export interface FakeRuntimeProfilesOptions {
	state?: RuntimeProfilesState;
	delay?: number;
	failGet?: 403 | 500 | 'unexposed';
	/** Changing a default fails: the admin cancels the step-up, or the API refuses. */
	failSet?: 'cancel' | 409;
}

export function sampleRuntimeProfiles(): RuntimeProfilesState {
	return {
		audit: [
			{
				id: 'builtin:audit:standard',
				label: 'Standard Audit',
				builtin: true,
				store: 'd1',
				archive: 'r2',
				sinks: [],
				eventDays: 90,
				piiDays: 365,
				blocked: []
			},
			{
				id: 'builtin:audit:archive-only-logpush',
				label: 'Archive Only + Logpush',
				builtin: true,
				store: null,
				archive: 'r2',
				sinks: ['logpush'],
				eventDays: 30,
				piiDays: 30,
				blocked: []
			},
			{
				id: 'audit-siem',
				label: 'SIEM forwarding',
				builtin: false,
				store: 'postgres',
				archive: null,
				sinks: ['http'],
				eventDays: null,
				piiDays: null,
				blocked: ['connectionRef "siem" is not configured.']
			}
		],
		residency: [
			{
				id: 'builtin:residency:default',
				label: 'Default Residency',
				builtin: true,
				jurisdiction: 'none',
				locationHint: 'auto',
				allowedRegions: []
			},
			{
				id: 'builtin:residency:eu',
				label: 'EU Residency',
				builtin: true,
				jurisdiction: 'eu',
				locationHint: 'weur',
				allowedRegions: ['weur', 'eeur']
			}
		],
		defaults: { audit: 'builtin:audit:standard', residency: 'builtin:residency:default' }
	};
}

export function createFakeRuntimeProfiles(
	options: FakeRuntimeProfilesOptions = {}
): RuntimeProfilesClient {
	const state = structuredClone(options.state ?? sampleRuntimeProfiles());
	const wait = () => new Promise<void>((resolve) => setTimeout(resolve, options.delay ?? 0));
	return {
		async get() {
			await wait();
			if (options.failGet === 'unexposed') throw new ApiError(404, 'not_found', '404');
			if (options.failGet) throw new ApiError(options.failGet, 'error', 'Failed');
			return structuredClone(state);
		},
		async setDefault(kind, id) {
			await wait();
			if (options.failSet === 'cancel') throw new StepUpCancelledError();
			if (options.failSet) throw new ApiError(options.failSet, 'conflict', 'Conflict');
			state.defaults[kind] = id;
		}
	};
}
