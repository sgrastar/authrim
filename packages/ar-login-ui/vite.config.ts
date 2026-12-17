import { fileURLToPath } from 'node:url';
import adapterCloudflare from '@sveltejs/adapter-cloudflare';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { preprocessMeltUI, sequence } from '@melt-ui/pp';
import type { Adapter } from '@sveltejs/kit';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import UnoCSS from 'unocss/vite';

// Build target: Cloudflare Workers (default) or a plain Node.js server. Anything else is a typo
// that would silently ship the wrong artifact, so it fails the build.
const target = process.env.AUTHRIM_LOGIN_UI_TARGET || 'cloudflare';
if (target !== 'cloudflare' && target !== 'node') {
	throw new Error(
		`AUTHRIM_LOGIN_UI_TARGET must be "cloudflare" or "node", got "${process.env.AUTHRIM_LOGIN_UI_TARGET}"`
	);
}

// The Node adapter is loaded by name, only for the Node build, and without its types on purpose:
// its type declarations add a `req` member to SvelteKit's global `App.Platform`, which would change
// the type of `event.platform` for the whole (Cloudflare-first) code base.
const nodeAdapterModule = '@sveltejs/adapter-node';
const adapterNode: (options: { out: string }) => Adapter =
	target === 'node'
		? (await import(/* @vite-ignore */ nodeAdapterModule)).default
		: () => {
				throw new Error('The Node adapter is only loaded for the Node build');
			};

const cloudflareAdapter = () =>
	adapterCloudflare({
		// Keep OAuth/OIDC API endpoints on the core Authrim Workers.
		routes: {
			include: ['/*'],
			exclude: [
				'<all>',
				// OAuth/OIDC endpoints handled by Workers
				// Keep /api/* and /logout on the UI Worker so hooks.server.ts can proxy them.
				'/authorize',
				'/authorize/*',
				'/as/*',
				'/token',
				'/userinfo',
				'/introspect',
				'/revoke',
				'/register',
				'/.well-known/*',
				// Async flow endpoints
				'/device_authorization',
				'/bc-authorize',
				'/api/device/*'
			]
		}
	});

export default defineConfig({
	// Fixed at build time so the server code can tell the two builds apart without guessing.
	define: { __AUTHRIM_LOGIN_UI_NODE__: JSON.stringify(target === 'node') },
	resolve: {
		alias: process.env.VITEST
			? {
					'cloudflare:workers': fileURLToPath(
						new URL('./src/test/cloudflare-workers-stub.ts', import.meta.url)
					)
				}
			: target === 'node'
				? {
						// No Worker runtime on Node: serve `env` from process.env instead.
						'cloudflare:workers': fileURLToPath(
							new URL('./src/lib/server/node-workers-env.ts', import.meta.url)
						)
					}
				: {}
	},
	plugins: [
		UnoCSS(),
		sveltekit({
			// Consult https://svelte.dev/docs/kit/integrations
			// for more information about preprocessors
			preprocess: sequence([vitePreprocess(), preprocessMeltUI({ svelteConfigPath: false })]),
			appDir: '_authrim_login',
			// Cloudflare Workers static-assets adapter, or the Node server adapter (its own output
			// directory, so a Node build never overwrites the Cloudflare one).
			adapter: target === 'node' ? adapterNode({ out: 'build-node' }) : cloudflareAdapter(),
			// `#lib` comes from the `imports` field of package.json; `$i18n` stays a kit alias.
			alias: { $i18n: 'src/i18n' }
		})
	],

	// Preserve useful warnings and errors in CI without printing the full generated-file inventory.
	logLevel: process.env.CI ? 'warn' : 'info',
	// Expose both VITE_ and PUBLIC_ prefixed environment variables to import.meta.env
	// This allows SvelteKit apps to use PUBLIC_API_BASE_URL etc.
	envPrefix: ['VITE_', 'PUBLIC_'],
	build: {
		target: 'esnext',
		sourcemap: false,
		// Keep CI focused on producing the deployable artifacts; compressed-size reporting does
		// not affect their contents and is disproportionately expensive for the generated chunks.
		reportCompressedSize: false,
		chunkSizeWarningLimit: 1000
	}
});
