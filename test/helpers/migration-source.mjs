import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderPortableMigrationSql } from '../../packages/ar-lib-core/dist/migrations/sql-portability.js';

function releaseSources(directory) {
  const streamDirectory = directory instanceof URL ? fileURLToPath(directory) : resolve(directory);
  const streamId = `${basename(dirname(streamDirectory))}-${basename(streamDirectory)}`;
  const releases = join(streamDirectory, '../../releases');
  const bundles = new Map();
  const freshBaselines = new Set();
  if (existsSync(releases)) {
    for (const file of readdirSync(releases)
      .filter((name) => name.endsWith('.json'))
      .sort()) {
      const manifest = JSON.parse(readFileSync(join(releases, file), 'utf8'));
      for (const upgrade of manifest.upgradePaths ?? []) {
        for (const stream of upgrade.streams.filter((item) => item.id === streamId)) {
          for (const bundle of stream.files) {
            if (bundle.supersedes?.length) {
              bundles.set(bundle.path, { ...bundle, dialect: stream.dialect });
            }
          }
        }
      }
      if (
        manifest.freshInstallBaseline?.productVersion === manifest.productVersion &&
        manifest.upgradePaths?.some((upgrade) =>
          upgrade.streams.some(
            (stream) =>
              stream.id === streamId && stream.files.some((file) => file.supersedes?.length)
          )
        )
      ) {
        for (const stream of manifest.streams.filter((item) => item.id === streamId)) {
          for (const baseline of stream.files) freshBaselines.add(baseline.path);
        }
      }
    }
  }
  return { streamDirectory, bundles, freshBaselines };
}

/** Read historical SQL without keeping a second copy of a consolidated migration. */
export function readMigrationSource(directory, filename) {
  const streamDirectory = directory instanceof URL ? fileURLToPath(directory) : resolve(directory);
  const original = join(streamDirectory, filename);
  if (existsSync(original)) return readFileSync(original, 'utf8');

  const { bundles } = releaseSources(streamDirectory);
  for (const [bundlePath, bundle] of bundles) {
    const source = bundle.supersedes.find((item) => item.path === filename);
    if (!source) continue;
    const sql = readFileSync(join(streamDirectory, bundlePath), 'utf8');
    const markers = [...sql.matchAll(/^-- =+\n-- Consolidated from (.+)\n-- =+\n/gmu)];
    const index = markers.findIndex((marker) => marker[1] === filename);
    if (index < 0) throw new Error(`Missing consolidated migration marker: ${filename}`);
    const marker = markers[index];
    // mergeSqlFiles trims each source's trailing whitespace. Sources end in one or more newlines;
    // restore the count whose rendered bytes match the original manifest checksum exactly.
    const body = sql.slice(marker.index + marker[0].length, markers[index + 1]?.index).trimEnd();
    const dialect = bundle.dialect === 'postgresql' ? 'postgres' : bundle.dialect;
    for (let newlines = 1; newlines <= 4; newlines += 1) {
      const section = body + '\n'.repeat(newlines);
      const checksum = createHash('sha256')
        .update(renderPortableMigrationSql(section, dialect))
        .digest('hex');
      if (checksum === source.checksum) return section;
    }
    throw new Error(`Consolidated migration checksum mismatch: ${filename} in ${bundlePath}`);
  }
  throw new Error(`Migration source not found: ${filename} in ${streamDirectory}`);
}

/** Render a release artifact for the database dialect of its stream directory. */
export function readRenderedMigrationSql(directory, filename) {
  const path = directory instanceof URL ? fileURLToPath(directory) : resolve(directory);
  return renderPortableMigrationSql(
    readMigrationSource(directory, filename),
    basename(path) === 'postgresql' ? 'postgres' : 'sqlite'
  );
}

/**
 * Expand bridge bundles for tests that inspect historical order or reviewed source DDL.
 *
 * Migrations added after a release delta continue the file numbering of the delta (003, ...), which
 * collides with the numbers of the consolidated historical sources. They are applied after all of
 * the history, whatever their number.
 */
export function listMigrationSourceFiles(directory) {
  const { streamDirectory, bundles, freshBaselines } = releaseSources(directory);
  // Each release bundle keeps its own source order; bundles follow one another in file order, so
  // the sources of a later release (whose numbering restarts) never interleave with earlier ones.
  const baselines = [];
  const history = [];
  const additions = [];
  for (const file of readdirSync(streamDirectory)
    .filter((name) => name.endsWith('.sql') && !freshBaselines.has(name))
    .sort()) {
    const sources = bundles.get(file)?.supersedes.map((source) => source.path);
    if (sources) history.push(...sources.filter((source) => !history.includes(source)));
    else if (file.endsWith('_baseline.sql')) baselines.push(file);
    else additions.push(file);
  }
  return [...baselines, ...history, ...additions];
}

/**
 * The files a fresh install applies after the `<baseline>` fresh baseline of a stream: the release
 * deltas of later versions in version order, then unreleased additions in file order.
 */
export function listMigrationsAfterFreshBaseline(directory, baseline) {
  const streamDirectory = directory instanceof URL ? fileURLToPath(directory) : resolve(directory);
  const parse = (version) => version.split(/[._]/).map(Number);
  const compare = (a, b) => {
    const [x, y] = [parse(a), parse(b)];
    for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] - y[i];
    return 0;
  };
  const deltas = [];
  const additions = [];
  for (const file of readdirSync(streamDirectory)
    .filter((name) => name.endsWith('.sql'))
    .sort()) {
    if (file.endsWith('_baseline.sql')) continue;
    const release = /^\d{3}_(\d+_\d+_\d+)_[a-z0-9_]+_delta\.sql$/u.exec(file);
    if (!release) additions.push(file);
    else if (compare(release[1], baseline) > 0) deltas.push({ file, version: release[1] });
  }
  deltas.sort((a, b) => compare(a.version, b.version));
  return [...deltas.map((item) => item.file), ...additions];
}

/**
 * The ordered filenames a fresh installation applies today for a stream directory,
 * resolved directly from `migrations/release-manifest.draft.json`.
 */
export function listCurrentStreamFiles(directory) {
  const streamDirectory = directory instanceof URL ? fileURLToPath(directory) : resolve(directory);
  const streamId = `${basename(dirname(streamDirectory))}-${basename(streamDirectory)}`;
  const draftPath = join(streamDirectory, '../../release-manifest.draft.json');
  const draft = JSON.parse(readFileSync(draftPath, 'utf8'));
  const stream = draft.streams.find((item) => item.id === streamId);
  if (!stream) throw new Error(`Migration stream not found in draft manifest: ${streamId}`);
  return stream.files.map((file) => file.path);
}

/**
 * Rendered SQL scripts for the complete current stream (draft manifest order).
 */
export function readCurrentStreamSql(directory) {
  return listCurrentStreamFiles(directory).map((filename) =>
    readRenderedMigrationSql(directory, filename)
  );
}
