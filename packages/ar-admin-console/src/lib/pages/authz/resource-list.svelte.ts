/**
 * A list the API gives a page at a time with a cursor and no total: the first page, then more on
 * request. A page that arrives after the list was read again is dropped.
 */
import { ApiError } from '#lib/api/api-error.js';
import type { CursorPage } from '#lib/api/check-resources.js';

export class ResourceCursorList<T> {
	items = $state<T[]>([]);
	next = $state<string | null>(null);
	phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');
	loadingMore = $state(false);
	moreFailed = $state(false);
	#generation = 0;
	#read: (cursor?: string) => Promise<CursorPage<T>>;

	constructor(read: (cursor?: string) => Promise<CursorPage<T>>) {
		this.#read = read;
	}

	load = async (): Promise<void> => {
		const mine = ++this.#generation;
		this.phase = 'loading';
		this.loadingMore = false;
		this.moreFailed = false;
		try {
			const page = await this.#read();
			if (mine !== this.#generation) return;
			this.items = page.items;
			this.next = page.next;
			this.phase = 'ready';
		} catch (failure) {
			if (mine !== this.#generation) return;
			this.phase = failure instanceof ApiError && failure.status === 403 ? 'forbidden' : 'failed';
		}
	};

	more = async (): Promise<void> => {
		if (!this.next || this.loadingMore) return;
		const mine = this.#generation;
		this.loadingMore = true;
		this.moreFailed = false;
		try {
			const page = await this.#read(this.next);
			if (mine !== this.#generation) return;
			this.items = [...this.items, ...page.items];
			this.next = page.next;
		} catch {
			if (mine === this.#generation) this.moreFailed = true;
		} finally {
			if (mine === this.#generation) this.loadingMore = false;
		}
	};
}
