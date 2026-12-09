// Smoke check for the Node.js build (`pnpm run build:node`): loads adapter-node's handler on an
// ephemeral local port and requests a static asset and the login page. Not part of CI yet.
import { createServer } from 'node:http';
import { readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = join(root, 'build-node');
const handlerPath = join(buildDir, 'handler.js');
const assetDir = join(buildDir, 'client', '_authrim_admin', 'immutable');

function fail(message) {
	console.error(`FAIL: ${message}`);
	process.exitCode = 1;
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
	const { handler } = await import(pathToFileURL(handlerPath).href);
	const assetPath = findAsset(assetDir, '/_authrim_admin/immutable');
	const server = createServer(handler);
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	try {
		if (!assetPath) fail('no .js asset found under build-node/client/_authrim_admin');
		else {
			const res = await fetch(base + assetPath);
			console.log(`GET ${assetPath} -> ${res.status}`);
			if (res.status !== 200) fail(`static asset returned ${res.status}`);
		}
		const login = await fetch(`${base}/admin/login`, { redirect: 'manual' });
		const location = login.headers.get('location');
		console.log(`GET /admin/login -> ${login.status}${location ? ` (location: ${location})` : ''}`);
		// The login page is public and server-rendered: anything but an HTML 200 means the build
		// cannot serve it.
		const type = login.headers.get('content-type') ?? '';
		if (login.status !== 200 || !type.startsWith('text/html')) {
			fail(`/admin/login returned ${login.status} (${type || 'no content-type'})`);
		}
	} finally {
		server.closeAllConnections?.();
		await new Promise((resolve) => server.close(resolve));
	}
}
