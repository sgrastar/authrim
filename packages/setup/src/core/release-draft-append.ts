import type { AuthrimLock } from './lock.js';
import {
  assertSameVersionDraftAppendUnpublished,
  canonicalizeRecordedMigrationFiles,
  evaluateSameVersionDraftAppend,
  type ReleaseMigrationManifest,
  type ReleaseMigrationPhysicalTarget,
  type SameVersionDraftAppendResult,
} from './release-migrations.js';

export type SameVersionDraftAppend = Extract<SameVersionDraftAppendResult, { allowed: true }>;

/**
 * Resolve the tail of an unpublished development draft that must be applied to an environment that
 * already runs the same product version, or `undefined` when this update is not such a case.
 *
 * It is `undefined` for published manifests (they never re-run), for a different installed
 * version (the normal upgrade paths apply), and when this exact draft was already verified.
 * Otherwise the append is allowed only with evidence recorded in the lock that every target's
 * applied files are an identical prefix of the draft, and only while the version is not
 * reachable from remote `main` as a release tag. Anything else throws, so the caller never
 * proceeds with an empty plan and then records the new draft checksum as installed.
 */
export function resolveSameVersionDraftAppend(input: {
  migrationsRoot: string;
  manifest: ReleaseMigrationManifest;
  manifestChecksum: string;
  manifestIsDraft: boolean;
  lock: AuthrimLock;
  targets: readonly ReleaseMigrationPhysicalTarget[];
  /** False in a dry run, which may read from the remote but must not fetch from it. */
  allowFetch?: boolean;
  assertUnpublished?: typeof assertSameVersionDraftAppendUnpublished;
}): SameVersionDraftAppend | undefined {
  const productVersion = input.manifest.productVersion;
  if (!input.manifestIsDraft || input.lock.productVersion !== productVersion) return undefined;

  const release = input.lock.releaseUpdate;
  if (
    release?.phase === 'verified' &&
    release.targetVersion === productVersion &&
    release.manifestChecksum === input.manifestChecksum
  ) {
    // A target recorded after this release finished with a shorter run of its stream (a
    // Control-created database adopted from its own history) is still behind. The release's
    // Control rollout is already complete under the same operation, so it cannot be appended
    // here; stop instead of reporting the release as current.
    if (!everyTargetRecordsWholeStream(input)) {
      throw new Error(`draft_append_rejected:${productVersion}:verified_release_target_behind`);
    }
    return undefined;
  }

  const evaluation = evaluateSameVersionDraftAppend({
    manifest: input.manifest,
    manifestChecksum: input.manifestChecksum,
    installedProductVersion: input.lock.productVersion,
    installedSchemaTargets: input.lock.schemaTargets,
    currentTargets: input.targets,
    targetManifestIsDraft: input.manifestIsDraft,
  });
  if (!evaluation.allowed) {
    throw new Error(`draft_append_rejected:${productVersion}:${evaluation.reason}`);
  }
  if (!evaluation.hasForwardProgress && !carriesMigrationsForNoTargetHere(input)) {
    // The files are unchanged and nothing is behind: only the manifest metadata differs. Running
    // an empty plan would record the new checksum as verified without any database evidence.
    throw new Error(`draft_append_rejected:${productVersion}:no_forward_progress`);
  }
  (input.assertUnpublished ?? assertSameVersionDraftAppendUnpublished)({
    migrationsRoot: input.migrationsRoot,
    productVersion,
    ...(input.allowFetch === false ? { allowFetch: false } : {}),
  });
  return evaluation;
}

/**
 * True when the draft carries migration files of a stream that none of this environment's
 * databases belongs to (a PostgreSQL stream in a Cloudflare install, for example).
 *
 * Such a draft has a new checksum and nothing to apply here: every database of the environment
 * already records its whole stream, or the evaluation would have found forward progress. The
 * update then runs with an empty plan, after each database was read back against its recorded
 * files like in any other append. Without this, a migration added for another kind of install
 * would stop every environment that runs the same unpublished version.
 *
 * The lock keeps no record of the other streams, so this cannot tell that the files were added
 * by this draft: once such a stream exists, a later draft that differs in metadata only is
 * accepted too. That is the same empty plan after the same read-back of every database, so the
 * metadata-only refusal is kept only where it costs nothing (no such stream in the draft).
 */
function carriesMigrationsForNoTargetHere(input: {
  manifest: ReleaseMigrationManifest;
  targets: readonly ReleaseMigrationPhysicalTarget[];
}): boolean {
  const streamsHere = new Set(input.targets.map((target) => target.streamId));
  return input.manifest.streams.some(
    (stream) => stream.files.length > 0 && !streamsHere.has(stream.id)
  );
}

/**
 * True when every target with a stream records exactly that stream.
 *
 * The record is read in the stream's current form first: history from before a migration
 * consolidation (the superseded drafts instead of the consolidated file) counts as the consolidated
 * file. After that the files must be the stream's files, by name and checksum. An adopted Control
 * database (a shorter leading run), a pending-only record (a database without evidence, recorded
 * by a same-version append) and a record that misses the newest file are all behind; none of them
 * proves the database holds the whole stream.
 */
function everyTargetRecordsWholeStream(input: {
  manifest: ReleaseMigrationManifest;
  lock: AuthrimLock;
  targets: readonly ReleaseMigrationPhysicalTarget[];
}): boolean {
  return input.targets.every((target) => {
    if (!target.streamId) return true;
    const stream = input.manifest.streams.find((candidate) => candidate.id === target.streamId);
    if (!stream) return true;
    const files = input.lock.schemaTargets?.[target.id]?.files;
    if (files === undefined) return false;
    const recorded = canonicalizeRecordedMigrationFiles(files, stream);
    return (
      recorded.length === stream.files.length &&
      stream.files.every(
        (file, index) =>
          recorded[index]!.path === file.path && recorded[index]!.checksum === file.checksum
      )
    );
  });
}
