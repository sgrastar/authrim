import { beforeEach, expect, it, vi } from 'vitest';
import { TenantBackupOperationReadModel } from '../tenant-backup-operation-read-model';

const state = vi.hoisted(() => ({
  operation: null as Record<string, unknown> | null,
  buildOperation: null as (() => Record<string, unknown> | null) | null,
  intent: null as Record<string, unknown> | null,
  containerInputs: [] as { dataset_stats_json: string }[],
  sequence: null as { payload_json: string } | null,
}));

vi.mock('@authrim/ar-lib-core/services/tenant-portability/operation-store', () => ({
  TenantBackupOperationStore: class {
    async get() {
      return state.buildOperation ? state.buildOperation() : state.operation;
    }
  },
}));
vi.mock('@authrim/ar-lib-core/services/tenant-portability/operation-request', () => ({
  TenantBackupRequestStore: class {
    async load() {
      return state.intent;
    }
  },
}));

const digest = 'ab'.repeat(32);
const preview = {
  version: 1,
  planDigest: digest,
  prerequisites: [],
  deliverySafety: {
    version: 1,
    sourceEnvironment: 'stopped',
    historicalDelivery: 'hold',
    scheduledCatchup: 'disabled',
    activation: 'new_events_only',
  },
  blockers: [],
};

beforeEach(() => {
  state.operation = {
    id: 'operation-a',
    tenant_id: 'tenant-a',
    kind: 'import',
    state: 'waiting',
    phase: 'await_restore_approval',
    revision: 7,
    created_at: 100,
    updated_at: 200,
    last_error_code: null,
    cursor_json: JSON.stringify({
      version: 1,
      planDigest: digest,
      restoreCursor: { version: 1, sequenceOrdinal: 0 },
      preview,
    }),
    request_digest: 'PRIVATE',
    lease_owner: 'PRIVATE',
  };
  state.intent = {
    kind: 'import',
    selection: {
      settings: true,
      users: false,
      admin: false,
      artifacts: false,
      logs: { audit: false, other: false, sensitive: false, period: 'all' },
    },
  };
  state.containerInputs = [];
  state.sequence = null;
});

let discard: {
  decision: string | null;
  blocker_kind: string | null;
  blocker_json: string | null;
} | null = null;

function database(
  planDigest = digest,
  datasets = [
    { dataset_id: 'admin.clients', record_count: 2 },
    { dataset_id: 'core.tenant_settings', record_count: 1 },
  ],
  mappingCounts = { source_count: 0, mapped_count: 0 },
  mappingHead: { revision: number; state: string; sealed_digest: string | null } | null = null,
  heldRecords: { dataset_id: string; reason: string; item_count: number }[] = []
) {
  const buildOperation = () => {
    if (!state.operation) return null;
    const containerInputsJson = state.containerInputs.length
      ? JSON.stringify(
          Object.fromEntries(
            state.containerInputs.map((entry, idx) => [`bundle-${idx}`, entry])
          )
        )
      : null;
    const adminMappingJson = mappingHead
      ? JSON.stringify({
          state: mappingHead.state,
          revision: mappingHead.revision,
          sealed_digest: mappingHead.sealed_digest,
          updated_by: 'admin-a',
          updated_at: 100,
          mappings: Object.fromEntries(
            Array.from({ length: mappingCounts.mapped_count }, (_, idx) => [
              `src-${idx}`,
              { target_admin_id: `dst-${idx}`, updated_by: 'admin-a', updated_at: 100 },
            ])
          ),
        })
      : null;
    return {
      ...state.operation,
      validation_summary_json: JSON.stringify({
        sessions: { 'session-a': { fencing_token: 1, state: 'sealed', created_at: 100 } },
        finalized: {
          session_id: 'session-a',
          input_inventory_digest: digest,
          examined_references: 0,
          unresolved_provenance: 0,
        },
      }),
      container_inputs_json: containerInputsJson,
      admin_mapping_json: adminMappingJson,
      discard_state_json: discard ? JSON.stringify(discard) : null,
    };
  };
  state.buildOperation = buildOperation;
  return {
    query: vi.fn(async (sql: string) => {
      if (sql.includes("entry_kind='dataset_inspection'")) return datasets;
      if (sql.includes("artifact_kind='restored_hold'")) return heldRecords;
      if (sql.includes("entry_kind='validation_record'"))
        return Array.from({ length: mappingCounts.source_count }, (_, idx) => ({
          record_key: JSON.stringify([['text', `src-${idx}`]]),
        }));
      return [buildOperation()];
    }),
    queryOne: vi.fn(async (sql: string) => {
      if (sql.includes("entry_kind='restore_plan_head'"))
        return { state: 'sealed', item_count: 2, chain_digest: planDigest };
      if (sql.includes("entry_kind='restore_plan_item'")) return state.sequence;
      return buildOperation();
    }),
    execute: vi.fn(async () => ({ rowsAffected: 0 })),
  };
}

it('returns a secret-free restore preview with durable dataset totals', async () => {
  const model = new TenantBackupOperationReadModel(database() as never);
  const result = await model.get('tenant-a', 'operation-a', 300);
  expect(result?.view.preview).toEqual({
    planDigest: digest,
    datasetCount: 2,
    recordCount: 3,
    datasets: [
      { datasetId: 'admin.clients', recordCount: 2 },
      { datasetId: 'core.tenant_settings', recordCount: 1 },
    ],
    prerequisites: [],
    deliverySafety: preview.deliverySafety,
    blockers: [],
    canApprove: true,
  });
  const json = JSON.stringify(result?.view);
  expect(json).not.toContain('PRIVATE');
  expect(json).not.toContain('restoreCursor');
  expect(result?.view.heldRecords).toEqual([]);
});

it('reports encrypted source work held outside live queues', async () => {
  state.operation = { ...state.operation, state: 'ready', phase: 'ready' };
  const model = new TenantBackupOperationReadModel(
    database(digest, [], undefined, null, [
      { dataset_id: 'core.plugin_hook_outbox', reason: 'source_outbox', item_count: 3 },
    ]) as never
  );
  const result = await model.get('tenant-a', 'operation-a', 300);
  expect(result?.view.heldRecords).toEqual([
    { datasetId: 'core.plugin_hook_outbox', reason: 'source_outbox', count: 3 },
  ]);
});

it('reports registered, materialized and physical batch totals separately', async () => {
  state.operation = { ...state.operation, state: 'running', phase: 'apply_sqlite_dataset' };
  const descriptors = Array.from({ length: 306 }, (_, index) => ({
    id: `core.dataset_${index}`,
    module: 'core',
    kind: 'users',
    store: 'database',
    schemaVersion: 1,
    disposition: 'include',
  }));
  state.containerInputs = [
    {
      dataset_stats_json: JSON.stringify({
        formatVersion: 2,
        registeredDatasets: descriptors,
        datasets: descriptors.map(({ id }, index) => ({
          id,
          rows: index < 2 ? 10 : 0,
          bytes: index < 2 ? 1024 : 0,
        })),
      }),
    },
  ];
  state.sequence = {
    payload_json: JSON.stringify({
      jobs: descriptors.map(({ id }) => ({ datasetId: id, targetId: 'core-default' })),
    }),
  };
  const result = await new TenantBackupOperationReadModel(database() as never).get(
    'tenant-a',
    'operation-a',
    300
  );
  expect(result?.view.progress).toEqual({
    registered: 306,
    materialized: 2,
    nonEmpty: 2,
    executionBatches: 1,
    bytes: 2048,
    rows: 20,
  });
});

it('blocks approval until every source Admin has an explicit target mapping', async () => {
  state.intent = {
    ...state.intent,
    selection: { ...(state.intent?.selection as object), admin: true },
  };
  const model = new TenantBackupOperationReadModel(
    database(
      digest,
      [{ dataset_id: 'admin.admin_users', record_count: 2 }],
      { source_count: 2, mapped_count: 1 },
      { revision: 1, state: 'open', sealed_digest: null }
    ) as never
  );
  const result = await model.get('tenant-a', 'operation-a', 300);
  expect(result?.view.adminMapping).toEqual({
    revision: 1,
    state: 'open',
    sourceCount: 2,
    mappedCount: 1,
    complete: false,
    digest: null,
  });
  expect(result?.view.preview?.canApprove).toBe(false);
});

it('fails closed when the persisted preview no longer matches the sealed plan', async () => {
  const model = new TenantBackupOperationReadModel(database('cd'.repeat(32)) as never);
  await expect(model.get('tenant-a', 'operation-a', 300)).rejects.toThrow(
    'backup_restore_preview_stale'
  );
});

it('fails closed on malformed persisted dataset totals', async () => {
  const model = new TenantBackupOperationReadModel(
    database(digest, [{ dataset_id: '../private', record_count: -1 }]) as never
  );
  await expect(model.get('tenant-a', 'operation-a', 300)).rejects.toThrow(
    'backup_restore_preview_invalid'
  );
});

it('shows why an import cleanup stopped before it discarded anything', async () => {
  state.operation = { ...state.operation, state: 'cancelling', phase: 'cleanup' };
  discard = {
    decision: 'discard',
    blocker_kind: 'legal_hold',
    blocker_json: JSON.stringify({ holdIds: ['hold-a'], restoredHolds: 1, bundleHolds: 0 }),
  };
  try {
    const result = await new TenantBackupOperationReadModel(database() as never).get(
      'tenant-a',
      'operation-a',
      300
    );
    expect(result?.view.discard).toEqual({
      decision: 'discard',
      blocker: {
        kind: 'legal_hold',
        detail: { holdIds: ['hold-a'], restoredHolds: 1, bundleHolds: 0 },
      },
    });
  } finally {
    discard = null;
  }
});
