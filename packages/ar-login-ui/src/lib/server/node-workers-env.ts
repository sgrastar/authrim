// Node.js stand-in for `cloudflare:workers` (aliased in vite.config.ts for the Node build only).
// A Proxy reads process.env on every access, so values set after import are still seen and
// nothing is copied at module load.

// Worker bindings are objects; process.env only holds strings. A variable that happens to carry a
// binding's name must not be taken for the binding, so these names are never served. (The Node
// build has no service binding to the API and no lite transaction service.)
const OBJECT_BINDINGS: ReadonlySet<string> = new Set(['AR_ROUTER', 'API_SERVICE', 'LITE_TXN']);

const visible = (key: string | symbol): key is string =>
	typeof key === 'string' && !OBJECT_BINDINGS.has(key);

export const env: Record<string, unknown> = new Proxy({} as Record<string, unknown>, {
	get: (_target, key) => (visible(key) ? process.env[key] : undefined),
	has: (_target, key) => visible(key) && key in process.env
});
