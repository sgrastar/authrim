import { fileURLToPath } from 'node:url';
import { packageConsoleArtifact } from './package-console.mjs';

const receipt = await packageConsoleArtifact({
  buildDirectory: fileURLToPath(new URL('../../ar-admin-console/build-node', import.meta.url)),
  startEntryPath: fileURLToPath(new URL('../dist/admin-console-start.mjs', import.meta.url)),
  outputDirectory: fileURLToPath(new URL('../dist/', import.meta.url)),
});
process.stdout.write(`${JSON.stringify(receipt)}\n`);
process.stdout.write(
  `static assets: dist/${receipt.static.directory} (${receipt.static.fileCount} files)\n`
);
