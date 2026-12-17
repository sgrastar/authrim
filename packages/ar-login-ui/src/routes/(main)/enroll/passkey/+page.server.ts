import type { PageServerLoad } from './$types';

/**
 * The page loads nothing: the link's secret lives in the URL fragment, which the browser never
 * sends to the server. The response is not stored anywhere.
 */
export const load: PageServerLoad = async (event) => {
	event.setHeaders({ 'Cache-Control': 'private, no-store' });
	return {};
};
