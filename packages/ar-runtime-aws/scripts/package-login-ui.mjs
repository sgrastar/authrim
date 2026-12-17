import { fileURLToPath } from 'node:url';
import { packageLoginUiArtifact } from './package-console.mjs';

const receipt = await packageLoginUiArtifact({
  buildDirectory: fileURLToPath(new URL('../../ar-login-ui/build-node', import.meta.url)),
  startEntryPath: fileURLToPath(new URL('../dist/login-ui-start.mjs', import.meta.url)),
  outputDirectory: fileURLToPath(new URL('../dist/', import.meta.url)),
});
process.stdout.write(`${JSON.stringify(receipt)}\n`);
process.stdout.write(
  `static assets: dist/${receipt.static.directory} (${receipt.static.fileCount} files)\n`
);
