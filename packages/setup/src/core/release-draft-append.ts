import type { AuthrimLock } from './lock.js';
import {
  assertSameVersionDraftAppendUnpublished,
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
  if (!evaluation.hasForwardProgress) {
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
 * True when no target with a stream is behind it.
 *
 * A target is behind when its recorded files are missing, empty, or shorter than the stream: an
 * adopted Control database holds a strictly shorter leading run, and a pending-only record (a
 * database without evidence, recorded by a same-version append) is shorter and not a leading run.
 * Neither proves the database holds the whole stream. A record at least as long as the stream is
 * not behind, including history from before a migration consolidation (more files than the
 * consolidated stream, not a leading run of it), recorded under the verified release.
 */
function everyTargetRecordsWholeStream(input: {
  manifest: ReleaseMigrationManifest;
  lock: AuthrimLock;
  targets: readonly ReleaseMigrationPhysicalTarget[];
}): boolean {
  return input.targets.every((target) => {
    if (!target.streamId) return true;
    const stream = input.manifest.streams.find((candidate) => candidate.id === target.streamId);
    const files = input.lock.schemaTargets?.[target.id]?.files;
    return !stream || (files !== undefined && files.length >= stream.files.length);
  });
}
