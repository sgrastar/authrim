import { describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter, FlowRuntimeContract } from '@authrim/ar-lib-core';
import { runtimeAuthenticationContinuation } from '../login-runtime-auth-continuation';

type Visit = {
  id: string;
  step_id: string;
  state: string;
  selected_handle: string | null;
  state_json: string | null;
};
function fixture() {
  const rows = new Map<string, Visit>();
  const add = (
    id: string,
    step: string,
    parent?: string,
    state = 'completed',
    tenant = 'tenant',
    interaction = 'interaction'
  ) => {
    rows.set(`${tenant}/${interaction}/${id}`, {
      id,
      step_id: step,
      state,
      selected_handle: id === 'auth-visit' ? 'mail_otp' : 'submitted',
      state_json: parent ? JSON.stringify({ previous_visit_id: parent }) : null,
    });
  };
  add('auth-visit', 'auth');
  add('code-visit', 'code', 'auth-visit');
  add('current', 'details', 'code-visit', 'waiting_input');
  const query = vi.fn(async (_sql: string, params: unknown[]) => {
    const [tenant, interaction] = params;
    const prefix = `${String(tenant)}/${String(interaction)}/`;
    const matched: Visit[] = [];
    for (const [key, value] of rows.entries()) {
      if (key.startsWith(prefix)) matched.push(value);
    }
    return matched.length > 0 ? { steps_json: JSON.stringify(matched) } : null;
  });
  const input = {
    db: { queryOne: query } as unknown as DatabaseAdapter,
    tenantId: 'tenant',
    interactionId: 'interaction',
    currentStepId: 'details',
    currentVisitId: 'current',
    contract: {
      flow_kind: 'login',
      ui: {
        steps: [
          {
            id: 'auth',
            source_node_id: 'auth',
            component: 'authentication_method_selector',
            render: true,
            config: { output_handles: ['mail_otp', 'passkey'] },
          },
        ],
      },
    } as FlowRuntimeContract,
    requested: { step_id: 'auth', visit_id: 'auth-visit', method: 'mail_otp' },
  };
  return { rows, add, input, query };
}

describe('server-recorded authentication continuation', () => {
  it('confirms only a forward path from the chosen method visit', async () => {
    const f = fixture();
    expect(await runtimeAuthenticationContinuation(f.input)).toEqual({
      ...f.input.requested,
      current_step_id: 'details',
      current_visit_id: 'current',
    });
    for (const [sql, params] of f.query.mock.calls) {
      expect(sql).toContain('tenant_id = ? AND id = ?');
      expect(params.slice(0, 2)).toEqual(['tenant', 'interaction']);
    }
  });
  it.each(['mail_otp', 'default_passkey', 'wrong_widget'])(
    'checks the resolved authentication widget for %s',
    async (scenario) => {
      const f = fixture();
      const step = f.input.contract.ui.steps[0];
      step.component = 'screen';
      step.config = {
        output_handles: ['mail_otp', 'passkey'],
        screen: {
          fields: [
            {
              block_type: 'auth_widget',
              ...(scenario === 'default_passkey' ? {} : { auth_method: 'mail_otp' }),
            },
          ],
        },
      };
      const origin = f.rows.get('tenant/interaction/auth-visit');
      if (origin) origin.selected_handle = 'submitted';
      f.input.requested.method = scenario === 'mail_otp' ? 'mail_otp' : 'passkey';
      const continuation = await runtimeAuthenticationContinuation(f.input);
      if (scenario === 'wrong_widget') expect(continuation).toBeUndefined();
      else expect(continuation).toMatchObject(f.input.requested);
    }
  );
  it.each([
    'back',
    'skipped',
    'wrong_method',
    'wrong_step',
    'other_tenant',
    'other_interaction',
    'cycle',
    'old_row',
  ])('does not confirm %s', async (scenario) => {
    const f = fixture();
    if (scenario === 'back') f.add('code-visit', 'code'); // A back visit has no forward parent.
    if (scenario === 'skipped') f.add('code-visit', 'code', 'auth-visit', 'skipped');
    if (scenario === 'wrong_method') f.input.requested.method = 'passkey';
    if (scenario === 'wrong_step') {
      const source = f.rows.get('tenant/interaction/auth-visit');
      if (source) source.step_id = 'another';
    }
    if (scenario === 'other_tenant') f.input.tenantId = 'other';
    if (scenario === 'other_interaction') f.input.interactionId = 'other';
    if (scenario === 'cycle') f.add('code-visit', 'code', 'current');
    if (scenario === 'old_row') f.add('current', 'details', undefined, 'waiting_input');
    expect(await runtimeAuthenticationContinuation(f.input)).toBeUndefined();
  });
});
