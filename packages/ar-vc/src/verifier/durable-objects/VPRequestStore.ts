import {
  initializeCredentialStoreSchema,
  VP_INITIAL_SCHEMA,
  VP_PRIMARY_KEY_MIGRATION,
} from '../../common/primary-key-schema.js';
/** Region-sharded SQLite coordinator for OpenID4VP request state. */

import { DurableObject } from 'cloudflare:workers';
import type { SqlStorageValue } from '@cloudflare/workers-types';
import { createLogger } from '@authrim/ar-lib-core';
import type { Env, VPRequestState } from '../../types';
import {
  AdminVPRequestTable,
  type AdminVPMode,
  type AdminVPRequestInput,
  type AdminVPResult,
  type AdminVPStatus,
  type ReserveAdminVPResult,
} from '../admin/admin-vp-request-store';
import {
  HaipLoginRequestTable,
  type HaipLoginRequestInput,
  type HaipLoginResult,
  type HaipLoginStatus,
  type ReserveHaipLoginResult,
} from '../haip-login/haip-login-request-store';

const log = createLogger().module('VC-VP-COORDINATOR');
const DEFAULT_LEASE_MS = 60_000;
const RETENTION_MS = 24 * 60 * 60 * 1000;

interface VPRequestRow {
  [key: string]: SqlStorageValue;
  id: string;
  tenant_id: string;
  client_id: string;
  user_id: string | null;
  credential_profile_id: string | null;
  credential_profile_version_id: string | null;
  verification_flow_version_id: string | null;
  verification_mapping_version_id: string | null;
  verification_mapping_snapshot_hash: string | null;
  maximum_attribute_age_seconds: number | null;
  nonce: string;
  status_token_hash: string;
  presentation_definition_json: string | null;
  dcql_query_json: string | null;
  response_uri: string;
  response_mode: 'direct_post' | 'direct_post.jwt';
  status: VPRequestState['status'];
  response_fingerprint: string | null;
  reservation_id: string | null;
  lease_expires_at: number | null;
  verified_claim_names_json: string | null;
  error_code: string | null;
  error_description: string | null;
  created_at: number;
  expires_at: number;
  signed_request_object: string | null;
  request_object_payload_json: string | null;
  encryption_private_jwk_json: string | null;
  encryption_key_id: string | null;
}

export type ReserveVPResponseResult =
  | { reserved: true; reservationId: string; request: VPRequestState }
  | { reserved: false; reason: 'not_found' | 'expired' | 'replayed' | 'unavailable' };

function required(value: string, field: string): string {
  const normalized = value?.trim();
  if (!normalized) throw new Error(`vp_missing_${field}`);
  return normalized;
}

function parseJsonObject(value: string | null): object | undefined {
  return value ? (JSON.parse(value) as object) : undefined;
}

function requestFromRow(row: VPRequestRow): VPRequestState {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    clientId: row.client_id,
    userId: row.user_id ?? undefined,
    credentialProfileId: row.credential_profile_id ?? undefined,
    credentialProfileVersionId: row.credential_profile_version_id ?? undefined,
    verificationFlowVersionId: row.verification_flow_version_id ?? undefined,
    verificationMappingVersionId: row.verification_mapping_version_id ?? undefined,
    verificationMappingSnapshotHash: row.verification_mapping_snapshot_hash ?? undefined,
    maximumAttributeAgeSeconds: row.maximum_attribute_age_seconds ?? undefined,
    nonce: row.nonce,
    state: row.id,
    presentationDefinition: parseJsonObject(row.presentation_definition_json),
    dcqlQuery: parseJsonObject(row.dcql_query_json) as VPRequestState['dcqlQuery'],
    responseUri: row.response_uri,
    responseMode: row.response_mode,
    signedRequestObject: row.signed_request_object ?? undefined,
    requestObjectPayload: parseJsonObject(row.request_object_payload_json ?? null) as
      | Record<string, unknown>
      | undefined,
    encryptionPrivateJwk: parseJsonObject(row.encryption_private_jwk_json ?? null) as
      | Record<string, unknown>
      | undefined,
    encryptionKeyId: row.encryption_key_id ?? undefined,
    status: row.status,
    verifiedClaimNames: row.verified_claim_names_json
      ? (JSON.parse(row.verified_claim_names_json) as string[])
      : undefined,
    errorCode: row.error_code ?? undefined,
    errorDescription: row.error_description ?? undefined,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export function extractRequestedClaimNames(row: VPRequestRow): Set<string> {
  const names = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value)) names.add(value);
  };
  const dcql = parseJsonObject(row.dcql_query_json) as
    | {
        credentials?: Array<{ format?: unknown; claims?: Array<{ path?: unknown[] }> }>;
      }
    | undefined;
  for (const credential of dcql?.credentials ?? []) {
    const isMdoc = credential.format === 'mso_mdoc';
    if (isMdoc) {
      const elementNamespaces = new Map<string, Set<string>>();
      for (const claim of credential.claims ?? []) {
        const ns = claim.path?.[0];
        const elem = claim.path?.[1];
        if (typeof ns === 'string' && typeof elem === 'string') {
          let nsSet = elementNamespaces.get(elem);
          if (!nsSet) {
            nsSet = new Set<string>();
            elementNamespaces.set(elem, nsSet);
          }
          nsSet.add(ns);
        }
      }
      for (const claim of credential.claims ?? []) {
        const ns = claim.path?.[0];
        const elem = claim.path?.[1];
        if (typeof ns === 'string' && typeof elem === 'string') {
          add((elementNamespaces.get(elem)?.size ?? 0) > 1 ? `${ns}.${elem}` : elem);
        }
      }
    } else {
      for (const claim of credential.claims ?? []) {
        add(claim.path?.[0]);
      }
    }
  }
  const definition = parseJsonObject(row.presentation_definition_json) as
    | {
        input_descriptors?: Array<{ constraints?: { fields?: Array<{ path?: string[] }> } }>;
      }
    | undefined;
  for (const descriptor of definition?.input_descriptors ?? []) {
    for (const field of descriptor.constraints?.fields ?? []) {
      for (const path of field.path ?? []) {
        const bracket = path.match(/\[['"]([^'"]+)['"]\]$/u)?.[1];
        const dotted = path.match(/\.([A-Za-z0-9_:-]+)$/u)?.[1];
        add(bracket ?? dotted);
      }
    }
  }
  // Do not truncate before intersecting in minimizeVerifiedClaimNames (which caps output at 64).
  return names;
}

function minimizeVerifiedClaimNames(
  claimNames: string[] | undefined,
  allowedClaimNames: Set<string>
): string[] | undefined {
  if (!claimNames) return undefined;
  const minimized: string[] = [];
  for (const name of claimNames.slice(0, 64)) {
    if (!allowedClaimNames.has(name)) continue;
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(name)) continue;
    if (!minimized.includes(name)) minimized.push(name);
  }
  return minimized.length > 0 ? minimized : undefined;
}

export class VPRequestStoreV2 extends DurableObject<Env> {
  private readonly admin: AdminVPRequestTable;
  private readonly haipLogin: HaipLoginRequestTable;

  constructor(ctx: DurableObjectState, env?: Env) {
    super(ctx, env ?? ({} as Env));
    this.admin = new AdminVPRequestTable(ctx.storage.sql);
    this.haipLogin = new HaipLoginRequestTable(ctx.storage.sql);
    void ctx.blockConcurrencyWhile(async () => {
      this.initializeSchema();
    });
  }

  private initializeSchema(): void {
    initializeCredentialStoreSchema(this.ctx.storage, VP_INITIAL_SCHEMA, VP_PRIMARY_KEY_MIGRATION, [
      'vp_requests',
    ]);
    this.ensureHaipColumns();
    this.admin.initialize();
    this.haipLogin.initialize();
  }

  private ensureHaipColumns(): void {
    const existing = new Set(
      this.ctx.storage.sql
        .exec<{ name: string }>('PRAGMA table_info(vp_requests)')
        .toArray()
        .map((col) => col.name)
    );
    const additions: Array<[string, string]> = [
      ['signed_request_object', 'TEXT'],
      ['request_object_payload_json', 'TEXT'],
      ['encryption_private_jwk_json', 'TEXT'],
      ['encryption_key_id', 'TEXT'],
    ];
    for (const [name, type] of additions) {
      if (!existing.has(name)) {
        this.ctx.storage.sql.exec(`ALTER TABLE vp_requests ADD COLUMN ${name} ${type}`);
      }
    }
  }

  // ---- Administrator presentations (second factor of an admin step-up) ----

  createAdminRequestRpc(input: AdminVPRequestInput): void {
    this.admin.create(input);
    this.scheduleAlarm(input.expiresAt);
  }

  getAdminRequestObjectRpc(input: { id: string; tenantId: string; now: number }): string | null {
    return this.admin.requestObject(input.id, input.tenantId, input.now);
  }

  reserveAdminResponseRpc(input: {
    id: string;
    tenantId: string;
    responseFingerprint: string;
    now: number;
    mode?: AdminVPMode;
  }): ReserveAdminVPResult {
    return this.admin.reserve(
      input.id,
      input.tenantId,
      input.responseFingerprint,
      input.now,
      input.mode ?? 'direct_post'
    );
  }

  completeAdminResponseRpc(input: {
    id: string;
    tenantId: string;
    reservationId: string;
    holderJkt: string;
    credentialId: string;
    now: number;
  }): boolean {
    return this.admin.complete(
      input.id,
      input.tenantId,
      input.reservationId,
      { holderJkt: input.holderJkt, credentialId: input.credentialId },
      input.now
    );
  }

  failAdminResponseRpc(input: {
    id: string;
    tenantId: string;
    reservationId: string;
    errorCode: string;
  }): boolean {
    return this.admin.fail(input.id, input.tenantId, input.reservationId, input.errorCode);
  }

  releaseAdminResponseRpc(input: {
    id: string;
    tenantId: string;
    reservationId: string;
    now: number;
  }): boolean {
    return this.admin.release(input.id, input.tenantId, input.reservationId, input.now);
  }

  getAdminStatusRpc(input: {
    id: string;
    tenantId: string;
    adminUserId: string;
    sessionId: string;
    now: number;
  }): { status: AdminVPStatus; expiresAt: number; errorCode?: string } | null {
    return this.admin.status(
      input.id,
      input.tenantId,
      input.adminUserId,
      input.sessionId,
      input.now
    );
  }

  consumeAdminResultRpc(input: {
    id: string;
    tenantId: string;
    adminUserId: string;
    sessionId: string;
    now: number;
  }): AdminVPResult | null {
    return this.admin.consume(
      input.id,
      input.tenantId,
      input.adminUserId,
      input.sessionId,
      input.now
    );
  }

  // ---- Login by a HAIP presentation (administrator sign-in) ----

  createHaipLoginRequestRpc(input: HaipLoginRequestInput): void {
    this.haipLogin.create(input);
    this.scheduleAlarm(input.expiresAt);
  }

  getHaipLoginRequestObjectRpc(input: {
    id: string;
    tenantId: string;
    now: number;
  }): string | null {
    return this.haipLogin.requestObject(input.id, input.tenantId, input.now);
  }

  reserveHaipLoginResponseRpc(input: {
    id: string;
    tenantId: string;
    responseFingerprint: string;
    now: number;
  }): ReserveHaipLoginResult {
    return this.haipLogin.reserve(input.id, input.tenantId, input.responseFingerprint, input.now);
  }

  completeHaipLoginResponseRpc(input: {
    id: string;
    tenantId: string;
    reservationId: string;
    adminUserId: string;
    holderJkt: string;
    credentialId: string;
    responseCodeHash?: string;
    now: number;
  }): boolean {
    return this.haipLogin.complete(
      input.id,
      input.tenantId,
      input.reservationId,
      {
        adminUserId: input.adminUserId,
        holderJkt: input.holderJkt,
        credentialId: input.credentialId,
        ...(input.responseCodeHash ? { responseCodeHash: input.responseCodeHash } : {}),
      },
      input.now
    );
  }

  failHaipLoginResponseRpc(input: {
    id: string;
    tenantId: string;
    reservationId: string;
    errorCode: string;
  }): boolean {
    return this.haipLogin.fail(input.id, input.tenantId, input.reservationId, input.errorCode);
  }

  releaseHaipLoginResponseRpc(input: {
    id: string;
    tenantId: string;
    reservationId: string;
    now: number;
  }): boolean {
    return this.haipLogin.release(input.id, input.tenantId, input.reservationId, input.now);
  }

  getHaipLoginStatusRpc(input: {
    id: string;
    tenantId: string;
    bindingHash: string;
    now: number;
  }): {
    status: HaipLoginStatus;
    flow: 'cross_device' | 'same_device';
    expiresAt: number;
    errorCode?: string;
  } | null {
    return this.haipLogin.status(input.id, input.tenantId, input.bindingHash, input.now);
  }

  consumeHaipLoginResultRpc(input: {
    id: string;
    tenantId: string;
    bindingHash: string;
    responseCodeHash?: string;
    now: number;
  }): HaipLoginResult | null {
    return this.haipLogin.consume(
      input.id,
      input.tenantId,
      input.bindingHash,
      input.responseCodeHash,
      input.now
    );
  }

  createRequestRpc(input: VPRequestState): VPRequestState {
    const id = required(input.id, 'request_id');
    const tenantId = required(input.tenantId, 'tenant_id');
    if (input.expiresAt <= input.createdAt) throw new Error('vp_invalid_request_expiry');
    if (input.status !== 'pending') throw new Error('vp_invalid_initial_status');
    this.ctx.storage.sql.exec(
      `INSERT INTO vp_requests
       (id, tenant_id, client_id, user_id, credential_profile_id, credential_profile_version_id,
        verification_flow_version_id,
        verification_mapping_version_id, verification_mapping_snapshot_hash,
        maximum_attribute_age_seconds, nonce, status_token_hash, presentation_definition_json,
        dcql_query_json, response_uri, response_mode, status, created_at, expires_at,
        signed_request_object, request_object_payload_json, encryption_private_jwk_json, encryption_key_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
      id,
      tenantId,
      required(input.clientId, 'client_id'),
      input.userId ?? null,
      input.credentialProfileId ?? null,
      input.credentialProfileVersionId ?? null,
      input.verificationFlowVersionId ?? null,
      input.verificationMappingVersionId ?? null,
      input.verificationMappingSnapshotHash ?? null,
      input.maximumAttributeAgeSeconds ?? null,
      required(input.nonce, 'nonce'),
      required(input.statusTokenHash ?? '', 'status_token_hash'),
      input.presentationDefinition ? JSON.stringify(input.presentationDefinition) : null,
      input.dcqlQuery ? JSON.stringify(input.dcqlQuery) : null,
      required(input.responseUri, 'response_uri'),
      input.responseMode,
      input.createdAt,
      input.expiresAt,
      input.signedRequestObject ?? null,
      input.requestObjectPayload ? JSON.stringify(input.requestObjectPayload) : null,
      input.encryptionPrivateJwk ? JSON.stringify(input.encryptionPrivateJwk) : null,
      input.encryptionKeyId ?? null
    );
    this.scheduleAlarm(input.expiresAt);
    return this.getRequestRequired(id, tenantId);
  }

  getRequestRpc(input: { id: string; tenantId: string; now?: number }): VPRequestState | null {
    const id = required(input.id, 'request_id');
    const tenantId = required(input.tenantId, 'tenant_id');
    const row = this.getRow(id, tenantId);
    if (!row) return null;
    const now = input.now ?? Date.now();
    if ((row.status === 'pending' || row.status === 'processing') && row.expires_at <= now) {
      this.ctx.storage.sql.exec(
        `UPDATE vp_requests SET status = 'expired', reservation_id = NULL,
         lease_expires_at = NULL WHERE id = ? AND tenant_id = ?`,
        id,
        tenantId
      );
      row.status = 'expired';
    }
    return requestFromRow(row);
  }

  getStatusRpc(input: {
    id: string;
    tenantId: string;
    statusTokenHash: string;
    now?: number;
  }): VPRequestState | null {
    const row = this.ctx.storage.sql
      .exec<VPRequestRow>(
        `SELECT * FROM vp_requests
         WHERE id = ? AND tenant_id = ? AND status_token_hash = ?`,
        required(input.id, 'request_id'),
        required(input.tenantId, 'tenant_id'),
        required(input.statusTokenHash, 'status_token_hash')
      )
      .toArray()[0];
    if (!row) return null;
    return this.getRequestRpc({ id: row.id, tenantId: row.tenant_id, now: input.now });
  }

  reserveResponseRpc(input: {
    id: string;
    tenantId: string;
    responseFingerprint: string;
    now: number;
    leaseMs?: number;
  }): ReserveVPResponseResult {
    const id = required(input.id, 'request_id');
    const tenantId = required(input.tenantId, 'tenant_id');
    const fingerprint = required(input.responseFingerprint, 'response_fingerprint');
    const row = this.getRow(id, tenantId);
    if (!row) return { reserved: false, reason: 'not_found' };

    if (row.status === 'processing' && row.lease_expires_at && row.lease_expires_at <= input.now) {
      this.ctx.storage.sql.exec(
        `UPDATE vp_requests SET status = 'pending', response_fingerprint = NULL,
         reservation_id = NULL, lease_expires_at = NULL WHERE id = ? AND tenant_id = ?
         AND status = 'processing' AND lease_expires_at <= ?`,
        id,
        tenantId,
        input.now
      );
      row.status = 'pending';
      row.response_fingerprint = null;
    }
    if (row.expires_at <= input.now) {
      this.ctx.storage.sql.exec(
        `UPDATE vp_requests SET status = 'expired', reservation_id = NULL,
         lease_expires_at = NULL WHERE id = ? AND tenant_id = ?`,
        id,
        tenantId
      );
      return { reserved: false, reason: 'expired' };
    }
    if (row.status !== 'pending') {
      return {
        reserved: false,
        reason: row.response_fingerprint === fingerprint ? 'replayed' : 'unavailable',
      };
    }
    const duplicate = this.ctx.storage.sql
      .exec<{
        id: string;
      }>(
        `SELECT id FROM vp_requests WHERE response_fingerprint = ? AND id <> ? LIMIT 1`,
        fingerprint,
        id
      )
      .toArray()[0];
    if (duplicate) return { reserved: false, reason: 'replayed' };

    const reservationId = crypto.randomUUID();
    const leaseExpiresAt = Math.min(
      input.now + Math.min(Math.max(input.leaseMs ?? DEFAULT_LEASE_MS, 5_000), 120_000),
      row.expires_at
    );
    try {
      const updated = this.ctx.storage.sql
        .exec(
          `UPDATE vp_requests SET status = 'processing', response_fingerprint = ?,
         reservation_id = ?, lease_expires_at = ? WHERE id = ? AND tenant_id = ?
         AND status = 'pending' AND expires_at > ?
       RETURNING id`,
          fingerprint,
          reservationId,
          leaseExpiresAt,
          id,
          tenantId,
          input.now
        )
        .toArray().length;
      if (updated !== 1) return { reserved: false, reason: 'unavailable' };
      return {
        reserved: true,
        reservationId,
        request: { ...requestFromRow(row), status: 'processing' },
      };
    } catch (error) {
      log.warn('Rejected duplicate VP response fingerprint', { requestId: id }, error as Error);
      return { reserved: false, reason: 'replayed' };
    }
  }

  completeResponseRpc(input: {
    id: string;
    tenantId: string;
    reservationId: string;
    verifiedClaimNames?: string[];
  }): boolean {
    const row = this.getRow(
      required(input.id, 'request_id'),
      required(input.tenantId, 'tenant_id')
    );
    if (!row) return false;
    const minimizedClaimNames = minimizeVerifiedClaimNames(
      input.verifiedClaimNames,
      extractRequestedClaimNames(row)
    );
    const updated = this.ctx.storage.sql
      .exec(
        `UPDATE vp_requests SET status = 'verified', reservation_id = NULL,
       lease_expires_at = NULL, verified_claim_names_json = ?, error_code = NULL,
       error_description = NULL WHERE id = ? AND tenant_id = ? AND status = 'processing'
       AND reservation_id = ?
       RETURNING id`,
        minimizedClaimNames ? JSON.stringify(minimizedClaimNames) : null,
        required(input.id, 'request_id'),
        required(input.tenantId, 'tenant_id'),
        required(input.reservationId, 'reservation_id')
      )
      .toArray().length;
    return updated === 1;
  }

  failResponseRpc(input: {
    id: string;
    tenantId: string;
    reservationId: string;
    errorCode: string;
    errorDescription?: string;
  }): boolean {
    const updated = this.ctx.storage.sql
      .exec(
        `UPDATE vp_requests SET status = 'failed', reservation_id = NULL,
       lease_expires_at = NULL, error_code = ?, error_description = ?
       WHERE id = ? AND tenant_id = ? AND status = 'processing' AND reservation_id = ?
       RETURNING id`,
        required(input.errorCode, 'error_code'),
        input.errorDescription?.slice(0, 500) ?? null,
        required(input.id, 'request_id'),
        required(input.tenantId, 'tenant_id'),
        required(input.reservationId, 'reservation_id')
      )
      .toArray().length;
    return updated === 1;
  }

  releaseResponseRpc(input: { id: string; tenantId: string; reservationId: string }): boolean {
    const updated = this.ctx.storage.sql
      .exec(
        `UPDATE vp_requests SET status = 'pending', response_fingerprint = NULL,
       reservation_id = NULL, lease_expires_at = NULL WHERE id = ? AND tenant_id = ?
       AND status = 'processing' AND reservation_id = ? AND expires_at > ?
       RETURNING id`,
        required(input.id, 'request_id'),
        required(input.tenantId, 'tenant_id'),
        required(input.reservationId, 'reservation_id'),
        Date.now()
      )
      .toArray().length;
    return updated === 1;
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE vp_requests SET status = 'expired', reservation_id = NULL,
       lease_expires_at = NULL WHERE status IN ('pending','processing') AND expires_at <= ?`,
      now
    );
    this.ctx.storage.sql.exec(`DELETE FROM vp_requests WHERE expires_at < ?`, now - RETENTION_MS);
    const nextRelyingParty = this.ctx.storage.sql
      .exec<{ next_at: number | null }>(
        `SELECT MIN(CASE WHEN expires_at > ? THEN expires_at ELSE expires_at + ? END) AS next_at
         FROM vp_requests WHERE expires_at + ? > ?`,
        now,
        RETENTION_MS,
        RETENTION_MS,
        now
      )
      .one().next_at;
    const nextAdmin = this.admin.sweep(now);
    const nextLogin = this.haipLogin.sweep(now);
    const candidates = [nextRelyingParty, nextAdmin, nextLogin].filter(
      (value): value is number => value !== null
    );
    if (candidates.length > 0) {
      await this.ctx.storage.setAlarm(Math.max(Math.min(...candidates), now + 1_000));
    }
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const body =
        request.method === 'POST' ? ((await request.json()) as Record<string, unknown>) : {};
      const id = url.searchParams.get('id') ?? (typeof body.id === 'string' ? body.id : '');
      const tenantId =
        url.searchParams.get('tenant_id') ??
        (typeof body.tenantId === 'string' ? body.tenantId : '');
      switch (url.pathname) {
        case '/create':
          return Response.json(this.createRequestRpc(body as unknown as VPRequestState), {
            status: 201,
          });
        case '/get': {
          const result = this.getRequestRpc({ id, tenantId });
          return result
            ? Response.json(result)
            : Response.json({ error: 'not_found' }, { status: 404 });
        }
        case '/status': {
          const result = this.getStatusRpc({
            id,
            tenantId,
            statusTokenHash: typeof body.statusTokenHash === 'string' ? body.statusTokenHash : '',
          });
          return result
            ? Response.json(result)
            : Response.json({ error: 'not_found' }, { status: 404 });
        }
        case '/reserve':
          return Response.json(this.reserveResponseRpc(body as never));
        case '/complete':
          return Response.json({ completed: this.completeResponseRpc(body as never) });
        case '/fail':
          return Response.json({ failed: this.failResponseRpc(body as never) });
        case '/release':
          return Response.json({ released: this.releaseResponseRpc(body as never) });
        default:
          return new Response('Not found', { status: 404 });
      }
    } catch (error) {
      log.error('VP coordinator operation failed', {}, error as Error);
      return Response.json({ error: 'internal_error' }, { status: 500 });
    }
  }

  private getRow(id: string, tenantId: string): VPRequestRow | null {
    return (
      this.ctx.storage.sql
        .exec<VPRequestRow>(
          `SELECT * FROM vp_requests WHERE id = ? AND tenant_id = ?`,
          id,
          tenantId
        )
        .toArray()[0] ?? null
    );
  }

  private getRequestRequired(id: string, tenantId: string): VPRequestState {
    const row = this.getRow(id, tenantId);
    if (!row) throw new Error('vp_request_create_failed');
    return requestFromRow(row);
  }

  private scheduleAlarm(expiresAt: number): void {
    this.ctx.storage
      .getAlarm()
      .then((current) => {
        if (current === null || expiresAt < current) return this.ctx.storage.setAlarm(expiresAt);
      })
      .catch((error: unknown) =>
        log.warn('Failed to schedule VP cleanup alarm', {}, error as Error)
      );
  }
}

/** Retained solely so the previous Durable Object class migration remains valid. */
export class VPRequestStore extends VPRequestStoreV2 {}
