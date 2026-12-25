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

/** A surface read from a list, with the list kept so that a newer one can be compared with it. */
interface ListedSurface extends ApiSurface {
	exact: ReadonlySet<string>;
	/** One `METHOD pattern` per method of each pattern. */
	shapes: ReadonlySet<string>;
}

let pending: Promise<ApiSurface> | null = null;
/** What `pending` resolved to; null until a read has given an answer. */
let settled: ApiSurface | null = null;
/** When the kept surface was last read, or asked for again. */
let readAt = 0;
/** A newer read under way (see `refreshApiSurface`). */
let refreshing: Promise<ApiSurface> | null = null;
const widenedListeners = new Set<() => void>();

/**
 * The surface, read once for the page and then kept, to be read again only as `refreshApiSurface`
 * says. Signing out loads the console anew. A first read that gave no answer (offline, signed
 * out, a 5xx) counts as the whole API for the requests waiting on it and is made again for a
 * later one; a 404 is an answer (a server that has no such list) and is kept.
 */
export function loadApiSurface(
	read: (signal: AbortSignal) => Promise<Response>
): Promise<ApiSurface> {
	if (pending) return pending;
	const loading: Promise<ApiSurface> = readSurface(read).then((surface) => {
		// A read that was superseded (reset) still answers its waiters, but changes nothing.
		if (pending === loading) {
			if (surface) {
				settled = surface;
				readAt = Date.now();
			} else {
				pending = null;
			}
		}
		return surface ?? FULL_API_SURFACE;
	});
	pending = loading;
	return loading;
}

/** A kept surface younger than this is not read again for a request it does not serve. */
export const API_SURFACE_REFRESH_AFTER_MS = 30_000;

/** A kept list older than this is read again even while it serves what is asked. */
export const API_SURFACE_RECHECK_AFTER_MS = 120_000;

/**
 * The surface for a request the kept one does not serve. A deployment can come to serve more
 * under a signed-in page (a setup that opens the write routes after the first administrator has
 * signed in), and the kept list would then refuse those routes until the page is loaded again. So
 * the list is read once more, at most once per `API_SURFACE_REFRESH_AFTER_MS` and once for all
 * the requests waiting on it. A read that gives no answer keeps the list there was. The whole API
 * cannot grow, so it is never read again.
 */
export function refreshApiSurface(
	read: (signal: AbortSignal) => Promise<Response>
): Promise<ApiSurface> {
	const kept = pending;
	if (!kept) return loadApiSurface(read);
	if (refreshing) return refreshing;
	const previous = settled;
	if (
		!previous ||
		previous === FULL_API_SURFACE ||
		Date.now() - readAt < API_SURFACE_REFRESH_AFTER_MS
	) {
		return kept;
	}
	const loading: Promise<ApiSurface> = readSurface(read)
		.then((surface) => {
			// Superseded by a reset: the state now belongs to another read.
			if (pending !== kept) return surface ?? previous;
			// Counted from the attempt, so an unanswered read is not repeated for every request.
			readAt = Date.now();
			if (!surface) return previous;
			settled = surface;
			pending = Promise.resolve(surface);
			if (isWider(previous, surface)) widenedListeners.forEach((listener) => listener());
			return surface;
		})
		.finally(() => {
			if (refreshing === loading) refreshing = null;
		});
	refreshing = loading;
	return loading;
}

/**
 * For a request the kept list does serve: parts of a page that found a route missing do not ask
 * for it again, so an old list is read in the background to notice that there is now more.
 */
export function recheckApiSurface(read: (signal: AbortSignal) => Promise<Response>): void {
	// Only what is kept can be old: after a first read that gave no answer there is nothing yet.
	if (settled && Date.now() - readAt >= API_SURFACE_RECHECK_AFTER_MS) void refreshApiSurface(read);
}

/** Calls `listener` whenever a newer list serves something the one before did not. */
export function onApiSurfaceWidened(listener: () => void): () => void {
	widenedListeners.add(listener);
	return () => {
		widenedListeners.delete(listener);
	};
}

function isListed(surface: ApiSurface): surface is ListedSurface {
	return 'shapes' in surface;
}

/**
 * Patterns are compared as written, not by what they match: one rewritten to match less also
 * counts as more. The cost of that is a notice to load the page again, never a hidden route.
 */
function isWider(before: ApiSurface, after: ApiSurface): boolean {
	if (before === FULL_API_SURFACE) return false;
	if (after === FULL_API_SURFACE) return true;
	if (!isListed(before) || !isListed(after)) return false;
	return (
		[...after.exact].some((route) => {
			const [method, pathname] = route.split(' ');
			return !before.serves(method, pathname);
		}) || [...after.shapes].some((shape) => !before.shapes.has(shape))
	);
}

/** Forgets what was read (tests), or takes `surface` as if it had been read. */
export function resetApiSurface(surface?: ApiSurface): void {
	pending = surface ? Promise.resolve(surface) : null;
	settled = surface ?? null;
	readAt = surface ? Date.now() : 0;
	refreshing = null;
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
	const listed = new Set<string>(exact);
	// A pattern that cannot be built throws, and the read then counts as unanswered.
	const shapes = (patterns as Array<{ methods: string[]; path: string }>).map((shape) => ({
		methods: new Set(shape.methods),
		path: new RegExp(shape.path, 'u')
	}));
	const surfaceRead: ListedSurface = {
		exact: listed,
		shapes: new Set(
			shapes.flatMap((shape) =>
				[...shape.methods].map((method) => `${method} ${shape.path.source}`)
			)
		),
		serves: (method, pathname) =>
			listed.has(`${method} ${pathname}`) ||
			shapes.some((shape) => shape.methods.has(method) && shape.path.test(pathname))
	};
	return surfaceRead;
}
