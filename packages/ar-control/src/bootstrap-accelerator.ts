import {
  verifyBootstrapAcceleratorProof,
  type BootstrapAcceleratorClaims,
} from '@authrim/ar-lib-core/control-plane';
import type { D1Result } from '@cloudflare/workers-types';
import { BootstrapHandoffVerifier, D1BootstrapHandoffRepository } from './bootstrap-handoff';
import { createControlApiClients } from './control-api-clients';
import { D1ControlRepository } from './repository';
import { ControlService } from './service';
import type { ControlEnv } from './types';
import { D1WorkerBindingRepository } from './worker-binding-repository';
import {
  WorkerBindingReconciler,
  type WorkerBindingReconcilerResult,
} from './worker-binding-reconciler';
import { BoundedServiceBindingInvocationBudget } from './service-binding-invocation-budget';

const ACCELERATOR_LEASE_SECONDS = 60;
const SAFE_ACCELERATOR_ERROR_CODE =
  /^(?:bootstrap|cloudflare|control|runtime)_[a-z0-9_:,-]{1,159}$/u;

export type BootstrapAcceleratorAdmission =
  | { state: 'acquired'; claims: BootstrapAcceleratorClaims }
  | { state: 'busy' | 'inactive' | 'replayed' };

export function bootstrapAcceleratorFailureCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return SAFE_ACCELERATOR_ERROR_CODE.test(message)
    ? message
    : 'bootstrap_accelerator_advance_failed';
}

function changes(result: D1Result<unknown>): number {
  const value = result.meta?.changes;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function activeSmokePublicJwk(
  env: ControlEnv
): Parameters<typeof verifyBootstrapAcceleratorProof>[1]['publicJwk'] {
  const slot = env.SMOKE_RPC_SIGNING_ACTIVE_SLOT ?? 'A';
  const serialized =
    slot === 'A' ? env.SMOKE_RPC_SIGNING_JWK_SLOT_A : env.SMOKE_RPC_SIGNING_JWK_SLOT_B;
  if (!serialized) throw new Error('bootstrap_accelerator_active_key_missing');
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new Error('bootstrap_accelerator_active_key_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('bootstrap_accelerator_active_key_invalid');
  }
  const privateJwk = parsed as Record<string, unknown>;
  const publicJwk = { ...privateJwk };
  Reflect.deleteProperty(publicJwk, 'd');
  return publicJwk;
}

export async function admitInitialBootstrapAcceleration(input: {
  env: ControlEnv;
  proof: string;
  purpose?: BootstrapAcceleratorClaims['purpose'];
  now?: number;
}): Promise<BootstrapAcceleratorAdmission> {
  const environmentId = input.env.AUTHRIM_ENVIRONMENT_NAME;
  if (!environmentId) throw new Error('bootstrap_accelerator_environment_missing');
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const claims = await verifyBootstrapAcceleratorProof(input.proof, {
    environmentId,
    publicJwk: activeSmokePublicJwk(input.env),
    purpose: input.purpose,
    now,
  });

  const allowedStates =
    claims.purpose === 'log_archive_readiness'
      ? "'accepted'"
      : "'creating', 'pending_verification'";
  await input.env.CONTROL_DB.prepare(
    `DELETE FROM control_coordination_state
      WHERE scope_id = ? AND namespace = 'bootstrap_accelerator_jti' AND expires_at < ?
        AND NOT EXISTS (
          SELECT 1 FROM control_leases lease
           WHERE lease.environment_id = control_coordination_state.scope_id
             AND lease.lease_kind = 'bootstrap_accelerator'
             AND lease.lease_key = 'singleton'
             AND lease.owner_id = control_coordination_state.state_key
             AND lease.lease_expires_at > ?
        )`
  )
    .bind(environmentId, now, now)
    .run();

  const consumed = await input.env.CONTROL_DB.prepare(
    `INSERT INTO control_coordination_state (
       scope_id, namespace, state_key, expires_at, updated_at
     )
     SELECT ?, 'bootstrap_accelerator_jti', ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM control_environments
         WHERE environment_id = ? AND bootstrap_handoff_state IN (${allowedStates})
      )
     ON CONFLICT(scope_id, namespace, state_key) DO NOTHING`
  )
    .bind(environmentId, claims.jti, claims.exp, now, environmentId)
    .run();
  if (changes(consumed) !== 1) {
    const handoff = await input.env.CONTROL_DB.prepare(
      `SELECT bootstrap_handoff_state AS state FROM control_environments WHERE environment_id = ?`
    )
      .bind(environmentId)
      .first<{ state: string }>();
    return (
      claims.purpose === 'log_archive_readiness'
        ? handoff?.state === 'accepted'
        : handoff?.state === 'creating' || handoff?.state === 'pending_verification'
    )
      ? { state: 'replayed' }
      : { state: 'inactive' };
  }

  const lease = await input.env.CONTROL_DB.prepare(
    `INSERT INTO control_leases (
       environment_id, lease_kind, lease_key, owner_id, lease_expires_at, updated_at
     ) VALUES (?, 'bootstrap_accelerator', 'singleton', ?, ?, ?)
     ON CONFLICT(environment_id, lease_kind, lease_key) DO UPDATE SET
       owner_id = excluded.owner_id,
       lease_expires_at = excluded.lease_expires_at,
       updated_at = excluded.updated_at
     WHERE control_leases.lease_expires_at <= ?`
  )
    .bind(environmentId, claims.jti, now + ACCELERATOR_LEASE_SECONDS, now, now)
    .run();
  return changes(lease) === 1 ? { state: 'acquired', claims } : { state: 'busy' };
}

export async function releaseInitialBootstrapAcceleration(input: {
  env: ControlEnv;
  claims: BootstrapAcceleratorClaims;
}): Promise<void> {
  await input.env.CONTROL_DB.prepare(
    `DELETE FROM control_leases
      WHERE environment_id = ?
        AND lease_kind = 'bootstrap_accelerator'
        AND lease_key = 'singleton'
        AND owner_id = ?`
  )
    .bind(input.claims.environmentId, input.claims.jti)
    .run();
}

export async function advanceInitialBootstrap(input: {
  env: ControlEnv;
  now?: () => number;
}): Promise<WorkerBindingReconcilerResult> {
  const now = input.now ?? (() => Math.floor(Date.now() / 1000));
  const environmentId = input.env.AUTHRIM_ENVIRONMENT_NAME;
  if (!environmentId) throw new Error('bootstrap_accelerator_environment_missing');
  const repository = new D1ControlRepository(input.env.CONTROL_DB);
  const automaticProvisioningReady =
    input.env.AUTHRIM_AUTOMATIC_PROVISIONING === 'true' &&
    Boolean(input.env.CLOUDFLARE_D1_API_TOKEN?.trim()) &&
    Boolean(input.env.CLOUDFLARE_WORKERS_API_TOKEN?.trim()) &&
    input.env.CLOUDFLARE_D1_API_TOKEN?.trim() !== input.env.CLOUDFLARE_WORKERS_API_TOKEN?.trim() &&
    (await repository.hasReadyAutomaticProvisioning());
  if (automaticProvisioningReady && repository.resumeAutomaticBootstrapOperations) {
    await repository.resumeAutomaticBootstrapOperations(environmentId, now());
  }
  if (automaticProvisioningReady) {
    const control = new ControlService({ repository, env: input.env, now });
    await control.reconcilePending();
  }
  const apiClients = createControlApiClients(input.env);
  const result = await new WorkerBindingReconciler(
    new D1WorkerBindingRepository(input.env.CONTROL_DB),
    repository,
    apiClients.workers,
    input.env,
    now,
    automaticProvisioningReady,
    new BoundedServiceBindingInvocationBudget()
  ).reconcile();
  // In operator mode, Setup owns provider API verification through Wrangler OAuth. Control can
  // still run the signed service-binding smoke immediately, without retaining a provider token.
  if (automaticProvisioningReady) {
    await new BootstrapHandoffVerifier(
      new D1BootstrapHandoffRepository(input.env.CONTROL_DB),
      {
        getD1Database: (databaseId) => apiClients.d1.getD1Database(databaseId),
        queryD1Batch: (databaseId, queries) => apiClients.d1.queryD1Batch(databaseId, queries),
        getWorkerSettings: (scriptName) => apiClients.workers.getWorkerSettings(scriptName),
        listWorkerDeployments: (scriptName) => apiClients.workers.listWorkerDeployments(scriptName),
      },
      now
    ).reconcile(1);
  }
  return result;
}
