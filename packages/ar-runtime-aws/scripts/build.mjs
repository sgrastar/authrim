import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { copyFile, mkdir, readdir, writeFile } from 'node:fs/promises';

const root = fileURLToPath(new URL('..', import.meta.url));
const options = {
  absWorkingDir: root,
  entryPoints: {
    index: 'src/index.ts',
    'restore-cli': 'src/import/restore-cli.ts',
    'collector-cli': 'src/import/collector-cli.ts',
    lambda: 'src/lambda.ts',
    'db-bootstrap': 'src/maintenance/db-bootstrap-handler.ts',
    'synthetic-backup-cli': 'src/rehearsal/generate-synthetic-backup.ts',
    'browser-sp': 'src/rehearsal/browser-sp-lambda.ts',
    'dsql-cli': 'src/dsql/cli.ts',
    'runtime-ui-config': 'src/ui/runtime-ui-config.ts',
    'replication-cli': 'src/replication/cli.ts',
    'replication-scheduler': 'src/replication/scheduler-cli.ts',
    'replication-authority': 'src/replication/authority-lambda.ts',
    'admin-console-start': 'src/console/start.ts',
    'login-ui-start': 'src/login-ui/start.ts',
    'egress-relay': 'src/egress/relay-lambda.ts',
  },
  outdir: 'dist',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  sourcemap: true,
  metafile: true,
  define: { AUTHRIM_AWS_BUNDLED: 'true', AUTHRIM_AWS_EMBEDDED_UI: 'true' },
  banner: {
    js: "import { createRequire as __authrimAwsRequire } from 'node:module'; const require = __authrimAwsRequire(import.meta.url);",
  },
  alias: {
    'cloudflare:workers': fileURLToPath(
      new URL('../src/cloudflare-unavailable.ts', import.meta.url)
    ),
  },
};
const result = await build(options);
const apiOnly = await build({
  ...options,
  entryPoints: { 'lambda-api': 'src/lambda.ts' },
  define: { ...options.define, AUTHRIM_AWS_EMBEDDED_UI: 'false' },
});
Object.assign(result.metafile.inputs, apiOnly.metafile.inputs);
Object.assign(result.metafile.outputs, apiOnly.metafile.outputs);
if (
  Object.keys(apiOnly.metafile.outputs['dist/lambda-api.mjs'].inputs).some(
    (input) => input === 'src/ui/passkey-login.ts'
  )
)
  throw new Error('embedded_login_ui_in_api_only_bundle');
// Production serving entries must never contain maintenance or synthetic rehearsal helpers.
for (const [outputPath, output] of Object.entries(result.metafile.outputs)) {
  if (!/\/(?:lambda|lambda-api|index)\.mjs$/u.test(outputPath)) continue;
  if (
    Object.keys(output.inputs).some(
      (input) =>
        input.startsWith('src/maintenance/') ||
        input.startsWith('src/rehearsal/') ||
        input.startsWith('src/dsql/')
    )
  ) {
    throw new Error('synthetic_rehearsal_in_serving_bundle');
  }
}
// The isolated test SP receives no IdP signing key, fixture generator or maintenance executor.
for (const [outputPath, output] of Object.entries(result.metafile.outputs)) {
  if (!/\/browser-sp\.mjs$/u.test(outputPath)) continue;
  if (
    Object.keys(output.inputs).some(
      (input) =>
        input.startsWith('src/maintenance/') ||
        input === 'src/rehearsal/synthetic-fixture.ts' ||
        input === 'src/rehearsal/generate-synthetic-backup.ts' ||
        input === 'src/rehearsal/saml-login-probe.ts'
    )
  ) {
    throw new Error('privileged_rehearsal_in_browser_sp_bundle');
  }
}
// The login UI's start entry runs beside the UI with its secrets: it may hold its own code, the
// API ingress's viewer-address parser, the route inventory and the UI's edge-context module, and
// nothing else of this package (no tenant, admin or maintenance runtime).
const LOGIN_UI_START_INPUTS = new Set([
  'src/login-ui/start.ts',
  'src/admin/admin-http.ts',
  'src/ingress/route-inventory.ts',
  'src/ingress/route-inventory.json',
  'src/stage.ts',
  '../ar-login-ui/src/lib/edge-context-header.ts',
]);
for (const [outputPath, output] of Object.entries(result.metafile.outputs)) {
  if (!/\/login-ui-start\.mjs$/u.test(outputPath)) continue;
  if (
    Object.keys(output.inputs).some(
      (input) => !input.includes('/node_modules/') && !LOGIN_UI_START_INPUTS.has(input)
    )
  )
    throw new Error('login_ui_start_bundle_unexpected_input');
}
// The egress relay is the one function with internet access: it holds the relay's own files and
// nothing else, no AWS client and no other part of this package.
const EGRESS_RELAY_INPUTS = new Set([
  'src/egress/relay-lambda.ts',
  'src/egress/relay-handler.ts',
  'src/egress/relay-contract.ts',
  'src/egress/public-address.ts',
]);
for (const input of Object.keys(result.metafile.outputs['dist/egress-relay.mjs'].inputs))
  if (!EGRESS_RELAY_INPUTS.has(input)) throw new Error('egress_relay_bundle_unexpected_input');
await mkdir(new URL('../dist/', import.meta.url), { recursive: true });
await writeFile(new URL('../dist/metafile.json', import.meta.url), JSON.stringify(result.metafile));
const storageOutput = new URL('../dist/storage/', import.meta.url);
await mkdir(storageOutput, { recursive: true });
const storageSource = new URL('../src/storage/', import.meta.url);
for (const name of await readdir(storageSource)) {
  if (name.endsWith('.sql'))
    await copyFile(new URL(name, storageSource), new URL(name, storageOutput));
}
const replicationOutput = new URL('../dist/replication/', import.meta.url);
await mkdir(replicationOutput, { recursive: true });
const replicationSource = new URL('../src/replication/', import.meta.url);
for (const name of await readdir(replicationSource)) {
  if (name.endsWith('.sql'))
    await copyFile(new URL(name, replicationSource), new URL(name, replicationOutput));
}
