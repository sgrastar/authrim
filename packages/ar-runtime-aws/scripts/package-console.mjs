import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { builtinModules } from 'node:module';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';

const ZIP_TIME = new Date('2000-01-01T00:00:00Z');
const MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const PACKAGE_JSON = '{"type":"module"}\n';
const RESERVED_NAMES = new Set(['start.mjs', 'run.sh', 'package.json', 'client']);
const STATIC_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/**
 * What differs between the SvelteKit adapter-node UIs packaged here: the module of the build that
 * the start entry loads (`index.js` starts adapter-node's own server; `handler.js` only exports its
 * request handler), the flag run.sh sets for the start entry, the immutable prefix (SvelteKit's
 * app directory), the output names and the prefix of the error codes.
 */
export const CONSOLE_PACKAGE_PROFILE = Object.freeze({
  serverEntry: 'index.js',
  startFlag: 'AUTHRIM_AWS_CONSOLE_START',
  staticPrefix: '_authrim_admin/immutable/',
  staticDirectory: 'admin-console-static',
  zipName: 'admin-console.zip',
  receiptName: 'admin-console-artifact.json',
  workName: 'admin-console',
  workPrefix: 'console',
  code: 'aws_console',
});
export const LOGIN_UI_PACKAGE_PROFILE = Object.freeze({
  serverEntry: 'handler.js',
  startFlag: 'AUTHRIM_AWS_LOGIN_UI_START',
  staticPrefix: '_authrim_login/immutable/',
  staticDirectory: 'login-ui-static',
  zipName: 'login-ui.zip',
  receiptName: 'login-ui-artifact.json',
  workName: 'login-ui',
  workPrefix: 'login-ui',
  code: 'aws_login_ui',
});
const runScript = (flag) => `#!/bin/sh\nexport ${flag}=1\nexec node start.mjs\n`;
const BANNER =
  "import { createRequire as __authrimConsoleRequire } from 'node:module'; const require = __authrimConsoleRequire(import.meta.url);";

/** `lstat`, so a symlinked input is never followed into another directory. */
async function isKind(path, kind) {
  try {
    const info = await lstat(path);
    return kind === 'directory' ? info.isDirectory() : info.isFile();
  } catch {
    return false;
  }
}

function isNodeBuiltin(specifier) {
  return specifier.startsWith('node:') || builtinModules.includes(specifier);
}

/** Lists client files as sorted POSIX-style relative paths; only regular files are allowed. */
async function listClientFiles(root, code, directory = root) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const info = await lstat(path);
    if (info.isSymbolicLink() || entry.name.endsWith('.map') || /[\r\n]/u.test(entry.name))
      throw new Error(`${code}_client_file_rejected`);
    if (info.isDirectory()) files.push(...(await listClientFiles(root, code, path)));
    else if (info.isFile()) files.push(relative(root, path).split(sep).join('/'));
    else throw new Error(`${code}_client_file_rejected`);
  }
  return files;
}

function zipFiles(cwd, zipPath, files) {
  return new Promise((resolvePromise, reject) => {
    // zip stores local time: pin the zone so the fixed mtime gives the same bytes everywhere.
    const child = execFile(
      'zip',
      ['-X', '-q', zipPath, '-@'],
      { cwd, env: { ...process.env, TZ: 'UTC' } },
      (error) => (error ? reject(error) : resolvePromise())
    );
    child.stdin.on('error', () => {});
    child.stdin.end(`${files.join('\n')}\n`);
  });
}

/**
 * Re-bundles the adapter-node output (which leaves dependencies external) into a self-contained
 * Lambda ZIP that runs behind the Lambda Web Adapter. The explicit allow-list keeps source maps,
 * symlinks and stray files out of the artifact.
 */
export function packageConsoleArtifact(paths) {
  return packageNodeUiArtifact(CONSOLE_PACKAGE_PROFILE, paths);
}

/** The login UI's ZIP and static files (its start entry wraps adapter-node's `handler.js`). */
export function packageLoginUiArtifact(paths) {
  return packageNodeUiArtifact(LOGIN_UI_PACKAGE_PROFILE, paths);
}

export async function packageNodeUiArtifact(
  profile,
  { buildDirectory, startEntryPath, outputDirectory }
) {
  const { code, staticPrefix: STATIC_PREFIX, staticDirectory: STATIC_DIRECTORY } = profile;
  const serverEntry = join(buildDirectory, profile.serverEntry);
  const clientDirectory = join(buildDirectory, 'client');
  if (
    !(await isKind(buildDirectory, 'directory')) ||
    !(await isKind(serverEntry, 'file')) ||
    !(await isKind(clientDirectory, 'directory'))
  )
    throw new Error(`${code}_build_missing`);
  if (!(await isKind(startEntryPath, 'file'))) throw new Error(`${code}_start_entry_missing`);

  const temporary = await mkdtemp(join(tmpdir(), `authrim-${profile.workPrefix}-package-`));
  try {
    const stage = join(temporary, 'stage');
    const result = await build({
      // Relative to the build, so the module-path comments esbuild writes do not depend on where
      // the checkout or the temporary directory lives.
      absWorkingDir: resolve(buildDirectory),
      entryPoints: [profile.serverEntry],
      outdir: stage,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      splitting: true,
      sourcemap: false,
      metafile: true,
      write: true,
      logLevel: 'silent',
      banner: { js: BANNER },
    });
    for (const output of Object.values(result.metafile.outputs)) {
      for (const item of output.imports) {
        if (item.external && !isNodeBuiltin(item.path))
          throw new Error(`${code}_bundle_external_import`);
      }
    }
    const bundled = Object.keys(result.metafile.outputs).map((path) =>
      relative(stage, resolve(buildDirectory, path)).split(sep).join('/')
    );
    for (const name of bundled) {
      if (!name.endsWith('.js') || name.startsWith('../') || RESERVED_NAMES.has(name.split('/')[0]))
        throw new Error(`${code}_bundle_unexpected_output`);
    }

    const clientFiles = (await listClientFiles(clientDirectory, code)).map(
      (name) => `client/${name}`
    );
    for (const name of clientFiles) {
      const destination = join(stage, name);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(join(buildDirectory, name), destination);
    }
    // Hashed, immutable files are also published to S3/CloudFront; precompressed variants stay
    // in the ZIP only because CloudFront compresses on the fly.
    const staticFiles = clientFiles
      .map((name) => name.slice('client/'.length))
      .filter(
        (name) => name.startsWith(STATIC_PREFIX) && !name.endsWith('.br') && !name.endsWith('.gz')
      )
      .sort();
    if (staticFiles.length === 0) throw new Error(`${code}_static_missing`);
    const staticHash = createHash('sha256');
    let staticSize = 0;
    for (const name of staticFiles) {
      const content = await readFile(join(clientDirectory, name));
      staticSize += content.length;
      staticHash.update(`${name}\n${createHash('sha256').update(content).digest('hex')}\n`);
    }
    await copyFile(startEntryPath, join(stage, 'start.mjs'));
    await writeFile(join(stage, 'package.json'), PACKAGE_JSON);
    await writeFile(join(stage, 'run.sh'), runScript(profile.startFlag));

    const files = [...bundled, ...clientFiles, 'start.mjs', 'package.json', 'run.sh'].sort();
    if (new Set(files).size !== files.length) throw new Error(`${code}_bundle_unexpected_output`);
    let uncompressedSize = 0;
    for (const file of files) {
      const path = join(stage, file);
      await chmod(path, file === 'run.sh' ? 0o755 : 0o644);
      await utimes(path, ZIP_TIME, ZIP_TIME);
      uncompressedSize += (await stat(path)).size;
    }
    if (uncompressedSize > MAX_UNCOMPRESSED_BYTES) throw new Error('aws_lambda_artifact_too_large');

    const zip = join(temporary, profile.zipName);
    await zipFiles(stage, zip, files);
    const archive = await readFile(zip);
    const receipt = {
      formatVersion: 2,
      handler: 'run.sh',
      runtime: 'nodejs24.x',
      architecture: 'arm64',
      file: profile.zipName,
      sha256: createHash('sha256').update(archive).digest('hex'),
      size: archive.length,
      uncompressedSize,
      fileCount: files.length,
      filesSha256: createHash('sha256')
        .update(files.map((file) => `${file}\n`).join(''))
        .digest('hex'),
      static: {
        directory: STATIC_DIRECTORY,
        prefix: STATIC_PREFIX,
        cacheControl: STATIC_CACHE_CONTROL,
        fileCount: staticFiles.length,
        size: staticSize,
        filesSha256: staticHash.digest('hex'),
      },
    };
    await mkdir(outputDirectory, { recursive: true });
    // Finish every output in a sibling directory first, then swap. Three paths cannot be swapped
    // atomically, so the receipt is the commit marker: it is removed before the swap and put
    // back last. An interrupted swap therefore leaves no receipt, never a receipt that describes
    // a different ZIP or static directory.
    const pending = await mkdtemp(join(outputDirectory, `.${profile.workName}-pending-`));
    try {
      for (const name of staticFiles) {
        const destination = join(pending, STATIC_DIRECTORY, name);
        await mkdir(dirname(destination), { recursive: true });
        await copyFile(join(clientDirectory, name), destination);
      }
      await copyFile(zip, join(pending, profile.zipName));
      await writeFile(join(pending, profile.receiptName), `${JSON.stringify(receipt, null, 2)}\n`);
      await rm(join(outputDirectory, profile.receiptName), { force: true });
      // Never leave files from an earlier build next to the new ones.
      await rm(join(outputDirectory, STATIC_DIRECTORY), { recursive: true, force: true });
      for (const name of [STATIC_DIRECTORY, profile.zipName, profile.receiptName])
        await rename(join(pending, name), join(outputDirectory, name));
    } finally {
      await rm(pending, { recursive: true, force: true });
    }
    return receipt;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
