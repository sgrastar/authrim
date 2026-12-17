/**
 * The calls behind the passkey enrolment page (`/enroll/passkey`). The link's secret goes only in
 * the JSON body of these same-origin requests: never in a URL or header, and never logged.
 */
import type {
	PublicKeyCredentialCreationOptionsJSON,
	RegistrationResponseJSON
} from '@simplewebauthn/browser';

export type EnrolmentStatus = 'issued' | 'pending' | 'ready';

export type EnrolmentFailure = { ok: false; code: string; status: number };

export type EnrolmentOptionsResult =
	| { ok: true; options: PublicKeyCredentialCreationOptionsJSON; challengeId: string }
	| EnrolmentFailure;
export type EnrolmentVerifyResult = { ok: true; status: 'ready' | 'pending' } | EnrolmentFailure;
export type EnrolmentStatusResult = { ok: true; status: EnrolmentStatus } | EnrolmentFailure;

const BASE = '/api/v1/auth/passkey-enrolment';

type Fetcher = typeof fetch;

async function post(
	path: string,
	body: Record<string, unknown>,
	fetcher: Fetcher
): Promise<{ status: number; json: Record<string, unknown> | null }> {
	const response = await fetcher(`${BASE}/${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
		body: JSON.stringify(body),
		credentials: 'omit',
		cache: 'no-store',
		referrerPolicy: 'no-referrer'
	});
	let json: Record<string, unknown> | null = null;
	try {
		const parsed: unknown = await response.json();
		if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
			json = parsed as Record<string, unknown>;
		}
	} catch {
		json = null;
	}
	return { status: response.status, json };
}

function failure(status: number, json: Record<string, unknown> | null): EnrolmentFailure {
	const code = typeof json?.error === 'string' ? json.error : 'unknown_error';
	return { ok: false, code, status };
}

async function call<T>(
	path: string,
	body: Record<string, unknown>,
	fetcher: Fetcher,
	read: (status: number, json: Record<string, unknown>) => T | null
): Promise<T | EnrolmentFailure> {
	let answer: { status: number; json: Record<string, unknown> | null };
	try {
		answer = await post(path, body, fetcher);
	} catch {
		return { ok: false, code: 'network_error', status: 0 };
	}
	if (answer.status >= 200 && answer.status < 300 && answer.json) {
		const value = read(answer.status, answer.json);
		if (value) return value;
		return { ok: false, code: 'unexpected_response', status: answer.status };
	}
	return failure(answer.status, answer.json);
}

/** Starts the registration: the WebAuthn creation options and the challenge they belong to. */
export function requestEnrolmentOptions(
	userId: string,
	token: string,
	fetcher: Fetcher = fetch
): Promise<EnrolmentOptionsResult> {
	return call<EnrolmentOptionsResult>('options', { userId, token }, fetcher, (_status, json) => {
		const { options, challengeId } = json;
		if (typeof options !== 'object' || options === null) return null;
		if (typeof challengeId !== 'string' || challengeId === '') return null;
		return {
			ok: true,
			options: options as PublicKeyCredentialCreationOptionsJSON,
			challengeId
		};
	});
}

/** Sends the new passkey: `ready` when the account can sign in now, `pending` when not yet. */
export function verifyEnrolment(
	userId: string,
	token: string,
	challengeId: string,
	credential: RegistrationResponseJSON,
	fetcher: Fetcher = fetch
): Promise<EnrolmentVerifyResult> {
	return call<EnrolmentVerifyResult>(
		'verify',
		{ userId, token, challengeId, credential },
		fetcher,
		(_status, json) =>
			json.status === 'ready' || json.status === 'pending'
				? { ok: true, status: json.status }
				: null
	);
}

/** Where the link stands: not used yet, registered and waiting, or finished. */
export function readEnrolmentStatus(
	userId: string,
	token: string,
	fetcher: Fetcher = fetch
): Promise<EnrolmentStatusResult> {
	return call<EnrolmentStatusResult>('status', { userId, token }, fetcher, (_status, json) =>
		json.status === 'issued' || json.status === 'pending' || json.status === 'ready'
			? { ok: true, status: json.status }
			: null
	);
}
