import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { packageConsoleArtifact } from './package-console.mjs';

const execute = promisify(execFile);
let root;
let counter = 0;

async function fixture({ serverSource, extra } = {}) {
  const directory = join(root, `case-${counter++}`);
  const buildDirectory = join(directory, 'build');
  await mkdir(join(buildDirectory, 'client', 'assets'), { recursive: true });
  const immutable = join(buildDirectory, 'client', '_authrim_admin', 'immutable', 'chunks');
  await mkdir(immutable, { recursive: true });
  await writeFile(join(immutable, 'a.js'), 'export const a = 1;\n');
  await writeFile(join(immutable, 'a.js.br'), 'br');
  await writeFile(join(immutable, 'a.js.gz'), 'gz');
  await writeFile(join(buildDirectory, 'client', '_authrim_admin', 'immutable', 'b.css'), 'b{}\n');
  await writeFile(join(buildDirectory, 'client', 'assets', 'app.js'), 'console.log(1);\n');
  await writeFile(join(buildDirectory, 'client', 'favicon.txt'), 'icon\n');
  await writeFile(join(buildDirectory, 'helper.js'), "export const helper = () => 'ok';\n");
  await writeFile(
    join(buildDirectory, 'index.js'),
    serverSource ??
      "import { createServer } from 'node:http';\nimport { helper } from './helper.js';\nconst server = createServer((_q, r) => r.end(helper()));\nexport default server;\n"
  );
  const startEntryPath = join(directory, 'admin-console-start.mjs');
  await writeFile(startEntryPath, 'export {};\n');
  if (extra) await extra(buildDirectory);
  return { directory, buildDirectory, startEntryPath, outputDirectory: join(directory, 'out') };
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'authrim-console-package-test-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

test('packages an allow-listed, self-contained console ZIP', async () => {
  const input = await fixture();
  const receipt = await packageConsoleArtifact(input);
  assert.equal(receipt.formatVersion, 2);
  assert.equal(receipt.handler, 'run.sh');
  assert.equal(receipt.runtime, 'nodejs24.x');
  assert.equal(receipt.architecture, 'arm64');
  assert.equal(receipt.file, 'admin-console.zip');
  assert.match(receipt.sha256, /^[0-9a-f]{64}$/u);
  assert.match(receipt.filesSha256, /^[0-9a-f]{64}$/u);
  const zip = join(input.outputDirectory, 'admin-console.zip');
  assert.equal(receipt.size, (await stat(zip)).size);
  assert.deepEqual(
    JSON.parse(await readFile(join(input.outputDirectory, 'admin-console-artifact.json'), 'utf8')),
    receipt
  );
  const listing = (await execute('unzip', ['-Z1', zip])).stdout.trim().split('\n');
  assert.equal(listing.length, receipt.fileCount);
  for (const required of [
    'index.js',
    'start.mjs',
    'package.json',
    'run.sh',
    'client/assets/app.js',
    'client/favicon.txt',
  ])
    assert.ok(listing.includes(required), required);
  assert.ok(listing.every((name) => !name.endsWith('.map') && !name.startsWith('/')));
  assert.deepEqual([...listing].sort(), listing);

  const extracted = join(input.directory, 'extracted');
  await execute('unzip', ['-q', zip, '-d', extracted]);
  assert.equal(await readFile(join(extracted, 'package.json'), 'utf8'), '{"type":"module"}\n');
  assert.equal(
    await readFile(join(extracted, 'run.sh'), 'utf8'),
    '#!/bin/sh\nexport AUTHRIM_AWS_CONSOLE_START=1\nexec node start.mjs\n'
  );
  assert.equal((await stat(join(extracted, 'run.sh'))).mode & 0o111, 0o111);
  assert.equal((await stat(join(extracted, 'index.js'))).mode & 0o111, 0);
  const bundle = await readFile(join(extracted, 'index.js'), 'utf8');
  assert.ok(bundle.includes('"ok"') && !bundle.includes("from './helper.js'"));
  assert.ok(bundle.includes('node:http'));
});

test('packaging the same input twice yields the same digest', async () => {
  const input = await fixture();
  const first = await packageConsoleArtifact(input);
  const second = await packageConsoleArtifact({
    ...input,
    outputDirectory: join(input.directory, 'out-2'),
  });
  assert.equal(first.sha256, second.sha256);
  assert.equal(first.filesSha256, second.filesSha256);
});

test('rejects a missing build or start entry', async () => {
  const input = await fixture();
  await assert.rejects(
    packageConsoleArtifact({ ...input, buildDirectory: join(input.directory, 'nope') }),
    /aws_console_build_missing/u
  );
  await assert.rejects(
    packageConsoleArtifact({ ...input, startEntryPath: join(input.directory, 'nope.mjs') }),
    /aws_console_start_entry_missing/u
  );
});

test('fails and writes no ZIP when a dependency cannot be bundled', async () => {
  const input = await fixture({
    serverSource: "import x from 'some-missing-package';\nexport default x;\n",
  });
  await assert.rejects(packageConsoleArtifact(input));
  await assert.rejects(access(join(input.outputDirectory, 'admin-console.zip')));
  await assert.rejects(access(join(input.outputDirectory, 'admin-console-artifact.json')));
});

test('rejects source maps in the client output', async () => {
  const input = await fixture({
    extra: (build) => writeFile(join(build, 'client', 'assets', 'app.js.map'), '{}'),
  });
  await assert.rejects(packageConsoleArtifact(input), /aws_console_client_file_rejected/u);
  await assert.rejects(access(join(input.outputDirectory, 'admin-console.zip')));
});

test('the digest does not depend on the checkout path or the time zone', async () => {
  const previous = process.env.TZ;
  try {
    // Each fixture has the same content under another directory.
    process.env.TZ = 'UTC';
    const first = await packageConsoleArtifact(await fixture());
    process.env.TZ = 'Asia/Tokyo';
    const second = await packageConsoleArtifact(await fixture());
    assert.equal(first.sha256, second.sha256);
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test('rejects a client directory that is itself a symlink', async () => {
  const input = await fixture({
    extra: async (build) => {
      const real = join(build, '..', 'elsewhere');
      await mkdir(real, { recursive: true });
      await writeFile(join(real, 'secret.txt'), 'not for the artifact\n');
      await rm(join(build, 'client'), { recursive: true, force: true });
      await symlink(real, join(build, 'client'));
    },
  });
  await assert.rejects(packageConsoleArtifact(input), /aws_console_build_missing/u);
  await assert.rejects(access(join(input.outputDirectory, 'admin-console.zip')));
});

test('rejects symlinks in the client output', async () => {
  const input = await fixture({
    extra: (build) => symlink('/etc/hosts', join(build, 'client', 'link.txt')),
  });
  await assert.rejects(packageConsoleArtifact(input), /aws_console_client_file_rejected/u);
  await assert.rejects(access(join(input.outputDirectory, 'admin-console.zip')));
});

async function listFiles(directory, base = directory) {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...(await listFiles(path, base)));
    else found.push(relative(base, path).split(sep).join('/'));
  }
  return found.sort();
}

test('writes the immutable files without precompressed variants and records them', async () => {
  const input = await fixture();
  const receipt = await packageConsoleArtifact(input);
  const directory = join(input.outputDirectory, 'admin-console-static');
  assert.deepEqual(await listFiles(directory), [
    '_authrim_admin/immutable/b.css',
    '_authrim_admin/immutable/chunks/a.js',
  ]);
  assert.equal(
    await readFile(join(directory, '_authrim_admin/immutable/chunks/a.js'), 'utf8'),
    'export const a = 1;\n'
  );
  assert.equal(receipt.static.directory, 'admin-console-static');
  assert.equal(receipt.static.prefix, '_authrim_admin/immutable/');
  assert.equal(receipt.static.cacheControl, 'public, max-age=31536000, immutable');
  assert.equal(receipt.static.fileCount, 2);
  assert.equal(receipt.static.size, 'export const a = 1;\n'.length + 'b{}\n'.length);
  assert.match(receipt.static.filesSha256, /^[0-9a-f]{64}$/u);
  const expected = createHash('sha256');
  for (const name of ['_authrim_admin/immutable/b.css', '_authrim_admin/immutable/chunks/a.js']) {
    const digest = createHash('sha256')
      .update(await readFile(join(directory, name)))
      .digest('hex');
    expected.update(`${name}\n${digest}\n`);
  }
  assert.equal(receipt.static.filesSha256, expected.digest('hex'));
  // The ZIP keeps client/** (including the precompressed variants) as a fallback.
  const listing = (
    await execute('unzip', ['-Z1', join(input.outputDirectory, 'admin-console.zip')])
  ).stdout
    .trim()
    .split('\n');
  assert.ok(listing.includes('client/_authrim_admin/immutable/chunks/a.js.br'));
});

test('removes stale static files on a re-run', async () => {
  const input = await fixture();
  const stale = join(input.outputDirectory, 'admin-console-static', 'old.js');
  await mkdir(join(input.outputDirectory, 'admin-console-static'), { recursive: true });
  await writeFile(stale, 'old');
  await packageConsoleArtifact(input);
  await assert.rejects(access(stale));
  await packageConsoleArtifact(input);
  assert.equal((await listFiles(join(input.outputDirectory, 'admin-console-static'))).length, 2);
});

test('the static digest is deterministic across checkout paths and time zones', async () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = 'UTC';
    const first = await packageConsoleArtifact(await fixture());
    process.env.TZ = 'Asia/Tokyo';
    const second = await packageConsoleArtifact(await fixture());
    assert.deepEqual(first.static, second.static);
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test('fails when the immutable directory is missing or has no servable file', async () => {
  const missing = await fixture({
    extra: (build) => rm(join(build, 'client', '_authrim_admin'), { recursive: true }),
  });
  await assert.rejects(packageConsoleArtifact(missing), /aws_console_static_missing/u);
  await assert.rejects(access(join(missing.outputDirectory, 'admin-console.zip')));
  const onlyCompressed = await fixture({
    extra: async (build) => {
      const immutable = join(build, 'client', '_authrim_admin', 'immutable');
      await rm(immutable, { recursive: true });
      await mkdir(immutable, { recursive: true });
      await writeFile(join(immutable, 'x.js.br'), 'br');
    },
  });
  await assert.rejects(packageConsoleArtifact(onlyCompressed), /aws_console_static_missing/u);
});

test('still rejects symlinks and source maps inside the immutable directory', async () => {
  const link = await fixture({
    extra: (build) =>
      symlink('/etc/hosts', join(build, 'client', '_authrim_admin', 'immutable', 'link.js')),
  });
  await assert.rejects(packageConsoleArtifact(link), /aws_console_client_file_rejected/u);
  const map = await fixture({
    extra: (build) =>
      writeFile(join(build, 'client', '_authrim_admin', 'immutable', 'a.js.map'), '{}'),
  });
  await assert.rejects(packageConsoleArtifact(map), /aws_console_client_file_rejected/u);
  await assert.rejects(access(join(map.outputDirectory, 'admin-console-static')));
});

test('a failed re-run leaves the previous outputs untouched and no pending directory', async () => {
  const input = await fixture();
  await packageConsoleArtifact(input);
  const before = {
    receipt: await readFile(join(input.outputDirectory, 'admin-console-artifact.json'), 'utf8'),
    zip: createHash('sha256')
      .update(await readFile(join(input.outputDirectory, 'admin-console.zip')))
      .digest('hex'),
    files: await listFiles(join(input.outputDirectory, 'admin-console-static')),
  };
  const immutable = join(input.buildDirectory, 'client', '_authrim_admin', 'immutable');
  await writeFile(join(immutable, 'new.js'), 'export const n = 1;\n');
  await writeFile(join(immutable, 'new.js.map'), '{}');
  await assert.rejects(packageConsoleArtifact(input), /aws_console_client_file_rejected/u);
  assert.equal(
    await readFile(join(input.outputDirectory, 'admin-console-artifact.json'), 'utf8'),
    before.receipt
  );
  assert.equal(
    createHash('sha256')
      .update(await readFile(join(input.outputDirectory, 'admin-console.zip')))
      .digest('hex'),
    before.zip
  );
  assert.deepEqual(
    await listFiles(join(input.outputDirectory, 'admin-console-static')),
    before.files
  );
  await rm(join(immutable, 'new.js.map'));
  await packageConsoleArtifact(input);
  const entries = await readdir(input.outputDirectory);
  assert.deepEqual(entries.sort(), [
    'admin-console-artifact.json',
    'admin-console-static',
    'admin-console.zip',
  ]);
  assert.equal((await listFiles(join(input.outputDirectory, 'admin-console-static'))).length, 3);
});

test('a swap that fails part-way leaves no receipt behind', async () => {
  const input = await fixture();
  await packageConsoleArtifact(input);
  // A non-empty directory in place of the ZIP makes the second rename fail.
  await rm(join(input.outputDirectory, 'admin-console.zip'));
  await mkdir(join(input.outputDirectory, 'admin-console.zip', 'blocker'), { recursive: true });
  await assert.rejects(packageConsoleArtifact(input));
  await assert.rejects(access(join(input.outputDirectory, 'admin-console-artifact.json')));
  assert.deepEqual((await readdir(input.outputDirectory)).sort(), [
    'admin-console-static',
    'admin-console.zip',
  ]);
  await rm(join(input.outputDirectory, 'admin-console.zip'), { recursive: true });
  const receipt = await packageConsoleArtifact(input);
  assert.equal(
    JSON.parse(await readFile(join(input.outputDirectory, 'admin-console-artifact.json'), 'utf8'))
      .sha256,
    receipt.sha256
  );
});
