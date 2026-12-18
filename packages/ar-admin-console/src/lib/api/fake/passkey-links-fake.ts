import type {
	PasskeyEnrolmentLinkClient,
	PasskeyEnrolmentLinkInput,
	PasskeyEnrolmentLinkState
} from '../admin-user-passkey-links';
import { ApiError } from '../api-error';

export const LINK_NOW = Date.UTC(2026, 11, 17, 9, 0);

export interface FakePasskeyLinksOptions {
	/** The link the user has to begin with; none by default. */
	current?: PasskeyEnrolmentLinkState | null;
	/** The API code every issue answers with (409), to show a refusal. */
	issueRefusal?: string;
	/** The API code every revoke answers with (409). */
	revokeRefusal?: string;
	/** Never answers, to show the waiting state. */
	hang?: boolean;
	/** The state cannot be read. */
	failRead?: boolean;
}

/** An in-memory client with the API's rules: a user with a passkey needs a reason. */
export function createFakePasskeyLinks(
	options: FakePasskeyLinksOptions & { hasPasskey?: boolean } = {}
): PasskeyEnrolmentLinkClient {
	let current = options.current ?? null;
	const never = () => new Promise<never>(() => {});
	return {
		async issue(_userId, input: PasskeyEnrolmentLinkInput = {}) {
			if (options.hang) return never();
			if (options.issueRefusal) {
				throw new ApiError(409, 'conflict', options.issueRefusal, { error: options.issueRefusal });
			}
			if (input.allowAdditional && !input.reason?.trim()) {
				throw new ApiError(400, 'reason_required', 'reason_required', { error: 'reason_required' });
			}
			if (options.hasPasskey && !input.allowAdditional) {
				throw new ApiError(409, 'conflict', 'user_already_has_passkey', {
					error: 'user_already_has_passkey'
				});
			}
			// The card decides "expired" by the real clock, so a link issued here is issued now: one
			// dated at the fixed `LINK_NOW` would read as expired from the day after that date on.
			const issuedAt = Math.max(LINK_NOW, Date.now());
			const expiresAt = issuedAt + 24 * 3_600_000;
			current = {
				status: 'issued',
				issuedAt,
				expiresAt,
				issuedBy: 'admin',
				allowAdditional: input.allowAdditional === true
			};
			return { url: 'https://login.example.com/enrol#Zk3q9Vb2LmT7xPnA4sWd8HcRe1uYtJo6', expiresAt };
		},
		async current() {
			if (options.failRead) throw new ApiError(500, 'internal', 'failed');
			return current;
		},
		async revoke() {
			if (options.hang) return never();
			if (options.revokeRefusal) {
				throw new ApiError(409, 'conflict', options.revokeRefusal, {
					error: options.revokeRefusal
				});
			}
			if (!current) throw new ApiError(404, 'not_found', 'not_found', { error: 'not_found' });
			current = { ...current, status: 'revoked' };
		}
	};
}
