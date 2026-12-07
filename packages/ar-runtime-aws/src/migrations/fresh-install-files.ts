/**
 * Which numbered SQL files of a stream directory build a NEW database.
 *
 * A release directory holds one fresh-install baseline per minor release (`<n>_<x>_<y>_0_*_baseline`),
 * release deltas (`<n>_<x>_<y>_<z>_*_delta.sql`) and ordinary migrations added after the newest
 * release. A new database takes the newest baseline, then the patch-release deltas newer than it
 * (0.5.1 on a 0.5.0 baseline), then the ordinary migrations, in file order. Older baselines describe
 * an older schema, and a delta of the baseline's own version (or older) is the bridge that carried
 * the previous minor series to it: both would fail on objects the newest baseline already created.
 * A directory with no baseline keeps every file, as before the baselines existed.
 */
const RELEASE_FILE = /^\d+_(\d+)_(\d+)_(\d+)_.+_(baseline|delta)\.sql$/u;

function releaseVersion(name: string): [number, number, number] | null {
  const match = RELEASE_FILE.exec(name);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function newer(a: readonly number[], b: readonly number[]): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index]! > b[index]!;
  }
  return false;
}

export function freshInstallMigrationFiles(names: readonly string[]): string[] {
  const files = names.filter((name) => /^\d+.*\.sql$/u.test(name)).sort();
  const baselines = files.filter((name) => /_baseline\.sql$/u.test(name));
  const newest = baselines[baselines.length - 1];
  if (newest === undefined) return files;
  const baselineVersion = releaseVersion(newest);
  return [
    newest,
    ...files.slice(files.indexOf(newest) + 1).filter((name) => {
      if (/_baseline\.sql$/u.test(name)) return false;
      if (!/_delta\.sql$/u.test(name)) return true;
      const version = releaseVersion(name);
      return version !== null && baselineVersion !== null && newer(version, baselineVersion);
    }),
  ];
}
