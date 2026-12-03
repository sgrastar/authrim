import { redirect } from '@sveltejs/kit';

/** Moved from Settings to access; an old link lands on the new page. */
export const load = () => {
	redirect(308, '/admin/access/authorization');
};
