import { redirect } from '@sveltejs/kit';

/** Moved from Settings to authentication; an old link lands on the new page. */
export const load = () => {
	redirect(308, '/admin/authentication/signing-keys');
};
