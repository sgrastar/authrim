import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthrimLock } from '../core/lock.js';
import {
  assertControlSnapshotMatchesLock,
  recordControlMigratedEvidence,
  verifyDraftAppendDatabaseEvidence,
} from '../core/release-draft-append-evidence.js';
import { resolveSameVersionDraftAppend } from '../core/release-draft-append.js';
import {
  assertSameVersionDraftAppendUnpublished,
  buildReleaseMigrationArtifactManifest,
  gitSupportsNoLazyFetch,
  PARTIAL_CLONE_CONFIG_PATTERN,
  calculateReleaseManifestChecksum,
  canonicalizeRecordedMigrationFiles,
  loadTargetReleaseMigrationManifest,
  readReleaseMigrationManifest,
  RELEASE_MIGRATION_STREAM_DEFINITIONS,
  ReleaseMigrationManifestSchema,
  resolveReleaseMigrationExecutionManifest,
  serializeReleaseMigrationManifest,
  type ReleaseMigrationManifest,
  type ReleaseMigrationPhysicalTarget,
} from '../core/release-migrations.js';
import {
  applyReleaseSchemaUpdatePlan,
  buildReleaseSchemaUpdatePlan,
  getControlManagedReleaseStreamIds,
} from '../core/release-update.js';
import { withSchemaTargetStates } from '../core/release-state.js';

const runD1MigrationsMock = vi.hoisted(() => vi.fn());
vi.mock('../core/cloudflare.js', () => ({ runD1Migrations: runD1MigrationsMock }));

const VERSION = '0.9.1';
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const sha = (value: string): string => createHash('sha256').update(value).digest('hex');
const sqlFile = (path: string) => ({ path, checksum: sha(path) });
const BASELINE = sqlFile('001_0_9_0_core_baseline.sql');
const SECOND = sqlFile('002_first_draft_migration.sql');
const APPENDED = sqlFile('003_appended_after_install.sql');
const PII_BASELINE = sqlFile('001_0_9_0_pii_baseline.sql');

function stream(id: 'core-d1' | 'pii-d1', files: Array<{ path: string; checksum: string }>) {
  const definition = RELEASE_MIGRATION_STREAM_DEFINITIONS.find((candidate) => candidate.id === id)!;
  return {
    id,
    schemaFamily: definition.schemaFamily,
    dialect: definition.dialect,
    targetKind: definition.targetKind,
    logicalRoles: [...definition.logicalRoles],
    files,
  };
}

function draft(coreFiles: Array<{ path: string; checksum: string }>): ReleaseMigrationManifest {
  return ReleaseMigrationManifestSchema.parse({
    formatVersion: 2,
    productVersion: VERSION,
    databaseCompatibility: 'fresh_and_forward',
    upgradePaths: [
      {
        fromProductVersion: '0.9.0',
        kind: 'delta',
        streams: [stream('core-d1', coreFiles.slice(1)), stream('pii-d1', [])],
      },
    ],
    streams: [stream('core-d1', coreFiles), stream('pii-d1', [PII_BASELINE])],
  });
}

const installed = draft([BASELINE, SECOND]);
const target = draft([BASELINE, SECOND, APPENDED]);
const installedChecksum = calculateReleaseManifestChecksum(installed);
const targetChecksum = calculateReleaseManifestChecksum(target);

function physicalTarget(
  id: string,
  streamId: 'core-d1' | 'pii-d1',
  scope: ReleaseMigrationPhysicalTarget['scope'] = 'deployment'
): ReleaseMigrationPhysicalTarget {
  return {
    id,
    streamId,
    driver: 'd1',
    scope,
    logicalRoles: [streamId === 'core-d1' ? 'core' : 'pii'],
    databaseId: id,
    databaseName: `db-${id}`,
    automatic: true,
  };
}

const sharedCore = physicalTarget('d1:shared:core-d1', 'core-d1');
const tenantCore = physicalTarget('d1:tenant:core-d1', 'core-d1', 'tenant');
const pii = physicalTarget('d1:pii:pii-d1', 'pii-d1');
const targets = [pii, sharedCore, tenantCore];

function state(
  streamId: string,
  files: Array<{ path: string; checksum: string }>,
  manifestChecksum = installedChecksum
) {
  return {
    productVersion: VERSION,
    manifestChecksum,
    streamId,
    files,
    appliedBy: 'automatic' as const,
    updatedAt: '2026-10-08T00:00:00.000Z',
  };
}

function lockAt(
  schemaTargets: NonNullable<AuthrimLock['schemaTargets']>,
  releaseUpdate: Partial<NonNullable<AuthrimLock['releaseUpdate']>> = {}
): AuthrimLock {
  return {
    version: '1.0.0',
    env: 'test',
    createdAt: '2026-10-08T00:00:00.000Z',
    productVersion: VERSION,
    d1: {},
    kv: {},
    workers: {},
    schemaTargets,
    releaseUpdate: {
      targetVersion: VERSION,
      previousProductVersion: '0.9.0',
      phase: 'verified',
      manifestChecksum: installedChecksum,
      startedAt: '2026-10-08T00:00:00.000Z',
      updatedAt: '2026-10-08T00:00:00.000Z',
      appliedTargets: targets.map((candidate) => candidate.id),
      manualTargets: [],
      ...releaseUpdate,
    },
  } as AuthrimLock;
}

function installedTargets(): NonNullable<AuthrimLock['schemaTargets']> {
  return {
    [pii.id]: state('pii-d1', [PII_BASELINE]),
    [sharedCore.id]: state('core-d1', [BASELINE, SECOND]),
    [tenantCore.id]: state('core-d1', [BASELINE, SECOND]),
  };
}

const unpublished = vi.fn();
function resolve(overrides: Partial<Parameters<typeof resolveSameVersionDraftAppend>[0]> = {}) {
  return resolveSameVersionDraftAppend({
    migrationsRoot: '/repo/migrations',
    manifest: target,
    manifestChecksum: targetChecksum,
    manifestIsDraft: true,
    lock: lockAt(installedTargets()),
    targets,
    assertUnpublished: unpublished,
    ...overrides,
  });
}

describe('same-version draft append planning', () => {
  it('plans only the appended file for the databases that do not hold it', () => {
    unpublished.mockReset();
    const append = resolve();
    expect(append).toBeDefined();
    expect(append!.appendedFileCount).toBe(2);
    expect(unpublished).toHaveBeenCalledWith({
      migrationsRoot: '/repo/migrations',
      productVersion: VERSION,
    });

    const execution = resolveReleaseMigrationExecutionManifest({
      targetManifest: target,
      installedProductVersion: VERSION,
      sameVersionDraftAppend: append,
    });
    expect(execution.streams.find((item) => item.id === 'core-d1')!.files).toEqual([APPENDED]);
    expect(execution.streams.find((item) => item.id === 'pii-d1')!.files).toEqual([]);
    expect(execution.freshInstallBaseline).toBeUndefined();

    const lock = lockAt(installedTargets());
    const plan = buildReleaseSchemaUpdatePlan({
      targetManifest: execution,
      currentManifestForTarget: (item) => {
        const recorded = lock.schemaTargets![item.id]!;
        return {
          formatVersion: 2,
          productVersion: recorded.productVersion,
          streams: [stream(item.streamId as 'core-d1', recorded.files!)],
        };
      },
      requireCurrentManifestForTargets: true,
      targets,
    });
    expect(plan.automaticTargets.map((item) => [item.target.id, item.changedFiles])).toEqual([
      [sharedCore.id, [APPENDED.path]],
      [tenantCore.id, [APPENDED.path]],
    ]);
    expect(plan.blockedTargets).toEqual([]);
    expect(getControlManagedReleaseStreamIds({ targetManifest: execution })).toEqual(['core-d1']);
  });

  it('keeps the plan empty without an explicit, evidence-checked draft append', () => {
    // A published (non-draft) manifest at the installed version never re-runs.
    expect(resolve({ manifestIsDraft: false })).toBeUndefined();
    const execution = resolveReleaseMigrationExecutionManifest({
      targetManifest: target,
      installedProductVersion: VERSION,
    });
    expect(execution.streams.every((item) => item.files.length === 0)).toBe(true);
    // A different installed version uses the ordinary upgrade paths.
    expect(resolve({ lock: { ...lockAt(installedTargets()), productVersion: '0.9.0' } })).toBe(
      undefined
    );
    // The same draft that was already verified, with every target recording its whole stream,
    // has nothing to append.
    const verifiedTargets = {
      [pii.id]: state('pii-d1', [PII_BASELINE], targetChecksum),
      [sharedCore.id]: state('core-d1', [BASELINE, SECOND, APPENDED], targetChecksum),
      [tenantCore.id]: state('core-d1', [BASELINE, SECOND, APPENDED], targetChecksum),
    };
    expect(
      resolve({
        lock: lockAt(verifiedTargets, { manifestChecksum: targetChecksum }),
        manifestChecksum: targetChecksum,
      })
    ).toBeUndefined();
    // A target recorded later with a shorter run (a Control-created database adopted from its own
    // history) is still behind; the verified release neither skips it nor re-runs the finished
    // rollout.
    expect(() =>
      resolve({
        lock: lockAt(
          { ...verifiedTargets, [tenantCore.id]: state('core-d1', [BASELINE, SECOND]) },
          { manifestChecksum: targetChecksum }
        ),
        manifestChecksum: targetChecksum,
      })
    ).toThrow(`draft_append_rejected:${VERSION}:verified_release_target_behind`);
  });

  describe('verified release with a consolidated draft', () => {
    const OLD_THIRD = sqlFile('003_before_consolidation.sql');
    const OLD_FOURTH = sqlFile('004_before_consolidation.sql');
    // SECOND is the consolidated file: it replaced the two drafts the environment had applied.
    const CONSOLIDATED_SECOND = { ...SECOND, supersedes: [OLD_THIRD, OLD_FOURTH] };
    const consolidated = draft([BASELINE, CONSOLIDATED_SECOND]);
    const consolidatedChecksum = calculateReleaseManifestChecksum(consolidated);
    const verified = (schemaTargets: NonNullable<AuthrimLock['schemaTargets']>) =>
      lockAt(schemaTargets, { manifestChecksum: consolidatedChecksum });
    const whole = (files: Array<{ path: string; checksum: string }>) => ({
      [pii.id]: state('pii-d1', [PII_BASELINE], consolidatedChecksum),
      [sharedCore.id]: state('core-d1', files, consolidatedChecksum),
      [tenantCore.id]: state('core-d1', files, consolidatedChecksum),
    });
    const resolveConsolidated = (lock: AuthrimLock) =>
      resolve({ manifest: consolidated, manifestChecksum: consolidatedChecksum, lock });

    it('passes a target that still records the drafts the consolidated file superseded', () => {
      expect(
        resolveConsolidated(verified(whole([BASELINE, OLD_THIRD, OLD_FOURTH])))
      ).toBeUndefined();
      // The merged form: the consolidated file recorded beside its drafts.
      expect(
        resolveConsolidated(verified(whole([BASELINE, SECOND, OLD_THIRD, OLD_FOURTH])))
      ).toBeUndefined();
    });

    it('rejects a longer record that is not the stream in any form', () => {
      const behind = `draft_append_rejected:${VERSION}:verified_release_target_behind`;
      // Only part of the superseded run beside the consolidated file.
      expect(() => resolveConsolidated(verified(whole([BASELINE, SECOND, OLD_THIRD])))).toThrow(
        behind
      );
      expect(() =>
        resolveConsolidated(verified(whole([BASELINE, OLD_THIRD, sqlFile('009_unknown.sql')])))
      ).toThrow(behind);
    });

    it('still rejects an adopted, strictly shorter leading run', () => {
      expect(() => resolveConsolidated(verified(whole([BASELINE])))).toThrow(
        `draft_append_rejected:${VERSION}:verified_release_target_behind`
      );
    });

    it('still rejects a shorter pending-only record that is not a leading run', () => {
      // The record a same-version append leaves for a database it had no evidence for.
      expect(() => resolveConsolidated(verified(whole([SECOND])))).toThrow(
        `draft_append_rejected:${VERSION}:verified_release_target_behind`
      );
    });

    it('still rejects an empty or missing record', () => {
      const behind = `draft_append_rejected:${VERSION}:verified_release_target_behind`;
      expect(() => resolveConsolidated(verified(whole([])))).toThrow(behind);
      const missing = whole([BASELINE, SECOND]);
      missing[sharedCore.id] = { ...missing[sharedCore.id]!, files: undefined };
      expect(() => resolveConsolidated(verified(missing))).toThrow(behind);
      const absent = whole([BASELINE, SECOND]);
      delete absent[sharedCore.id];
      expect(() => resolveConsolidated(verified(absent))).toThrow(behind);
    });

    it('plans only the new file when a third file is appended after a consolidation', () => {
      unpublished.mockReset();
      const appended = draft([BASELINE, CONSOLIDATED_SECOND, APPENDED]);
      // Pre-consolidation history: recorded 001, 003, 004 under the verified (consolidated) draft.
      const append = resolve({
        manifest: appended,
        manifestChecksum: calculateReleaseManifestChecksum(appended),
        lock: verified(whole([BASELINE, OLD_THIRD, OLD_FOURTH])),
      });
      expect(append!.pendingFilesByStream.get('core-d1')).toEqual([APPENDED]);
    });
  });

  it('only builds a Control artifact for the same version from a draft append', () => {
    const append = resolve()!;
    expect(() =>
      buildReleaseMigrationArtifactManifest({
        targetManifest: target,
        installedProductVersion: VERSION,
      })
    ).toThrow(`release_artifact_same_version_requires_draft_append:${VERSION}`);

    const artifact = buildReleaseMigrationArtifactManifest({
      targetManifest: target,
      installedProductVersion: VERSION,
      sameVersionDraftAppend: append,
    });
    const appendPath = artifact.upgradePaths!.find((path) => path.fromProductVersion === VERSION)!;
    expect(appendPath.kind).toBe('draft_append');
    // Every non-baseline file of the draft, independent of what any database holds.
    expect(appendPath.streams.find((item) => item.id === 'core-d1')!.files).toEqual([
      SECOND,
      APPENDED,
    ]);
    // The full stream stays available as accepted history so Control can verify the prefix.
    expect(artifact.acceptedMigrationHistory!.find((item) => item.id === 'core-d1')!.files).toEqual(
      [BASELINE, SECOND, APPENDED]
    );
    // The earlier 0.9.0 -> 0.9.1 path is untouched and the artifact digest is draft-specific.
    expect(artifact.upgradePaths!.map((path) => [path.fromProductVersion, path.kind])).toEqual([
      ['0.9.0', 'delta'],
      [VERSION, 'draft_append'],
    ]);
    expect(calculateReleaseManifestChecksum(artifact)).not.toBe(targetChecksum);
  });

  it('does not loosen the upgrade-path constraint for releases', () => {
    const base = serializeReleaseMigrationManifest(target);
    const parsed = JSON.parse(base) as ReleaseMigrationManifest;
    const sameVersionDelta = {
      ...parsed,
      upgradePaths: [
        { fromProductVersion: VERSION, kind: 'delta', streams: [stream('core-d1', [APPENDED])] },
      ],
    };
    expect(() => ReleaseMigrationManifestSchema.parse(sameVersionDelta)).toThrow(
      'Release migration upgrade paths must start below the target version'
    );
    const belowAsAppend = {
      ...parsed,
      upgradePaths: [
        {
          fromProductVersion: '0.9.0',
          kind: 'draft_append',
          streams: [stream('core-d1', [APPENDED])],
        },
      ],
    };
    expect(() => ReleaseMigrationManifestSchema.parse(belowAsAppend)).toThrow(
      'Release migration upgrade paths must start below the target version'
    );
  });

  it('never accepts a draft-append path inside a repository manifest file', () => {
    const directory = mkdtempSync(join(tmpdir(), 'authrim-draft-append-file-'));
    temporaryDirectories.push(directory);
    const artifact = buildReleaseMigrationArtifactManifest({
      targetManifest: target,
      installedProductVersion: VERSION,
      sameVersionDraftAppend: resolve()!,
    });
    const path = join(directory, 'release-manifest.draft.json');
    writeFileSync(path, serializeReleaseMigrationManifest(artifact));
    expect(() => readReleaseMigrationManifest(path)).toThrow(
      `draft_append_upgrade_path_not_allowed_in_manifest_file:${VERSION}`
    );
  });
});

describe('same-version draft append rejection', () => {
  const reason = (code: string) => `draft_append_rejected:${VERSION}:${code}`;

  it('rejects a modified, removed or reordered recorded migration', () => {
    const changed = draft([BASELINE, { ...SECOND, checksum: sha('edited') }, APPENDED]);
    expect(() =>
      resolve({ manifest: changed, manifestChecksum: calculateReleaseManifestChecksum(changed) })
    ).toThrow(reason('migration_file_changed'));

    const removed = draft([BASELINE]);
    expect(() =>
      resolve({ manifest: removed, manifestChecksum: calculateReleaseManifestChecksum(removed) })
    ).toThrow(reason('migration_file_removed_or_reordered'));

    const renamed = draft([BASELINE, sqlFile('002_renamed.sql'), APPENDED]);
    expect(() =>
      resolve({ manifest: renamed, manifestChecksum: calculateReleaseManifestChecksum(renamed) })
    ).toThrow(reason('migration_file_removed_or_reordered'));
  });

  it('rejects missing or legacy evidence and a changed set of databases', () => {
    const noFiles = installedTargets();
    noFiles[sharedCore.id] = { ...noFiles[sharedCore.id]!, files: undefined };
    expect(() => resolve({ lock: lockAt(noFiles) })).toThrow(reason('target_evidence_missing'));

    const otherVersion = installedTargets();
    otherVersion[sharedCore.id] = { ...otherVersion[sharedCore.id]!, productVersion: '0.9.0' };
    expect(() => resolve({ lock: lockAt(otherVersion) })).toThrow(
      reason('target_evidence_missing')
    );

    const missingTarget = installedTargets();
    delete missingTarget[tenantCore.id];
    expect(() => resolve({ lock: lockAt(missingTarget) })).toThrow(reason('target_set_changed'));

    expect(() => resolve({ lock: lockAt({}) })).toThrow(reason('target_set_changed'));

    const movedStream = installedTargets();
    movedStream[sharedCore.id] = { ...movedStream[sharedCore.id]!, streamId: 'pii-d1' };
    expect(() => resolve({ lock: lockAt(movedStream) })).toThrow(reason('target_stream_changed'));
  });

  it('rejects a checkpoint that contradicts the draft it claims to match', () => {
    const contradictory = installedTargets();
    contradictory[sharedCore.id] = state('core-d1', [BASELINE, SECOND], targetChecksum);
    expect(() => resolve({ lock: lockAt(contradictory) })).toThrow(
      reason('checkpoint_contradicts_manifest')
    );
  });

  it('rejects a version whose release tag is reachable from remote main', () => {
    const published = vi.fn(() => {
      throw new Error(`product_version_already_published:${VERSION}:bump the root package version`);
    });
    expect(() => resolve({ assertUnpublished: published })).toThrow(
      `product_version_already_published:${VERSION}`
    );
  });

  it('refuses to load a draft manifest without --allow-draft-manifest', () => {
    const migrationsRoot = mkdtempSync(join(tmpdir(), 'authrim-draft-append-load-'));
    temporaryDirectories.push(migrationsRoot);
    writeFileSync(
      join(migrationsRoot, 'release-manifest.draft.json'),
      serializeReleaseMigrationManifest(target)
    );
    expect(() =>
      loadTargetReleaseMigrationManifest({ migrationsRoot, productVersion: VERSION })
    ).toThrow(`release_migration_manifest_not_found:${VERSION}`);
  });
});

describe('same-version draft append retry and resume', () => {
  it('resumes after a partial run by planning only databases still behind', () => {
    // One core database finished (checkpointed against the new draft), the other did not.
    const partial = installedTargets();
    partial[sharedCore.id] = state('core-d1', [BASELINE, SECOND, APPENDED], targetChecksum);
    const lock = lockAt(partial, {
      phase: 'control_handoff',
      manifestChecksum: targetChecksum,
      appliedTargets: [pii.id, sharedCore.id],
    });
    const append = resolve({ lock })!;
    expect(append.hasForwardProgress).toBe(true);
    expect(append.appendedFileCount).toBe(1);

    const execution = resolveReleaseMigrationExecutionManifest({
      targetManifest: target,
      installedProductVersion: VERSION,
      sameVersionDraftAppend: append,
    });
    const plan = buildReleaseSchemaUpdatePlan({
      targetManifest: execution,
      currentManifestForTarget: (item) => {
        const recorded = lock.schemaTargets![item.id]!;
        return {
          formatVersion: 2,
          productVersion: recorded.productVersion,
          streams: [stream(item.streamId as 'core-d1', recorded.files!)],
        };
      },
      requireCurrentManifestForTargets: true,
      targets,
    });
    expect(plan.automaticTargets.map((item) => item.target.id)).toEqual([tenantCore.id]);
  });

  it('records completion evidence so a rerun finds nothing left to apply', () => {
    unpublished.mockReset();
    const append = resolve()!;
    const execution = resolveReleaseMigrationExecutionManifest({
      targetManifest: target,
      installedProductVersion: VERSION,
      sameVersionDraftAppend: append,
    });
    const completed = withSchemaTargetStates(lockAt(installedTargets()), {
      targetIds: targets.map((item) => item.id),
      manualTargetIds: new Set<string>(),
      productVersion: VERSION,
      manifestChecksum: targetChecksum,
      targetStreamIds: new Map(targets.map((item) => [item.id, item.streamId])),
      manifest: execution,
      preserveExistingFiles: true,
    });
    expect(completed.schemaTargets![sharedCore.id]!.files).toEqual([BASELINE, SECOND, APPENDED]);
    expect(completed.schemaTargets![pii.id]!.files).toEqual([PII_BASELINE]);

    // Interrupted before Workers finished: same checksum, phase not verified.
    const rerun = resolve({
      lock: {
        ...completed,
        releaseUpdate: { ...completed.releaseUpdate!, phase: 'control_handoff' },
      } as AuthrimLock,
    })!;
    expect(rerun.appendedFileCount).toBe(0);
    const rerunExecution = resolveReleaseMigrationExecutionManifest({
      targetManifest: target,
      installedProductVersion: VERSION,
      sameVersionDraftAppend: rerun,
    });
    expect(rerunExecution.streams.every((item) => item.files.length === 0)).toBe(true);
  });

  it('hands the executor only the appended tail, never the fresh-install baseline', async () => {
    runD1MigrationsMock.mockReset();
    runD1MigrationsMock.mockResolvedValue({ success: true, appliedCount: 1, skippedCount: 0 });
    const append = resolve()!;
    const execution = resolveReleaseMigrationExecutionManifest({
      targetManifest: target,
      installedProductVersion: VERSION,
      sameVersionDraftAppend: append,
    });
    const lock = lockAt(installedTargets());
    const plan = buildReleaseSchemaUpdatePlan({
      targetManifest: execution,
      currentManifestForTarget: (item) => ({
        formatVersion: 2,
        productVersion: VERSION,
        streams: [stream(item.streamId as 'core-d1', lock.schemaTargets![item.id]!.files!)],
      }),
      requireCurrentManifestForTargets: true,
      targets: [sharedCore],
    });
    await applyReleaseSchemaUpdatePlan({
      plan,
      manifest: execution,
      migrationsRoot: '/repo/migrations',
    });
    expect(runD1MigrationsMock).toHaveBeenCalledOnce();
    expect(runD1MigrationsMock.mock.calls[0]![3].manifestFiles).toEqual([APPENDED]);
  });
});

describe('same-version draft append identity, evidence and Control coverage', () => {
  it('rebuilds the identical artifact however far a previous attempt got', () => {
    const fresh = resolve()!;
    const partial = installedTargets();
    partial[sharedCore.id] = state('core-d1', [BASELINE, SECOND, APPENDED], targetChecksum);
    partial[pii.id] = state('pii-d1', [PII_BASELINE], targetChecksum);
    const resumed = resolve({
      lock: lockAt(partial, { phase: 'control_handoff', manifestChecksum: targetChecksum }),
    })!;
    const build = (append: typeof fresh) =>
      buildReleaseMigrationArtifactManifest({
        targetManifest: target,
        installedProductVersion: VERSION,
        sameVersionDraftAppend: append,
      });
    expect(calculateReleaseManifestChecksum(build(resumed))).toBe(
      calculateReleaseManifestChecksum(build(fresh))
    );
  });

  it('rejects a draft whose only change is outside the migration files', () => {
    const metadataOnly = ReleaseMigrationManifestSchema.parse({
      ...installed,
      rollout: {
        databaseExecution: 'setup_then_control',
        workerActivation: 'after_required_databases',
        adminMutationMode: 'available',
      },
    });
    const checksum = calculateReleaseManifestChecksum(metadataOnly);
    expect(checksum).not.toBe(installedChecksum);
    expect(() => resolve({ manifest: metadataOnly, manifestChecksum: checksum })).toThrow(
      `draft_append_rejected:${VERSION}:no_forward_progress`
    );
  });

  it('accepts a draft that only gained migrations of a stream with no database here', async () => {
    unpublished.mockReset();
    const definition = RELEASE_MIGRATION_STREAM_DEFINITIONS.find(
      (candidate) => candidate.id === 'control-postgresql'
    )!;
    const elsewhere = {
      id: definition.id,
      schemaFamily: definition.schemaFamily,
      dialect: definition.dialect,
      targetKind: definition.targetKind,
      logicalRoles: [...definition.logicalRoles],
      files: [sqlFile('001_control_rollout_status.sql')],
    };
    const withOtherInstallKind = ReleaseMigrationManifestSchema.parse({
      ...installed,
      upgradePaths: installed.upgradePaths!.map((path) => ({
        ...path,
        streams: [...path.streams, elsewhere],
      })),
      streams: [...installed.streams, elsewhere],
    });
    const checksum = calculateReleaseManifestChecksum(withOtherInstallKind);
    expect(checksum).not.toBe(installedChecksum);

    const append = resolve({ manifest: withOtherInstallKind, manifestChecksum: checksum })!;
    expect(append.appendedFileCount).toBe(0);
    expect(unpublished).toHaveBeenCalledOnce();
    // Nothing is planned for this environment's databases, and none of them is handed to Control.
    const execution = resolveReleaseMigrationExecutionManifest({
      targetManifest: withOtherInstallKind,
      installedProductVersion: VERSION,
      sameVersionDraftAppend: append,
    });
    for (const id of ['core-d1', 'pii-d1']) {
      expect(execution.streams.find((item) => item.id === id)!.files).toEqual([]);
    }
    // Each database is still read back against the files the lock records for it.
    const verify = vi.fn(async () => ({ success: true }));
    await verifyDraftAppendDatabaseEvidence({ append, targets, verify });
    expect(verify).toHaveBeenCalledTimes(targets.length);

    // Known limit: with such a stream present, a metadata-only change is accepted as well (the
    // lock holds no record of the other streams to compare with).
    const metadataToo = ReleaseMigrationManifestSchema.parse({
      ...withOtherInstallKind,
      rollout: {
        databaseExecution: 'setup_then_control',
        workerActivation: 'after_required_databases',
        adminMutationMode: 'available',
      },
    });
    expect(
      resolve({
        manifest: metadataToo,
        manifestChecksum: calculateReleaseManifestChecksum(metadataToo),
      })!.appendedFileCount
    ).toBe(0);

    // A database that is behind in its own stream is not excused by the other stream.
    const behind = installedTargets();
    behind[pii.id] = state('pii-d1', []);
    expect(() =>
      resolve({
        manifest: withOtherInstallKind,
        manifestChecksum: checksum,
        lock: lockAt(behind),
      })
    ).toThrow(`draft_append_rejected:${VERSION}:target_evidence_missing`);
  });

  it('verifies every automatic D1 target against its recorded files, changed or not', async () => {
    const append = resolve()!;
    const verify = vi.fn(async (_database: string, files: readonly unknown[]) =>
      files.length === 0 ? { success: false, error: 'unexpected' } : { success: true }
    );
    await verifyDraftAppendDatabaseEvidence({ append, targets, verify });
    expect(verify.mock.calls.map((call) => [call[0], call[1]])).toEqual(
      expect.arrayContaining([
        [pii.databaseId, [PII_BASELINE]],
        [sharedCore.databaseId, [BASELINE, SECOND]],
        [tenantCore.databaseId, [BASELINE, SECOND]],
      ])
    );
    expect(verify).toHaveBeenCalledTimes(3);

    const failing = vi.fn(async (database: string) =>
      database === tenantCore.databaseId
        ? { success: false, error: 'Applied migration history does not match: 002' }
        : { success: true }
    );
    await expect(
      verifyDraftAppendDatabaseEvidence({ append, targets, verify: failing })
    ).rejects.toThrow(`draft_append_database_evidence_mismatch:${tenantCore.id}`);
  });

  it('still has recorded files to verify when a resume has nothing left to append', () => {
    const finished = installedTargets();
    for (const item of [sharedCore, tenantCore]) {
      finished[item.id] = state('core-d1', [BASELINE, SECOND, APPENDED], targetChecksum);
    }
    finished[pii.id] = state('pii-d1', [PII_BASELINE], targetChecksum);
    const append = resolve({
      lock: lockAt(finished, { phase: 'workers_deployed', manifestChecksum: targetChecksum }),
    })!;
    // update.ts verifies the databases whenever an append is in progress, not only when files remain.
    expect(append.appendedFileCount).toBe(0);
    expect(append.recordedFilesByTarget.get(sharedCore.id)).toEqual([BASELINE, SECOND, APPENDED]);
  });

  it('rejects evidence that records nothing, so the baseline can never run on a database', () => {
    const empty = installedTargets();
    empty[sharedCore.id] = { ...empty[sharedCore.id]!, files: [] };
    expect(() => resolve({ lock: lockAt(empty) })).toThrow(
      `draft_append_rejected:${VERSION}:target_evidence_missing`
    );
    const partialBaseline = installedTargets();
    partialBaseline[sharedCore.id] = { ...partialBaseline[sharedCore.id]!, files: [] };
    partialBaseline[tenantCore.id] = { ...partialBaseline[tenantCore.id]!, files: [] };
    expect(() => resolve({ lock: lockAt(partialBaseline) })).toThrow('target_evidence_missing');
  });

  it('never lets a baseline of another version into the executable tail', () => {
    // The record holds a baseline and one delta, i.e. as many files as there are baselines in the
    // stream once a later baseline is appended; counting baselines would accept this.
    const lateBaseline = sqlFile('004_0_9_1_core_baseline.sql');
    const withBaselines = (coreFiles: Array<{ path: string; checksum: string }>) =>
      ReleaseMigrationManifestSchema.parse({
        formatVersion: 2,
        productVersion: VERSION,
        databaseCompatibility: 'fresh_and_forward',
        streams: [stream('core-d1', coreFiles), stream('pii-d1', [PII_BASELINE])],
      });
    const withLateBaseline = withBaselines([BASELINE, SECOND, APPENDED, lateBaseline]);
    expect(() =>
      resolve({
        manifest: withLateBaseline,
        manifestChecksum: calculateReleaseManifestChecksum(withLateBaseline),
      })
    ).toThrow(`draft_append_rejected:${VERSION}:target_evidence_missing`);
  });

  it('detects a partial clone by any of its config keys and needs Git 2.45 for it', () => {
    const pattern = new RegExp(PARTIAL_CLONE_CONFIG_PATTERN.replaceAll('\\\\', '\\'), 'u');
    for (const key of [
      'remote.origin.promisor',
      'remote.origin.partialclonefilter',
      'extensions.partialclone',
    ]) {
      expect(pattern.test(key)).toBe(true);
    }
    expect(pattern.test('remote.origin.url')).toBe(false);
    expect(gitSupportsNoLazyFetch('git version 2.44.1')).toBe(false);
    expect(gitSupportsNoLazyFetch('git version 2.45.0')).toBe(true);
    expect(gitSupportsNoLazyFetch('git version 2.50.0')).toBe(true);
    expect(gitSupportsNoLazyFetch('git version 3.0.0')).toBe(true);
    expect(gitSupportsNoLazyFetch('not git')).toBe(false);
  });

  describe('Control coverage', () => {
    const operationId = 'op_release_rollout_' + 'a'.repeat(32);
    const done = { streamId: 'core-d1', databaseId: tenantCore.databaseId!, state: 'succeeded' };
    const record = (
      rows: Array<{ streamId: string; databaseId: string | null; state: string }>,
      options: { strict: boolean; lock?: AuthrimLock; targetsOverride?: typeof targets } = {
        strict: true,
      }
    ) =>
      recordControlMigratedEvidence({
        lock: options.lock ?? lockAt(installedTargets()),
        controlDatabaseId: 'control-db',
        environmentId: 'test',
        operationId,
        targets: options.targetsOverride ?? targets,
        managedStreamIds: ['core-d1'],
        productVersion: VERSION,
        manifestChecksum: targetChecksum,
        manifest: resolveReleaseMigrationExecutionManifest({
          targetManifest: target,
          installedProductVersion: VERSION,
          sameVersionDraftAppend: resolve()!,
        }),
        strict: options.strict,
        listTargets: async () => rows,
      });

    it('records only databases Control reports as succeeded, and stops otherwise', async () => {
      const recorded = await record([done], { strict: true });
      expect(recorded.recordedTargetIds).toEqual([tenantCore.id]);
      expect(recorded.lock.schemaTargets![tenantCore.id]!.files).toEqual([
        BASELINE,
        SECOND,
        APPENDED,
      ]);
      expect(recorded.lock.schemaTargets![sharedCore.id]!.files).toEqual([BASELINE, SECOND]);
      // A shard dropped from Control's snapshot, unfinished, or in another stream is not recorded.
      await expect(record([], { strict: true })).rejects.toThrow(
        `control_rollout_targets_incomplete:${tenantCore.databaseId}:core-d1`
      );
      await expect(record([{ ...done, state: 'waiting_retry' }], { strict: true })).rejects.toThrow(
        'control_rollout_targets_incomplete'
      );
      await expect(record([{ ...done, streamId: 'pii-d1' }], { strict: true })).rejects.toThrow(
        'control_rollout_targets_incomplete'
      );
      // A database the lock does not know was migrated without evidence: refuse to go on.
      await expect(
        record([done, { streamId: 'core-d1', databaseId: 'stranger', state: 'succeeded' }], {
          strict: true,
        })
      ).rejects.toThrow('control_rollout_targets_unknown_to_lock:stranger:core-d1');
    });

    it("still reads Control's record when no tenant database is expected", async () => {
      const noTenants = [sharedCore, pii];
      const stranger = { streamId: 'core-d1', databaseId: 'stranger', state: 'succeeded' };
      await expect(
        record([stranger], { strict: true, targetsOverride: noTenants })
      ).rejects.toThrow('control_rollout_targets_unknown_to_lock:stranger:core-d1');
      await expect(record([], { strict: true, targetsOverride: noTenants })).resolves.toMatchObject(
        {
          recordedTargetIds: [],
        }
      );
      // A normal upgrade keeps its earlier behaviour: nothing to record, nothing read.
      await expect(
        record([stranger], { strict: false, targetsOverride: noTenants })
      ).resolves.toMatchObject({ recordedTargetIds: [], warnings: [] });
    });

    it('updates stale tenant evidence after a normal upgrade and only warns on a mismatch', async () => {
      const stale = installedTargets();
      stale[tenantCore.id] = {
        ...stale[tenantCore.id]!,
        productVersion: '0.9.0',
        manifestChecksum: 'e'.repeat(64),
        files: [BASELINE],
      };
      const lock = lockAt(stale);
      const recorded = await record([done], { strict: false, lock });
      expect(recorded.lock.schemaTargets![tenantCore.id]).toMatchObject({
        productVersion: VERSION,
        manifestChecksum: targetChecksum,
        files: [BASELINE, APPENDED],
      });
      const warned = await record([], { strict: false, lock });
      expect(warned.recordedTargetIds).toEqual([]);
      expect(warned.warnings[0]).toContain('control_rollout_targets_incomplete');
      expect(warned.lock.schemaTargets![tenantCore.id]!.productVersion).toBe('0.9.0');
    });

    it('stops before the handoff when Control would migrate a different set of databases', async () => {
      const preview = (rows: Array<{ streamId: string; databaseId: string | null }>) =>
        assertControlSnapshotMatchesLock({
          controlDatabaseId: 'control-db',
          environmentId: 'test',
          targets,
          managedStreamIds: ['core-d1'],
          preview: async () => rows,
        });
      const ok = { streamId: 'core-d1', databaseId: tenantCore.databaseId };
      // The verified set is what the handoff binds Control's later snapshot to.
      await expect(preview([ok])).resolves.toEqual([ok]);
      // Other streams are not part of this handoff.
      await expect(
        preview([ok, { streamId: 'pii-d1', databaseId: 'ignored-for-this-handoff' }])
      ).resolves.toEqual([ok]);
      await expect(preview([ok, { streamId: 'core-d1', databaseId: 'stranger' }])).rejects.toThrow(
        'unknown_to_lock=[stranger:core-d1]'
      );
      await expect(preview([])).rejects.toThrow(
        `missing_in_control=[${tenantCore.databaseId}:core-d1]`
      );
      await expect(preview([ok, { streamId: 'core-d1', databaseId: null }])).rejects.toThrow(
        'unresolved=[core-d1]'
      );
    });
  });

  it('hands the executor the recorded prefix to verify, separate from the tail to run', async () => {
    runD1MigrationsMock.mockReset();
    runD1MigrationsMock.mockResolvedValue({ success: true, appliedCount: 1, skippedCount: 0 });
    const append = resolve()!;
    const execution = resolveReleaseMigrationExecutionManifest({
      targetManifest: target,
      installedProductVersion: VERSION,
      sameVersionDraftAppend: append,
    });
    const plan = buildReleaseSchemaUpdatePlan({
      targetManifest: execution,
      currentManifestForTarget: () => ({
        formatVersion: 2,
        productVersion: VERSION,
        streams: [stream('core-d1', [BASELINE, SECOND])],
      }),
      requireCurrentManifestForTargets: true,
      targets: [sharedCore],
    });
    await applyReleaseSchemaUpdatePlan({
      plan,
      manifest: execution,
      migrationsRoot: '/repo/migrations',
      requiredAppliedFilesByTarget: append.recordedFilesByTarget,
    });
    const options = runD1MigrationsMock.mock.calls[0]![3];
    expect(options.manifestFiles).toEqual([APPENDED]);
    expect(options.requiredAppliedFiles).toEqual([BASELINE, SECOND]);
  });
});

describe('same-version draft append publication check', () => {
  function git(cwd: string, ...args: string[]): void {
    execFileSync('git', args, { cwd, stdio: 'ignore' });
  }

  function repositories() {
    const root = mkdtempSync(join(tmpdir(), 'authrim-draft-append-git-'));
    temporaryDirectories.push(root);
    const remote = join(root, 'origin.git');
    const publisher = join(root, 'publisher');
    const checkout = join(root, 'checkout');
    git(root, 'init', '--bare', remote);
    git(root, 'init', '--initial-branch=main', publisher);
    git(publisher, 'config', 'user.email', 'draft-append@authrim.invalid');
    git(publisher, 'config', 'user.name', 'Draft Append Test');
    writeFileSync(join(publisher, 'README.md'), 'test\n');
    git(publisher, 'add', 'README.md');
    git(publisher, 'commit', '-m', 'initial');
    git(publisher, 'remote', 'add', 'origin', remote);
    git(publisher, 'push', 'origin', 'main');
    git(root, 'clone', remote, checkout);
    mkdirSync(join(checkout, 'migrations'));
    return { remote, publisher, checkout, migrationsRoot: join(checkout, 'migrations') };
  }

  it('fetches remote main and tags, then allows an unpublished version', () => {
    const { migrationsRoot } = repositories();
    expect(() =>
      assertSameVersionDraftAppendUnpublished({ migrationsRoot, productVersion: VERSION })
    ).not.toThrow();
  });

  it('rejects a version that was tagged on remote main after the last local fetch', () => {
    const { publisher, checkout, migrationsRoot } = repositories();
    git(publisher, 'tag', `v${VERSION}`);
    git(publisher, 'push', 'origin', `refs/tags/v${VERSION}`);
    // The checkout has not fetched the tag yet; the check has to fetch it itself.
    expect(existsSync(join(checkout, '.git', 'refs', 'tags', `v${VERSION}`))).toBe(false);
    expect(() =>
      assertSameVersionDraftAppendUnpublished({ migrationsRoot, productVersion: VERSION })
    ).toThrow(`product_version_already_published:${VERSION}`);
  });

  it('does not treat a tag outside remote main as published', () => {
    const { publisher, migrationsRoot } = repositories();
    git(publisher, 'checkout', '-b', 'side');
    writeFileSync(join(publisher, 'side.txt'), 'side\n');
    git(publisher, 'add', 'side.txt');
    git(publisher, 'commit', '-m', 'side');
    git(publisher, 'tag', `v${VERSION}`);
    git(publisher, 'push', 'origin', 'side', `refs/tags/v${VERSION}`);
    expect(() =>
      assertSameVersionDraftAppendUnpublished({ migrationsRoot, productVersion: VERSION })
    ).not.toThrow();
  });

  it('decides from the remote main hash even when the tracking ref is stale', () => {
    const { publisher, checkout, migrationsRoot } = repositories();
    // The checkout only follows a branch that is not main, so origin/main never moves locally.
    git(
      checkout,
      'config',
      'remote.origin.fetch',
      '+refs/heads/develop:refs/remotes/origin/develop'
    );
    writeFileSync(join(publisher, 'release.txt'), 'release\n');
    git(publisher, 'add', 'release.txt');
    git(publisher, 'commit', '-m', 'release');
    git(publisher, 'tag', `v${VERSION}`);
    git(publisher, 'push', 'origin', 'main', `refs/tags/v${VERSION}`);
    const trackedMain = (): string =>
      execFileSync('git', ['rev-parse', 'refs/remotes/origin/main'], {
        cwd: checkout,
        encoding: 'utf-8',
      }).trim();
    const before = trackedMain();
    // The tag commit is new to the checkout, so it has to be fetched, then compared to main.
    expect(() =>
      assertSameVersionDraftAppendUnpublished({ migrationsRoot, productVersion: VERSION })
    ).toThrow(`product_version_already_published:${VERSION}`);
    // The objects were fetched, but no ref moved and FETCH_HEAD was not written.
    expect(trackedMain()).toBe(before);
    expect(existsSync(join(checkout, '.git', 'FETCH_HEAD'))).toBe(false);
    expect(
      execFileSync('git', ['tag', '--list'], { cwd: checkout, encoding: 'utf-8' }).trim()
    ).toBe('');
  });

  it('does not move origin/main even when the configured refspec would', () => {
    const { publisher, checkout, migrationsRoot } = repositories();
    writeFileSync(join(publisher, 'release.txt'), 'release\n');
    git(publisher, 'add', 'release.txt');
    git(publisher, 'commit', '-m', 'release');
    git(publisher, 'tag', `v${VERSION}`);
    git(publisher, 'push', 'origin', 'main', `refs/tags/v${VERSION}`);
    const trackedMain = (): string =>
      execFileSync('git', ['rev-parse', 'refs/remotes/origin/main'], {
        cwd: checkout,
        encoding: 'utf-8',
      }).trim();
    const before = trackedMain();
    expect(() =>
      assertSameVersionDraftAppendUnpublished({ migrationsRoot, productVersion: VERSION })
    ).toThrow(`product_version_already_published:${VERSION}`);
    expect(trackedMain()).toBe(before);
    expect(existsSync(join(checkout, '.git', 'FETCH_HEAD'))).toBe(false);
  });

  it('keeps a dry run read-only: no fetch, and unavailable history is refused', () => {
    const { publisher, checkout, migrationsRoot } = repositories();
    // No tag on the remote: unpublished, with no local change at all.
    expect(() =>
      assertSameVersionDraftAppendUnpublished({
        migrationsRoot,
        productVersion: VERSION,
        allowFetch: false,
      })
    ).not.toThrow();
    writeFileSync(join(publisher, 'release.txt'), 'release\n');
    git(publisher, 'add', 'release.txt');
    git(publisher, 'commit', '-m', 'release');
    git(publisher, 'tag', `v${VERSION}`);
    git(publisher, 'push', 'origin', 'main', `refs/tags/v${VERSION}`);
    expect(() =>
      assertSameVersionDraftAppendUnpublished({
        migrationsRoot,
        productVersion: VERSION,
        allowFetch: false,
      })
    ).toThrow(`draft_append_publication_unverifiable:${VERSION}`);
    expect(existsSync(join(checkout, '.git', 'FETCH_HEAD'))).toBe(false);
    expect(
      execFileSync('git', ['tag', '--list'], { cwd: checkout, encoding: 'utf-8' }).trim()
    ).toBe('');
  });

  it('refuses a shallow repository when a release tag exists', () => {
    const { remote, publisher } = repositories();
    git(publisher, 'tag', `v${VERSION}`);
    writeFileSync(join(publisher, 'later.txt'), 'later\n');
    git(publisher, 'add', 'later.txt');
    git(publisher, 'commit', '-m', 'later');
    git(publisher, 'push', 'origin', 'main', `refs/tags/v${VERSION}`);
    const shallow = join(dirname(remote), 'shallow');
    execFileSync(
      'git',
      [
        'clone',
        '--depth',
        '1',
        '--no-tags',
        '--branch',
        'main',
        pathToFileURL(remote).href,
        shallow,
      ],
      {
        stdio: 'ignore',
      }
    );
    mkdirSync(join(shallow, 'migrations'));
    expect(() =>
      assertSameVersionDraftAppendUnpublished({
        migrationsRoot: join(shallow, 'migrations'),
        productVersion: VERSION,
      })
    ).toThrow(`draft_append_publication_unverifiable:${VERSION}`);
  });

  it('fails closed when remote main cannot be fetched or is not tracked', () => {
    const { remote, migrationsRoot } = repositories();
    rmSync(remote, { recursive: true, force: true });
    expect(() =>
      assertSameVersionDraftAppendUnpublished({ migrationsRoot, productVersion: VERSION })
    ).toThrow(`draft_append_publication_unverifiable:${VERSION}`);

    const outside = mkdtempSync(join(tmpdir(), 'authrim-draft-append-nogit-'));
    temporaryDirectories.push(outside);
    mkdirSync(join(outside, 'migrations'));
    expect(() =>
      assertSameVersionDraftAppendUnpublished({
        migrationsRoot: join(outside, 'migrations'),
        productVersion: VERSION,
      })
    ).toThrow(`draft_append_publication_unverifiable:${VERSION}`);
  });
});

describe('history from before a migration consolidation', () => {
  // The environment applied two drafts; the release then replaced them with one file.
  const DRAFT_A = sqlFile('003_first_old_draft.sql');
  const DRAFT_B = sqlFile('004_second_old_draft.sql');
  const CONSOLIDATED = {
    ...sqlFile('002_0_9_1_core_delta.sql'),
    supersedes: [DRAFT_A, DRAFT_B],
  };
  const NEXT = sqlFile('003_after_consolidation.sql');
  const reason = (code: string) => `draft_append_rejected:${VERSION}:${code}`;
  const consolidated = draft([BASELINE, CONSOLIDATED, NEXT]);
  const consolidatedChecksum = calculateReleaseManifestChecksum(consolidated);
  const coreStream = consolidated.streams.find((item) => item.id === 'core-d1')!;
  const plain = (file: { path: string; checksum: string }) => ({
    path: file.path,
    checksum: file.checksum,
  });

  function resolveWith(core: Array<{ path: string; checksum: string }>, tenant = core) {
    return resolve({
      manifest: consolidated,
      manifestChecksum: consolidatedChecksum,
      lock: lockAt({
        [pii.id]: state('pii-d1', [PII_BASELINE]),
        [sharedCore.id]: state('core-d1', core),
        [tenantCore.id]: state('core-d1', tenant),
      }),
    });
  }

  it('reads the superseded drafts as the consolidated file and plans only the new file', () => {
    unpublished.mockReset();
    // The tenant database was recorded with both forms merged, as Control evidence is.
    const append = resolveWith(
      [BASELINE, DRAFT_A, DRAFT_B],
      [BASELINE, plain(CONSOLIDATED), DRAFT_A, DRAFT_B]
    );
    expect(append).toBeDefined();
    expect(append!.pendingFilesByStream.get('core-d1')).toEqual([NEXT]);
    expect(append!.appendedFileCount).toBe(2);
    for (const id of [sharedCore.id, tenantCore.id]) {
      expect(append!.recordedFilesByTarget.get(id)).toEqual([
        BASELINE,
        { ...plain(CONSOLIDATED), supersedes: [DRAFT_A, DRAFT_B] },
      ]);
    }
  });

  it('still rejects a partial, edited or extra run of old drafts', () => {
    expect(() => resolveWith([BASELINE, DRAFT_A])).toThrow(
      reason('migration_file_removed_or_reordered')
    );
    expect(() => resolveWith([BASELINE, DRAFT_A, { ...DRAFT_B, checksum: sha('edited') }])).toThrow(
      reason('migration_file_removed_or_reordered')
    );
    expect(() =>
      resolveWith([BASELINE, DRAFT_A, DRAFT_B, sqlFile('005_unknown_draft.sql')])
    ).toThrow(reason('migration_file_removed_or_reordered'));
    expect(() => resolveWith([BASELINE, DRAFT_B, DRAFT_A])).toThrow(
      reason('migration_file_removed_or_reordered')
    );
    // The consolidated file itself recorded with another checksum: nothing is read differently.
    expect(() =>
      resolveWith([BASELINE, { ...plain(CONSOLIDATED), checksum: sha('other') }, DRAFT_A, DRAFT_B])
    ).toThrow(reason('migration_file_removed_or_reordered'));
    expect(() =>
      resolveWith([BASELINE, { ...plain(CONSOLIDATED), checksum: sha('other') }])
    ).toThrow(reason('migration_file_changed'));
  });

  it('canonicalizes only a complete run and leaves everything else as recorded', () => {
    expect(canonicalizeRecordedMigrationFiles([BASELINE, DRAFT_A, DRAFT_B], coreStream)).toEqual([
      BASELINE,
      plain(CONSOLIDATED),
    ]);
    expect(
      canonicalizeRecordedMigrationFiles(
        [BASELINE, plain(CONSOLIDATED), DRAFT_A, DRAFT_B, NEXT],
        coreStream
      )
    ).toEqual([BASELINE, plain(CONSOLIDATED), NEXT]);
    // The run must be whole, in order and uninterrupted.
    for (const refused of [
      [BASELINE, DRAFT_B, DRAFT_A],
      [BASELINE, DRAFT_A, NEXT, DRAFT_B],
      [BASELINE, DRAFT_A, DRAFT_B, plain(CONSOLIDATED)],
      [plain(CONSOLIDATED), BASELINE, DRAFT_A, DRAFT_B],
      [BASELINE, { ...plain(CONSOLIDATED), checksum: sha('other') }, DRAFT_A, DRAFT_B],
    ]) {
      expect(canonicalizeRecordedMigrationFiles(refused, coreStream)).toEqual(refused);
    }
    const partial = [BASELINE, DRAFT_B];
    expect(canonicalizeRecordedMigrationFiles(partial, coreStream)).toEqual(partial);
    const current = [BASELINE, plain(CONSOLIDATED), NEXT];
    expect(canonicalizeRecordedMigrationFiles(current, coreStream)).toEqual(current);
    expect(canonicalizeRecordedMigrationFiles([], coreStream)).toEqual([]);
  });

  it('rewrites the record when only the appended file is passed as the executed manifest', () => {
    const lock = lockAt({
      [pii.id]: state('pii-d1', [PII_BASELINE]),
      [sharedCore.id]: state('core-d1', [BASELINE, DRAFT_A, DRAFT_B]),
      [tenantCore.id]: state('core-d1', [BASELINE, DRAFT_A, DRAFT_B]),
    });
    // What the update passes after an append: a manifest that holds the executed tail only.
    const executed = resolveReleaseMigrationExecutionManifest({
      targetManifest: consolidated,
      installedProductVersion: VERSION,
      sameVersionDraftAppend: resolveWith([BASELINE, DRAFT_A, DRAFT_B]),
    });
    expect(executed.streams.find((item) => item.id === 'core-d1')!.files).toEqual([NEXT]);
    const input = {
      targetIds: [sharedCore.id],
      manualTargetIds: new Set<string>(),
      productVersion: VERSION,
      manifestChecksum: consolidatedChecksum,
      targetStreamIds: new Map(targets.map((item) => [item.id, item.streamId])),
      manifest: executed,
      preserveExistingFiles: true,
    };
    expect(
      withSchemaTargetStates(lock, { ...input, canonicalManifest: consolidated }).schemaTargets![
        sharedCore.id
      ]!.files
    ).toEqual([BASELINE, plain(CONSOLIDATED), NEXT]);
    // Without the complete manifest the old drafts cannot be recognised and stay as recorded.
    expect(withSchemaTargetStates(lock, input).schemaTargets![sharedCore.id]!.files).toEqual(
      [BASELINE, NEXT, DRAFT_A, DRAFT_B].sort((left, right) => left.path.localeCompare(right.path))
    );
  });

  it('treats a verified release as current only when the record is the whole stream', () => {
    const verified = (core: Array<{ path: string; checksum: string }>) =>
      resolve({
        manifest: consolidated,
        manifestChecksum: consolidatedChecksum,
        lock: lockAt(
          {
            [pii.id]: state('pii-d1', [PII_BASELINE]),
            [sharedCore.id]: state('core-d1', core),
            [tenantCore.id]: state('core-d1', [BASELINE, plain(CONSOLIDATED), NEXT]),
          },
          { manifestChecksum: consolidatedChecksum }
        ),
      });
    const behind = `draft_append_rejected:${VERSION}:verified_release_target_behind`;
    expect(verified([BASELINE, plain(CONSOLIDATED), NEXT])).toBeUndefined();
    expect(verified([BASELINE, DRAFT_A, DRAFT_B, NEXT])).toBeUndefined();
    // Same number of files as the stream, but the newest one is missing.
    expect(() => verified([BASELINE, DRAFT_A, DRAFT_B])).toThrow(behind);
    expect(() => verified([BASELINE, plain(CONSOLIDATED)])).toThrow(behind);
  });

  it('records preserved Control evidence in the consolidated form', () => {
    const lock = lockAt({
      [pii.id]: state('pii-d1', [PII_BASELINE]),
      [sharedCore.id]: state('core-d1', [BASELINE, DRAFT_A, DRAFT_B]),
      [tenantCore.id]: state('core-d1', [BASELINE, DRAFT_A, DRAFT_B]),
    });
    const next = withSchemaTargetStates(lock, {
      targetIds: [tenantCore.id],
      manualTargetIds: new Set<string>(),
      productVersion: VERSION,
      manifestChecksum: consolidatedChecksum,
      targetStreamIds: new Map(targets.map((item) => [item.id, item.streamId])),
      manifest: consolidated,
      preserveExistingFiles: true,
    });
    expect(next.schemaTargets![tenantCore.id]!.files).toEqual([
      BASELINE,
      plain(CONSOLIDATED),
      NEXT,
    ]);
    // A target that was not part of the call keeps what it recorded.
    expect(next.schemaTargets![sharedCore.id]!.files).toEqual([BASELINE, DRAFT_A, DRAFT_B]);
  });
});
