import type { DatabaseSync } from 'node:sqlite';
import { vi, type Mock } from 'vitest';
import type {
  CloudflareWorkerDeployment,
  CloudflareWorkerSettings,
} from '@authrim/ar-lib-core/control-plane';
import { PluginResourceBindingReconciler } from '../../plugin-resource-binding-reconciler';
import type { BoundedServiceBindingInvocationBudget } from '../../service-binding-invocation-budget';
import { d1 } from './plugin-dynamic-fixtures';
import {
  bindingDatabase,
  controlEnv,
  migrateD1,
  oldDeployment,
  smokeMock,
  OPERATION_ID,
} from './plugin-binding-fixtures';

/** Per-test world for driving the plugin resource binding reconciler against a real SQLite control database. */
type HarnessApi = {
  listWorkerDeployments: Mock<(scriptName: string) => Promise<CloudflareWorkerDeployment[]>>;
  getWorkerSettings: Mock<(scriptName: string) => Promise<CloudflareWorkerSettings>>;
  patchWorkerSettings: Mock<
    (scriptName: string, settings: CloudflareWorkerSettings) => Promise<CloudflareWorkerSettings>
  >;
};

function buildWorld(): {
  database: DatabaseSync;
  smoke: ReturnType<typeof smokeMock>;
  api: HarnessApi;
} {
  const database = bindingDatabase();
  migrateD1(database);
  return {
    database,
    smoke: smokeMock(),
    api: {
      listWorkerDeployments: vi.fn(async () => [oldDeployment]),
      getWorkerSettings: vi.fn(async () => ({})),
      patchWorkerSettings: vi.fn(async () => ({})),
    },
  };
}

/** Per-test world for driving the plugin resource binding reconciler against a real SQLite control database. */
export class BindingHarness {
  database: DatabaseSync;
  smoke: ReturnType<typeof smokeMock>;
  api: HarnessApi;
  now = 100;

  constructor() {
    const world = buildWorld();
    this.database = world.database;
    this.smoke = world.smoke;
    this.api = world.api;
  }

  reset(): void {
    const world = buildWorld();
    this.database = world.database;
    this.smoke = world.smoke;
    this.api = world.api;
    this.now = 100;
  }

  close(): void {
    this.database.close();
  }

  reconciler(
    options: { mutation?: boolean; budget?: BoundedServiceBindingInvocationBudget } = {}
  ): PluginResourceBindingReconciler {
    return new PluginResourceBindingReconciler(
      d1(this.database),
      this.api,
      controlEnv(d1(this.database), this.smoke),
      () => this.now,
      options.mutation ?? true,
      options.budget
    );
  }

  recon() {
    return this.database
      .prepare(
        `SELECT status AS state, last_error_code, smoke_attempt_count AS attempts,
                consecutive_smoke_successes AS consecutive, not_before_at AS not_before,
                updated_at
           FROM control_operation_targets
          WHERE target_kind = 'plugin_binding_reconciliation'`
      )
      .get();
  }

  operation() {
    return this.database
      .prepare(
        'SELECT status, next_attempt_at, last_error_code, last_error_redacted FROM control_operations'
      )
      .get();
  }

  leases() {
    return (
      this.database
        .prepare(
          `SELECT *, lease_key AS worker_script_name, owner_id AS owner_operation_id
             FROM control_leases
            WHERE lease_kind = 'service_deployment'`
        )
        .all() as Array<Record<string, unknown>>
    ).map((row) => {
      let mutationStartedAt: number | null = null;
      if (typeof row.checkpoint_json === 'string') {
        try {
          const parsed = JSON.parse(row.checkpoint_json) as { mutationStartedAt?: unknown };
          if (typeof parsed.mutationStartedAt === 'number') {
            mutationStartedAt = parsed.mutationStartedAt;
          }
        } catch {
          mutationStartedAt = null;
        }
      }
      return { ...row, mutation_started_at: mutationStartedAt };
    });
  }

  runBindingSteps(): void {
    this.database.exec(
      "UPDATE control_operation_targets SET status = 'running' WHERE target_kind = 'step' AND target_key LIKE '%_binding'"
    );
  }

  takeLease(owner: string, expires: number): void {
    if (owner !== OPERATION_ID) {
      this.database
        .prepare(
          `INSERT INTO control_operations (operation_id, environment_id, operation_kind,
             idempotency_key, status, requested_by_type, attempt_count, created_at, updated_at)
           VALUES (?, 'test', 'provision_plugin_resources', ?, 'running', 'admin', 1, 1, 1)`
        )
        .run(owner, `key-${owner}`);
    }
    this.database
      .prepare(
        `INSERT INTO control_leases (
           environment_id, lease_kind, lease_key, owner_id, operation_id,
           operation_kind, fencing_token, lease_expires_at, expected_source_version_id, updated_at
         ) VALUES (
           'test', 'service_deployment', 'test-ar-plugin-runner', ?, ?,
           'provision_plugin_resources', 5, ?, 'version-other', 1
         )`
      )
      .run(owner, owner, expires);
  }
}
