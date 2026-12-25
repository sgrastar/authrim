/**
 * Admin API request helper. Copied from the legacy Admin UI (ar-admin-ui) with one change: the
 * tenant header comes from the console's scope store instead of the legacy settings context.
 * Keep the retry and size-limit behaviour identical; it is part of the Admin API contract.
 *
 * The console adds one thing that changes no answer: it notes when a change is refused because
 * the environment is being updated, so the shell can say so on every page (`releasePause`).
 */
import { isReleasePause } from './api-error';
import { loadApiSurface, recheckApiSurface, refreshApiSurface } from './api-surface';
import { releasePause } from './release-pause.svelte';
import { noteUnavailableAnswer } from './request-notices';
import { abortable, scheduledFetch } from './request-schedule';
import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';

export const API_BASE_URL = import.meta.env.PUBLIC_API_BASE_URL || '';
const MAX_ADMIN_API_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_TENANT_PLACEMENT_WRITE_FENCE_WAIT_MS = 30_000;
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function shouldAttachIdempotencyKey(method?: string): boolean {
	return !IDEMPOTENT_METHODS.has((method ?? 'GET').toUpperCase());
}

export function createIdempotencyKey(): string {
	if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
		return crypto.randomUUID();
	}
	const bytes = new Uint8Array(16);
	if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
		crypto.getRandomValues(bytes);
	}
	return `admin-console-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function resolveTenantId(candidate?: string): string | null {
	return candidate?.trim() || tenantScope.tenantId || null;
}

export function buildAdminHeaders(
	headers?: HeadersInit,
	options: {
		tenantId?: string;
		includeJsonContentType?: boolean;
		skipTenantHeader?: boolean;
		method?: string;
	} = {}
): Headers {
	const resolvedHeaders = new Headers(headers);

	if (options.includeJsonContentType && !resolvedHeaders.has('Content-Type')) {
		resolvedHeaders.set('Content-Type', 'application/json');
	}

	const tenantId = resolveTenantId(options.tenantId);
	if (tenantId && !options.skipTenantHeader) {
		resolvedHeaders.set('X-Tenant-Id', tenantId);
	}

	if (shouldAttachIdempotencyKey(options.method) && !resolvedHeaders.has('Idempotency-Key')) {
		resolvedHeaders.set('Idempotency-Key', createIdempotencyKey());
	}

	return resolvedHeaders;
}

const ADMIN_API_PREFIX = '/api/admin/';
const API_SURFACE_PATH = '/api/admin/me/api-surface';
/**
 * Sent without asking which routes are served: the requests that come before or end a session
 * (nobody can read the list signed out), and the sign-in routes, which another service answers
 * and the list therefore does not name.
 */
const UNLISTED_PATHS: ReadonlySet<string> = new Set([
	API_SURFACE_PATH,
	'/api/admin/me/session',
	'/api/admin/logout'
]);
const UNLISTED_PREFIXES = [
	'/api/admin/auth/',
	'/api/admin/setup-token/',
	'/api/admin/invitations/'
] as const;

/** False only when the deployment says it does not serve this request. */
async function isServed(input: string, request: RequestInit): Promise<boolean> {
	const { pathname } = new URL(input, globalThis.location?.href ?? 'http://localhost');
	if (
		!pathname.startsWith(ADMIN_API_PREFIX) ||
		UNLISTED_PATHS.has(pathname) ||
		UNLISTED_PREFIXES.some((prefix) => pathname.startsWith(prefix))
	) {
		return true;
	}
	const readWith = (options?: { once: boolean }) => (signal: AbortSignal) =>
		scheduledFetch(
			`${API_BASE_URL}${API_SURFACE_PATH}`,
			{ credentials: 'include', signal },
			options
		);
	// A newer read is one request: the next comes after the interval, not from the retries.
	const reread = readWith({ once: true });
	const method = (request.method ?? 'GET').toUpperCase();
	// The read is shared by every request waiting on it, so no one request's signal cancels it;
	// an aborted request only stops waiting.
	const waitFor = (load: typeof loadApiSurface, read: Parameters<typeof loadApiSurface>[0]) =>
		abortable<Awaited<ReturnType<typeof loadApiSurface>>>(request.signal, (resolve, reject) => {
			load(read).then(resolve, reject);
			return () => {};
		});
	if ((await waitFor(loadApiSurface, readWith())).serves(method, pathname)) {
		recheckApiSurface(reread);
		return true;
	}
	// The deployment may serve more than when the list was read: ask again before refusing.
	return (await waitFor(refreshApiSurface, reread)).serves(method, pathname);
}

export async function adminFetch(
	input: string,
	options: RequestInit & {
		tenantId?: string;
		includeJsonContentType?: boolean;
		skipTenantHeader?: boolean;
		/**
		 * Send a read once only, whatever the answer. For the few reads the server acts on (it
		 * consumes a result the first time), where a second attempt would get a different answer.
		 */
		once?: boolean;
	} = {}
): Promise<Response> {
	const {
		tenantId,
		includeJsonContentType = false,
		skipTenantHeader = false,
		once = false,
		headers,
		...rest
	} = options;

	const request: RequestInit = {
		...rest,
		credentials: rest.credentials ?? 'include',
		headers: buildAdminHeaders(headers, {
			tenantId,
			includeJsonContentType,
			skipTenantHeader,
			method: rest.method
		})
	};
	// The same answer the server gives for a route it does not serve, so callers cannot tell.
	if (!(await isServed(input, request))) {
		return new Response(JSON.stringify({ error: 'not_found' }), {
			status: 404,
			headers: { 'content-type': 'application/json' }
		});
	}
	const deadline = Date.now() + MAX_TENANT_PLACEMENT_WRITE_FENCE_WAIT_MS;
	const replayable =
		typeof ReadableStream === 'undefined' || !(request.body instanceof ReadableStream);
	let response: Response;
	while (true) {
		response = await scheduledFetch(input, request, { once });
		if (response.status !== 503 || !replayable) break;
		const body = (await response
			.clone()
			.json()
			.catch(() => null)) as { error?: unknown; extensions?: Record<string, unknown> } | null;
		if (
			body?.error !== 'temporarily_unavailable' ||
			body.extensions?.reason !== 'tenant_placement_write_fence' ||
			body.extensions?.retryable !== true
		) {
			break;
		}
		const configuredDelay = Number(body.extensions.retry_after_ms);
		const delay = Math.min(
			2000,
			Math.max(250, Number.isFinite(configuredDelay) ? configuredDelay : 500)
		);
		if (Date.now() + delay >= deadline) break;
		await new Promise<void>((resolve, reject) => {
			const complete = () => {
				request.signal?.removeEventListener('abort', abort);
				resolve();
			};
			const timer = globalThis.setTimeout(complete, delay);
			const abort = () => {
				globalThis.clearTimeout(timer);
				request.signal?.removeEventListener('abort', abort);
				reject(new DOMException('Admin request was cancelled', 'AbortError'));
			};
			if (request.signal?.aborted) return abort();
			request.signal?.addEventListener('abort', abort, { once: true });
		});
	}

	const contentLength = response.headers.get('content-length');
	if (contentLength) {
		const parsed = Number.parseInt(contentLength, 10);
		if (Number.isFinite(parsed) && parsed > MAX_ADMIN_API_RESPONSE_BYTES) {
			throw new Error('Admin API response is too large');
		}
	}

	const code = await errorCodeOf(response);
	noteReleasePause(response, code, rest.method);
	noteUnavailableAnswer(response, code);
	return response;
}

/**
 * The API's `error` code of a 409 or 503 answer (the statuses whose code can mean a release
 * pause); '' otherwise or when the body is not JSON. A 429 is not read: its notice needs only the
 * status and `Retry-After`, so it is not held up by the body.
 */
async function errorCodeOf(response: Response): Promise<string> {
	if (response.status !== 409 && response.status !== 503) return '';
	const body = (await response
		.clone()
		.json()
		.catch(() => null)) as { error?: unknown } | null;
	return typeof body?.error === 'string' ? body.error : '';
}

/** Keeps `releasePause` in step with what the Admin API just answered. */
function noteReleasePause(response: Response, code: string, method?: string): void {
	if (response.status === 409 || response.status === 503) {
		if (isReleasePause(response.status, code)) releasePause.report();
	} else if (response.ok && shouldAttachIdempotencyKey(method)) {
		releasePause.clear();
	}
}
