/**
 * Which tenant tenant-scoped pages operate on. Sent to the Admin API as X-Tenant-Id by
 * admin-request.ts. Platform administrators can pick any tenant; tenant administrators only
 * ever see their own, so the switcher offers no choice to them.
 */
import { adminFetch, API_BASE_URL } from '#lib/api/admin-request.js';

export interface TenantRef {
	id: string;
	name: string;
	/** What the list said about it; absent for the session's own tenant when the list is unavailable. */
	lifecycleState?: string;
}

/** A tenant being deleted (or gone) can no longer be worked on: shown, but not chosen. */
export function isWorkable(tenant: { lifecycleState?: string }): boolean {
	return tenant.lifecycleState !== 'deleting' && tenant.lifecycleState !== 'deleted';
}

const STORAGE_KEY = 'authrim-console-tenant';

function readStored(): string | null {
	try {
		return sessionStorage.getItem(STORAGE_KEY);
	} catch {
		return null;
	}
}

function writeStored(id: string): void {
	try {
		sessionStorage.setItem(STORAGE_KEY, id);
	} catch {
		// Storage blocked: the selection lasts for this page only.
	}
}

let tenantId = $state<string | null>(null);
let tenants = $state<TenantRef[]>([]);
/** What the last `load` was given, so `reload` can read the list again. */
let lastLoad: { homeTenantId: string | null; canListAll: boolean } | null = null;

/**
 * The platform's tenant list; `forbidden` when the session may no longer read it (401, 403),
 * null when the read failed for the moment (offline, a 5xx).
 */
async function fetchList(): Promise<TenantRef[] | 'forbidden' | null> {
	try {
		const response = await adminFetch(`${API_BASE_URL}/api/admin/tenants`, {
			skipTenantHeader: true
		});
		if (response.status === 401 || response.status === 403) return 'forbidden';
		if (!response.ok) return null;
		const data = (await response.json()) as {
			tenants?: Array<{ id: string; name?: string; lifecycle_state?: string }>;
		};
		// A body without the list (truncated, another shape) is a failed read, not an empty list.
		if (!Array.isArray(data.tenants)) return null;
		return data.tenants.map((t) => ({
			id: t.id,
			name: t.name || t.id,
			lifecycleState: t.lifecycle_state
		}));
	} catch {
		return null;
	}
}

/** Reads overlap (a page opens while a deletion reloads): only the latest one may apply. */
// Reads of the list are numbered as they start. A response is applied unless a later read has
// already been applied: a late answer never undoes a newer one, yet an older conclusive answer
// still lands when the reads that overtook it have failed or are still on their way.
let readSequence = 0;
let appliedSequence = 0;

export const tenantScope = {
	get tenantId(): string | null {
		return tenantId;
	},
	get tenants(): readonly TenantRef[] {
		return tenants;
	},
	/** The tenants that can be given something to do (a grant's reach): those not being deleted. */
	get workableTenants(): readonly TenantRef[] {
		return tenants.filter(isWorkable);
	},
	get current(): TenantRef | null {
		return (
			tenants.find((t) => t.id === tenantId) ?? (tenantId ? { id: tenantId, name: tenantId } : null)
		);
	},

	/**
	 * Loads the tenants this administrator can operate on. `homeTenantId` is the tenant of the
	 * session, used when the list is unavailable (tenant administrators).
	 */
	async load(homeTenantId: string | null, canListAll: boolean): Promise<void> {
		lastLoad = { homeTenantId, canListAll };
		const sequence = ++readSequence;
		const read = canListAll ? await fetchList() : [];
		if (sequence < appliedSequence) return;
		appliedSequence = sequence;
		this.apply(read === 'forbidden' || read === null ? [] : read, homeTenantId);
	},

	/** Keeps `list` as the tenants, and a selection that is still among them. */
	apply(read: TenantRef[], homeTenantId: string | null): void {
		let list = read;
		if (list.length === 0 && homeTenantId) list = [{ id: homeTenantId, name: homeTenantId }];
		// Nothing left to choose: the session's own tenant is still what the calls act on, so the
		// switcher must be able to show it.
		if (homeTenantId && !list.some(isWorkable) && !list.some((t) => t.id === homeTenantId)) {
			list = [...list, { id: homeTenantId, name: homeTenantId }];
		}
		tenants = list;
		// The selection of this page first (storage may be blocked), then the stored one.
		const workable = list.filter(isWorkable);
		const next =
			[tenantId, readStored()].find((id) => id && workable.some((t) => t.id === id)) ??
			workable[0]?.id ??
			homeTenantId;
		tenantId = next ?? null;
		if (next) writeStored(next);
	},

	/**
	 * The API accepted the deletion of a tenant: it is no longer a choice, and a selection on it
	 * moves, before the list is read again (a read that fails would otherwise keep it).
	 */
	deleting(id: string): void {
		if (!lastLoad) return;
		// A read that started before the deletion was accepted may still list the tenant as
		// workable (even one not listed here yet): its answer is not applied.
		appliedSequence = ++readSequence;
		if (!tenants.some((t) => t.id === id && isWorkable(t))) return;
		this.apply(
			tenants.map((t) => (t.id === id ? { ...t, lifecycleState: 'deleting' } : t)),
			lastLoad.homeTenantId
		);
	},

	/**
	 * Reads the list again (a tenant was created, copied or deleted). The selection is kept while
	 * the tenant is still listed.
	 */
	async reload(): Promise<void> {
		if (!lastLoad?.canListAll) return;
		const sequence = ++readSequence;
		const read = await fetchList();
		// A refresh that fails for the moment leaves what is known: replacing the list with the
		// home tenant alone would silently move the selection there. One the session may no
		// longer make drops the choices, as the first load would.
		if (read === null || sequence < appliedSequence) return;
		appliedSequence = sequence;
		this.apply(read === 'forbidden' ? [] : read, lastLoad.homeTenantId);
	},

	select(id: string): void {
		if (!tenants.some((t) => t.id === id && isWorkable(t))) return;
		tenantId = id;
		writeStored(id);
	}
};
