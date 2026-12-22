import { runSamlDrCoveredOperation } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { WorkerEntrypoint } from 'cloudflare:workers';
import {
  assertLoginMethodRemovalLeaseHeld,
  ensureActiveAccountPiiAnchorStatement,
  ensureDatabaseAdapter,
  isCanonicalAccountIdForUser,
  resolveAccountDataContext,
  resolveAuthCorePersistenceAdapterFromEnv,
  runTenantBackupCoveredEffect,
  type AuthAccountProvisioningResult,
  type AuthAccountProvisioningStatusResult,
  type AuthPasskeyRoutePublicationResult,
  type AuthDirectoryRoutePublicationResult,
  type AuthDidRoutePublicationResult,
  type AuthAccountEmailVerificationResult,
  type ExternalIdpRoutePublicationInput,
  type ExternalIdpRoutePublicationResult,
  type ExternalIdpRouteRemovalInput,
  type ExternalIdpRouteRemovalResult,
  type ExternalIdpRouteRemovalStatusInput,
  type ExternalIdpPiiSourceShard,
  type ExternalIdpPiiSourceShardListInput,
  type Env,
} from '@authrim/ar-lib-core';
import { AccountCreationOperationRepository } from './account-creation-operation';
import type { AccountDirectoryRpcProps } from './account-directory-entrypoint';
import { publishAccountExternalSubjectAddition } from './account-identifier-addition';
import {
  lookupWriteRouteOnFirstUse,
  type PasskeyRouteOutboxInput,
} from './passkey-route-publication';
import {
  assertNoOpenExternalIdentifierUnlink,
  boundedJson,
  jsonObject,
  logProvisioningFailure,
  provisionValidatedAccountWithDirectory,
  rethrowBackupMutationUnavailable,
  runGetAuthAccountProvisioningStatus,
  runPrepareAuthPasskeyRoute,
  runProvisionAuthAccount,
  runPublishAuthDidRoute,
  runPublishAuthDirectoryRoute,
  runPublishAuthPasskeyRoute,
  runVerifyAuthAccountEmail,
  validateProvisioningInput,
  validateProvisioningStatusInput,
  writeExternalIdentityAuthority,
} from './auth-account-provisioning-core';

export { writeExternalIdentityAuthority };

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;
const SAFE_FIELD = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const EXTERNAL_IDP_ROUTE_IDEMPOTENCY_KEY = /^auth-external-idp-route:[a-f0-9]{64}$/u;
const EXTERNAL_IDP_ROUTE_REMOVAL_IDEMPOTENCY_KEY = /^auth-external-idp-route-remove:[a-f0-9]{64}$/u;
const REMOVAL_LEASE_OWNER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const EXTERNAL_IDP_ROUTE_INPUT_KEYS = new Set([
  'schemaVersion',
  'operationId',
  'idempotencyKey',
  'tenantId',
  'accountId',
  'userId',
  'linkedIdentityId',
  'providerId',
  'providerUserId',
]);
const EXTERNAL_IDP_ROUTE_REMOVAL_STATUS_KEYS = new Set([
  'schemaVersion',
  'tenantId',
  'accountId',
  'userId',
  'operationId',
]);
const EXTERNAL_IDP_PII_SOURCE_LIST_KEYS = new Set(['schemaVersion', 'afterShardId', 'limit']);

export interface AuthAccountProvisioningRpcProps {
  caller: 'ar-auth';
  environmentId: string;
  audience: 'authrim-auth-account-provisioning-v1';
}

export interface ExternalIdpAccountProvisioningRpcProps {
  caller: 'ar-bridge';
  environmentId: string;
  audience: 'authrim-external-idp-account-provisioning-v1';
}

export interface SamlAccountProvisioningRpcProps {
  caller: 'ar-saml';
  environmentId: string;
  audience: 'authrim-saml-account-provisioning-v1';
}

interface ManagementInternalExports {
  AccountDirectoryEntrypoint(options: {
    props: AccountDirectoryRpcProps;
  }): NonNullable<Env['ACCOUNT_DIRECTORY']>;
}

function authorized(
  props:
    | AuthAccountProvisioningRpcProps
    | ExternalIdpAccountProvisioningRpcProps
    | SamlAccountProvisioningRpcProps,
  env: Env,
  options: { authOnly?: boolean } = {}
): string {
  const environmentId = env.AUTHRIM_ENVIRONMENT_NAME;
  if (
    !(
      (props?.caller === 'ar-auth' && props.audience === 'authrim-auth-account-provisioning-v1') ||
      (!options.authOnly &&
        props?.caller === 'ar-saml' &&
        props.audience === 'authrim-saml-account-provisioning-v1')
    ) ||
    typeof environmentId !== 'string' ||
    !SAFE_ID.test(environmentId) ||
    props.environmentId !== environmentId
  ) {
    throw new Error('auth_account_provisioning_rpc_caller_unauthorized');
  }
  return environmentId;
}

function authorizedExternalIdp(
  props:
    | AuthAccountProvisioningRpcProps
    | ExternalIdpAccountProvisioningRpcProps
    | SamlAccountProvisioningRpcProps,
  env: Env
): string {
  const environmentId = env.AUTHRIM_ENVIRONMENT_NAME;
  if (
    !(
      (props?.caller === 'ar-bridge' &&
        props.audience === 'authrim-external-idp-account-provisioning-v1') ||
      (props?.caller === 'ar-saml' && props.audience === 'authrim-saml-account-provisioning-v1')
    ) ||
    typeof environmentId !== 'string' ||
    !SAFE_ID.test(environmentId) ||
    props.environmentId !== environmentId
  ) {
    throw new Error('external_idp_account_provisioning_rpc_caller_unauthorized');
  }
  return environmentId;
}

function validateExternalIdpPiiSourceShardListInput(
  value: unknown
): ExternalIdpPiiSourceShardListInput {
  boundedJson(value);
  if (
    !jsonObject(value) ||
    Object.keys(value).length !== EXTERNAL_IDP_PII_SOURCE_LIST_KEYS.size ||
    Object.keys(value).some((key) => !EXTERNAL_IDP_PII_SOURCE_LIST_KEYS.has(key)) ||
    value.schemaVersion !== 1 ||
    (value.afterShardId !== null &&
      (typeof value.afterShardId !== 'string' || !SAFE_FIELD.test(value.afterShardId))) ||
    !Number.isSafeInteger(value.limit) ||
    (value.limit as number) < 1 ||
    (value.limit as number) > 100
  ) {
    throw new Error('external_idp_pii_source_list_input_invalid');
  }
  return value as unknown as ExternalIdpPiiSourceShardListInput;
}

function validateExternalIdpPiiSourceShards(value: unknown): ExternalIdpPiiSourceShard[] {
  if (!Array.isArray(value) || value.length > 100) {
    throw new Error('external_idp_pii_source_list_response_invalid');
  }
  const seen = new Set<string>();
  return value.map((candidate) => {
    if (
      !jsonObject(candidate) ||
      Object.keys(candidate).length !== 5 ||
      candidate.dataRole !== 'tenant_pii' ||
      typeof candidate.shardId !== 'string' ||
      !SAFE_FIELD.test(candidate.shardId) ||
      seen.has(candidate.shardId) ||
      typeof candidate.bindingRef !== 'string' ||
      !/^[A-Z][A-Z0-9_]{0,127}$/u.test(candidate.bindingRef) ||
      typeof candidate.residencyPartition !== 'string' ||
      !SAFE_FIELD.test(candidate.residencyPartition) ||
      !Number.isSafeInteger(candidate.routeGeneration) ||
      (candidate.routeGeneration as number) < 1
    ) {
      throw new Error('external_idp_pii_source_list_response_invalid');
    }
    seen.add(candidate.shardId);
    return {
      shardId: candidate.shardId,
      bindingRef: candidate.bindingRef,
      residencyPartition: candidate.residencyPartition,
      routeGeneration: candidate.routeGeneration as number,
    };
  });
}

function validateExternalIdpRouteInput(value: unknown): ExternalIdpRoutePublicationInput {
  boundedJson(value);
  if (
    !jsonObject(value) ||
    Object.keys(value).length !== EXTERNAL_IDP_ROUTE_INPUT_KEYS.size ||
    Object.keys(value).some((key) => !EXTERNAL_IDP_ROUTE_INPUT_KEYS.has(key)) ||
    value.schemaVersion !== 1 ||
    typeof value.operationId !== 'string' ||
    !SAFE_ID.test(value.operationId) ||
    typeof value.idempotencyKey !== 'string' ||
    !EXTERNAL_IDP_ROUTE_IDEMPOTENCY_KEY.test(value.idempotencyKey) ||
    typeof value.tenantId !== 'string' ||
    !SAFE_ID.test(value.tenantId) ||
    !isCanonicalAccountIdForUser(value.accountId, value.userId) ||
    typeof value.linkedIdentityId !== 'string' ||
    !SAFE_ID.test(value.linkedIdentityId) ||
    typeof value.providerId !== 'string' ||
    !SAFE_ID.test(value.providerId) ||
    typeof value.providerUserId !== 'string' ||
    value.providerUserId.length < 1 ||
    value.providerUserId.length > 2048
  ) {
    throw new Error('external_idp_route_input_invalid');
  }
  return value as unknown as ExternalIdpRoutePublicationInput;
}

function validateExternalIdpRouteRemovalInput(value: unknown): ExternalIdpRouteRemovalInput {
  boundedJson(value);
  const keys = jsonObject(value)
    ? Object.keys(value).filter(
        (key) => key !== 'removalLeaseOwner' && key !== 'restrictedAccountAllowed'
      )
    : [];
  if (
    !jsonObject(value) ||
    keys.length !== EXTERNAL_IDP_ROUTE_INPUT_KEYS.size ||
    keys.some((key) => !EXTERNAL_IDP_ROUTE_INPUT_KEYS.has(key)) ||
    (value.removalLeaseOwner !== undefined &&
      (typeof value.removalLeaseOwner !== 'string' ||
        !REMOVAL_LEASE_OWNER.test(value.removalLeaseOwner))) ||
    (value.restrictedAccountAllowed !== undefined && value.restrictedAccountAllowed !== true) ||
    value.schemaVersion !== 1 ||
    typeof value.operationId !== 'string' ||
    !SAFE_ID.test(value.operationId) ||
    typeof value.idempotencyKey !== 'string' ||
    !EXTERNAL_IDP_ROUTE_REMOVAL_IDEMPOTENCY_KEY.test(value.idempotencyKey) ||
    typeof value.tenantId !== 'string' ||
    !SAFE_ID.test(value.tenantId) ||
    !isCanonicalAccountIdForUser(value.accountId, value.userId) ||
    typeof value.linkedIdentityId !== 'string' ||
    !SAFE_ID.test(value.linkedIdentityId) ||
    typeof value.providerId !== 'string' ||
    !SAFE_ID.test(value.providerId) ||
    typeof value.providerUserId !== 'string' ||
    value.providerUserId.length < 1 ||
    value.providerUserId.length > 2048
  ) {
    throw new Error('external_idp_route_removal_input_invalid');
  }
  return value as unknown as ExternalIdpRouteRemovalInput;
}

function validateExternalIdpRouteRemovalStatusInput(
  value: unknown
): ExternalIdpRouteRemovalStatusInput {
  boundedJson(value);
  const keys = jsonObject(value)
    ? Object.keys(value).filter((key) => key !== 'restrictedAccountAllowed')
    : [];
  if (
    !jsonObject(value) ||
    keys.length !== EXTERNAL_IDP_ROUTE_REMOVAL_STATUS_KEYS.size ||
    keys.some((key) => !EXTERNAL_IDP_ROUTE_REMOVAL_STATUS_KEYS.has(key)) ||
    (value.restrictedAccountAllowed !== undefined && value.restrictedAccountAllowed !== true) ||
    value.schemaVersion !== 1 ||
    typeof value.tenantId !== 'string' ||
    !SAFE_ID.test(value.tenantId) ||
    !isCanonicalAccountIdForUser(value.accountId, value.userId) ||
    typeof value.operationId !== 'string' ||
    !SAFE_ID.test(value.operationId)
  ) {
    throw new Error('external_idp_route_removal_status_input_invalid');
  }
  return value as unknown as ExternalIdpRouteRemovalStatusInput;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function internalDirectoryBinding(
  context: { exports?: Partial<ManagementInternalExports> },
  environmentId: string
): NonNullable<Env['ACCOUNT_DIRECTORY']> {
  const exports = context.exports;
  if (typeof exports?.AccountDirectoryEntrypoint !== 'function') {
    throw new Error('auth_account_provisioning_directory_unavailable');
  }
  return exports.AccountDirectoryEntrypoint({
    props: {
      caller: 'ar-management',
      environmentId,
      audience: 'authrim-account-directory-v1',
    },
  });
}

export class AuthAccountProvisioningEntrypoint extends WorkerEntrypoint<
  Env,
  | AuthAccountProvisioningRpcProps
  | ExternalIdpAccountProvisioningRpcProps
  | SamlAccountProvisioningRpcProps
> {
  async listExternalIdpPiiSourceShards(input: unknown): Promise<ExternalIdpPiiSourceShard[]> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#listExternalIdpPiiSourceShards(input, env)
    );
  }

  async #listExternalIdpPiiSourceShards(
    input: unknown,
    env: Env
  ): Promise<ExternalIdpPiiSourceShard[]> {
    try {
      authorizedExternalIdp(this.ctx.props, env);
      const validated = validateExternalIdpPiiSourceShardListInput(input);
      if (!env.CONTROL) throw new Error('external_idp_pii_source_list_control_unavailable');
      return validateExternalIdpPiiSourceShards(
        await env.CONTROL.listAccountRouteSourceShards({
          dataRole: 'tenant_pii',
          afterShardId: validated.afterShardId,
          limit: validated.limit,
        })
      );
    } catch (error) {
      if (
        error instanceof Error &&
        /^(external_idp_(account_provisioning_rpc_caller_unauthorized|pii_source_list_(input_invalid|response_invalid|control_unavailable)))$/u.test(
          error.message
        )
      ) {
        throw new Error(error.message);
      }
      throw new Error('external_idp_pii_source_list_internal_error');
    }
  }

  async getExternalIdpRouteRemovalStatus(input: unknown): Promise<ExternalIdpRouteRemovalResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#getExternalIdpRouteRemovalStatus(input, env)
    );
  }

  async #getExternalIdpRouteRemovalStatus(
    input: unknown,
    env: Env
  ): Promise<ExternalIdpRouteRemovalResult> {
    try {
      authorizedExternalIdp(this.ctx.props, env);
      const validated = validateExternalIdpRouteRemovalStatusInput(input);
      const context = await resolveAccountDataContext(env, {
        tenantId: validated.tenantId,
        accountId: validated.accountId,
        ...(validated.restrictedAccountAllowed ? { acceptLifecycle: 'restricted' as const } : {}),
      });
      if (context.accountId !== validated.accountId || context.legacyUserId !== validated.userId) {
        throw new Error('external_idp_route_removal_status_account_mismatch');
      }
      const tenantPii = ensureDatabaseAdapter(
        context.piiDb,
        'external-idp-route-removal-status-pii'
      );
      const operation = await tenantPii.queryOne<{
        account_id: string;
        user_id: string;
        state: string;
      }>(
        `SELECT account_id, user_id, state FROM pii_identity_operations
          WHERE operation_id = ? AND operation_kind = 'external_unlink'`,
        [validated.operationId],
        { consistencyClass: 'primary_required' }
      );
      if (!operation) throw new Error('external_idp_route_removal_status_not_found');
      if (
        operation.account_id !== validated.accountId ||
        operation.user_id !== validated.userId ||
        !['pending', 'directory_pending', 'completed', 'blocked'].includes(operation.state)
      ) {
        throw new Error('external_idp_route_removal_status_conflict');
      }
      if (operation.state === 'blocked') {
        throw new Error('external_idp_route_removal_status_blocked');
      }
      return {
        status: operation.state === 'completed' ? 201 : 202,
        operationId: validated.operationId,
        accountId: validated.accountId,
      };
    } catch (error) {
      if (
        error instanceof Error &&
        /^(external_idp_(account_provisioning_rpc_caller_unauthorized|route_removal_status_(input_invalid|account_mismatch|not_found|conflict|blocked)))$/u.test(
          error.message
        )
      ) {
        throw new Error(error.message);
      }
      throw new Error('external_idp_route_removal_status_internal_error');
    }
  }

  async removeExternalIdpRoute(input: unknown): Promise<ExternalIdpRouteRemovalResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#removeExternalIdpRoute(input, env)
    );
  }

  async #removeExternalIdpRoute(input: unknown, env: Env): Promise<ExternalIdpRouteRemovalResult> {
    try {
      authorizedExternalIdp(this.ctx.props, env);
      const validated = validateExternalIdpRouteRemovalInput(input);
      return await runTenantBackupCoveredEffect(env, { tenantId: validated.tenantId }, async () => {
        const context = await resolveAccountDataContext(env, {
          tenantId: validated.tenantId,
          accountId: validated.accountId,
          ...(validated.restrictedAccountAllowed ? { acceptLifecycle: 'restricted' as const } : {}),
        });
        if (
          context.accountId !== validated.accountId ||
          context.legacyUserId !== validated.userId
        ) {
          throw new Error('external_idp_route_removal_account_mismatch');
        }
        const tenantPii = ensureDatabaseAdapter(context.piiDb, 'external-idp-route-removal-pii');
        const [issuerDigest, subjectDigest] = await Promise.all([
          sha256Hex(validated.providerId),
          sha256Hex(validated.providerUserId),
        ]);
        const routeProjectionJson = JSON.stringify(context.membership.routeProjection);
        const existing = await tenantPii.queryOne<{
          operation_id: string;
          account_id: string;
          user_id: string;
          issuer_sha256: string;
          subject_sha256: string;
          route_projection_json: string;
          state: string;
        }>(
          `SELECT operation_id, account_id, user_id, issuer_sha256, subject_sha256,
                projections_json AS route_projection_json, state
           FROM pii_identity_operations
          WHERE operation_id = ? AND operation_kind = 'external_unlink'`,
          [validated.operationId],
          { consistencyClass: 'primary_required' }
        );
        if (
          existing &&
          (existing.account_id !== validated.accountId ||
            existing.user_id !== validated.userId ||
            existing.issuer_sha256 !== issuerDigest ||
            existing.subject_sha256 !== subjectDigest ||
            existing.route_projection_json !== routeProjectionJson ||
            !['pending', 'directory_pending', 'completed'].includes(existing.state))
        ) {
          throw new Error('external_idp_route_removal_operation_conflict');
        }
        if (!existing) {
          const authority = await tenantPii.queryOne<{
            id: string;
            user_id: string;
            provider_id: string;
            provider_user_id: string;
            provisioning_state: string;
          }>(
            `SELECT id, user_id, provider_id, provider_user_id, provisioning_state
             FROM linked_identities
            WHERE id = ? AND tenant_id = ? AND user_id = ?`,
            [validated.linkedIdentityId, validated.tenantId, validated.userId],
            { consistencyClass: 'primary_required' }
          );
          if (
            !authority ||
            authority.id !== validated.linkedIdentityId ||
            authority.user_id !== validated.userId ||
            authority.provider_id !== validated.providerId ||
            authority.provider_user_id !== validated.providerUserId ||
            authority.provisioning_state !== 'active'
          ) {
            throw new Error('external_idp_route_removal_authority_not_found');
          }
          if (validated.removalLeaseOwner) {
            await assertLoginMethodRemovalLeaseHeld(
              env,
              validated.tenantId,
              validated.userId,
              validated.removalLeaseOwner
            );
          }
          const now = Math.floor(Date.now() / 1000);
          const results = await tenantPii.batch([
            ensureActiveAccountPiiAnchorStatement({
              tenantId: validated.tenantId,
              userId: validated.userId,
            }),
            {
              sql: `INSERT INTO pii_identity_operations (
               operation_id, tenant_id, operation_kind, account_id, user_id, state,
               issuer_sha256, subject_sha256, raw_payload_json, projections_json,
               attempt_count, fencing_token, created_at, updated_at
             ) VALUES (
               ?, ?, 'external_unlink', ?, ?, 'pending', ?, ?, ?, ?, 0,
               COALESCE((
                 SELECT MAX(fencing_token) FROM pii_identity_operations
                  WHERE tenant_id = ? AND account_id = ? AND operation_kind = 'external_unlink'
               ), 0) + 1,
               ?, ?
             )`,
              params: [
                validated.operationId,
                validated.tenantId,
                validated.accountId,
                validated.userId,
                issuerDigest,
                subjectDigest,
                JSON.stringify({
                  issuer: validated.providerId,
                  subject: validated.providerUserId,
                }),
                routeProjectionJson,
                validated.tenantId,
                validated.accountId,
                now,
                now,
              ],
            },
            {
              sql: `DELETE FROM linked_identities
                   WHERE id = ? AND tenant_id = ? AND user_id = ?
                     AND provider_id = ? AND provider_user_id = ?
                     AND provisioning_state = 'active'`,
              params: [
                validated.linkedIdentityId,
                validated.tenantId,
                validated.userId,
                validated.providerId,
                validated.providerUserId,
              ],
            },
          ]);
          if (results[1]?.rowsAffected !== 1 || results[2]?.rowsAffected !== 1) {
            throw new Error('external_idp_route_removal_write_conflict');
          }
        }
        const reflected = await tenantPii.queryOne<{
          state: string;
          account_id: string;
          user_id: string;
        }>(
          `SELECT state, account_id, user_id FROM pii_identity_operations
          WHERE operation_id = ? AND operation_kind = 'external_unlink'`,
          [validated.operationId],
          { consistencyClass: 'primary_required' }
        );
        const remaining = await tenantPii.queryOne<{ id: string }>(
          'SELECT id FROM linked_identities WHERE id = ? AND tenant_id = ? AND user_id = ?',
          [validated.linkedIdentityId, validated.tenantId, validated.userId],
          { consistencyClass: 'primary_required' }
        );
        if (
          !reflected ||
          reflected.account_id !== validated.accountId ||
          reflected.user_id !== validated.userId ||
          !['pending', 'directory_pending', 'completed'].includes(reflected.state) ||
          remaining
        ) {
          throw new Error('external_idp_route_removal_reflection_conflict');
        }
        return {
          status: reflected.state === 'completed' ? 201 : 202,
          operationId: validated.operationId,
          accountId: validated.accountId,
        };
      });
    } catch (error) {
      rethrowBackupMutationUnavailable(error);
      if (
        error instanceof Error &&
        /^(login_method_removal_in_progress|external_idp_(account_provisioning_rpc_caller_unauthorized|route_removal_(input_invalid|account_mismatch|operation_conflict|authority_not_found|write_conflict|reflection_conflict)))$/u.test(
          error.message
        )
      ) {
        throw new Error(error.message);
      }
      throw new Error('external_idp_route_removal_internal_error');
    }
  }

  async publishExternalIdpRoute(input: unknown): Promise<ExternalIdpRoutePublicationResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#publishExternalIdpRoute(input, env)
    );
  }

  async #publishExternalIdpRoute(
    input: unknown,
    env: Env
  ): Promise<ExternalIdpRoutePublicationResult> {
    try {
      const environmentId = authorizedExternalIdp(this.ctx.props, env);
      const validated = validateExternalIdpRouteInput(input);
      const context = await resolveAccountDataContext(env, {
        tenantId: validated.tenantId,
        accountId: validated.accountId,
      });
      if (context.accountId !== validated.accountId || context.legacyUserId !== validated.userId) {
        throw new Error('external_idp_route_account_mismatch');
      }
      const tenantCoreUsers = ensureDatabaseAdapter(
        context.coreDb,
        'external-idp-route-tenant-core-users'
      );
      const tenantPii = ensureDatabaseAdapter(context.piiDb, 'external-idp-route-tenant-pii');
      const identity = await tenantPii.queryOne<{
        id: string;
        user_id: string;
        provider_id: string;
        provider_user_id: string;
        provisioning_state: string;
      }>(
        `SELECT id, user_id, provider_id, provider_user_id, provisioning_state
           FROM linked_identities
          WHERE id = ? AND tenant_id = ? AND user_id = ?`,
        [validated.linkedIdentityId, validated.tenantId, validated.userId],
        { consistencyClass: 'primary_required' }
      );
      if (
        !identity ||
        identity.id !== validated.linkedIdentityId ||
        identity.user_id !== validated.userId ||
        identity.provider_id !== validated.providerId ||
        identity.provider_user_id !== validated.providerUserId ||
        identity.provisioning_state !== 'active'
      ) {
        throw new Error('external_idp_route_authority_not_found');
      }
      await assertNoOpenExternalIdentifierUnlink(tenantPii, {
        tenantId: validated.tenantId,
        accountId: validated.accountId,
        issuer: validated.providerId,
        subject: validated.providerUserId,
      });
      const result = await publishAccountExternalSubjectAddition(
        env,
        {
          operationId: validated.operationId,
          idempotencyKey: validated.idempotencyKey,
          tenantId: validated.tenantId,
          accountId: validated.accountId,
          externalSubject: {
            issuer: validated.providerId,
            subject: validated.providerUserId,
          },
          routeProjection: context.membership.routeProjection,
        },
        {
          tenantCoreUsers,
          lookupForBucket: lookupWriteRouteOnFirstUse(env),
          directory: internalDirectoryBinding(this.ctx, environmentId),
        }
      );
      return {
        status: result.status,
        operationId: result.operationId,
        accountId: result.accountId,
      };
    } catch (error) {
      rethrowBackupMutationUnavailable(error);
      if (
        error instanceof Error &&
        /^(external_idp_(account_provisioning_rpc_caller_unauthorized|route_(input_invalid|account_mismatch|authority_not_found))|account_identifier_addition_[a-z0-9_]+|directory_[a-z0-9_]+)$/u.test(
          error.message
        )
      ) {
        throw new Error(error.message);
      }
      throw new Error('external_idp_route_internal_error');
    }
  }

  async publishAuthPasskeyRoute(input: unknown): Promise<AuthPasskeyRoutePublicationResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#publishAuthPasskeyRoute(input, env)
    );
  }

  async #publishAuthPasskeyRoute(
    input: unknown,
    env: Env
  ): Promise<AuthPasskeyRoutePublicationResult> {
    let environmentId = '';
    return runPublishAuthPasskeyRoute(
      env,
      () => internalDirectoryBinding(this.ctx, environmentId),
      input,
      () => {
        environmentId = authorized(this.ctx.props, env);
      }
    );
  }

  async prepareAuthPasskeyRoute(input: unknown): Promise<PasskeyRouteOutboxInput> {
    return runPrepareAuthPasskeyRoute(this.env, input, () => {
      authorized(this.ctx.props, this.env);
    });
  }

  async publishAuthDirectoryRoute(input: unknown): Promise<AuthDirectoryRoutePublicationResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#publishAuthDirectoryRoute(input, env)
    );
  }

  async #publishAuthDirectoryRoute(
    input: unknown,
    env: Env
  ): Promise<AuthDirectoryRoutePublicationResult> {
    let environmentId = '';
    return runPublishAuthDirectoryRoute(
      env,
      () => internalDirectoryBinding(this.ctx, environmentId),
      input,
      () => {
        environmentId = authorized(this.ctx.props, env);
      }
    );
  }

  async publishAuthDidRoute(input: unknown): Promise<AuthDidRoutePublicationResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#publishAuthDidRoute(input, env)
    );
  }

  async #publishAuthDidRoute(input: unknown, env: Env): Promise<AuthDidRoutePublicationResult> {
    let environmentId = '';
    return runPublishAuthDidRoute(
      env,
      () => internalDirectoryBinding(this.ctx, environmentId),
      input,
      () => {
        environmentId = authorized(this.ctx.props, env, { authOnly: true });
      }
    );
  }

  async verifyAuthAccountEmail(input: unknown): Promise<AuthAccountEmailVerificationResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#verifyAuthAccountEmail(input, env)
    );
  }

  async #verifyAuthAccountEmail(
    input: unknown,
    env: Env
  ): Promise<AuthAccountEmailVerificationResult> {
    let environmentId = '';
    return runVerifyAuthAccountEmail(
      env,
      () => internalDirectoryBinding(this.ctx, environmentId),
      input,
      () => {
        environmentId = authorized(this.ctx.props, env, { authOnly: true });
      }
    );
  }

  async getAuthAccountProvisioningStatus(
    input: unknown
  ): Promise<AuthAccountProvisioningStatusResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#getAuthAccountProvisioningStatus(input, env)
    );
  }

  async #getAuthAccountProvisioningStatus(
    input: unknown,
    env: Env
  ): Promise<AuthAccountProvisioningStatusResult> {
    return runGetAuthAccountProvisioningStatus(env, input, () => {
      authorized(this.ctx.props, env);
    });
  }

  async provisionAuthAccount(input: unknown): Promise<AuthAccountProvisioningResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#provisionAuthAccount(input, env)
    );
  }

  async #provisionAuthAccount(input: unknown, env: Env): Promise<AuthAccountProvisioningResult> {
    let environmentId = '';
    return runProvisionAuthAccount(
      env,
      () => internalDirectoryBinding(this.ctx, environmentId),
      input,
      () => {
        environmentId = authorized(this.ctx.props, env);
      }
    );
  }

  async provisionExternalIdpAccount(input: unknown): Promise<AuthAccountProvisioningResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#provisionExternalIdpAccount(input, env)
    );
  }

  async #provisionExternalIdpAccount(
    input: unknown,
    env: Env
  ): Promise<AuthAccountProvisioningResult> {
    try {
      const environmentId = authorizedExternalIdp(this.ctx.props, env);
      const validated = validateProvisioningInput(input);
      if (validated.flow !== 'external_idp' || !validated.externalIdentity) {
        throw new Error('external_idp_account_provisioning_input_invalid');
      }
      return await provisionValidatedAccountWithDirectory(
        env,
        internalDirectoryBinding(this.ctx, environmentId),
        validated
      );
    } catch (error) {
      logProvisioningFailure(error);
      rethrowBackupMutationUnavailable(error);
      if (
        error instanceof Error &&
        /^(external_idp_account_provisioning_(rpc_caller_unauthorized|input_invalid)|auth_account_provisioning_(input_invalid|input_too_large|runtime_user_invalid|directory_unavailable)|account_creation_operation_(blocked|canceled)|account_creation_(previous_account_deleting|generations_exhausted)|external_idp_identity_authority_conflict)$/u.test(
          error.message
        )
      ) {
        throw new Error(error.message);
      }
      throw new Error('external_idp_account_provisioning_internal_error');
    }
  }

  async getExternalIdpAccountProvisioningStatus(
    input: unknown
  ): Promise<AuthAccountProvisioningStatusResult> {
    return runSamlDrCoveredOperation(this.env, this.ctx, async (env) =>
      this.#getExternalIdpAccountProvisioningStatus(input, env)
    );
  }

  async #getExternalIdpAccountProvisioningStatus(
    input: unknown,
    env: Env
  ): Promise<AuthAccountProvisioningStatusResult> {
    try {
      authorizedExternalIdp(this.ctx.props, env);
      const validated = validateProvisioningStatusInput(input);
      if (validated.flow !== 'external_idp') {
        throw new Error('external_idp_account_provisioning_status_input_invalid');
      }
      const operationAdapter = await resolveAuthCorePersistenceAdapterFromEnv(
        env,
        'external-idp-account-provisioning-status',
        { tenantId: validated.tenantId }
      );
      const operation = await new AccountCreationOperationRepository(operationAdapter).findForActor(
        {
          tenantId: validated.tenantId,
          actorId: 'auth:external_idp',
          operationId: validated.operationId,
        }
      );
      if (!operation) throw new Error('external_idp_account_provisioning_status_not_found');
      return {
        status:
          operation.status === 'succeeded'
            ? 'ready'
            : operation.status === 'blocked' || operation.status === 'canceled'
              ? 'failed'
              : 'pending',
        operationId: operation.operationId,
        accountId: operation.accountId,
        userId: operation.userId,
      };
    } catch (error) {
      if (
        error instanceof Error &&
        /^(external_idp_account_provisioning_(rpc_caller_unauthorized|status_input_invalid|status_not_found))$/u.test(
          error.message
        )
      ) {
        throw new Error(error.message);
      }
      throw new Error('external_idp_account_provisioning_internal_error');
    }
  }
}
