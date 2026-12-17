/**
 * How far the AWS runtime has come towards serving the whole sign-in surface. Routes are listed in
 * the route inventory with the stage that first serves them; the runtime, the edge and their tests
 * only serve what the current stage has reached.
 */
export const AWS_RUNTIME_STAGES = ['A', 'B1', 'B2', 'C', 'D'] as const;
export type AwsRuntimeStage = (typeof AWS_RUNTIME_STAGES)[number];

/** The stage this build serves. */
export const AWS_RUNTIME_STAGE = 'B2' as const;

/** When a route is first served: before any stage (`existing`) or from a stage on. */
export type AwsRouteServedFrom = 'existing' | AwsRuntimeStage;

export function isAwsRuntimeStage(value: unknown): value is AwsRuntimeStage {
  return typeof value === 'string' && (AWS_RUNTIME_STAGES as readonly string[]).includes(value);
}

/** True when a route first served at `servedFrom` is served at `stage`. */
export function isServedAtStage(servedFrom: AwsRouteServedFrom, stage: AwsRuntimeStage): boolean {
  if (servedFrom === 'existing') return true;
  return AWS_RUNTIME_STAGES.indexOf(servedFrom) <= AWS_RUNTIME_STAGES.indexOf(stage);
}
