import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import {
  CONSOLE_PACKAGE_PROFILE,
  LOGIN_UI_PACKAGE_PROFILE,
  packageConsoleArtifact,
  packageLoginUiArtifact,
} from './package-console.mjs';

const execute = promisify(execFile);
let root;
let counter = 0;

/** An adapter-node build of `appDirectory`, with both server modules adapter-node writes. */
async function fixture({ appDirectory, handlerSource } = {}) {
  const directory = join(root, `case-${counter++}`);
  const buildDirectory = join(directory, 'build');
  const immutable = join(buildDirectory, 'client', appDirectory, 'immutable', 'chunks');
  await mkdir(immutable, { recursive: true });
  await writeFile(join(immutable, 'a.js'), 'export const a = 1;\n');
  await writeFile(join(immutable, 'a.js.br'), 'br');
  await writeFile(join(buildDirectory, 'client', appDirectory, 'immutable', 'b.css'), 'b{}\n');
  await writeFile(join(buildDirectory, 'client', 'favicon.txt'), 'icon\n');
  await writeFile(join(buildDirectory, 'helper.js'), "export const helper = () => 'ok';\n");
  await writeFile(
    join(buildDirectory, 'index.js'),
    "import { createServer } from 'node:http';\nimport { helper } from './helper.js';\nconst server = createServer((_q, r) => r.end(helper()));\nexport default server;\n"
  );
  await writeFile(
    join(buildDirectory, 'handler.js'),
    handlerSource ??
      "import { helper } from './helper.js';\nexport const handler = (_q, r) => r.end(helper());\n"
  );
  const startEntryPath = join(directory, 'start.mjs');
  await writeFile(startEntryPath, 'export {};\n');
  return { directory, buildDirectory, startEntryPath, outputDirectory: join(directory, 'out') };
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'authrim-login-ui-package-test-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

test('the console keeps its names, run script and static layout (pinned)', async () => {
  assert.deepEqual(
    { ...CONSOLE_PACKAGE_PROFILE },
    {
      serverEntry: 'index.js',
      startFlag: 'AUTHRIM_AWS_CONSOLE_START',
      staticPrefix: '_authrim_admin/immutable/',
      staticDirectory: 'admin-console-static',
      zipName: 'admin-console.zip',
      receiptName: 'admin-console-artifact.json',
      workName: 'admin-console',
      workPrefix: 'console',
      code: 'aws_console',
    }
  );
  const input = await fixture({ appDirectory: '_authrim_admin' });
  const receipt = await packageConsoleArtifact(input);
  const listing = (
    await execute('unzip', ['-Z1', join(input.outputDirectory, 'admin-console.zip')])
  ).stdout
    .trim()
    .split('\n');
  assert.deepEqual(listing, [
    'client/_authrim_admin/immutable/b.css',
    'client/_authrim_admin/immutable/chunks/a.js',
    'client/_authrim_admin/immutable/chunks/a.js.br',
    'client/favicon.txt',
    'index.js',
    'package.json',
    'run.sh',
    'start.mjs',
  ]);
  // The receipt's file digest is over exactly that list, one name per line.
  assert.equal(
    receipt.filesSha256,
    createHash('sha256')
      .update(listing.map((name) => `${name}\n`).join(''))
      .digest('hex')
  );
  assert.deepEqual(receipt.static, {
    directory: 'admin-console-static',
    prefix: '_authrim_admin/immutable/',
    cacheControl: 'public, max-age=31536000, immutable',
    fileCount: 2,
    size: 'export const a = 1;\n'.length + 'b{}\n'.length,
    filesSha256: receipt.static.filesSha256,
  });
  const extracted = join(input.directory, 'x');
  await execute('unzip', ['-q', join(input.outputDirectory, 'admin-console.zip'), '-d', extracted]);
  assert.equal(
    await readFile(join(extracted, 'run.sh'), 'utf8'),
    '#!/bin/sh\nexport AUTHRIM_AWS_CONSOLE_START=1\nexec node start.mjs\n'
  );
});

test('the login UI artifact bundles the handler module, its own names and static prefix', async () => {
  const input = await fixture({ appDirectory: '_authrim_login' });
  const receipt = await packageLoginUiArtifact(input);
  assert.equal(LOGIN_UI_PACKAGE_PROFILE.serverEntry, 'handler.js');
  assert.equal(receipt.file, 'login-ui.zip');
  assert.equal(receipt.handler, 'run.sh');
  assert.equal(receipt.runtime, 'nodejs24.x');
  assert.equal(receipt.architecture, 'arm64');
  assert.equal(receipt.static.directory, 'login-ui-static');
  assert.equal(receipt.static.prefix, '_authrim_login/immutable/');
  assert.equal(receipt.static.fileCount, 2);
  assert.deepEqual((await readdir(input.outputDirectory)).sort(), [
    'login-ui-artifact.json',
    'login-ui-static',
    'login-ui.zip',
  ]);
  assert.deepEqual(
    JSON.parse(await readFile(join(input.outputDirectory, 'login-ui-artifact.json'), 'utf8')),
    receipt
  );
  const zip = join(input.outputDirectory, 'login-ui.zip');
  const listing = (await execute('unzip', ['-Z1', zip])).stdout.trim().split('\n');
  assert.ok(listing.includes('handler.js'));
  // adapter-node's own server module is not the entry: nothing else may listen on the port.
  assert.ok(!listing.includes('index.js'));
  const extracted = join(input.directory, 'x');
  await execute('unzip', ['-q', zip, '-d', extracted]);
  assert.equal(
    await readFile(join(extracted, 'run.sh'), 'utf8'),
    '#!/bin/sh\nexport AUTHRIM_AWS_LOGIN_UI_START=1\nexec node start.mjs\n'
  );
  const bundle = await readFile(join(extracted, 'handler.js'), 'utf8');
  assert.ok(bundle.includes('"ok"') && !bundle.includes("from './helper.js'"));
  const { handler } = await import(join(extracted, 'handler.js'));
  assert.equal(typeof handler, 'function');
});

test('the login UI artifact refuses a missing handler, a missing static directory and an unbundled import', async () => {
  const noHandler = await fixture({ appDirectory: '_authrim_login' });
  await rm(join(noHandler.buildDirectory, 'handler.js'));
  await assert.rejects(packageLoginUiArtifact(noHandler), /aws_login_ui_build_missing/u);
  // The console's prefix is not the login UI's: nothing to publish.
  const wrongPrefix = await fixture({ appDirectory: '_authrim_admin' });
  await assert.rejects(packageLoginUiArtifact(wrongPrefix), /aws_login_ui_static_missing/u);
  const missing = await fixture({
    appDirectory: '_authrim_login',
    handlerSource: "import x from 'some-missing-package';\nexport const handler = x;\n",
  });
  await assert.rejects(packageLoginUiArtifact(missing));
  await assert.rejects(access(join(missing.outputDirectory, 'login-ui.zip')));
  await assert.rejects(access(join(missing.outputDirectory, 'login-ui-artifact.json')));
});

test('the console and the login UI can be packaged into one output directory side by side', async () => {
  const consoleInput = await fixture({ appDirectory: '_authrim_admin' });
  const loginInput = await fixture({ appDirectory: '_authrim_login' });
  const outputDirectory = join(root, 'shared-out');
  await packageConsoleArtifact({ ...consoleInput, outputDirectory });
  await packageLoginUiArtifact({ ...loginInput, outputDirectory });
  assert.deepEqual((await readdir(outputDirectory)).sort(), [
    'admin-console-artifact.json',
    'admin-console-static',
    'admin-console.zip',
    'login-ui-artifact.json',
    'login-ui-static',
    'login-ui.zip',
  ]);
});

test('the guided build refuses a .env file Vite would read, and a client without its values', async () => {
  const { assertLoginUiBuildValues, packageGuidedLoginUi } =
    await import('./setup-guided-console.mjs');
  const fakeRoot = join(root, 'repo');
  await mkdir(join(fakeRoot, 'packages/ar-login-ui'), { recursive: true });
  const buildEnvironment = {
    PUBLIC_LOGIN_UI_CLIENT_ID: 'login-ui',
    PUBLIC_AUTHRIM_ISSUER: 'https://id.example.test',
    PUBLIC_API_BASE_URL: 'https://login.example.test',
  };
  // No Vite in this tree: nothing is built.
  await assert.rejects(
    packageGuidedLoginUi({ root: fakeRoot, directory: join(root, 'out'), buildEnvironment }),
    { code: 'aws_setup_guided_login_ui_build_missing' }
  );
  await writeFile(join(fakeRoot, 'packages/ar-login-ui/.env.local'), 'PUBLIC_AUTHRIM_ISSUER=x\n');
  await assert.rejects(
    packageGuidedLoginUi({ root: fakeRoot, directory: join(root, 'out'), buildEnvironment }),
    { code: 'aws_setup_guided_login_ui_env_file_present' }
  );
  // The built client carries the issuer origin it was given, as Vite inlines it (a JSON string).
  const statics = join(root, 'statics');
  const immutable = join(statics, '_authrim_login/immutable/chunks');
  await mkdir(immutable, { recursive: true });
  await writeFile(join(immutable, 'a.js'), 'const issuer = "https://other.example.test";\n');
  await assert.rejects(assertLoginUiBuildValues(statics, buildEnvironment), {
    code: 'aws_setup_guided_login_ui_build_values_missing',
  });
  // A longer origin that merely starts with it does not count.
  await writeFile(join(immutable, 'b.js'), 'const issuer = `https://id.example.test.evil`;\n');
  await assert.rejects(assertLoginUiBuildValues(statics, buildEnvironment), {
    code: 'aws_setup_guided_login_ui_build_values_missing',
  });
  // An empty chunk (Vite emits some) is skipped; the minifier's backticks count.
  await writeFile(join(immutable, 'empty.js'), '');
  await writeFile(join(immutable, 'c.js'), 'function i(){return`https://id.example.test`}\n');
  await assertLoginUiBuildValues(statics, buildEnvironment);
});
