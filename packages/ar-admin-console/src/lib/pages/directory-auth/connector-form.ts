/**
 * The connector form: the API's connector with its secret reference split into "where the secret
 * is" and the name of an environment variable, and its numbers side by side. The rules are the
 * PUT's own, plus the combinations it accepts but sign-in cannot use (a direct connector with a
 * managed secret, a heartbeat key without its secret).
 */
import type { DirectoryConnector, DirectoryTransport } from '#lib/api/directory-auth.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';
import { copyValue } from '#lib/ui/save/draft.svelte.js';
import { UNISSUED_KEY_ID } from './directory-auth-model';

type NumberUnit = 'ms' | 'days' | 'count';
interface NumberRule {
	min: number;
	max: number;
	fallback: number;
	unit: NumberUnit;
	/** Only used by connectors of this transport. */
	transport?: DirectoryTransport;
}

/**
 * Heartbeat members that nothing in Authrim reads today, so the form leaves them out: a new
 * connector gets the API's defaults, an edited one keeps its own.
 */
const UNSHOWN_HEARTBEAT = {
	interval_ms: 300_000,
	unhealthy_threshold: 1,
	version_mismatch_policy: 'warn'
};

const DAY_MS = 86_400_000;

export const NUMBER_RULES = {
	'timeouts.request_ms': { min: 100, max: 30_000, fallback: 2500, unit: 'ms', transport: 'direct' },
	'relay.verify_timeout_ms': {
		min: 100,
		max: 30_000,
		fallback: 5000,
		unit: 'ms',
		transport: 'relay'
	},
	'relay.max_pending_requests': {
		min: 1,
		max: 256,
		fallback: 16,
		unit: 'count',
		transport: 'relay'
	},
	'relay.challenge_ttl_ms': {
		min: 5000,
		max: 300_000,
		fallback: 30_000,
		unit: 'ms',
		transport: 'relay'
	},
	'relay.auth_failure_rate_limit_per_minute': {
		min: 1,
		max: 100,
		fallback: 10,
		unit: 'count',
		transport: 'relay'
	},
	'relay.auth_failure_block_ms': {
		min: 1000,
		max: 3_600_000,
		fallback: 300_000,
		unit: 'ms',
		transport: 'relay'
	},
	'relay.secret_rotation_grace_ms': {
		min: 0,
		max: DAY_MS,
		fallback: 300_000,
		unit: 'ms',
		transport: 'relay'
	},
	'heartbeat.stale_after_ms': { min: 60_000, max: 7 * DAY_MS, fallback: 900_000, unit: 'ms' },
	'heartbeat.stale_detection_grace_ms': { min: 0, max: DAY_MS, fallback: 0, unit: 'ms' },
	'heartbeat.retention_days': { min: 1, max: 90, fallback: 14, unit: 'days' }
} as const satisfies Record<string, NumberRule>;

export type NumberPath = keyof typeof NUMBER_RULES;
export const NUMBER_PATHS = Object.keys(NUMBER_RULES) as NumberPath[];

export const numberRule = (path: NumberPath): NumberRule => NUMBER_RULES[path];

/** The numbers of one group that apply to a transport, in the order they are shown. */
export const numberPaths = (
	group: 'connection' | 'heartbeat',
	transport: DirectoryTransport
): NumberPath[] =>
	NUMBER_PATHS.filter(
		(path) =>
			path.startsWith('heartbeat.') === (group === 'heartbeat') &&
			(numberRule(path).transport ?? transport) === transport
	);

export const shownNumbers = (transport: DirectoryTransport): NumberPath[] => [
	...numberPaths('connection', transport),
	...numberPaths('heartbeat', transport)
];

export const HEARTBEAT_TEXTS = [
	'key_id',
	'secret_env',
	'previous_key_id',
	'previous_secret_env',
	'expected_version',
	'minimum_version'
] as const;
export type HeartbeatText = (typeof HEARTBEAT_TEXTS)[number];

export interface ConnectorForm {
	id: string;
	transport: DirectoryTransport;
	endpoint_url: string;
	connector_id: string;
	secretSource: 'managed' | 'environment';
	key_id: string;
	/** Name of the environment variable, without `env:`. */
	secret_env: string;
	attribute_names: string[];
	numbers: Record<NumberPath, number | null>;
	heartbeat: Record<HeartbeatText, string>;
}

export const ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const CONNECTOR_ID_PATTERN = /^wwcon_[a-zA-Z0-9]{16}$/;
const SECRET_ENV_PATTERN = /^(AUTHRIM_WORDWARDEN_|WORDWARDEN_)[A-Z0-9_]+$/;
export const MAX_ATTRIBUTES = 32;
export const MAX_ATTRIBUTE_LENGTH = 128;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** A new ID for the connector software, in the form the API asks for. */
export function newConnectorId(): string {
	let id = 'wwcon_';
	while (id.length < 22) {
		const [byte] = crypto.getRandomValues(new Uint8Array(1));
		// Bytes past the last whole run of the alphabet would favour its first letters.
		if (byte < 248) id += ALPHABET[byte % ALPHABET.length];
	}
	return id;
}

const envName = (ref: string) => (ref.startsWith('env:') ? ref.slice(4) : '');
const envRef = (name: string) => (name.trim() ? `env:${name.trim()}` : '');

function numberAt(connector: DirectoryConnector, path: NumberPath): number {
	const [group, name] = path.split('.') as ['timeouts' | 'relay' | 'heartbeat', string];
	return (connector[group] as unknown as Record<string, number>)[name];
}

export function emptyConnectorForm(): ConnectorForm {
	return {
		id: '',
		transport: 'relay',
		endpoint_url: '',
		connector_id: newConnectorId(),
		secretSource: 'managed',
		key_id: '',
		secret_env: '',
		attribute_names: [],
		numbers: Object.fromEntries(
			NUMBER_PATHS.map((path) => [path, numberRule(path).fallback])
		) as ConnectorForm['numbers'],
		heartbeat: Object.fromEntries(
			HEARTBEAT_TEXTS.map((name) => [name, ''])
		) as ConnectorForm['heartbeat']
	};
}

export function connectorFormOf(connector: DirectoryConnector): ConnectorForm {
	const managed = connector.secret_ref.startsWith('managed:');
	const { heartbeat } = connector;
	return {
		id: connector.id,
		transport: connector.transport,
		endpoint_url: connector.endpoint_url,
		connector_id: connector.connector_id,
		secretSource: managed ? 'managed' : 'environment',
		key_id: managed ? '' : connector.key_id,
		secret_env: envName(connector.secret_ref),
		attribute_names: [...connector.attribute_names],
		numbers: Object.fromEntries(
			NUMBER_PATHS.map((path) => [path, numberAt(connector, path)])
		) as ConnectorForm['numbers'],
		heartbeat: {
			key_id: heartbeat.key_id,
			secret_env: envName(heartbeat.secret_ref),
			previous_key_id: heartbeat.previous_key_id,
			previous_secret_env: envName(heartbeat.previous_secret_ref),
			expected_version: heartbeat.expected_version,
			minimum_version: heartbeat.minimum_version
		}
	};
}

/** Authrim can only use a secret it issued itself over the relay. */
export const usesManagedSecret = (form: ConnectorForm): boolean =>
	form.transport === 'relay' && form.secretSource === 'managed';

/** The connector to save; `original` keeps what the form does not show. */
export function connectorFromForm(
	form: ConnectorForm,
	original: DirectoryConnector | null
): DirectoryConnector {
	const id = original?.id ?? form.id.trim();
	const managed = usesManagedSecret(form);
	const issued = original?.secret_ref.startsWith('managed:') ? original.key_id : UNISSUED_KEY_ID;
	const numbers = (group: string) =>
		Object.fromEntries(
			NUMBER_PATHS.filter((path) => path.startsWith(`${group}.`)).map((path) => [
				path.slice(group.length + 1),
				form.numbers[path] ?? numberRule(path).fallback
			])
		);
	return {
		...(original ? copyValue(original) : {}),
		id,
		transport: form.transport,
		endpoint_url: form.endpoint_url.trim(),
		auth_mode: 'hmac',
		connector_id: original?.connector_id ?? form.connector_id.trim(),
		key_id: managed ? issued : form.key_id.trim(),
		secret_ref: managed ? `managed:${id}` : envRef(form.secret_env),
		timeouts: { ...original?.timeouts, ...numbers('timeouts') },
		relay: { ...original?.relay, ...numbers('relay') },
		heartbeat: {
			...UNSHOWN_HEARTBEAT,
			...original?.heartbeat,
			...numbers('heartbeat'),
			key_id: form.heartbeat.key_id.trim(),
			secret_ref: envRef(form.heartbeat.secret_env),
			previous_key_id: form.heartbeat.previous_key_id.trim(),
			previous_secret_ref: envRef(form.heartbeat.previous_secret_env),
			expected_version: form.heartbeat.expected_version.trim(),
			minimum_version: form.heartbeat.minimum_version.trim()
		},
		attribute_names: [...new Set(form.attribute_names.map((name) => name.trim()).filter(Boolean))]
	} as DirectoryConnector;
}

/** https, or http on this machine (the API takes that in a development environment only). */
function endpointAccepted(value: string): boolean {
	const url = URL.canParse(value.trim()) ? new URL(value.trim()) : null;
	if (!url) return false;
	return url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost');
}

export type FormField =
	| 'id'
	| 'endpoint_url'
	| 'connector_id'
	| 'key_id'
	| 'secret_env'
	| `heartbeat.${HeartbeatText}`
	| 'numbers';
export type FormProblems = Partial<Record<FormField, MessageKey>>;

/** `others`: the connectors already there, without the one being edited. */
export function connectorProblems(
	form: ConnectorForm,
	others: readonly DirectoryConnector[]
): FormProblems {
	const problems: FormProblems = {};
	const id = form.id.trim();
	const connectorId = form.connector_id.trim();
	if (!ID_PATTERN.test(id)) problems.id = 'da.f.id.invalid';
	else if (others.some((c) => c.id === id)) problems.id = 'da.f.id.taken';
	if (!CONNECTOR_ID_PATTERN.test(connectorId)) problems.connector_id = 'da.f.connectorId.invalid';
	else if (others.some((c) => c.connector_id === connectorId))
		problems.connector_id = 'da.f.connectorId.taken';
	if (form.transport === 'direct' && !endpointAccepted(form.endpoint_url))
		problems.endpoint_url = 'da.f.endpoint.invalid';
	if (!usesManagedSecret(form)) {
		if (!form.key_id.trim()) problems.key_id = 'da.f.keyId.required';
		if (!SECRET_ENV_PATTERN.test(form.secret_env.trim())) problems.secret_env = 'da.f.env.invalid';
	}
	for (const prefix of ['', 'previous_'] as const) {
		const key = form.heartbeat[`${prefix}key_id`].trim();
		const env = form.heartbeat[`${prefix}secret_env`].trim();
		if (env && !key) problems[`heartbeat.${prefix}key_id`] = 'da.f.keyId.required';
		if ((key || env) && !SECRET_ENV_PATTERN.test(env))
			problems[`heartbeat.${prefix}secret_env`] = 'da.f.env.invalid';
	}
	if (shownNumbers(form.transport).some((path) => form.numbers[path] === null))
		problems.numbers = 'da.f.advancedInvalid';
	return problems;
}

/** Problems whose field is inside "Advanced settings". */
export const inAdvanced = (problems: FormProblems): boolean =>
	Object.keys(problems).some((field) => field === 'numbers' || field.startsWith('heartbeat.'));
