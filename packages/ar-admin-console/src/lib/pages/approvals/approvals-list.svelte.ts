/**
 * The approval requests of the platform's tenants, as both approval pages read them: the API lists
 * one tenant at a time, so each is asked; a tenant that does not answer is named and the others are
 * shown. With very many tenants, one is chosen.
 */
import type { AdminTeamClient } from '#lib/api/admin-team.js';
import { ApiError } from '#lib/api/api-error.js';
import type { ApprovalRequest, ApprovalsClient } from '#lib/api/approvals.js';
import { ALL_TENANTS_LIMIT } from './approvals-model';

export type TeamOf = (tenantId: string) => Pick<AdminTeamClient, 'listAdmins'>;

export interface ApprovalsListOptions {
	client: Pick<ApprovalsClient, 'list'>;
	tenants: ReadonlyArray<{ id: string; name: string }>;
	/** The tenant the console has selected: the one shown when they cannot all be read. */
	currentTenantId: string;
	/** Absent when the caller may not read administrators: IDs are shown. */
	teamOf?: TeamOf;
}

export type ApprovalsList = ReturnType<typeof createApprovalsList>;

export function createApprovalsList(options: () => ApprovalsListOptions) {
	const canReadAll = $derived(options().tenants.length <= ALL_TENANTS_LIMIT);
	/** '' is every tenant. */
	let chosen = $state(
		options().tenants.length <= ALL_TENANTS_LIMIT ? '' : options().currentTenantId
	);
	let phase = $state<'loading' | 'ready' | 'forbidden' | 'failed'>('loading');
	let requests = $state.raw<ApprovalRequest[]>([]);
	let unread = $state.raw<string[]>([]);
	let cut = $state.raw<string[]>([]);
	let names = $state.raw<Record<string, Record<string, string>>>({});
	let latest = 0;

	/** Names only help reading: where they cannot be read the ID stays. */
	function readNames(teamOf: TeamOf) {
		for (const { id: tenantId } of options().tenants) {
			if (names[tenantId] || !requests.some((row) => row.tenantId === tenantId)) continue;
			teamOf(tenantId)
				.listAdmins({ page: 1, limit: 100 })
				.then(
					({ admins }) => {
						const entries = admins.map((admin) => [admin.id, admin.name || admin.email]);
						names = { ...names, [tenantId]: Object.fromEntries(entries) };
					},
					() => undefined
				);
		}
	}

	return {
		get chosen() {
			return chosen;
		},
		get canReadAll() {
			return canReadAll;
		},
		get phase() {
			return phase;
		},
		get requests() {
			return requests;
		},
		/** Tenants that did not answer. */
		get unread() {
			return unread;
		},
		/** Tenants with more requests than the API gives. */
		get cut() {
			return cut;
		},
		tenantName: (id: string) => options().tenants.find((tenant) => tenant.id === id)?.name ?? id,
		adminName: (tenantId: string, id: string): string | null => names[tenantId]?.[id] ?? null,

		async load(quiet = false): Promise<void> {
			const { client, tenants, teamOf } = options();
			const mine = ++latest;
			if (!quiet) phase = 'loading';
			const ids = chosen ? [chosen] : tenants.map((tenant) => tenant.id);
			const results = await Promise.allSettled(ids.map((id) => client.list(id)));
			if (mine !== latest) return;
			const failures = results.flatMap((result) =>
				result.status === 'rejected' ? [result.reason as unknown] : []
			);
			if (failures.length > 0 && failures.length === ids.length) {
				const refused = failures.every((error) => error instanceof ApiError && error.forbidden);
				phase = refused ? 'forbidden' : 'failed';
				return;
			}
			requests = results.flatMap((result) =>
				result.status === 'fulfilled' ? result.value.requests : []
			);
			unread = ids.filter((_, index) => results[index].status === 'rejected');
			cut = ids.filter((_, index) => {
				const result = results[index];
				return result.status === 'fulfilled' && result.value.cut;
			});
			phase = 'ready';
			if (teamOf) readNames(teamOf);
		},

		choose(tenantId: string): void {
			chosen = tenantId;
			void this.load();
		}
	};
}
