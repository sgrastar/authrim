/**
 * How the console sends Admin API requests: a few at a time, and patiently when the serving side
 * turns a read away. Some deployments accept only a few concurrent requests and refuse the rest
 * with 503 before the application sees them, while a page asks for many things at once.
 */
import { retryAfterSeconds } from './request-notices';

/** Matched to a serving side that accepts only a few requests at a time. */
export const ADMIN_API_MAX_IN_FLIGHT = 4;

/** Waits before the second, third and fourth attempt of a refused read, before jitter. */
const RETRY_DELAYS_MS = [300, 900, 2000] as const;
const RETRY_JITTER = 0.2;
const MAX_RETRY_AFTER_MS = 5000;
/** Only these: a refused change may still have been made, and is never sent again here. */
const RETRIED_METHODS = new Set(['GET', 'HEAD']);

let inFlight = 0;
/** Requests waiting for a place, first come first served. */
let waiting: Array<() => void> = [];

/** Empties the queue and frees every place (tests). */
export function resetRequestSchedule(): void {
	inFlight = 0;
	waiting = [];
}

function abortReason(signal: AbortSignal): unknown {
	return signal.reason ?? new DOMException('Admin request was cancelled', 'AbortError');
}

/** Runs `run` unless `signal` aborts first; `run` returns how to undo what it set up. */
export function abortable<T>(
	signal: AbortSignal | null | undefined,
	run: (resolve: (value: T) => void, reject: (reason: unknown) => void) => () => void
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		if (signal?.aborted) return reject(abortReason(signal));
		let cancel: () => void = () => {};
		const abort = () => {
			cancel();
			reject(abortReason(signal as AbortSignal));
		};
		signal?.addEventListener('abort', abort, { once: true });
		cancel = run((value) => {
			signal?.removeEventListener('abort', abort);
			resolve(value);
		}, reject);
	});
}

function takePlace(signal: AbortSignal | null | undefined): Promise<void> {
	return abortable<void>(signal, (resolve) => {
		const start = () => {
			inFlight += 1;
			resolve();
		};
		if (inFlight < ADMIN_API_MAX_IN_FLIGHT) start();
		else waiting.push(start);
		return () => {
			waiting = waiting.filter((other) => other !== start);
		};
	});
}

function leavePlace(): void {
	inFlight = Math.max(0, inFlight - 1);
	waiting.shift()?.();
}

/**
 * Longer than any answer the serving side can still give. A request without an answer by then
 * gives its place up (it is not cancelled: a change may yet be made), so that four of them cannot
 * keep every later request, signing out included, from being sent.
 */
export const PLACE_HOLD_MS = 35_000;

/** A place is held until the answer's headers arrive, not while the caller reads the body. */
async function sendInTurn(input: string, request: RequestInit): Promise<Response> {
	await takePlace(request.signal);
	let held = true;
	const leave = () => {
		if (!held) return;
		held = false;
		globalThis.clearTimeout(timer);
		leavePlace();
	};
	const timer = globalThis.setTimeout(leave, PLACE_HOLD_MS);
	try {
		return await fetch(input, request);
	} finally {
		leave();
	}
}

/**
 * A 503 that says the tenant is taking no writes for a moment has its own wait, kept by
 * `adminFetch`; retrying it here as well would multiply the attempts.
 */
async function isWriteFence(response: Response): Promise<boolean> {
	if (response.status !== 503) return false;
	const body = (await response
		.clone()
		.json()
		.catch(() => null)) as { extensions?: { reason?: unknown } } | null;
	return body?.extensions?.reason === 'tenant_placement_write_fence';
}

function retryDelay(response: Response, attempt: number): number {
	const asked = retryAfterSeconds(response);
	if (asked !== null) return Math.min(MAX_RETRY_AFTER_MS, asked * 1000);
	return RETRY_DELAYS_MS[attempt] * (1 + RETRY_JITTER * (2 * Math.random() - 1));
}

/**
 * `fetch`, in turn, with a refused read (503 or 429) tried again a few times. The last answer is
 * returned as it came. `once`: never again, for a read the server acts on.
 */
export async function scheduledFetch(
	input: string,
	request: RequestInit,
	options: { once?: boolean } = {}
): Promise<Response> {
	const retried = !options.once && RETRIED_METHODS.has((request.method ?? 'GET').toUpperCase());
	for (let attempt = 0; ; attempt += 1) {
		const response = await sendInTurn(input, request);
		if (
			!retried ||
			attempt >= RETRY_DELAYS_MS.length ||
			(response.status !== 503 && response.status !== 429) ||
			request.signal?.aborted ||
			(await isWriteFence(response))
		) {
			return response;
		}
		await abortable<void>(request.signal, (resolve) => {
			const timer = globalThis.setTimeout(resolve, retryDelay(response, attempt));
			return () => globalThis.clearTimeout(timer);
		});
	}
}
