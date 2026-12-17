/**
 * The passkey enrolment link keeps its secret in the URL fragment (`#u=<userId>&t=<token>`), which
 * the browser never sends to a server. This reads it strictly: exactly the two keys, each once.
 */

export interface EnrolmentLinkParts {
	userId: string;
	token: string;
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const MAX_USER_ID_LENGTH = 255;

/** The user id and token in a fragment (with or without the leading `#`), or null when it is not exactly that. */
export function parseEnrolmentFragment(hash: string): EnrolmentLinkParts | null {
	const raw = hash.startsWith('#') ? hash.slice(1) : hash;
	if (raw === '') return null;
	const seen = new Map<string, string>();
	for (const pair of raw.split('&')) {
		const equals = pair.indexOf('=');
		if (equals <= 0) return null;
		const key = pair.slice(0, equals);
		if (key !== 'u' && key !== 't') return null;
		if (seen.has(key)) return null;
		let value: string;
		try {
			value = decodeURIComponent(pair.slice(equals + 1));
		} catch {
			return null;
		}
		seen.set(key, value);
	}
	if (seen.size !== 2) return null;
	const userId = seen.get('u') ?? '';
	const token = seen.get('t') ?? '';
	if (userId.length === 0 || userId.length > MAX_USER_ID_LENGTH) return null;
	if (!TOKEN.test(token)) return null;
	return { userId, token };
}
