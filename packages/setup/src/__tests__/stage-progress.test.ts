import { describe, expect, it } from 'vitest';
import {
  buildDeployStagePlan,
  buildProvisionStagePlan,
  createStageProgress,
  endStageRun,
  enterStage,
  failUnfinishedStages,
  finishStages,
  markStageRunRunning,
  markStageRunWaiting,
  projectStageProgress,
  replaceStages,
  setStageState,
  type StageProgressSnapshot,
} from '../web/stage-progress.js';

const withOutcome = (
  snapshot: StageProgressSnapshot,
  outcome: StageProgressSnapshot['outcome']
): StageProgressSnapshot => ({ ...snapshot, outcome });

const states = (snapshot: { stages: Array<{ id: string; state: string }> } | null) =>
  Object.fromEntries((snapshot?.stages ?? []).map((stage) => [stage.id, stage.state]));

describe('Cloudflare stage progress', () => {
  it('plans provisioning per resource kind with counts, in the order /provision runs', () => {
    const plan = buildProvisionStagePlan({ d1Count: 6, kvCount: 9, r2Count: 3 });
    expect(plan).toEqual([
      { id: 'keys', state: 'done' },
      { id: 'preflight', state: 'running' },
      { id: 'd1', state: 'todo', count: 6 },
      { id: 'kv', state: 'todo', count: 9 },
      { id: 'queues', state: 'skipped' },
      { id: 'r2', state: 'todo', count: 3 },
      { id: 'workerConfig', state: 'todo' },
    ]);
    const withEverything = buildProvisionStagePlan({
      d1Count: 6,
      kvCount: 9,
      queueCount: 4,
      r2Count: 5,
      logArchive: true,
      alreadyCreated: new Set(['d1', 'kv']),
    });
    expect(withEverything.map((stage) => [stage.id, stage.state, stage.count])).toEqual([
      ['keys', 'done', undefined],
      ['preflight', 'running', undefined],
      ['d1', 'done', 6],
      ['kv', 'done', 9],
      ['queues', 'todo', 4],
      ['r2', 'todo', 5],
      ['logArchive', 'todo', undefined],
      ['workerConfig', 'todo', undefined],
    ]);
  });

  it('plans only the deployment stages this run has', () => {
    const full = buildDeployStagePlan({
      dryRun: false,
      skipBuild: false,
      wildcardDns: true,
      workerCount: 14,
      controlCredentials: true,
      integrations: true,
      uiCount: 2,
    });
    expect(full.map((stage) => stage.id)).toEqual([
      'prepare',
      'build',
      'secrets',
      'schema',
      'configuration',
      'dns',
      'workers',
      'controlCredentials',
      'verification',
      'control',
      'bootstrap',
      'integrations',
      'ui',
      'logArchive',
      'finalize',
    ]);
    expect(full.find((stage) => stage.id === 'workers')?.count).toBe(14);
    expect(full.find((stage) => stage.id === 'ui')?.count).toBe(2);
    const minimal = buildDeployStagePlan({
      dryRun: false,
      skipBuild: true,
      wildcardDns: false,
      workerCount: 12,
      controlCredentials: false,
      integrations: false,
      uiCount: 0,
    });
    expect(minimal.map((stage) => stage.id)).toEqual([
      'prepare',
      'secrets',
      'schema',
      'configuration',
      'workers',
      'verification',
      'control',
      'bootstrap',
      'logArchive',
      'finalize',
    ]);
  });

  it('marks stages as the run reaches them; a stage never reached is skipped', () => {
    const run = createStageProgress(
      'deploy',
      buildDeployStagePlan({
        dryRun: false,
        skipBuild: false,
        wildcardDns: false,
        workerCount: 3,
        controlCredentials: true,
        integrations: false,
        uiCount: 0,
      })
    );
    const next = createStageProgress('deploy', []);
    expect(next.runId).toBeGreaterThan(run.runId);

    enterStage(run, 'build');
    expect(states(run)).toMatchObject({ prepare: 'done', build: 'running', secrets: 'todo' });
    enterStage(run, 'workers');
    expect(states(run)).toMatchObject({
      build: 'done',
      secrets: 'skipped',
      schema: 'skipped',
      configuration: 'skipped',
      workers: 'running',
    });
    // The Workers were ready, so the credentials stage was not needed.
    enterStage(run, 'verification');
    expect(states(run)).toMatchObject({ workers: 'done', controlCredentials: 'skipped' });
    enterStage(run, 'unknown-stage');
    expect(states(run).verification).toBe('running');
    finishStages(run);
    expect(states(run)).toMatchObject({
      verification: 'done',
      control: 'skipped',
      finalize: 'skipped',
    });
  });

  it('keeps finished stages done on a resumed run', () => {
    const run = createStageProgress(
      'deploy',
      buildDeployStagePlan({
        dryRun: false,
        skipBuild: false,
        wildcardDns: false,
        workerCount: 3,
        controlCredentials: false,
        integrations: false,
        uiCount: 0,
      })
    );
    // The resumed run does not enter the build or the schema again.
    setStageState(run, 'build', 'done');
    setStageState(run, 'schema', 'done');
    enterStage(run, 'secrets');
    enterStage(run, 'configuration');
    expect(states(run)).toMatchObject({
      build: 'done',
      secrets: 'done',
      schema: 'done',
      configuration: 'running',
    });

    const provision = createStageProgress(
      'provision',
      buildProvisionStagePlan({
        d1Count: 6,
        kvCount: 9,
        r2Count: 3,
        alreadyCreated: new Set(['d1']),
      })
    );
    expect(states(provision).d1).toBe('done');
    // The resumed run checks D1 again: it runs, and a failure there is D1's, not KV's.
    enterStage(provision, 'd1');
    expect(states(provision)).toMatchObject({ preflight: 'done', d1: 'running', kv: 'todo' });
    expect(states(projectStageProgress(withOutcome(provision, 'failed')))).toMatchObject({
      d1: 'failed',
      kv: 'todo',
    });
    enterStage(provision, 'kv');
    expect(states(provision)).toMatchObject({ d1: 'done', kv: 'running' });
  });

  it('keeps one run from its first stage to its full plan, with the browser token', () => {
    const run = createStageProgress('deploy', [{ id: 'prepare', state: 'running' }], 'run-a');
    expect(run.token).toBe('run-a');
    expect(createStageProgress('deploy', []).token).toBeNull();
    const { runId } = run;
    replaceStages(
      run,
      buildDeployStagePlan({
        dryRun: false,
        skipBuild: true,
        wildcardDns: false,
        workerCount: 3,
        controlCredentials: false,
        integrations: false,
        uiCount: 0,
      })
    );
    expect(run).toMatchObject({ runId, token: 'run-a' });
    expect(run.stages[0]).toEqual({ id: 'prepare', state: 'running' });
    expect(run.stages.length).toBeGreaterThan(1);

    // A request that ends early leaves no stage running; a waiting stage stays waiting.
    const early = createStageProgress('provision', [{ id: 'preflight', state: 'running' }], 't');
    failUnfinishedStages(early);
    expect(states(early)).toEqual({ preflight: 'failed' });
    setStageState(run, 'workers', 'waiting');
    failUnfinishedStages(run);
    expect(states(run)).toMatchObject({ prepare: 'failed', workers: 'waiting' });
    failUnfinishedStages(null);
  });

  it('shows a failed run on the stage it stopped at and a waiting run as waiting', () => {
    const run = createStageProgress(
      'provision',
      buildProvisionStagePlan({ d1Count: 6, kvCount: 9, r2Count: 3 })
    );
    enterStage(run, 'd1');
    enterStage(run, 'kv');
    expect(states(projectStageProgress(run)).kv).toBe('running');
    expect(states(projectStageProgress(withOutcome(run, 'failed')))).toMatchObject({
      d1: 'done',
      kv: 'failed',
      r2: 'todo',
    });
    expect(states(projectStageProgress(withOutcome(run, 'waiting'))).kv).toBe('waiting');
    // The stored list is unchanged; a stage already marked failed is not doubled.
    expect(states(run).kv).toBe('running');
    setStageState(run, 'kv', 'failed');
    const failed = projectStageProgress(withOutcome(run, 'failed'));
    expect(failed?.stages.filter((stage) => stage.state === 'failed')).toHaveLength(1);
    // Between two stages, the error belongs to the next one.
    setStageState(run, 'kv', 'done');
    expect(states(projectStageProgress(withOutcome(run, 'failed'))).r2).toBe('failed');
    expect(projectStageProgress(null)).toBeNull();
  });

  it('keeps the run outcome of its own, from running to waiting, done or failed', () => {
    const run = createStageProgress('deploy', [{ id: 'prepare', state: 'running' }], 'run-b');
    expect(run.outcome).toBe('running');
    replaceStages(
      run,
      buildDeployStagePlan({
        dryRun: false,
        skipBuild: true,
        wildcardDns: true,
        workerCount: 3,
        controlCredentials: false,
        integrations: false,
        uiCount: 0,
      })
    );
    enterStage(run, 'dns');
    markStageRunWaiting(run);
    expect(run.outcome).toBe('waiting');
    expect(states(run).dns).toBe('waiting');
    // The request returns while waiting: the run keeps waiting.
    endStageRun(run, false);
    expect(run.outcome).toBe('waiting');
    expect(states(projectStageProgress(run)).dns).toBe('waiting');
    markStageRunRunning(run);
    expect(run.outcome).toBe('running');
    expect(states(run).dns).toBe('running');
    enterStage(run, 'workers');
    finishStages(run);
    endStageRun(run, false);
    expect(run.outcome).toBe('done');
    expect(Object.values(states(projectStageProgress(run)))).not.toContain('failed');

    // An early refusal fails this run's first stage, whatever the previous run's status was.
    const refused = createStageProgress('deploy', [{ id: 'prepare', state: 'running' }], 'run-c');
    endStageRun(refused, false);
    expect(refused.outcome).toBe('failed');
    expect(states(projectStageProgress(refused))).toEqual({ prepare: 'failed' });
    // An error between two stages fails the run and shows on the next stage.
    const errored = createStageProgress('provision', [
      { id: 'preflight', state: 'done' },
      { id: 'd1', state: 'todo' },
    ]);
    endStageRun(errored, true);
    expect(errored.outcome).toBe('failed');
    expect(states(projectStageProgress(errored))).toEqual({ preflight: 'done', d1: 'failed' });
    endStageRun(null, true);
    markStageRunWaiting(null);
    markStageRunRunning(null);
  });
});
