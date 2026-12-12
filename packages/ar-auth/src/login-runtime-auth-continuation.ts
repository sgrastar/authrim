import type { DatabaseAdapter, FlowRuntimeContract } from '@authrim/ar-lib-core';

export interface RuntimeAuthenticationResume {
  step_id: string;
  visit_id: string;
  method: string;
}
export interface RuntimeAuthenticationContinuation extends RuntimeAuthenticationResume {
  current_step_id: string;
  current_visit_id: string;
}
interface Visit {
  id: string;
  step_id: string;
  state: string;
  selected_handle: string | null;
  state_json: string | null;
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function stateOf(value: string | null): Record<string, unknown> {
  try {
    return record(JSON.parse(value ?? '{}'));
  } catch {
    return {};
  }
}
function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/u.test(value);
}

/** Confirm forward-only ancestry from the original credential visit. No client-supplied path
 * is trusted, and back visits deliberately have no parent. Historical rows without a recorded
 * parent cannot be used as evidence. This is scoped to the signed, live interaction's tenant. */
export async function runtimeAuthenticationContinuation(input: {
  db: DatabaseAdapter;
  tenantId: string;
  interactionId: string;
  currentStepId: string | null;
  currentVisitId: string | null;
  contract: FlowRuntimeContract;
  requested: unknown;
}): Promise<RuntimeAuthenticationContinuation | undefined> {
  const requested = record(input.requested);
  if (
    !identifier(requested.step_id) ||
    !identifier(requested.visit_id) ||
    !identifier(requested.method) ||
    !input.currentStepId ||
    !input.currentVisitId
  )
    return undefined;
  const source = input.contract.ui.steps.find((step) => step.id === requested.step_id);
  const handles = source?.config?.output_handles;
  if (
    !source ||
    !Array.isArray(handles) ||
    !handles.includes(requested.method) ||
    !['authentication_method_selector', 'registration_method_selector', 'screen'].includes(
      source.component
    )
  )
    return undefined;
  const row = await input.db.queryOne<{ steps_json: string | null }>(
    'SELECT steps_json FROM flow_interactions WHERE tenant_id = ? AND id = ?',
    [input.tenantId, input.interactionId]
  );
  const visitsById = new Map<string, Visit>();
  if (row?.steps_json) {
    try {
      const parsed: unknown = JSON.parse(row.steps_json);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (
            item &&
            typeof item === 'object' &&
            typeof (item as { id?: unknown }).id === 'string'
          ) {
            visitsById.set((item as Visit).id, item as Visit);
          }
        }
      }
    } catch {
      return undefined;
    }
  }
  const read = (id: string) => visitsById.get(id) ?? null;
  const origin = read(requested.visit_id);
  if (!origin || origin.step_id !== requested.step_id || origin.state !== 'completed')
    return undefined;
  const sourceState = stateOf(origin.state_json);
  const selected = sourceState.submitted_handle ?? origin.selected_handle;
  // A custom sign-in screen exits by `submitted`; the method must also be offered by its
  // resolved widget and effective profile. Selectors record the chosen method itself.
  const fields = record(source.config?.screen).fields;
  const screenMethod =
    source.component === 'screen' &&
    selected === 'submitted' &&
    Array.isArray(fields) &&
    fields.some((raw) => {
      const field = record(raw);
      return (
        field.block_type === 'auth_widget' && (field.auth_method ?? 'passkey') === requested.method
      );
    });
  if (selected !== requested.method && !screenMethod) return undefined;

  let id = input.currentVisitId;
  const seen = new Set<string>();
  for (let depth = 0; depth < 100; depth++) {
    if (seen.has(id)) return undefined;
    seen.add(id);
    if (id === origin.id)
      return {
        step_id: requested.step_id,
        visit_id: requested.visit_id,
        method: requested.method,
        current_step_id: input.currentStepId,
        current_visit_id: input.currentVisitId,
      };
    const visit = read(id);
    if (
      !visit ||
      (depth === 0 && visit.step_id !== input.currentStepId) ||
      (depth > 0 && visit.state !== 'completed') ||
      visit.state === 'skipped' ||
      visit.state === 'failed'
    )
      return undefined;
    const state = stateOf(visit.state_json);
    if (!identifier(state.previous_visit_id)) return undefined;
    id = state.previous_visit_id;
  }
  return undefined;
}
