import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
