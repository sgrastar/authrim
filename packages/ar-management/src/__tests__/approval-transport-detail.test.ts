import { describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest, ApprovalRequestRepository, Env } from '@authrim/ar-lib-core';
import {
  appendApprovalTransportEvent,
  loadApprovalTransportDetail,
} from '../approval-transport-detail';

const OBJECT_ROOT_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

interface StoredObject {
  body: Uint8Array;
  contentType?: string;
}

function createMockBucket(initial: Record<string, StoredObject> = {}) {
  const store = new Map<string, StoredObject>(Object.entries(initial));
  return {
    store,
    bucket: {
      put: vi.fn(
        async (
          key: string,
          value: ArrayBuffer | ArrayBufferView | string,
          options?: { httpMetadata?: { contentType?: string } }
        ) => {
          const body =
            typeof value === 'string'
              ? new TextEncoder().encode(value)
              : value instanceof ArrayBuffer
                ? new Uint8Array(value)
                : new Uint8Array(
                    value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
                  );
          store.set(key, {
            body,
            contentType: options?.httpMetadata?.contentType,
          });
        }
      ),
      get: vi.fn(async (key: string) => {
        const object = store.get(key);
        if (!object) {
          return null;
        }
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(object.body);
              controller.close();
            },
          }),
          size: object.body.byteLength,
          text: async () => new TextDecoder().decode(object.body),
          writeHttpMetadata(headers: Headers) {
            if (object.contentType) {
              headers.set('Content-Type', object.contentType);
            }
          },
        };
      }),
    } as unknown as R2Bucket,
  };
}

function createMockContext(envOverrides: Partial<Env> = {}) {
  const objectStore = createMockBucket();
  return {
    objectStore,
    c: {
      env: {
        SENSITIVE_DETAILS: objectStore.bucket,
        OBJECT_ENCRYPTION_ROOT_KEY: OBJECT_ROOT_KEY,
        OBJECT_ENCRYPTION_KEY_VERSION: '5',
        ...envOverrides,
      } as Env,
    },
  };
}

function createRequest(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  const now = Date.now();
  return {
    id: 'req-1',
    public_request_id: 'apr_public_1',
    tenant_id: 'tenant-a',
    investigation_id: 'inv_test_1',
    requester_subject_type: 'admin_user',
    requester_subject_id: 'admin-1',
    target_subject_type: 'artifact',
    target_subject_id: 'audit-1',
    request_surface: 'approvals',
    requested_action: 'detail_read',
    redaction_level: 'masked',
    status: 'pending',
    scope_canonical: '{"version":1}',
    scope_json: {
      version: 1,
      surface: 'approvals',
      action: 'detail_read',
      tenant_id: 'tenant-a',
      resource_class: 'approval_transport_detail',
      resource_ids: ['apr_public_1'],
    },
    reason_code: 'support_case',
    reason_note: null,
    reference: null,
    ticket_reference: null,
    reuse_scope: 'request',
    policy_preset: 'support_case_default',
    partial_access_allowed: false,
    requested_at: now,
    expires_at: now + 60_000,
    decided_at: null,
    detail_object_catalog_id: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

describe('approval-transport-detail helpers', () => {
  it('creates and updates externalized transport evidence in place', async () => {
    const state = {
      logical: [] as Array<Record<string, unknown>>,
      chunkIndex: [] as Array<Record<string, unknown>>,
    };
    const adapter = {
      execute: vi.fn(async (sql: string, params: unknown[]) => {
        if (sql.includes('INSERT INTO object_catalog')) {
          state.logical.push({
            id: params[0],
            public_artifact_id: params[1],
            tenant_id: params[2],
            object_class: params[3],
            primary_bucket_binding: params[4],
            primary_object_key: params[5],
            representations_json: params[6],
            created_at: params[7],
            updated_at: params[8],
            deleted_at: null,
          });
          return { rowsAffected: 1 };
        }
        if (sql.includes('UPDATE object_catalog') && sql.includes('representations_json = ?')) {
          const row = state.logical.find(
            (item) => item.id === params[4] && item.tenant_id === params[5]
          );
          if (row) {
            row.primary_bucket_binding = params[0];
            row.primary_object_key = params[1];
            row.representations_json = params[2];
            row.updated_at = params[3];
          }
          return { rowsAffected: row ? 1 : 0 };
        }
        if (sql.includes('UPDATE object_catalog')) {
          const row = state.logical.find(
            (item) => item.id === params[1] && item.tenant_id === params[2]
          );
          if (row) {
            row.updated_at = params[0];
          }
          return { rowsAffected: row ? 1 : 0 };
        }
        if (sql.includes('INSERT INTO log_chunk_record_index')) {
          const recordId = params[2];
          const next = {
            index_kind: 'sensitive_detail',
            tenant_key: params[0],
            log_type: params[1],
            plane: 'sensitive_detail',
            record_id: recordId,
            object_catalog_id: params[3],
            tenant_id: params[4],
            object_class: params[5],
            bucket_binding: 'SENSITIVE_DETAILS',
            object_key: params[6],
            content_encoding: params[7],
            line_number: params[8],
            record_offset: params[9],
            record_length: params[10],
            key_version: params[11],
            checksum_sha256: params[12],
            event_at: params[13],
            status: 'committed',
            created_at: params[14],
            deleted_at: null,
          };
          const existingIdx = state.chunkIndex.findIndex((item) => item.record_id === recordId);
          if (existingIdx >= 0) {
            state.chunkIndex[existingIdx] = next;
          } else {
            state.chunkIndex.push(next);
          }
          return { rowsAffected: 1 };
        }
        return { rowsAffected: 1 };
      }),
      queryOne: vi.fn(async (sql: string, params: unknown[]) => {
        if (sql.includes('SELECT representations_json')) {
          const row = state.logical.find(
            (item) =>
              item.id === params[0] && item.tenant_id === params[1] && item.deleted_at === null
          );
          return row ? { representations_json: row.representations_json } : null;
        }
        if (sql.includes('FROM log_chunk_record_index lcri')) {
          const row = state.chunkIndex.find(
            (item) =>
              item.record_id === params[0] &&
              item.tenant_id === params[1] &&
              item.object_class === params[2] &&
              item.deleted_at === null
          );
          return row
            ? {
                catalog_id: row.object_catalog_id,
                tenant_id: row.tenant_id,
                object_class: row.object_class,
                bucket_binding: row.bucket_binding,
                object_key: row.object_key,
                content_encoding: row.content_encoding,
                line_number: row.line_number,
                byte_offset: row.record_offset,
                byte_length: row.record_length,
                key_version: row.key_version,
                checksum_sha256: row.checksum_sha256,
                created_at: row.created_at,
                deleted_at: row.deleted_at,
              }
            : null;
        }
        if (sql.includes('FROM object_catalog') && !sql.includes('object_catalog oc')) {
          const row = state.logical.find(
            (item) =>
              item.id === params[0] &&
              item.tenant_id === params[1] &&
              item.object_class === params[2] &&
              item.deleted_at === null
          );
          return row
            ? {
                id: row.id,
                public_artifact_id: row.public_artifact_id,
                created_at: row.created_at,
              }
            : null;
        }
        return null;
      }),
    } as any;
    const { c, objectStore } = createMockContext();
    const requestRepo = {
      updateApprovalRequestDetailObjectCatalogId: vi.fn(async (_id: string, catalogId: string) =>
        createRequest({ detail_object_catalog_id: catalogId })
      ),
    } as unknown as ApprovalRequestRepository;

    const initialRequest = createRequest();
    const requestWithDetail = await appendApprovalTransportEvent(
      c as any,
      adapter,
      requestRepo,
      initialRequest,
      {
        kind: 'request_created',
        actorSubjectType: 'admin_user',
        actorSubjectId: 'admin-1',
        requestStatus: 'pending',
        reasonCode: 'support_case',
        notificationAction: 'initial',
        occurredAt: initialRequest.created_at,
      }
    );

    expect(requestWithDetail.detail_object_catalog_id).toMatch(/[0-9a-f-]{36}/);
    expect(state.logical).toHaveLength(1);
    const initialReps = JSON.parse(state.logical[0]?.representations_json as string) as Array<{
      object_kind: string;
    }>;
    expect(initialReps).toHaveLength(1);
    expect(initialReps[0]?.object_kind).toBe('chunk');
    expect(state.chunkIndex).toHaveLength(1);
    expect(objectStore.store.size).toBe(1);

    const loadedInitial = await loadApprovalTransportDetail(c as any, adapter, requestWithDetail);
    expect(loadedInitial?.events).toHaveLength(1);
    expect(loadedInitial?.events[0]?.kind).toBe('request_created');

    const updatedRequest = await appendApprovalTransportEvent(
      c as any,
      adapter,
      requestRepo,
      requestWithDetail,
      {
        kind: 'step_remind',
        actorSubjectType: 'admin_user',
        actorSubjectId: 'admin-1',
        requestStatus: 'pending',
        approval: {
          id: 'step-1',
          approval_request_id: 'req-1',
          step_key: 'operator-1',
          side: 'admin_operator',
          subject_type: 'admin_user',
          subject_id: 'admin-2',
          relation_type: null,
          relation_source: null,
          status: 'pending',
          method: 'portal_confirm',
          transport_channel: null,
          reason_code: 'support_case',
          reason_note: null,
          last_notification_action: 'remind',
          last_notified_at: Date.now(),
          notification_count: 2,
          requested_at: Date.now(),
          decided_at: null,
          expires_at: Date.now() + 60_000,
          created_at: Date.now(),
          updated_at: Date.now(),
        },
        method: 'portal_confirm',
        reasonCode: 'support_case',
        notificationAction: 'remind',
        notificationCount: 2,
        transportSummary: {
          provider: 'portal',
          delivery_status: 'sent',
          target: 'admin-2',
          correlation_id: 'corr-1',
          transport_request_id: 'req-portal-1',
        },
        transportDetail: {
          request: {
            channel: 'portal_confirm',
          },
          response: {
            status: 'accepted',
          },
          metadata: {
            attempt: 2,
          },
        },
      }
    );

    expect(updatedRequest.detail_object_catalog_id).toBe(
      requestWithDetail.detail_object_catalog_id
    );
    expect(state.logical).toHaveLength(1);
    const updatedReps = JSON.parse(state.logical[0]?.representations_json as string) as Array<{
      object_kind: string;
    }>;
    expect(updatedReps).toHaveLength(1);
    expect(updatedReps[0]?.object_kind).toBe('chunk');
    expect(state.chunkIndex).toHaveLength(1);
    expect(objectStore.store.size).toBe(1);

    const loadedUpdated = await loadApprovalTransportDetail(c as any, adapter, updatedRequest);
    expect(loadedUpdated?.events).toHaveLength(2);
    expect(loadedUpdated?.events[1]?.kind).toBe('step_remind');
    expect(loadedUpdated?.events[1]?.notification_count).toBe(2);
    expect(loadedUpdated?.events[1]?.transport_summary).toEqual({
      provider: 'portal',
      delivery_status: 'sent',
      target: 'admin-2',
      correlation_id: 'corr-1',
      transport_request_id: 'req-portal-1',
    });
    expect(loadedUpdated?.events[1]?.transport_detail).toEqual({
      request: {
        channel: 'portal_confirm',
      },
      response: {
        status: 'accepted',
      },
      metadata: {
        attempt: 2,
      },
    });
  });

  it('skips externalization when sensitive object storage is unavailable', async () => {
    const request = createRequest();
    const requestRepo = {
      updateApprovalRequestDetailObjectCatalogId: vi.fn(),
    } as unknown as ApprovalRequestRepository;

    const updated = await appendApprovalTransportEvent(
      { env: {} } as any,
      { execute: vi.fn(), queryOne: vi.fn() } as any,
      requestRepo,
      request,
      {
        kind: 'request_created',
        actorSubjectType: 'admin_user',
        actorSubjectId: 'admin-1',
        requestStatus: 'pending',
      }
    );

    expect(updated).toEqual(request);
    expect(requestRepo.updateApprovalRequestDetailObjectCatalogId).not.toHaveBeenCalled();
  });
});
