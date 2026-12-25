/**
 * In-memory directory connector settings for Storybook and tests. Follows the Admin API: a save
 * replaces the whole document, sign-in needs a default connector that exists, secrets are for
 * relay connectors, and only someone still waiting can be decided on.
 */
import { copyValue, sameValue } from '#lib/ui/save/draft.svelte.js';
import { ApiError, ConflictError } from '../api-error';
import {
	DirectoryConfigChangedError,
	type DirectoryAuthClient,
	type DirectoryConfig,
	type DirectoryConnector,
	type DirectoryHealth,
	type DirectoryPendingUser
} from '../directory-auth';

type Method = keyof DirectoryAuthClient;

export interface FakeDirectoryAuthOptions {
	config?: DirectoryConfig;
	pending?: DirectoryPendingUser[];
	health?: Record<string, DirectoryHealth>;
	delay?: number;
	/** Fail a call: a status, or the lite login page's refusal. */
	failOn?: Partial<Record<Method, 403 | 500 | 'lite'>>;
	/** Another admin adds a connector right after the first read. */
	changedElsewhere?: boolean;
	onsave?: (next: DirectoryConfig) => void;
	ondecide?: (id: string, action: 'link' | 'reject', detail: string) => void;
}

export const sampleConnector = (
	id: string,
	changes: Partial<DirectoryConnector> = {}
): DirectoryConnector => ({
	id,
	transport: 'relay',
	endpoint_url: '',
	auth_mode: 'hmac',
	connector_id: 'wwcon_SampleSample0001',
	key_id: 'kid_sample',
	secret_ref: `managed:${id}`,
	timeouts: { request_ms: 2500 },
	relay: {
		verify_timeout_ms: 5000,
		max_pending_requests: 16,
		challenge_ttl_ms: 30_000,
		auth_failure_rate_limit_per_minute: 10,
		auth_failure_block_ms: 300_000,
		secret_rotation_grace_ms: 300_000
	},
	heartbeat: {
		key_id: '',
		secret_ref: '',
		previous_key_id: '',
		previous_secret_ref: '',
		interval_ms: 300_000,
		stale_after_ms: 900_000,
		retention_days: 14,
		version_mismatch_policy: 'warn',
		expected_version: '',
		minimum_version: '',
		unhealthy_threshold: 1,
		stale_detection_grace_ms: 0
	},
	attribute_names: [],
	...changes
});

export const sampleDirectoryConfig = (): DirectoryConfig => ({
	enabled: true,
	default_connector_id: 'campus',
	auto_provision: true,
	connectors: [
		sampleConnector('campus'),
		sampleConnector('branch', {
			transport: 'direct',
			endpoint_url: 'https://wordwarden.example.com',
			connector_id: 'wwcon_SampleSample0002',
			secret_ref: 'env:WORDWARDEN_SECRET'
		})
	]
});

export const emptyDirectoryConfig = (): DirectoryConfig => ({
	enabled: false,
	default_connector_id: 'campus',
	auto_provision: false,
	connectors: []
});

export const samplePendingUsers = (): DirectoryPendingUser[] => [
	{
		id: 'dirpending_1',
		connectorId: 'wwcon_SampleSample0001',
		directorySubject: 'sample-subject-1',
		loginIdentifier: 'hanako@example.com',
		createdAt: Date.UTC(2026, 11, 20, 1),
		updatedAt: Date.UTC(2026, 11, 24, 5)
	},
	{
		id: 'dirpending_2',
		connectorId: 'wwcon_SampleSample0001',
		directorySubject: 'sample-subject-2',
		loginIdentifier: 'taro@example.com',
		createdAt: Date.UTC(2026, 11, 22, 3),
		updatedAt: Date.UTC(2026, 11, 22, 3)
	}
];

/** Obviously not a secret. */
export const DUMMY_SECRET = 'dummy-secret-for-storybook';

export function createFakeDirectoryAuth(
	options: FakeDirectoryAuthOptions = {}
): DirectoryAuthClient {
	let config = copyValue(options.config ?? sampleDirectoryConfig());
	let pending = [...(options.pending ?? samplePendingUsers())];
	let reads = 0;
	let made = 0;

	async function call(name: Method) {
		if (options.delay) await new Promise((done) => setTimeout(done, options.delay));
		const failure = options.failOn?.[name];
		if (failure === 'lite') {
			throw new ConflictError('lite', { error: 'lite_mode_unsupported' });
		}
		if (failure) throw new ApiError(failure, 'error', `failed with ${failure}`);
	}

	function relay(id: string): DirectoryConnector {
		const connector = config.connectors.find((c) => c.id === id);
		if (!connector) {
			throw new ApiError(404, 'directory_connector_not_found', '', {
				error: 'directory_connector_not_found'
			});
		}
		if (connector.transport !== 'relay') refuse('Managed secrets are only for relay connectors');
		return connector;
	}

	function refuse(reason: string): never {
		const error = 'invalid_directory_connector_config';
		throw new ApiError(400, error, reason, { error });
	}

	function makeSecret(id: string, previousRetireAfter: string | null) {
		const connector = relay(id);
		connector.key_id = `kid_sample_${++made}`;
		connector.secret_ref = `managed:${id}`;
		return {
			keyId: connector.key_id,
			secretRef: connector.secret_ref,
			secret: DUMMY_SECRET,
			previousRetireAfter
		};
	}

	function decide(id: string) {
		if (!pending.some((user) => user.id === id)) {
			throw new ConflictError('', { error: 'directory_pending_user_not_pending' });
		}
		pending = pending.filter((user) => user.id !== id);
	}

	return {
		async get() {
			await call('get');
			const answer = copyValue(config);
			if (options.changedElsewhere && reads++ === 0) {
				config.connectors.push(
					sampleConnector('added-elsewhere', { connector_id: 'wwcon_SampleSample0009' })
				);
			}
			return answer;
		},
		async save(expected, next) {
			await call('save');
			if (!sameValue(config, expected)) throw new DirectoryConfigChangedError();
			if (next.enabled && !next.connectors.some((c) => c.id === next.default_connector_id)) {
				refuse(`default connector does not exist: ${next.default_connector_id}`);
			}
			config = copyValue(next);
			options.onsave?.(copyValue(next));
			return copyValue(config);
		},
		async issueSecret(id) {
			await call('issueSecret');
			return makeSecret(id, null);
		},
		async rotateSecret(id) {
			await call('rotateSecret');
			return makeSecret(id, new Date(Date.UTC(2026, 11, 25, 12)).toISOString());
		},
		async checkHealth(id) {
			await call('checkHealth');
			return options.health?.[id] ?? { ok: true, status: 200, connections: 1 };
		},
		async pendingUsers() {
			await call('pendingUsers');
			return [...pending];
		},
		async linkPending(id, userId) {
			await call('linkPending');
			if (userId.trim() === 'nobody') {
				const error = 'directory_pending_link_user_not_found';
				throw new ApiError(404, error, '', { error });
			}
			decide(id);
			options.ondecide?.(id, 'link', userId.trim());
		},
		async rejectPending(id, reason) {
			await call('rejectPending');
			decide(id);
			options.ondecide?.(id, 'reject', reason ?? '');
		}
	};
}
