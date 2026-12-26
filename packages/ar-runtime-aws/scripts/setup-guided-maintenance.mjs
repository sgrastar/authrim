/**
 * The guided path's maintenance invocations on a completed new environment's job function, as the
 * operator identity, after checking the function is the deployed one (code and environment).
 *
 * - `issue-admin-setup`, `admin-setup-status`, `close-admin-setup`: the response is received in
 *   memory (the AWS CLI's stdout, STDOUT_RESPONSE), never a file. The setup token appears only in
 *   issueGuidedAdminSetup's return value; its caller prints it once.
 * - `initialize-signing-keys`: no secret in the response, so the executor's file-based path
 *   (request and response files in the state's asset directory, deleted afterwards).
 * - `tenant-bootstrap`, `tenant-enable`, `tenant-status`: the tenant `default`'s bootstrap
 *   (prepared, then enabled) and where it stands; no secret in the request or the response, so
 *   the same file-based path. Their shapes live in this file only (invokeTenantBootstrap,
 *   invokeTenantEnable, tenantStatus), so an adjustment to the job's contract is made here.
 *
 * A function error is reported by its stable name only (`aws_admin_setup_*`, `aws_signing_keys_*`,
 * `aws_tenant_*`, a tenant readiness code, or `aws_setup_maintenance_failed_<stage>`), never by
 * any other text of the response.
 */
import { mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { AwsSetupError, STDOUT_RESPONSE } from './setup-aws-cli.mjs';
import { readSetupJson, writeSetupState } from './setup-execution-state.mjs';
import { freshJobConfiguration, maintenanceReceipt } from './setup-executor.mjs';

const fail = (code) => {
  throw new AwsSetupError(`aws_setup_${code}`);
};
/** The fresh environment's own tenant (src/admin/admin-setup-state.ts PLATFORM_TENANT_ID). */
export const PLATFORM_TENANT_ID = 'default';
const exact = (value, keys) =>
  value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).sort().join() === [...keys].sort().join();

/** Refuses unless the job function is the deployed one: active, our code, the template's env. */
export async function checkGuidedJobFunction(aws, config, state) {
  const functionArn = state.stages.database?.outputs?.JobFunctionArn;
  const job = state.stages.upload?.receipt?.artifacts?.job;
  if (typeof functionArn !== 'string' || !job) fail('guided_deployment_incomplete');
  const deployed = await aws('lambda', 'get-function-configuration', { FunctionName: functionArn });
  if (
    deployed.FunctionArn !== functionArn ||
    deployed.State !== 'Active' ||
    deployed.LastUpdateStatus !== 'Successful' ||
    deployed.CodeSha256 !== Buffer.from(job.sha256, 'hex').toString('base64')
  )
    fail('maintenance_function_changed');
  for (const [key, value] of Object.entries(freshJobConfiguration(config, state)))
    if (deployed.Environment?.Variables?.[key] !== value) fail('maintenance_configuration_changed');
  return functionArn;
}

/**
 * A tenant readiness code the job may name: its own `aws_tenant_*` refusals, the readiness
 * refusals of the sign-in surface (src/tenant/tenant-readiness.ts) and the fixed runtime codes.
 * Nothing else of a message passes. src/maintenance/tenant-action-codes.test.ts checks every code
 * the runtime can name against this pattern.
 */
export const TENANT_READINESS_CODE =
  /^(?:aws_(?:tenant|login|external_providers|human_verification|par_required|event|registration|refresh_token|passkey|runtime_schema|region_shard|end_user_grants|settings_reader_grants)_[a-z0-9_]{1,60}|token_family_id_invalid|signing_keys_unavailable|oidc_protocol_surface_invalid|tenant_bootstrap_incomplete|tenant_phase_unavailable)$/u;

/** The stable name of a function error, or a generic code: no other response text. */
export function maintenanceFailureCode(payload) {
  const match = /^aws_database_maintenance_failed:([a-z_-]{1,40})(?::([a-z0-9_]{1,80}))?$/u.exec(
    typeof payload?.errorMessage === 'string' ? payload.errorMessage : ''
  );
  if (!match) return 'aws_setup_maintenance_invocation_failed';
  const named =
    match[2] !== undefined &&
    (/^aws_(?:admin_setup|signing_keys)_[a-z0-9_]{1,60}$/u.test(match[2]) ||
      TENANT_READINESS_CODE.test(match[2]));
  if (match[2] !== undefined && !named) return 'aws_setup_maintenance_invocation_failed';
  return named ? match[2] : `aws_setup_maintenance_failed_${match[1].replaceAll('-', '_')}`;
}

/**
 * Invoke with the response in memory. The request (no secret) goes in a 0600 file that is deleted
 * afterwards; the response never touches disk.
 */
export async function invokeGuidedInMemory({ aws, functionArn, event, directory }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const payload = join(directory, `${event.action}.request.json`);
  try {
    await writeSetupState(payload, event);
    const { metadata, payload: response } = await aws(
      'lambda',
      'invoke',
      { FunctionName: functionArn, InvocationType: 'RequestResponse', LogType: 'None' },
      { payload, response: STDOUT_RESPONSE }
    );
    if (metadata.FunctionError !== undefined)
      throw new AwsSetupError(maintenanceFailureCode(response));
    if (metadata.StatusCode !== 200) fail('maintenance_invocation_failed');
    return response;
  } finally {
    await unlink(payload).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

/** Returns `{ adminUserId, email, expiresAt, token }`; the token is for its caller's output only. */
export async function issueGuidedAdminSetup({
  aws,
  functionArn,
  directory,
  input,
  now = Date.now,
}) {
  const response = await invokeGuidedInMemory({
    aws,
    functionArn,
    directory,
    event: {
      action: 'issue-admin-setup',
      email: input.email,
      ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
      ...(input.ttlSeconds === undefined ? {} : { ttlSeconds: input.ttlSeconds }),
    },
  });
  if (
    !exact(response, [
      'status',
      'adminUserId',
      'email',
      'createdAdminUser',
      'token',
      'expiresAt',
    ]) ||
    response.status !== 'admin-setup-issued' ||
    typeof response.adminUserId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(response.adminUserId) ||
    response.email !== input.email.toLowerCase() ||
    typeof response.createdAdminUser !== 'boolean' ||
    typeof response.token !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/u.test(response.token) ||
    !Number.isSafeInteger(response.expiresAt) ||
    response.expiresAt <= now()
  )
    fail('maintenance_response_invalid');
  return {
    adminUserId: response.adminUserId,
    email: response.email,
    expiresAt: response.expiresAt,
    token: response.token,
  };
}

/** `{ enrolled, pendingToken, pendingExpiresAt }`: no secret. */
export async function guidedAdminSetupStatus({ aws, functionArn, directory }) {
  const response = await invokeGuidedInMemory({
    aws,
    functionArn,
    directory,
    event: { action: 'admin-setup-status' },
  });
  if (
    !exact(response, ['status', 'enrolled', 'pendingToken', 'pendingExpiresAt']) ||
    response.status !== 'admin-setup-status' ||
    typeof response.enrolled !== 'boolean' ||
    typeof response.pendingToken !== 'boolean' ||
    (response.pendingToken
      ? !Number.isSafeInteger(response.pendingExpiresAt)
      : response.pendingExpiresAt !== null)
  )
    fail('maintenance_response_invalid');
  return {
    enrolled: response.enrolled,
    pendingToken: response.pendingToken,
    pendingExpiresAt: response.pendingExpiresAt,
  };
}

/** `{ revokedTokens }`; refused by the job (aws_admin_setup_not_enrolled) before enrolment. */
export async function closeGuidedAdminSetup({ aws, functionArn, directory }) {
  const response = await invokeGuidedInMemory({
    aws,
    functionArn,
    directory,
    event: { action: 'close-admin-setup' },
  });
  if (
    !exact(response, ['status', 'runtimeProfile', 'revokedTokens']) ||
    response.status !== 'admin-setup-closed' ||
    response.runtimeProfile !== 'read_only' ||
    !Number.isSafeInteger(response.revokedTokens) ||
    response.revokedTokens < 0
  )
    fail('maintenance_response_invalid');
  return { revokedTokens: response.revokedTokens };
}

/**
 * An invocation whose request and response hold no secret: both go through 0600 files in the
 * state's asset directory, deleted afterwards. Returns the response document.
 */
async function invokeGuidedFileBased({ aws, functionArn, directory, event }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const payload = join(directory, `${event.action}.request.json`);
  const response = join(directory, `${event.action}.response.json`);
  try {
    await writeSetupState(payload, event);
    await writeSetupState(response, {});
    const metadata = await aws(
      'lambda',
      'invoke',
      { FunctionName: functionArn, InvocationType: 'RequestResponse', LogType: 'None' },
      { payload, response }
    );
    const value = await readSetupJson(response, { privateFile: true });
    if (metadata.FunctionError) throw new AwsSetupError(maintenanceFailureCode(value));
    if (metadata.StatusCode !== 200) fail('maintenance_invocation_failed');
    return value;
  } finally {
    for (const path of [payload, response])
      await unlink(path).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
  }
}

/** The idempotent `initialize-signing-keys`, by the file-based path (no secret in the response). */
export async function initializeGuidedSigningKeys({ aws, functionArn, directory }) {
  const value = await invokeGuidedFileBased({
    aws,
    functionArn,
    directory,
    event: { action: 'initialize-signing-keys', tenantId: PLATFORM_TENANT_ID },
  });
  return maintenanceReceipt(value, 'initialize-signing-keys', { tenantId: PLATFORM_TENANT_ID });
}

/**
 * The keys of `changed` in the job's `tenant-bootstrap` answer (src/maintenance/tenant-bootstrap.ts):
 * `settings` is the list of written setting names, every other key a boolean.
 */
export const TENANT_BOOTSTRAP_CHANGED_KEYS = Object.freeze([
  'phase',
  'signingKeys',
  'tenantSecrets',
  'settings',
  'loginClient',
  'approvedOrigin',
  'loginFlow',
  'signUpFlow',
  'regionShard',
]);

const TENANT_PHASES = ['bootstrapping', 'prepared', 'enabled'];
const TOKEN_FAMILY_ID = /^[A-Za-z0-9_-]{22}$/u;
const tenantResponseInvalid = () => {
  throw new AwsSetupError('aws_setup_guided_tenant_response_invalid');
};

/**
 * `tenant-status`: `{ phase, readiness }`, the phase `bootstrapping`, `prepared` or `enabled` and
 * the readiness `ready` or a readiness code. Before the first `tenant-bootstrap` (no phase row) the
 * job answers `bootstrapping` with `aws_tenant_bootstrap_incomplete`. Anything else is refused.
 */
export async function tenantStatus({ aws, functionArn, directory }) {
  const value = await invokeGuidedFileBased({
    aws,
    functionArn,
    directory,
    event: { action: 'tenant-status', tenantId: PLATFORM_TENANT_ID },
  });
  if (
    !exact(value, ['tenantId', 'phase', 'readiness']) ||
    value.tenantId !== PLATFORM_TENANT_ID ||
    !TENANT_PHASES.includes(value.phase) ||
    typeof value.readiness !== 'string' ||
    (value.readiness !== 'ready' && !TENANT_READINESS_CODE.test(value.readiness))
  )
    throw new AwsSetupError('aws_setup_guided_tenant_status_invalid');
  return { phase: value.phase, readiness: value.readiness };
}

/**
 * `tenant-bootstrap`: records the deployment (the layout's issuer and login origins and the token
 * family id, the same values the serving manifest's `oidc` block carries), then the tenant's
 * signing keys, settings, login client and approved origin, login Flow and region shard, then the
 * phase `prepared`. Idempotent in the job; another deployment is refused there
 * (`aws_tenant_layout_immutable`). The answer `{ tenantId, phase, changed }` is checked for its
 * shape; the caller asks tenantStatus for the phase.
 */
export async function invokeTenantBootstrap({
  aws,
  functionArn,
  directory,
  layout,
  tokenFamilyId,
}) {
  if (typeof tokenFamilyId !== 'string' || !TOKEN_FAMILY_ID.test(tokenFamilyId))
    throw new AwsSetupError('aws_setup_guided_tenant_token_family_invalid');
  const value = await invokeGuidedFileBased({
    aws,
    functionArn,
    directory,
    event: {
      action: 'tenant-bootstrap',
      tenantId: PLATFORM_TENANT_ID,
      layout: { issuerOrigin: layout.issuerOrigin, loginUiOrigin: layout.loginUiOrigin },
      tokenFamilyId,
    },
  });
  const changed = value?.changed;
  if (
    !exact(value, ['tenantId', 'phase', 'changed']) ||
    value.tenantId !== PLATFORM_TENANT_ID ||
    !['prepared', 'enabled'].includes(value.phase) ||
    !exact(changed, TENANT_BOOTSTRAP_CHANGED_KEYS) ||
    TENANT_BOOTSTRAP_CHANGED_KEYS.some(
      (key) => key !== 'settings' && typeof changed[key] !== 'boolean'
    ) ||
    !Array.isArray(changed.settings) ||
    changed.settings.some((item) => typeof item !== 'string')
  )
    tenantResponseInvalid();
}

/** `tenant-enable`: from `prepared` to `enabled` after a fresh readiness pass in the job. */
export async function invokeTenantEnable({ aws, functionArn, directory }) {
  const value = await invokeGuidedFileBased({
    aws,
    functionArn,
    directory,
    event: { action: 'tenant-enable', tenantId: PLATFORM_TENANT_ID },
  });
  if (
    !exact(value, ['tenantId', 'phase', 'changed']) ||
    value.tenantId !== PLATFORM_TENANT_ID ||
    value.phase !== 'enabled' ||
    typeof value.changed !== 'boolean'
  )
    tenantResponseInvalid();
}
