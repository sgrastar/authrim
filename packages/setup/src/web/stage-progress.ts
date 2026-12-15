/**
 * The stage list of a Cloudflare provisioning or initial deployment run, as the web wizard shows
 * it: the server builds the ordered list for this run before the run starts, marks the stages as
 * the run reaches them, and the browser only renders what it receives (web/stage-list-ui.ts).
 */

export type StageState = 'todo' | 'running' | 'waiting' | 'done' | 'failed' | 'skipped';

export interface StageItem {
  id: string;
  state: StageState;
  /** How many resources or Workers the stage covers, when that is a number worth showing. */
  count?: number;
}

export interface StageProgressSnapshot {
  operation: 'provision' | 'deploy';
  /** Grows with every run, so the browser can tell this run's list from a previous one. */
  runId: number;
  /** The browser's token for the run it started; it adopts only the list carrying its token. */
  token: string | null;
  /**
   * This run's own outcome, independent of the shared setup status (which still holds the
   * previous run's status until the run gets that far): 'waiting' when it waits for the operator.
   */
  outcome: StageRunOutcome;
  stages: StageItem[];
}

export type StageRunOutcome = 'running' | 'waiting' | 'done' | 'failed';

let lastRunId = 0;

export function createStageProgress(
  operation: StageProgressSnapshot['operation'],
  stages: StageItem[],
  token?: string
): StageProgressSnapshot {
  lastRunId += 1;
  return {
    operation,
    runId: lastRunId,
    token: token ?? null,
    outcome: 'running',
    stages: stages.map((stage) => ({ ...stage })),
  };
}

/** The run stops to wait for the operator: it and its running stage wait. */
export function markStageRunWaiting(snapshot: StageProgressSnapshot | null): void {
  if (!snapshot) return;
  snapshot.outcome = 'waiting';
  snapshot.stages.forEach((stage) => {
    if (stage.state === 'running') stage.state = 'waiting';
  });
}

/** The run goes on after a wait: it and its waiting stage run again. */
export function markStageRunRunning(snapshot: StageProgressSnapshot | null): void {
  if (!snapshot) return;
  snapshot.outcome = 'running';
  snapshot.stages.forEach((stage) => {
    if (stage.state === 'waiting') stage.state = 'running';
  });
}

/**
 * The request is over. A run waiting for the operator stays as it is. Otherwise no stage is left
 * running, and the run failed when a stage failed or it ended in an error, else it is done.
 */
export function endStageRun(snapshot: StageProgressSnapshot | null, endedInError: boolean): void {
  if (!snapshot || snapshot.outcome === 'waiting') return;
  failUnfinishedStages(snapshot);
  snapshot.outcome =
    endedInError || snapshot.stages.some((stage) => stage.state === 'failed') ? 'failed' : 'done';
}

/** The run's full plan, once known: the same run (runId and token) with all of its stages. */
export function replaceStages(snapshot: StageProgressSnapshot, stages: StageItem[]): void {
  snapshot.stages = stages.map((stage) => ({ ...stage }));
}

/**
 * The request ended without finishing its stages (refused or failed): a stage still running
 * failed. A run waiting for the operator keeps its waiting stage.
 */
export function failUnfinishedStages(snapshot: StageProgressSnapshot | null): void {
  snapshot?.stages.forEach((stage) => {
    if (stage.state === 'running') stage.state = 'failed';
  });
}

function settled(state: StageState): boolean {
  return state === 'done' || state === 'failed' || state === 'skipped';
}

/**
 * The run reached a stage: it runs, even one marked done by an earlier attempt (a resumed run
 * checks it again). The stages before it are over: one that ran is done, one the run never
 * reached was skipped.
 */
export function enterStage(snapshot: StageProgressSnapshot | null, id: string): void {
  if (!snapshot) return;
  const index = snapshot.stages.findIndex((stage) => stage.id === id);
  if (index < 0) return;
  snapshot.stages.forEach((stage, position) => {
    if (position < index && !settled(stage.state)) {
      stage.state = stage.state === 'todo' ? 'skipped' : 'done';
    }
  });
  snapshot.stages[index].state = 'running';
}

export function setStageState(
  snapshot: StageProgressSnapshot | null,
  id: string,
  state: StageState
): void {
  const stage = snapshot?.stages.find((candidate) => candidate.id === id);
  if (stage) stage.state = state;
}

/** The run ended well: what ran is done, what it never reached was skipped. */
export function finishStages(snapshot: StageProgressSnapshot | null): void {
  snapshot?.stages.forEach((stage) => {
    if (!settled(stage.state)) stage.state = stage.state === 'todo' ? 'skipped' : 'done';
  });
}

/**
 * What the browser is sent, from the run's own outcome. A failed run shows the failure on the
 * stage that was running (or, between two stages, on the next one); a run that waits for the
 * operator shows the running stage as waiting. The stored list is not changed.
 */
export function projectStageProgress(
  snapshot: StageProgressSnapshot | null
): StageProgressSnapshot | null {
  if (!snapshot) return null;
  const stages = snapshot.stages.map((stage) => ({ ...stage }));
  const { outcome } = snapshot;
  if (outcome === 'failed' && !stages.some((stage) => stage.state === 'failed')) {
    const active =
      stages.find((stage) => stage.state === 'running' || stage.state === 'waiting') ??
      stages.find((stage) => stage.state === 'todo');
    if (active) active.state = 'failed';
  } else if (outcome === 'waiting') {
    stages.forEach((stage) => {
      if (stage.state === 'running') stage.state = 'waiting';
    });
  }
  return { ...snapshot, stages };
}

export interface ProvisionStagePlanInput {
  d1Count: number;
  kvCount: number;
  /** Queue count when Queues are enabled, else undefined (the stage shows as skipped). */
  queueCount?: number;
  r2Count: number;
  /** The log archive is configured (its resource count depends on the archive mode: not shown). */
  logArchive?: boolean;
  /** Resource kinds whose every resource the resumed attempt already recorded as created. */
  alreadyCreated?: ReadonlySet<'d1' | 'kv' | 'queues' | 'r2'>;
}

/** Provisioning, in the order /provision runs it. The keys exist before /provision starts. */
export function buildProvisionStagePlan(input: ProvisionStagePlanInput): StageItem[] {
  const done = (kind: 'd1' | 'kv' | 'queues' | 'r2'): StageState =>
    input.alreadyCreated?.has(kind) ? 'done' : 'todo';
  return [
    { id: 'keys', state: 'done' },
    { id: 'preflight', state: 'running' },
    { id: 'd1', state: done('d1'), count: input.d1Count },
    { id: 'kv', state: done('kv'), count: input.kvCount },
    input.queueCount === undefined
      ? { id: 'queues', state: 'skipped' }
      : { id: 'queues', state: done('queues'), count: input.queueCount },
    { id: 'r2', state: done('r2'), count: input.r2Count },
    ...(input.logArchive ? [{ id: 'logArchive', state: 'todo' as const }] : []),
    { id: 'workerConfig', state: 'todo' },
  ];
}

export interface DeployStagePlanInput {
  dryRun: boolean;
  skipBuild: boolean;
  /** Multi-tenant with a base domain: the wildcard DNS record is set up before the Workers. */
  wildcardDns: boolean;
  workerCount: number;
  /** Automatic provisioning: Control's Cloudflare credentials may be registered after the Workers. */
  controlCredentials: boolean;
  /** ar-userinfo is deployed: the downstream grant introspection is configured. */
  integrations: boolean;
  uiCount: number;
}

/** The initial deployment, in the order /deploy runs it. */
export function buildDeployStagePlan(input: DeployStagePlanInput): StageItem[] {
  const live = !input.dryRun;
  const stages: Array<StageItem | false> = [
    { id: 'prepare', state: 'running' },
    live && !input.skipBuild && { id: 'build', state: 'todo' },
    live && { id: 'secrets', state: 'todo' },
    live && { id: 'schema', state: 'todo' },
    live && { id: 'configuration', state: 'todo' },
    live && input.wildcardDns && { id: 'dns', state: 'todo' },
    { id: 'workers', state: 'todo', count: input.workerCount },
    live && input.controlCredentials && { id: 'controlCredentials', state: 'todo' },
    live && { id: 'verification', state: 'todo' },
    live && { id: 'control', state: 'todo' },
    live && { id: 'bootstrap', state: 'todo' },
    live && input.integrations && { id: 'integrations', state: 'todo' },
    input.uiCount > 0 && { id: 'ui', state: 'todo', count: input.uiCount },
    live && { id: 'logArchive', state: 'todo' },
    live && { id: 'finalize', state: 'todo' },
  ];
  return stages.filter((stage): stage is StageItem => stage !== false);
}
