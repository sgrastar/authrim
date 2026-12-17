/**
 * The internal header that carries the verified edge context to the Login UI. Set only by an
 * entry that removes a visitor's copy first: the Worker entry (src/edge-worker.ts) or the Node
 * start entry; read by lib/server/edge-context.ts. Kept apart (no SvelteKit imports) so either
 * entry can use it.
 */
export const EDGE_CONTEXT_HEADER = 'x-authrim-edge-context';

/**
 * Set by an entry (Worker or Node) when it loads. Only behind it is the header trustworthy: under
 * `vite dev` or `vite preview` no entry removes a visitor's copy, so the header is not read.
 */
const EDGE_ENTRY_MARK = Symbol.for('authrim.login-ui.edge-entry');

export function markEdgeEntry(): void {
	(globalThis as Record<symbol, unknown>)[EDGE_ENTRY_MARK] = true;
}

export function behindEdgeEntry(): boolean {
	return (globalThis as Record<symbol, unknown>)[EDGE_ENTRY_MARK] === true;
}

export interface RouterEdgeContext {
	originVerified?: unknown;
	clientIp?: unknown;
	publicOrigin?: unknown;
}

const MAX_CLIENT_IP_LENGTH = 64;
const MAX_ORIGIN_LENGTH = 256;

/**
 * The header value for a verified context; anything malformed is dropped, never passed on.
 * Both entries use it: the Worker entry (from the Router's RPC arguments) and the Node start
 * entry (from what it verified at its own ingress).
 */
export function edgeContextHeaderValue(context: RouterEdgeContext | null | undefined): string {
	// Null is the answer for a safe method; anything else that is not a boolean is
	// unverified. The Login UI accepts an unsafe lite request only on `true`.
	const originVerified =
		typeof context?.originVerified === 'boolean' || context?.originVerified === null
			? context.originVerified
			: false;
	const clientIp =
		typeof context?.clientIp === 'string' && context.clientIp.length <= MAX_CLIENT_IP_LENGTH
			? context.clientIp
			: null;
	const publicOrigin =
		typeof context?.publicOrigin === 'string' && context.publicOrigin.length <= MAX_ORIGIN_LENGTH
			? context.publicOrigin
			: null;
	return JSON.stringify({ v: 1, originVerified, clientIp, publicOrigin });
}
