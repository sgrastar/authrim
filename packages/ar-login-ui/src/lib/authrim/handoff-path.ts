/** The prefix an environment that does not route `/handoff/*` to ar-bridge asks for. */
const EXTERNAL_AUTH_PREFIX = '/auth/external';

/**
 * Where a sign-in handoff is finalized. ar-bridge answers `/handoff/finalize` and its alias under
 * `/auth/external/`; an environment whose edge only forwards the latter says so with
 * `PUBLIC_HANDOFF_PATH_PREFIX`. Any other value is ignored: it never becomes part of a request.
 */
export function handoffFinalizePath(prefix: string | undefined): string {
	return prefix?.trim() === EXTERNAL_AUTH_PREFIX
		? `${EXTERNAL_AUTH_PREFIX}/handoff/finalize`
		: '/handoff/finalize';
}
