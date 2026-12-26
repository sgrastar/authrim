// The sign-up Flow of a new environment's default tenant, over the migrated Core schema.
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import {
  BASELINE_SIGN_UP_ASSIGNMENT_ID,
  BASELINE_SIGN_UP_FLOW_ID,
  BASELINE_SIGN_UP_FLOW_VERSION_ID,
  STANDARD_SIGN_UP_FLOW_ID,
  standardSignUpFlowDefinition,
  writeTenantSignUpFlow,
} from './sign-up-flow';

let db: ReturnType<typeof openSqlite>;
let context: Parameters<typeof writeTenantSignUpFlow>[0];

beforeEach(() => {
  db = openSqlite();
  const root = resolve(__dirname, '../../../../migrations/core/d1/');
  for (const sql of readCurrentStreamSql(root)) db.exec(sql);
  context = { tenantId: 'default', coreOwner: sqliteAdapter(db), now: () => 5_000 } as never;
});

const assigned = () =>
  (
    db
      .prepare('SELECT flow_id FROM flow_assignments WHERE id = ?')
      .get(BASELINE_SIGN_UP_ASSIGNMENT_ID) as { flow_id: string }
  ).flow_id;
const written = () => [
  db.prepare('SELECT COUNT(*) AS n FROM flows WHERE id = ?').get(STANDARD_SIGN_UP_FLOW_ID),
  db
    .prepare(
      "SELECT COUNT(*) AS n FROM core_audit_events WHERE event_type = 'tenant_runtime.sign_up_flow.assigned'"
    )
    .get(),
];

describe("the default tenant's sign-up Flow", () => {
  it("is the baseline's, with no branch on the method step", () => {
    const { runtime_snapshot_json: baseline } = db
      .prepare('SELECT runtime_snapshot_json FROM flow_versions WHERE id = ?')
      .get(BASELINE_SIGN_UP_FLOW_VERSION_ID) as { runtime_snapshot_json: string };
    const expected = JSON.parse(baseline) as {
      flow_id: string;
      ui: { steps: { config: Record<string, unknown> }[] };
    };
    delete expected.ui.steps[1].config.outputs;
    const { editor, runtime } = standardSignUpFlowDefinition();
    expect(runtime).toEqual({ ...expected, flow_id: STANDARD_SIGN_UP_FLOW_ID });
    expect(editor.edges.filter((edge) => edge.source === 'registration-method')).toEqual([]);
  });

  it('replaces the baseline once, with its audit record', async () => {
    expect(assigned()).toBe(BASELINE_SIGN_UP_FLOW_ID);
    expect(await writeTenantSignUpFlow(context)).toBe(true);
    expect(assigned()).toBe(STANDARD_SIGN_UP_FLOW_ID);
    expect(written()).toEqual([{ n: 1 }, { n: 1 }]);
    expect(await writeTenantSignUpFlow(context)).toBe(false);
    expect(written()).toEqual([{ n: 1 }, { n: 1 }]);
  });

  it.each([
    ['another Flow', `UPDATE flow_assignments SET flow_id = 'flow-default-login-no-consent'`],
    ['none in use', 'UPDATE flow_assignments SET enabled = 0'],
  ])('leaves a tenant that has chosen %s as it is', async (_name, change) => {
    db.exec(`${change} WHERE id = '${BASELINE_SIGN_UP_ASSIGNMENT_ID}'`);
    const before = assigned();
    expect(await writeTenantSignUpFlow(context)).toBe(false);
    expect(assigned()).toBe(before);
    expect(written()).toEqual([{ n: 0 }, { n: 0 }]);
  });
});
