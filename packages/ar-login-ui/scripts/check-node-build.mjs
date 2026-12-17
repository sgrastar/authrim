// Checks the Node.js build (`pnpm run build:node`):
// 1. no file of build-node/ may import a `cloudflare:` module (there is no Worker runtime);
// 2. adapter-node's handler loads on an ephemeral local port and serves a static asset and the
//    sign-in page.
import { createServer } from 'node:http';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = join(root, 'build-node');
const handlerPath = join(buildDir, 'handler.js');
const assetDir = join(buildDir, 'client', '_authrim_login', 'immutable');

function fail(message) {
	console.error(`FAIL: ${message}`);
	process.exitCode = 1;
}

function* walk(dir) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) yield* walk(full);
		else yield full;
	}
}

function findAsset(dir, prefix) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			const found = findAsset(full, `${prefix}/${entry.name}`);
			if (found) return found;
		} else if (entry.name.endsWith('.js')) {
			return `${prefix}/${entry.name}`;
		}
	}
	return null;
}

if (!existsSync(handlerPath) || !existsSync(assetDir)) {
	fail('build-node is missing; run `pnpm run build:node` first');
} else {
	// A static import, re-export, dynamic import or require of a `cloudflare:` module is a use of
	// the Worker runtime; the Node output must not contain one. (Comments that mention the name
	// are not imports.)
	const importPattern = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`]cloudflare:/;
	for (const file of walk(buildDir)) {
		if (!/\.(m?js|cjs|ts|json)$/.test(file)) continue;
		if (importPattern.test(readFileSync(file, 'utf8'))) {
			fail(`${relative(root, file)} imports a cloudflare: module`);
		}
	}

	const { handler } = await import(pathToFileURL(handlerPath).href);
	const assetPath = findAsset(assetDir, '/_authrim_login/immutable');
	const server = createServer(handler);
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	try {
		if (!assetPath) fail('no .js asset found under build-node/client/_authrim_login');
		else {
			const res = await fetch(base + assetPath);
			console.log(`GET ${assetPath} -> ${res.status}`);
			if (res.status !== 200) fail(`static asset returned ${res.status}`);
		}
		const login = await fetch(`${base}/login`, { redirect: 'manual' });
		const type = login.headers.get('content-type') ?? '';
		console.log(`GET /login -> ${login.status}`);
		// The sign-in page is server-rendered: anything but an HTML 200 means the build cannot
		// serve it (without an entry nothing vouches for the request, so no API call is made).
		if (login.status !== 200 || !type.startsWith('text/html')) {
			fail(`/login returned ${login.status} (${type || 'no content-type'})`);
		}
	} finally {
		server.closeAllConnections?.();
		await new Promise((resolve) => server.close(resolve));
	}
}
