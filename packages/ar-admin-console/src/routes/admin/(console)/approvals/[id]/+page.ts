import { redirect } from '@sveltejs/kit';
import { QUEUE_HREF } from '#lib/pages/approvals/approvals-model.js';
import type { PageLoad } from './$types';

/** The address the API's approval notices link to; the request's page is under the queue. */
export const load: PageLoad = ({ params, url }) => {
	redirect(307, `${QUEUE_HREF}/${encodeURIComponent(params.id)}${url.search}`);
};
