/**
 * In-memory guest accounts and retention for Storybook and tests. Follows the Admin API's rules
 * the page reacts to: the list and previews come a page at a time, a preview covers active guests
 * only and counts days from creation, applying changes exactly the accounts of one preview, and a
 * preview made before the setting changed is refused (409 `retention_policy_changed`).
 */
import type {
	AccountLifecycleClient,
	GuestAccount,
	RetentionItem,
	RetentionPreview
} from '../account-lifecycle';
import { ApiError, ConflictError } from '../api-error';

export type FakeLifecycleCall = keyof AccountLifecycleClient;

export interface FakeAccountLifecycleOptions {
	guests?: GuestAccount[];
	/** The saved number of days; null when automatic deletion is off. */
	days?: number | null;
	delay?: number;
	failOn?: Partial<Record<FakeLifecycleCall, 403 | 409 | 500 | 503>>;
}

export const FAKE_NOW = Date.UTC(2026, 11, 24, 2, 0, 0);
const DAY = 86_400_000;

const conflict = (error: string) => new ConflictError('fake', { error });

function guest(userId: string, ageDays: number, changes: Partial<GuestAccount> = {}): GuestAccount {
	return {
		userId,
		phase: 'active',
		createdAt: FAKE_NOW - ageDays * DAY,
		deletionDueAt: null,
		overdueSeconds: 0,
		retrying: false,
		...changes
	};
}

export function sampleGuests(): GuestAccount[] {
	return [
		guest('guest_01a9', 45),
		guest('guest_02c4', 12, { deletionDueAt: FAKE_NOW + 18 * DAY }),
		guest('guest_03f7', 3, { phase: 'upgrading' }),
		guest('guest_04b1', 61, { phase: 'registered' }),
		guest('guest_05d8', 33, {
			phase: 'deleting',
			deletionDueAt: FAKE_NOW - 3 * DAY,
			overdueSeconds: 3 * 86_400,
			retrying: true
		}),
		guest('guest_06e2', 90, { phase: 'deleted', deletionDueAt: FAKE_NOW - 60 * DAY })
	];
}

export function fakeAccountLifecycle(
	options: FakeAccountLifecycleOptions = {}
): AccountLifecycleClient & { setDays(days: number | null): void } {
	const guests = (options.guests ?? sampleGuests()).map((item) => ({ ...item }));
	let days = options.days === undefined ? 30 : options.days;
	const previews = new Map<string, { days: number | null; items: RetentionItem[] }>();
	let next = 1;

	const fail = async (call: FakeLifecycleCall) => {
		await new Promise((resolve) => setTimeout(resolve, options.delay ?? 0));
		const status = options.failOn?.[call];
		if (status === 409) throw conflict('retention_preview_expired');
		if (status) throw new ApiError(status, status === 403 ? 'forbidden' : 'error', 'fake');
	};
	const page = <T>(all: T[], cursor: string | undefined, limit: number) => {
		const from = cursor ? Number(cursor) : 0;
		const to = from + limit;
		return { items: all.slice(from, to), nextCursor: to < all.length ? String(to) : null };
	};

	return {
		setDays(value) {
			days = value;
		},
		async listGuests({ cursor, limit = 100 } = {}) {
			await fail('listGuests');
			const found = page(guests, cursor, limit);
			return { ...found, items: found.items.map((item) => ({ ...item })), observedAt: FAKE_NOW };
		},
		async previewRetention({ cursor, limit = 100 } = {}): Promise<RetentionPreview> {
			await fail('previewRetention');
			const active = guests.filter((item) => item.phase === 'active');
			const found = page(active, cursor, limit);
			const items = found.items.map((item) => ({
				userId: item.userId,
				createdAt: item.createdAt,
				previousDueAt: item.deletionDueAt,
				newDueAt: days === null ? null : item.createdAt + days * DAY
			}));
			const token = `preview-${next++}`;
			previews.set(token, { days, items });
			return {
				token,
				expiresAt: Date.now() + 15 * 60_000,
				days,
				dueNow: items.filter((item) => item.newDueAt !== null && item.newDueAt <= Date.now())
					.length,
				nextCursor: found.nextCursor,
				items
			};
		},
		async applyRetention(token) {
			await fail('applyRetention');
			const preview = previews.get(token);
			if (!preview) throw conflict('retention_preview_expired');
			if (preview.days !== days) throw conflict('retention_policy_changed');
			let applied = 0;
			let unchanged = 0;
			let skipped = 0;
			for (const item of preview.items) {
				const current = guests.find((candidate) => candidate.userId === item.userId);
				if (!current || current.phase !== 'active') skipped += 1;
				else if (item.previousDueAt === item.newDueAt) unchanged += 1;
				else {
					current.deletionDueAt = item.newDueAt;
					applied += 1;
				}
			}
			return { applied, unchanged, skipped, total: preview.items.length };
		}
	};
}
