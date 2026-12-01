/**
 * What the console says, on every page, when the Admin API answers that it cannot serve a request
 * right now: a toast, since the page itself may show nothing (a list that simply stays empty, a
 * save bar that keeps spinning). The page still handles the answer as before; this only tells the
 * admin why, and when to try again. A page that also names what failed ("could not delete X")
 * keeps doing so: that toast says what, this one says why.
 *
 *   429 → the request limit was hit (the limit is per client address and endpoint group)
 *   503 → the service is not available for the moment
 *
 * A 503 that says changes are paused for a release gets no toast here: `releasePause` turns the
 * shell banner on for it, and pages that need their own wording (the mapping save, the theme
 * list) show it themselves, so a toast would say the same thing twice.
 *
 * Each case is shown once while its toast is on screen (closed by hand, pushed out, or timed
 * out, it can show again): a page that fires several requests at once must not stack the same
 * toast, and a later answer must not go unannounced. A later 429 that asks for a longer wait
 * replaces the toast on screen, so the wait the admin reads is never too short.
 */
import { isReleasePause } from './api-error';
import { t } from '#lib/i18n/i18n.svelte.js';
import { toast } from '#lib/ui/toast/toast.svelte.js';

/**
 * Seconds from a `Retry-After` header given in seconds (a non-negative integer); `null` when the
 * header is absent, a date, or not a number.
 */
export function retryAfterSeconds(response: Response): number | null {
	const raw = response.headers.get('Retry-After')?.trim() ?? '';
	if (!/^\d+$/u.test(raw)) return null;
	const seconds = Number.parseInt(raw, 10);
	return Number.isSafeInteger(seconds) ? seconds : null;
}

/** The toast on screen for each notice, if any; checked against the toaster, never assumed. */
const shown = {
	limited: null as string | null,
	/** The wait, in seconds, that the toast on screen names; 0 when it names none. */
	limitedSeconds: 0,
	unavailable: null as string | null
};

function onScreen(id: string | null): boolean {
	return id !== null && toast.items.some((item) => item.id === id);
}

/**
 * Shows the toast for a 429 or 503 answer; does nothing for any other status. `code` is the
 * API's `error` code, already read from the answer by the caller.
 */
export function noteUnavailableAnswer(response: Response, code: string): void {
	if (response.status === 429) {
		const seconds = retryAfterSeconds(response);
		if (onScreen(shown.limited)) {
			// Still on screen: only a named wait longer than the one it names replaces it. Compared
			// as the seconds the API said, not as clock deadlines: two answers about the same limit
			// that arrive a few ms apart name the same wait and must keep the one toast.
			if (seconds === null || seconds <= shown.limitedSeconds) return;
			toast.dismiss(shown.limited as string);
		}
		shown.limitedSeconds = seconds ?? 0;
		// One second or none is "a moment": the wait is named only when it is worth waiting for.
		shown.limited = toast.warning(
			seconds !== null && seconds > 1
				? t('common.rateLimitedRetryIn', { seconds })
				: t('common.rateLimited'),
			{ dedupeWindow: 0 }
		);
		return;
	}
	if (response.status !== 503 || isReleasePause(503, code)) return;
	if (onScreen(shown.unavailable)) return;
	shown.unavailable = toast.error(t('common.serviceUnavailable'), { dedupeWindow: 0 });
}
