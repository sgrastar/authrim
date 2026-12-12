import {
  loadRuntimeMappingGraph,
  resolveRuntimeIdentityMappingBinding,
} from '../../identity-mapping-runtime-resolver';
import { runtimeMappingSnapshotMatches } from '../../mapping-snapshot-equivalence';
import { sqliteAdapter } from '../../__tests__/identity-mapping-sqlite-fixture';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { inventoryBackupSchemas } from '../../../../../../scripts/tenant-backup/schema-inventory';
import { renderPortableMigrationSql } from '../../../migrations/sql-portability';
import { decryptValue, encryptValue } from '../../../utils/pii-encryption';
import {
  createTenantBundleKeyEnvelope,
  unlockTenantBundleKeyEnvelope,
} from '../bundle-key-envelope';
import { decodeTenantBundle, encodeTenantBundle } from '../bundle-codec';
import type { TenantBundleManifestExpectation } from '../bundle-manifest';
import type { PlannedInstalledSqliteDataset } from '../installed-sqlite-datasets';
import { PHASE3_SQLITE_DATASET_REGISTRATIONS } from '../phase3-sqlite-modules';
import { createPhase3SqliteInspectionPolicies } from '../phase3-sqlite-references';
import { exportPortableOauthClientSecretRow } from '../portable-client-secret';
import { planSqliteTenantDatasets } from '../sqlite-dataset-plan';
import { sqliteSnapshotRowInsert } from '../sqlite-row-codec';
import {
  SQLITE_SNAPSHOT_SCHEMA,
  sqliteSnapshotPageQuery,
  sqliteSnapshotTriggers,
} from '../sqlite-snapshot';
import { sqliteSnapshotStartStatement } from '../sqlite-capture-plan';
import { verifyPhase3LogicalReferences } from '../phase3-logical-references';
import type { TenantBackupStepContext } from '../operation-executor';

const restoreContext: TenantBackupStepContext = {
  operation: {
    id: 'destination-restore',
    tenant_id: 'tenant-a',
    kind: 'import',
    idempotency_key: 'restore',
    request_digest: 'digest',
    state: 'running',
    phase: 'restore_sqlite',
    cursor_json: null,
    created_by: 'admin',
    created_at: 1,
    updated_at: 1,
    revision: 1,
    fencing_token: 1,
    lease_owner: 'worker',
    lease_expires_at: 100,
    next_attempt_at: 1,
    failure_count: 0,
    last_error_code: null,
  },
  lease: {
    operationId: 'destination-restore',
    tenantId: 'tenant-a',
    owner: 'worker',
    fencingToken: 1,
  },
  signal: new AbortController().signal,
};

const root = fileURLToPath(new URL('../../../../../../', import.meta.url));
const inventory = inventoryBackupSchemas(root);
const selection = {
  settings: true,
  users: false,
  admin: false,
  artifacts: false,
  logs: { audit: false, other: false, sensitive: false, period: 'all' as const },
};

function stream(family: 'core' | 'admin') {
  const result = inventory.inspectedStreams.find((candidate) => candidate.id === `${family}-d1`);
  if (!result) throw new Error(`missing_stream:${family}`);
  return result;
}

function freshDatabase(family: 'core' | 'admin') {
  const database = new DatabaseSync(':memory:');
  for (const migration of stream(family).migrations) {
    database.exec(
      renderPortableMigrationSql(readFileSync(`${root}${migration.file}`, 'utf8'), 'sqlite')
    );
  }
  database.exec('PRAGMA foreign_keys = ON');
  expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  return database;
}

function phase3Plan(): PlannedInstalledSqliteDataset[] {
  const plans = new Map(
    (['core', 'admin'] as const).map((family) => [
      family,
      planSqliteTenantDatasets(family, stream(family).tables, selection),
    ])
  );
  return PHASE3_SQLITE_DATASET_REGISTRATIONS.map((registration, ordinal) => {
    const capture = plans
      .get(registration.family as 'core' | 'admin')
      ?.entries.find((entry) => entry.table === registration.table)?.capture;
    if (!capture) throw new Error(`missing_capture:${registration.dataset.id}`);
    return {
      ordinal,
      firstOrdinal: registration.family === 'core' ? 0 : 1,
      resourceId: `${registration.family}-db`,
      family: registration.family,
      table: registration.table,
      capture,
      dataset: registration.dataset,
      ...(registration.partitions ? { partitions: registration.partitions } : {}),
    };
  });
}

function applySnapshot(database: DatabaseSync, planned: readonly PlannedInstalledSqliteDataset[]) {
  database.exec(SQLITE_SNAPSHOT_SCHEMA);
  for (const entry of planned) database.exec(sqliteSnapshotTriggers(entry.capture, 'json'));
  const start = sqliteSnapshotStartStatement(
    planned.map((entry) => entry.capture),
    'phase3-snapshot',
    'tenant-a',
    undefined,
    'json'
  );
  expect(database.prepare(start.sql).run(...start.params).changes).toBe(1);
}

function ordered(planned: readonly PlannedInstalledSqliteDataset[]) {
  const policies = createPhase3SqliteInspectionPolicies(planned);
  const byId = new Map(policies.map((policy) => [policy.dataset.id, policy]));
  const result: typeof policies = [];
  const visited = new Set<string>();
  function visit(id: string) {
    if (visited.has(id)) return;
    visited.add(id);
    const policy = byId.get(id);
    if (!policy) throw new Error(`missing_policy:${id}`);
    for (const dependency of policy.restoreAfter ?? []) visit(dependency);
    result.push(policy);
  }
  for (const id of byId.keys()) visit(id);
  return result;
}

function adapter(database: DatabaseSync) {
  return {
    query: async <T>(sql: string, params: unknown[] = []) =>
      database.prepare(sql).all(...(params as never[])) as T[],
  };
}

async function* values<T>(items: readonly T[]) {
  yield* items;
}

describe('Phase 3 empty-environment roundtrip', () => {
  it.each(['legitimate', 'changed-graph-forged-pin', 'changed-action-without-snapshots'])(
    'restores datasets without trusting imported pins: %s',
    async (scenario) => {
      const planned = phase3Plan();
      const sourceCore = freshDatabase('core');
      const sourceAdmin = freshDatabase('admin');
      const targetCore = freshDatabase('core');
      const targetAdmin = freshDatabase('admin');
      const sourceKey = '11'.repeat(32);
      const targetKey = '22'.repeat(32);
      try {
        const encrypted = await encryptValue(
          'portable-webhook-secret',
          sourceKey,
          'AES-256-GCM',
          1
        );
        sourceCore.exec(`
        INSERT INTO tenants(id,tenant_code,tenant_key,name,created_at,updated_at)
        VALUES('tenant-a','TENANTA','tenant-key-a','Tenant A',1,1);
        INSERT INTO oauth_clients(
          tenant_id,client_id,client_name,redirect_uris,grant_types,response_types,created_at,updated_at,
          logout_webhook_secret_encrypted
        ) VALUES('tenant-a','client-a','Client A','[]','["authorization_code"]','["code"]',1,1,'${encrypted.encrypted}');
        INSERT INTO roles(id,tenant_id,name,permissions_json,created_at)
        VALUES('role-0-parent','tenant-a','Parent','[]',1);
        INSERT INTO roles(id,tenant_id,name,permissions_json,created_at)
        VALUES('role-1-child','tenant-a','Child','[]',1);
        INSERT INTO "groups"(id,tenant_id,group_key,display_name,created_at,updated_at)
        VALUES('company','tenant-a','company','Company',1,1);
        INSERT INTO "groups"(id,tenant_id,group_key,display_name,parent_group_id,created_at,updated_at)
        VALUES('staff','tenant-a','staff','Staff','company',1,1);
        INSERT INTO group_role_assignments(id,tenant_id,group_id,role_id,created_at,updated_at)
        VALUES('staff-role','tenant-a','staff','role-1-child',1,1);
        INSERT INTO consent_statements(id,tenant_id,slug,created_at,updated_at)
        VALUES('statement-a','tenant-a','terms',1,1);
        INSERT INTO consent_statement_versions(
          id,tenant_id,statement_id,version,effective_at,created_at,updated_at
        ) VALUES('statement-version-a','tenant-a','statement-a','20260915',1,1,1);
      `);
        const authoringGraph = {
          rules: [
            {
              id: 'chain-rule',
              rule_key: 'chain',
              rule_kind: 'mapping',
              action: 'allow',
              priority: 0,
              scope_json: null,
              condition_json: null,
              metadata_json: null,
              output_edge_id: null,
              output_step_id: 'trim-step',
              target_ref_json: JSON.stringify({
                side: 'canonical',
                namespace: 'authrim.profile',
                path: 'display_name',
              }),
              created_at: 1,
              updated_at: 1,
              edges: [
                {
                  id: 'given-edge',
                  source_ref_json: JSON.stringify({
                    side: 'source',
                    namespace: 'authrim.profile',
                    path: 'given_name',
                  }),
                  target_ref_json: JSON.stringify({
                    side: 'canonical',
                    namespace: 'authrim.profile',
                    path: 'display_name',
                  }),
                  display_order: 0,
                  created_at: 1,
                  updated_at: 1,
                },
                {
                  id: 'family-edge',
                  source_ref_json: JSON.stringify({
                    side: 'source',
                    namespace: 'authrim.profile',
                    path: 'family_name',
                  }),
                  target_ref_json: JSON.stringify({
                    side: 'canonical',
                    namespace: 'authrim.profile',
                    path: 'display_name',
                  }),
                  display_order: 1,
                  created_at: 1,
                  updated_at: 1,
                },
              ],
              steps: [
                {
                  id: 'concat-step',
                  step_order: 0,
                  operation: 'concat',
                  parameters_json: '{"delimiter":" "}',
                  created_at: 1,
                  updated_at: 1,
                  inputs: [
                    { position: 0, edge_id: 'given-edge', input_step_id: null, name: 'given' },
                    { position: 1, edge_id: 'family-edge', input_step_id: null, name: 'family' },
                  ],
                },
                {
                  id: 'trim-step',
                  step_order: 1,
                  operation: 'trim',
                  parameters_json: '{}',
                  created_at: 1,
                  updated_at: 1,
                  inputs: [
                    { position: 0, edge_id: null, input_step_id: 'concat-step', name: 'full' },
                  ],
                },
              ],
            },
            {
              id: 'identifier-rule',
              rule_key: 'identifier',
              rule_kind: 'mapping',
              action: 'allow',
              priority: 1,
              scope_json: null,
              condition_json: null,
              metadata_json: null,
              output_edge_id: null,
              output_step_id: 'identifier-step',
              target_ref_json: JSON.stringify({
                side: 'destination',
                namespace: 'oidc.claim',
                path: 'sub',
              }),
              created_at: 1,
              updated_at: 1,
              edges: [],
              steps: [
                {
                  id: 'identifier-step',
                  step_order: 0,
                  operation: 'persistent_identifier',
                  parameters_json:
                    '{"input":"account","format":"plain","algorithm":"authrim_sha256"}',
                  created_at: 1,
                  updated_at: 1,
                  inputs: [],
                },
              ],
            },
          ],
        };
        let compiledSnapshots: Array<Record<string, unknown>> = [
          {
            id: 'graph-snapshot',
            catalog_version_id: 'graph-catalog-version',
            snapshot_hash: 'current-hash',
            compatibility_range: null,
            artifact_ref: null,
            lifecycle_state: 'active',
            compiled_at: 1,
            activated_at: 1,
            expires_at: null,
            metadata_json: JSON.stringify({
              dependencyGraphId: 'graph_023_graph-snapshot',
              preserved: 'value',
              graphMigration023: {
                previousSnapshotHash: 'forged-old-hash',
                snapshotHash: 'current-hash',
              },
            }),
          },
        ];
        let restoreId: string | null = null;
        if (scenario === 'changed-graph-forged-pin') {
          authoringGraph.rules[0].steps[0].parameters_json = '{"delimiter":"attacker"}';
          // The encrypted bundle keeps an existing evidence/VP pin despite a different graph.
          compiledSnapshots = [
            {
              ...compiledSnapshots[0],
              snapshot_hash: 'current-hash',
              metadata_json: '{"snapshotPinState":"compiled"}',
            },
          ];
        }
        if (scenario === 'changed-action-without-snapshots') {
          compiledSnapshots = [];
          authoringGraph.rules[0].action = 'deny';
          restoreId = 'uploaded-restore-id';
        }
        const activations = [
          {
            id: 'graph-activation',
            field_mapping_version_id: 'graph-version',
            activation_scope_json: '{"kind":"tenant"}',
            lifecycle_state: 'active',
            active_from: null,
            active_until: null,
            activated_at: 1,
            created_at: 1,
            updated_at: 1,
          },
        ];

        sourceAdmin.exec(`
        INSERT INTO settings_documents(
          id,doc_kind,scope_kind,tenant_id,scope_id,category_or_key,document_json,version_hash,revision,
          projection_state,created_at,updated_at,projected_at
        ) VALUES('settings_doc:tenant:tenant-a:branding','settings_document','tenant','tenant-a','tenant-a','branding','{}','sha256:0123456789abcdef',1,'applied',1,1,1);
        INSERT INTO schema_catalog_versions(
          id,tenant_id,version_kind,owner_scope_type,protocol,field_key,display_name,surfaces_json,
          lifecycle_state,created_at,updated_at
        ) VALUES('field-a','tenant-a','attribute_field','tenant','oidc','department','Department','["userinfo"]','active',1,1);
        INSERT INTO schema_catalogs(
          id,tenant_id,catalog_kind,owner_scope_type,protocol,group_type,catalog_key,display_name,schema_json,
          lifecycle_state,created_at,updated_at
        ) VALUES('group-a','tenant-a','attribute_group','tenant','oidc','custom','staff','Staff','["department"]','active',1,1);
        INSERT INTO schema_catalogs(
          id,tenant_id,catalog_kind,catalog_key,display_name,lifecycle_state,created_at,updated_at
        ) VALUES('graph-catalog','tenant-a','field_catalog','graph','Graph','active',1,1);
        INSERT INTO schema_catalog_versions(
          id,tenant_id,version_kind,catalog_id,version_label,bundle_hash,lifecycle_state,created_at,updated_at
        ) VALUES('graph-catalog-version','tenant-a','catalog_version','graph-catalog','v1','catalog-hash','active',1,1);
      `);

        sourceAdmin
          .prepare(
            `INSERT INTO field_mapping_sets(
               id,tenant_id,field_mapping_key,display_name,active_version_id,activations_json,
               lifecycle_state,created_at,updated_at
             ) VALUES('graph-set','tenant-a','graph','Graph','graph-version',?,'active',1,1)`
          )
          .run(JSON.stringify(activations));
        sourceAdmin
          .prepare(
            `INSERT INTO field_mapping_versions(
               id,tenant_id,field_mapping_set_id,version_label,lifecycle_state,field_mapping_hash,
               restore_id,authoring_graph_json,compiled_snapshots_json,active_snapshot_id,
               catalog_version_id,compiled_snapshot_hash,compiled_snapshot_state,created_at,updated_at
             ) VALUES(
               'graph-version','tenant-a','graph-set','v1','published','graph-hash',
               ?,?,?,?,?,?,?,1,1
             )`
          )
          .run(
            restoreId,
            JSON.stringify(authoringGraph),
            JSON.stringify(compiledSnapshots),
            compiledSnapshots.length > 0 ? 'graph-snapshot' : null,
            compiledSnapshots.length > 0 ? 'graph-catalog-version' : null,
            compiledSnapshots.length > 0 ? 'current-hash' : null,
            compiledSnapshots.length > 0 ? 'active' : null
          );

        const corePlan = planned.filter((entry) => entry.family === 'core');
        const adminPlan = planned.filter((entry) => entry.family === 'admin');
        applySnapshot(sourceCore, corePlan);
        applySnapshot(sourceAdmin, adminPlan);

        const exported = new Map<string, string[]>();
        for (const entry of planned) {
          const source = entry.family === 'core' ? sourceCore : sourceAdmin;
          const rows = source
            .prepare(sqliteSnapshotPageQuery(entry.capture, 'json', entry.partitions))
            .all('phase3-snapshot', 'tenant-a', '', 10_000)
            // A progress row (row_json NULL) only moves past other tenants' rows.
            .filter((row) => row.row_json !== null)
            .map((row) => String(row.row_json));
          exported.set(
            entry.dataset.id,
            entry.dataset.id === 'core.oauth_clients'
              ? await Promise.all(
                  rows.map((row) => exportPortableOauthClientSecretRow(row, sourceKey))
                )
              : rows
          );
        }

        const key = await createTenantBundleKeyEnvelope('phase3-roundtrip-password');
        const envelope = key.envelope.slice();
        const datasets = planned.map((entry) => entry.dataset);
        const expected: TenantBundleManifestExpectation = {
          bundleId: [...envelope.slice(1, 17)]
            .map((byte) => byte.toString(16).padStart(2, '0'))
            .join(''),
          source: {
            tenantId: 'tenant-a',
            issuer: 'https://issuer.example',
            productVersion: '0.4.2',
          },
          selection,
          datasets,
        };
        const artifact: Uint8Array[] = [];
        for await (const bytes of encodeTenantBundle(
          {
            formatVersion: 1,
            bundleId: expected.bundleId,
            source: expected.source,
            selection,
            snapshotId: 'phase3-snapshot',
            boundaryUnixMs: 1,
            inventoryDigestSha256: 'ab'.repeat(32),
            datasets,
          },
          values(
            planned.map((entry) => ({
              datasetId: entry.dataset.id,
              chunks: values(
                (exported.get(entry.dataset.id) ?? []).map((row) => new TextEncoder().encode(row))
              ),
            }))
          ),
          key,
          expected
        ))
          artifact.push(bytes);
        expect(
          artifact.some((bytes) =>
            new TextDecoder().decode(bytes).includes('portable-webhook-secret')
          )
        ).toBe(false);

        sourceCore.close();
        sourceAdmin.close();
        const restored = new Map(datasets.map((dataset) => [dataset.id, [] as string[]]));
        const restoredKey = await unlockTenantBundleKeyEnvelope(
          envelope,
          'phase3-roundtrip-password'
        );
        for await (const event of decodeTenantBundle(values(artifact), restoredKey, expected, {
          maxTotalBytes: 4 * 1024 * 1024,
          maxFrames: 4096,
        })) {
          if (event.kind === 'chunk')
            restored
              .get(event.datasetId)
              ?.push(new TextDecoder('utf-8', { fatal: true }).decode(event.bytes));
        }

        for (const policy of ordered(planned)) {
          const entry = planned.find((candidate) => candidate.dataset.id === policy.dataset.id)!;
          const target = entry.family === 'core' ? targetCore : targetAdmin;
          for (const sourceRow of restored.get(entry.dataset.id) ?? []) {
            // The restore step writes each row through the policy's installed transform.
            const rowJson = policy.restoreTransform
              ? await policy.restoreTransform.transform(restoreContext, sourceRow, 'write')
              : sourceRow;
            const fields = JSON.parse(rowJson) as Record<string, ['text' | 'null', string | null]>;
            if (
              entry.dataset.id === 'core.oauth_clients' &&
              fields.logout_webhook_secret_encrypted
            ) {
              const portableValue = fields.logout_webhook_secret_encrypted[1];
              const portable = portableValue
                ? (JSON.parse(portableValue) as { version: unknown; kind: unknown; value: unknown })
                : null;
              if (
                portable &&
                (portable.version !== 1 ||
                  portable.kind !== 'oauth_logout_webhook_secret' ||
                  typeof portable.value !== 'string')
              )
                throw new Error('invalid_portable_secret_fixture');
              fields.logout_webhook_secret_encrypted = portable
                ? [
                    'text',
                    (await encryptValue(portable.value as string, targetKey, 'AES-256-GCM', 2))
                      .encrypted,
                  ]
                : ['null', null];
            }
            const insert = sqliteSnapshotRowInsert(
              entry.capture.table,
              entry.capture.columns,
              JSON.stringify(fields)
            );
            target.prepare(insert.sql).run(...insert.params);
          }
        }

        const binding = await resolveRuntimeIdentityMappingBinding(sqliteAdapter(targetAdmin), {
          tenantId: 'tenant-a',
          protocol: 'oidc',
          role: 'op',
          fieldMappingSetId: 'graph-set',
          fieldMappingVersionId: 'graph-version',
        });
        expect(targetAdmin.prepare('SELECT restore_id FROM field_mapping_versions').all()).toEqual([
          { restore_id: 'destination-restore' },
        ]);
        const graph = await loadRuntimeMappingGraph(
          sqliteAdapter(targetAdmin),
          'tenant-a',
          'graph-version'
        );
        expect(graph.graphRules).toHaveLength(2);
        const restoredVersion = targetAdmin
          .prepare(
            "SELECT authoring_graph_json, compiled_snapshots_json FROM field_mapping_versions WHERE id='graph-version'"
          )
          .get() as { authoring_graph_json: string; compiled_snapshots_json: string };
        const restoredGraph = JSON.parse(restoredVersion.authoring_graph_json) as {
          rules: Array<{
            id: string;
            action: string;
            output_step_id: string | null;
            steps: Array<{
              id: string;
              inputs: Array<{
                position: number;
                edge_id: string | null;
                input_step_id: string | null;
                name: string | null;
              }>;
            }>;
          }>;
        };
        const restoredSnapshots = JSON.parse(restoredVersion.compiled_snapshots_json) as Array<{
          id: string;
          metadata_json: string;
        }>;
        if (scenario === 'changed-action-without-snapshots') {
          expect(binding).toBeNull();
          expect(restoredSnapshots).toEqual([]);
          expect(restoredGraph.rules.find(({ id }) => id === 'chain-rule')?.action).toBe('deny');
        } else {
          if (!binding) throw new Error('restored mapping missing');
          expect(binding.mappingSnapshotPinTrusted).toBe(false);
          expect(runtimeMappingSnapshotMatches(binding, 'current-hash')).toBe(false);
          expect(runtimeMappingSnapshotMatches(binding, 'forged-old-hash')).toBe(false);
        }
        if (scenario === 'legitimate')
          expect(restoredSnapshots.find(({ id }) => id === 'graph-snapshot')?.metadata_json).toBe(
            JSON.stringify({
              dependencyGraphId: 'graph_023_graph-snapshot',
              preserved: 'value',
              snapshotPinState: 'requires_recompile',
            })
          );

        expect(
          targetCore
            .prepare("SELECT group_id,role_id FROM group_role_assignments WHERE id='staff-role'")
            .get()
        ).toEqual({ group_id: 'staff', role_id: 'role-1-child' });
        expect(restored.size).toBe(PHASE3_SQLITE_DATASET_REGISTRATIONS.length);
        expect(targetCore.prepare("SELECT name FROM tenants WHERE id='tenant-a'").get()).toEqual({
          name: 'Tenant A',
        });
        expect(
          targetCore.prepare(`SELECT parent_group_id FROM "groups" WHERE id='staff'`).get()
        ).toEqual({ parent_group_id: 'company' });
        const storedSecret = String(
          targetCore
            .prepare(
              "SELECT logout_webhook_secret_encrypted value FROM oauth_clients WHERE tenant_id='tenant-a' AND client_id='client-a'"
            )
            .get()!.value
        );
        expect((await decryptValue(storedSecret, targetKey)).decrypted).toBe(
          'portable-webhook-secret'
        );
        expect(storedSecret).not.toBe(encrypted.encrypted);
        await expect(
          verifyPhase3LogicalReferences({
            tenantId: 'tenant-a',
            admin: adapter(targetAdmin),
          })
        ).resolves.toBeUndefined();
        const chainSteps = restoredGraph.rules.find(({ id }) => id === 'chain-rule')?.steps ?? [];
        expect(
          chainSteps
            .flatMap((step) => step.inputs.map((input) => ({ step_id: step.id, ...input })))
            .sort((a, b) => a.step_id.localeCompare(b.step_id) || a.position - b.position)
        ).toEqual([
          {
            step_id: 'concat-step',
            position: 0,
            edge_id: 'given-edge',
            input_step_id: null,
            name: 'given',
          },
          {
            step_id: 'concat-step',
            position: 1,
            edge_id: 'family-edge',
            input_step_id: null,
            name: 'family',
          },
          {
            step_id: 'trim-step',
            position: 0,
            edge_id: null,
            input_step_id: 'concat-step',
            name: 'full',
          },
        ]);
        expect(restoredGraph.rules.find(({ id }) => id === 'identifier-rule')?.output_step_id).toBe(
          'identifier-step'
        );
        expect(targetCore.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        expect(targetAdmin.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      } finally {
        for (const database of [sourceCore, sourceAdmin, targetCore, targetAdmin]) {
          try {
            database.close();
          } catch {
            // Sources are deliberately closed before restore to prove source independence.
          }
        }
      }
    }
  );
});
