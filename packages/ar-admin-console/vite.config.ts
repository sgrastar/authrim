import adapterCloudflare from '@sveltejs/adapter-cloudflare';
import adapterNode from '@sveltejs/adapter-node';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { sveltekit } from '@sveltejs/kit/vite';
import { storybookTest } from '@storybook/addon-vitest/vitest-plugin';
import { playwright } from '@vitest/browser-playwright';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const dirname = fileURLToPath(new URL('.', import.meta.url));

// Build target: Cloudflare Workers (default) or a plain Node.js server. Anything else is a typo
// that would silently ship the wrong artifact, so it fails the build.
const target = process.env.AUTHRIM_CONSOLE_TARGET || 'cloudflare';
if (target !== 'cloudflare' && target !== 'node') {
	throw new Error(
		`AUTHRIM_CONSOLE_TARGET must be "cloudflare" or "node", got "${process.env.AUTHRIM_CONSOLE_TARGET}"`
	);
}

const adapter =
	target === 'node'
		? // Separate output directory so the Node build never overwrites the Cloudflare one.
			adapterNode({ out: 'build-node' })
		: adapterCloudflare({ routes: { include: ['/*'], exclude: ['<all>'] } });

export default defineConfig({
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
		sveltekit({
			preprocess: vitePreprocess(),
			// The console replaces the legacy Admin UI in the same deployment slot. ar-router forwards
			// `/_authrim_admin/*` to the Admin UI Worker when the UI shares the API origin, so the
			// asset directory must stay identical.
			appDir: '_authrim_admin',
			// Unit and story tests use the existing cloudflare:workers stub, without a local Worker.
			adapter: process.env.VITEST ? undefined : adapter
		})
	],
	logLevel: process.env.CI ? 'warn' : 'info',
	envPrefix: ['VITE_', 'PUBLIC_'],
	build: {
		target: 'esnext',
		sourcemap: false,
		reportCompressedSize: false
	},
	test: {
		projects: [
			{
				extends: true,
				// DOM unit tests mount client-compiled Svelte components in jsdom.
				resolve: { conditions: ['browser'] },
				test: {
					name: 'unit',
					environment: 'jsdom',
					include: ['src/**/*.test.ts'],
					setupFiles: ['./vitest-setup.ts']
				}
			},
			{
				// Renders every story in a real browser and runs its play function plus the a11y
				// addon checks. Needs `pnpm exec playwright install chromium` once per machine.
				extends: true,
				plugins: [storybookTest({ configDir: `${dirname}.storybook` })],
				test: {
					name: 'storybook',
					// A zero-length transition is the last guard: a colour that is still changing would
					// be measured half-way by the contrast check.
					setupFiles: ['./.storybook/vitest.setup.ts'],
					browser: {
						enabled: true,
						headless: true,
						// Check each story in its settled state. With reduced motion the console skips
						// its entry reveal, toast fly-in and theme wash, so the accessibility check
						// never reads a colour part-way through a fade on a slow machine.
						provider: playwright({ contextOptions: { reducedMotion: 'reduce' } }),
						instances: [{ browser: 'chromium' }]
					}
				}
			}
		]
	}
});
