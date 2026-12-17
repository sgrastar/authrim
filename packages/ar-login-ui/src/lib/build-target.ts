/**
 * Which build this is. The value is fixed when the bundle is built (vite.config.ts defines it
 * from AUTHRIM_LOGIN_UI_TARGET), so it is never guessed from globals at runtime: a Cloudflare
 * build cannot behave like the Node one, nor the other way round.
 */
declare const __AUTHRIM_LOGIN_UI_NODE__: boolean | undefined;

export function isNodeTarget(): boolean {
	return typeof __AUTHRIM_LOGIN_UI_NODE__ !== 'undefined' && __AUTHRIM_LOGIN_UI_NODE__ === true;
}
