import type { AdminTeamClient } from '#lib/api/admin-team.js';

export type AdminLookup = Pick<AdminTeamClient, 'listAdmins'>;

/**
 * Names of the tenant's administrators by ID. Only the first 100 are read: one beyond them, or
 * all of them when the list cannot be read, is shown by ID.
 */
export async function adminNames(admins: AdminLookup): Promise<ReadonlyMap<string, string>> {
	try {
		const found = await admins.listAdmins({ page: 1, limit: 100 });
		return new Map(found.admins.map((admin) => [admin.id, admin.name?.trim() || admin.email]));
	} catch {
		return new Map();
	}
}
