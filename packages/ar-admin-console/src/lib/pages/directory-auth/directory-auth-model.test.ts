import { describe, expect, it } from 'vitest';
import type { AdminAccess } from '#lib/access/access.js';
import { ApiError, ConflictError } from '#lib/api/api-error.js';
import { DirectoryConfigChangedError } from '#lib/api/directory-auth.js';
import {
	emptyDirectoryConfig,
	sampleConnector,
	sampleDirectoryConfig
} from '#lib/api/fake/directory-auth-fake.js';
import {
	connectorFormOf,
	connectorFromForm,
	connectorProblems,
	emptyConnectorForm,
	inAdvanced,
	newConnectorId
} from './connector-form';
import {
	behaviourOf,
	directoryAuthAccess,
	directoryRefusal,
	healthState,
	keepTyped,
	needsDefault,
	secretStateOf,
	UNISSUED_KEY_ID,
	withBehaviour,
	withConnector,
	withoutConnector
} from './directory-auth-model';

const admin: AdminAccess = {
	platform: false,
	roles: [],
	permissions: ['admin:directory_auth:read', 'admin:directory_auth:write']
};

describe('access', () => {
	it('mirrors the permissions and the capability', () => {
		expect(directoryAuthAccess(admin)).toEqual({
			read: true,
			write: true,
			extend: true,
			capabilityOff: false
		});
		expect(
			directoryAuthAccess({ ...admin, permissions: ['admin:directory_auth:read'] })
		).toMatchObject({ read: true, write: false, extend: false });
		expect(
			directoryAuthAccess({ ...admin, disabledCapabilities: ['directory_connectors'] })
		).toEqual({ read: true, write: true, extend: false, capabilityOff: true });
		expect(directoryAuthAccess(null)).toMatchObject({ read: false, write: false, extend: false });
	});
});

describe('the document', () => {
	it('shows a default that names no connector as none, and never sends none', () => {
		const config = emptyDirectoryConfig();
		const behaviour = behaviourOf(config);
		expect(behaviour.default_connector_id).toBe('');
		expect(withBehaviour(config, behaviour)).toEqual(config);
		expect(needsDefault({ ...behaviour, enabled: true }, config.connectors)).toBe(true);
	});

	it('makes the first connector the default, and leaves a working default alone', () => {
		const first = withConnector(emptyDirectoryConfig(), sampleConnector('main'));
		expect(first.default_connector_id).toBe('main');
		const second = withConnector(first, sampleConnector('other'));
		expect(second.default_connector_id).toBe('main');
		expect(second.connectors.map((c) => c.id)).toEqual(['main', 'other']);
		const edited = sampleConnector('main', { key_id: 'k2' });
		expect(withConnector(second, edited).connectors[0]).toBe(edited);
		expect(withoutConnector(second, 'main').connectors.map((c) => c.id)).toEqual(['other']);
	});

	it('keeps what was typed when a dialog saved, unless its connector is gone', () => {
		const config = sampleDirectoryConfig();
		const before = behaviourOf(config);
		const typed = { ...before, enabled: false, default_connector_id: 'branch' };
		expect(keepTyped(before, typed, config)).toEqual(typed);
		expect(keepTyped(before, typed, withoutConnector(config, 'branch'))).toEqual({
			...typed,
			default_connector_id: 'campus'
		});
		expect(keepTyped(before, before, { ...config, auto_provision: false }).auto_provision).toBe(
			false
		);
	});
});

describe('the state of a connector', () => {
	it('tells a secret that was never issued', () => {
		expect(secretStateOf(sampleConnector('a'))).toBe('managed');
		expect(secretStateOf(sampleConnector('a', { key_id: UNISSUED_KEY_ID }))).toBe('unissued');
		expect(secretStateOf(sampleConnector('a', { secret_ref: 'env:WORDWARDEN_A' }))).toBe(
			'environment'
		);
	});

	it('counts a relay as connected only with a signed-in connection', () => {
		const relay = sampleConnector('a');
		const direct = sampleConnector('b', { transport: 'direct' });
		expect(healthState(relay, { ok: true, status: 200, connections: 1 })).toBe('ok');
		expect(healthState(relay, { ok: true, status: 200, connections: 0 })).toBe('notConnected');
		expect(healthState(relay, { ok: true, status: 200, connections: null })).toBe('notConnected');
		expect(healthState(direct, { ok: true, status: 200, connections: null })).toBe('ok');
		expect(healthState(direct, { ok: false, status: 500, connections: null })).toBe('unhealthy');
		expect(healthState(direct, { ok: false, status: null, connections: null })).toBe('unreachable');
	});
});

describe('the connector form', () => {
	it('gives back an untouched connector unchanged', () => {
		for (const connector of sampleDirectoryConfig().connectors) {
			expect(connectorFromForm(connectorFormOf(connector), connector)).toEqual(connector);
		}
	});

	it('makes a relay connector whose secret is still to be issued', () => {
		const form = { ...emptyConnectorForm(), id: ' campus ' };
		expect(connectorProblems(form, [])).toEqual({});
		expect(connectorFromForm(form, null)).toEqual(
			sampleConnector('campus', { connector_id: form.connector_id, key_id: UNISSUED_KEY_ID })
		);
	});

	it('keeps the issued key on an edit, and drops it when the secret moves', () => {
		const relay = sampleConnector('a');
		const form = connectorFormOf(relay);
		form.numbers['relay.max_pending_requests'] = 32;
		expect(connectorFromForm(form, relay)).toMatchObject({
			key_id: 'kid_sample',
			relay: { max_pending_requests: 32 }
		});
		const fromEnv = sampleConnector('a', { secret_ref: 'env:WORDWARDEN_A', key_id: 'mine' });
		expect(
			connectorFromForm({ ...connectorFormOf(fromEnv), secretSource: 'managed' }, fromEnv)
		).toMatchObject({ key_id: UNISSUED_KEY_ID, secret_ref: 'managed:a' });
	});

	it('refuses a direct connector without an address and an environment secret', () => {
		const form = { ...connectorFormOf(sampleConnector('a')), transport: 'direct' as const };
		expect(connectorProblems(form, [])).toEqual({
			endpoint_url: 'da.f.endpoint.invalid',
			key_id: 'da.f.keyId.required',
			secret_env: 'da.f.env.invalid'
		});
		expect(
			connectorProblems(
				{
					...form,
					endpoint_url: 'https://c.example.com',
					key_id: 'k',
					secret_env: 'WORDWARDEN_SECRET'
				},
				[]
			)
		).toEqual({});
	});

	it('refuses names and IDs already used or misshapen', () => {
		const form = connectorFormOf(sampleConnector('a'));
		expect(connectorProblems(form, [sampleConnector('a')])).toEqual({
			id: 'da.f.id.taken',
			connector_id: 'da.f.connectorId.taken'
		});
		expect(connectorProblems({ ...form, id: 'a b', connector_id: 'x' }, [])).toEqual({
			id: 'da.f.id.invalid',
			connector_id: 'da.f.connectorId.invalid'
		});
	});

	it('wants a report key and its secret together, and every shown number', () => {
		const form = connectorFormOf(sampleConnector('a'));
		form.heartbeat.key_id = 'k';
		form.heartbeat.previous_secret_env = 'WORDWARDEN_OLD';
		// Not shown for a relay connector, so it cannot hold the form up.
		form.numbers['timeouts.request_ms'] = null;
		const problems = connectorProblems(form, []);
		expect(problems).toEqual({
			'heartbeat.secret_env': 'da.f.env.invalid',
			'heartbeat.previous_key_id': 'da.f.keyId.required'
		});
		expect(inAdvanced(problems)).toBe(true);
		form.numbers['relay.verify_timeout_ms'] = null;
		expect(connectorProblems(form, []).numbers).toBeDefined();
	});

	it('makes connector IDs in the form the API takes', () => {
		expect(newConnectorId()).toMatch(/^wwcon_[a-zA-Z0-9]{16}$/);
		expect(newConnectorId()).not.toBe(newConnectorId());
	});
});

describe('refusals', () => {
	const t = (key: string, params?: Record<string, string | number>) =>
		params ? `${key}:${Object.values(params).join()}` : key;

	it('names what the API said', () => {
		const conflict = (error: string) => new ConflictError('', { error });
		expect(directoryRefusal(new DirectoryConfigChangedError(), t)).toBe('da.error.changed');
		expect(directoryRefusal(new ApiError(403, 'capability_disabled', ''), t)).toBe(
			'da.error.capabilityOff'
		);
		expect(directoryRefusal(conflict('lite_mode_unsupported'), t)).toBe('da.error.lite');
		expect(directoryRefusal(conflict('directory_identity_link_conflict'), t)).toBe(
			'da.error.linkConflict'
		);
		const code = 'invalid_directory_connector_config';
		expect(directoryRefusal(new ApiError(400, code, 'why', { error: code }), t)).toBe(
			'da.error.config:why'
		);
		expect(directoryRefusal(new ApiError(403, 'forbidden', ''), t)).toBe('da.error.forbidden');
		expect(directoryRefusal(new Error('x'), t)).toBe('da.error.generic');
	});
});
