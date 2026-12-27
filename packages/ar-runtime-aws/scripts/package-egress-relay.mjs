import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// One file and no CA bundle: the relay reaches public hosts only, with Node's own root
// certificates. The fixed time makes the archive the same for the same bundle.
const output = fileURLToPath(new URL('../dist/', import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), 'authrim-egress-relay-package-'));
try {
  const entry = join(temporary, 'egress-relay.mjs');
  const time = new Date('2000-01-01T00:00:00Z');
  await copyFile(join(output, 'egress-relay.mjs'), entry);
  await utimes(entry, time, time);
  await promisify(execFile)('zip', ['-X', '-q', 'egress-relay.zip', 'egress-relay.mjs'], {
    cwd: temporary,
  });
  const archive = await readFile(join(temporary, 'egress-relay.zip'));
  const receipt = {
    formatVersion: 1,
    handler: 'egress-relay.handler',
    runtime: 'nodejs24.x',
    file: 'egress-relay.zip',
    sha256: createHash('sha256').update(archive).digest('hex'),
    size: archive.length,
    files: ['egress-relay.mjs'],
  };
  await copyFile(join(temporary, 'egress-relay.zip'), join(output, 'egress-relay.zip'));
  await writeFile(
    join(output, 'egress-relay-artifact.json'),
    `${JSON.stringify(receipt, null, 2)}\n`
  );
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
