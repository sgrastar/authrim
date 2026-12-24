import { serverNow } from '#lib/api/approvals.js';

/**
 * The server's time, kept current while a page is open: requests run out within minutes. Read
 * anew on each tick, so a later read of the server's time corrects it at once.
 */
export function createClock(everyMs = 5_000) {
	let tick = $state(0);
	$effect(() => {
		const timer = setInterval(() => (tick += 1), everyMs);
		return () => clearInterval(timer);
	});
	return {
		get now() {
			void tick;
			return serverNow();
		}
	};
}
