/**
 * Which Admin API routes this deployment serves (`GET /api/admin/me/api-surface`). Some
 * deployments serve only part of the API and accept few requests at a time, so a request they
 * would answer `404 not_found` is not sent: it would only take a place from one that can succeed.
 *
 * Anything short of a clear "only these" reads as the whole API. The server enforces its own
 * list, so a wrong "served" costs one request, while a wrong "not served" would hide a page.
 */
export interface ApiSurface {
	/** `pathname` is the URL's own, compared as it is: no decoding and no folding. */
	serves(method: string, pathname: string): boolean;
}

export const FULL_API_SURFACE: ApiSurface = { serves: () => true };

let pending: Promise<ApiSurface> | null = null;

/**
 * The surface, read once for the page. A deployment does not change under a signed-in page, and
 * signing out loads the console anew. A read that gave no answer (offline, signed out, a 5xx)
 * counts as the whole API for the requests waiting on it and is made again for a later one; a
 * 404 is an answer (a server that has no such list) and is kept.
 */
export function loadApiSurface(
	read: (signal: AbortSignal) => Promise<Response>
): Promise<ApiSurface> {
	if (pending) return pending;
	const loading: Promise<ApiSurface> = readSurface(read).then((surface) => {
		if (surface) return surface;
		if (pending === loading) pending = null;
		return FULL_API_SURFACE;
	});
	pending = loading;
	return loading;
}

/** Forgets what was read (tests), or takes `surface` as if it had been read. */
export function resetApiSurface(surface?: ApiSurface): void {
	pending = surface ? Promise.resolve(surface) : null;
}

/** Every request waits on this read, so one that never ends must not hold them all. */
export const API_SURFACE_READ_TIMEOUT_MS = 8000;

async function readSurface(
	read: (signal: AbortSignal) => Promise<Response>
): Promise<ApiSurface | null> {
	const control = new AbortController();
	const timer = globalThis.setTimeout(() => control.abort(), API_SURFACE_READ_TIMEOUT_MS);
	try {
		const response = await read(control.signal);
		if (response.status === 404) return FULL_API_SURFACE;
		if (!response.ok) return null;
		return parseSurface(await response.json());
	} catch {
		return null;
	} finally {
		globalThis.clearTimeout(timer);
	}
}

function parseSurface(body: unknown): ApiSurface | null {
	const { surface, exact, patterns } = (body ?? {}) as {
		surface?: unknown;
		exact?: unknown;
		patterns?: unknown;
	};
	if (surface === 'full') return FULL_API_SURFACE;
	if (surface !== 'listed' || !Array.isArray(exact) || !Array.isArray(patterns)) return null;
	const listed = new Set(exact);
	// A pattern that cannot be built throws, and the read then counts as unanswered.
	const shapes = (patterns as Array<{ methods: string[]; path: string }>).map((shape) => ({
		methods: new Set(shape.methods),
		path: new RegExp(shape.path, 'u')
	}));
	return {
		serves: (method, pathname) =>
			listed.has(`${method} ${pathname}`) ||
			shapes.some((shape) => shape.methods.has(method) && shape.path.test(pathname))
	};
}
