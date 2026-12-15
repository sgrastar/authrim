/**
 * The refused-wallet record on the Keyring page.
 *
 *   unknown → hidden            (the admin may not read it, or it cannot be read)
 *   unknown → shown ⇄ working   (start a capture, read again, clear)
 *   shown   → hidden            (the permission or the session went away)
 *
 * It is a diagnostic at the edge of the page: a failure to read it hides it instead of raising an
 * error on a page that is about something else. A failed action is said once, in place. Once the
 * server says the admin may not see the record, what was read is dropped from the page.
 */
import {
	isWalletRefusalAccessError,
	type WalletRefusalClient,
	type WalletRefusalLog
} from '#lib/api/wallet-refusals.js';

const EMPTY: WalletRefusalLog = { canManage: false, capturing: false, captureUntil: 0, items: [] };

export class WalletRefusalLogState {
	/** `null` until the first read answered; `false` when the record is not available here. */
	available = $state<boolean | null>(null);
	log = $state<WalletRefusalLog>(EMPTY);
	working = $state(false);
	failed = $state(false);

	#client: WalletRefusalClient;
	#now: () => number;
	#generation = 0;
	#polling = false;

	constructor(options: { client: WalletRefusalClient; now?: () => number }) {
		this.#client = options.client;
		this.#now = options.now ?? Date.now;
	}

	/** Whether a capture window is open by this page's clock, not only by the last answer. */
	get capturing(): boolean {
		return this.log.capturing && this.log.captureUntil > this.#now();
	}

	/** The first read: decides whether the section is shown at all. */
	async load(): Promise<void> {
		const generation = ++this.#generation;
		try {
			const log = await this.#client.get();
			if (generation !== this.#generation) return;
			this.log = log;
			this.available = true;
		} catch {
			if (generation !== this.#generation) return;
			this.#hide();
		}
	}

	/** Read again, as asked by the admin; a failure is said and keeps what is on screen. */
	async refresh(): Promise<void> {
		if (this.available !== true || this.working) return;
		await this.#run(() => this.#client.get());
	}

	/**
	 * Read again by the page itself while a window is open: one at a time, never over an action
	 * the admin started, and silent about a failure that is not about access.
	 */
	async poll(): Promise<void> {
		if (this.available !== true || this.working || this.#polling) return;
		const generation = this.#generation;
		this.#polling = true;
		try {
			const log = await this.#client.get();
			// An action started meanwhile has the newer answer.
			if (generation === this.#generation) this.log = log;
		} catch (error) {
			if (generation === this.#generation && isWalletRefusalAccessError(error)) this.#hide();
		} finally {
			this.#polling = false;
		}
	}

	async startCapture(): Promise<void> {
		if (this.available !== true || this.working) return;
		await this.#run(() => this.#client.startCapture());
	}

	async clear(): Promise<void> {
		if (this.available !== true || this.working) return;
		await this.#run(() => this.#client.clear());
	}

	async #run(action: () => Promise<WalletRefusalLog>): Promise<void> {
		const generation = ++this.#generation;
		this.working = true;
		this.failed = false;
		try {
			const log = await action();
			if (generation !== this.#generation) return;
			this.log = log;
		} catch (error) {
			if (generation !== this.#generation) return;
			if (isWalletRefusalAccessError(error)) this.#hide();
			else this.failed = true;
		} finally {
			if (generation === this.#generation) this.working = false;
		}
	}

	#hide(): void {
		this.available = false;
		this.log = EMPTY;
		this.failed = false;
	}

	/** The page was left: answers still under way are dropped. */
	destroy(): void {
		this.#generation++;
	}
}
