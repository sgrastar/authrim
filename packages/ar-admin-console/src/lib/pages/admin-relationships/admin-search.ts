import type { AdminTeamClient, TeamAdmin } from '#lib/api/admin-team.js';
import { ApiError } from '#lib/api/api-error.js';
import type { PickerItem } from '#lib/ui/patterns/EntityPicker.svelte';

export type AdminLookup = Pick<AdminTeamClient, 'listAdmins'>;

export const adminName = (admin: Pick<TeamAdmin, 'name' | 'email'>): string =>
	admin.name?.trim() || admin.email;

/**
 * Finding an administrator for the picker, by part of the email address. A typed value that can
 * be an ID is offered as one too, and is all there is when the admin may not read the list.
 */
export function adminSearch(
	admins: AdminLookup,
	options: { typedAsId: string; searchRefused: string; canSearch: boolean }
) {
	const typedItem = (typed: string, description: string): PickerItem[] =>
		typed && !/[\s@]/.test(typed)
			? [{ value: typed, label: typed, description, icon: 'userCircleDashed' }]
			: [];
	return async (query: string, signal: AbortSignal): Promise<PickerItem[]> => {
		const typed = query.trim();
		if (!options.canSearch) return typedItem(typed, options.typedAsId);
		try {
			const page = await admins.listAdmins(
				{ page: 1, limit: 10, email: typed || undefined },
				signal
			);
			const found: PickerItem[] = page.admins.map((admin) => ({
				value: admin.id,
				label: adminName(admin),
				description: admin.email,
				icon: 'userCircle'
			}));
			if (!found.some((item) => item.value === typed)) {
				found.push(...typedItem(typed, options.typedAsId));
			}
			return found;
		} catch (failure) {
			if (failure instanceof ApiError && failure.status === 403) {
				return typedItem(typed, options.searchRefused);
			}
			throw failure;
		}
	};
}
