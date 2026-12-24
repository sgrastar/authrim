/** Names of the groups and roles that hold per-resource permissions (users stay IDs). */
import type { ResourcePermission } from '#lib/api/check-resources.js';
import type { EndUserGroupsClient } from '#lib/api/end-user-groups.js';
import type { EndUserRole, EndUserRolesClient } from '#lib/api/end-user-roles.js';
import { GroupNames } from './group-names.svelte';
import { roleLabel } from './role-model';

export class HolderNames {
	#groups: GroupNames;
	roles = $state<EndUserRole[]>([]);

	constructor(groups: Pick<EndUserGroupsClient, 'get'>, roles: Pick<EndUserRolesClient, 'list'>) {
		this.#groups = new GroupNames(groups);
		roles
			.list()
			.then((found) => (this.roles = found))
			// Without the names the IDs are shown.
			.catch(() => undefined);
	}

	group(id: string): string | undefined {
		return this.#groups.name(id);
	}

	of(row: Pick<ResourcePermission, 'subject_type' | 'subject_id'>): string | undefined {
		if (row.subject_type === 'group') return this.group(row.subject_id);
		if (row.subject_type !== 'role') return undefined;
		const role = this.roles.find((entry) => entry.id === row.subject_id);
		return role && roleLabel(role);
	}
}
