import { Hono } from 'hono';
import { beforeEach, expect, it, vi } from 'vitest';

const stepUp = vi.hoisted(() => ({ gate: vi.fn(async (): Promise<Response | null> => null) }));
vi.mock('../admin-step-up-gate', () => ({
  requireAdminStepUp: stepUp.gate,
  refuseAdminFreshAuth: vi.fn(),
}));
import { ADMIN_PERMISSIONS, type AdminAuthContext } from '@authrim/ar-lib-core';
import { tenantBackupsRouter } from '../routes/admin-management/tenant-backups';
const state = vi.hoisted(() => ({
  get: vi.fn(),
  listViews: vi.fn(),
  getView: vi.fn(),
  resume: vi.fn(),
  download: vi.fn(),
  receipt: vi.fn(),
  cancel: vi.fn(),
  audit: vi.fn(),
  create: vi.fn(),
  load: vi.fn(),
  start: vi.fn(),
  startImport: vi.fn(),
  importStartable: vi.fn(),
  uploadCreate: vi.fn(),
  uploadGet: vi.fn(),
  uploadPrepare: vi.fn(),
  uploadCancel: vi.fn(),
  uploadAllocate: vi.fn(),
  uploadPart: vi.fn(),
  uploadComplete: vi.fn(),
  importCreate: vi.fn(),
  mappingStatus: vi.fn(),
  mappingSources: vi.fn(),
  mappingTargets: vi.fn(),
  mappingPut: vi.fn(),
  mappingApprove: vi.fn(),
  platformQueryOne: vi.fn(),
}));
let auth: AdminAuthContext;
vi.mock('@authrim/ar-lib-core', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-core')>()),
  adminAuthMiddleware:
    () => async (c: { set: (key: string, value: unknown) => void }, next: () => Promise<void>) => {
      c.set('adminAuth', auth);
      await next();
    },
  getTenantIdFromContext: () => 'tenant-a',
  ensureDatabaseAdapter: () => ({ queryOne: state.platformQueryOne }),
  requireDedicatedAdminDatabaseAdapter: () => ({}),
}));
vi.mock('@authrim/ar-lib-core/services/tenant-portability/operation-store', () => ({
  TenantBackupOperationStore: class {
    get = state.get;
    requestCancel = state.cancel;
    resumeWaiting = state.resume;
  },
}));
vi.mock('@authrim/ar-lib-core/services/tenant-portability/admin-mapping-store', () => ({
  TenantBackupAdminMappingStore: class {
    status = state.mappingStatus;
    listSources = state.mappingSources;
    listTargets = state.mappingTargets;
    map = state.mappingPut;
    approve = state.mappingApprove;
  },
}));
vi.mock('../tenant-backup-operation-read-model', () => ({
  TenantBackupOperationReadModel: class {
    list = state.listViews;
    get = state.getView;
  },
}));
vi.mock('@authrim/ar-lib-core/services/tenant-portability/operation-request', () => ({
  TenantBackupRequestStore: class {
    create = state.create;
    load = state.load;
    start = state.start;
    startImport = state.startImport;
    importStartable = state.importStartable;
  },
}));
vi.mock('@authrim/ar-lib-core/services/tenant-portability/published-artifact-reader', () => ({
  openTenantBackupDownload: state.download,
}));
vi.mock('../tenant-backup-export-receipt', () => ({
  readTenantBackupExportReceipt: state.receipt,
}));
vi.mock('@authrim/ar-lib-core/services/tenant-portability/upload-store', () => ({
  TENANT_BACKUP_UPLOAD_PART_BYTES: 8 * 1024 * 1024,
  TenantBackupUploadStore: class {
    create = state.uploadCreate;
    get = state.uploadGet;
    prepareCompletion = state.uploadPrepare;
    requestCancel = state.uploadCancel;
  },
}));
vi.mock('@authrim/ar-lib-core/services/tenant-portability/allocate-upload', () => ({
  initializeTenantBackupMultipart: state.uploadAllocate,
}));
vi.mock('@authrim/ar-lib-core/services/tenant-portability/upload-part', () => ({
  uploadTenantBackupPart: state.uploadPart,
}));
vi.mock('@authrim/ar-lib-core/services/tenant-portability/complete-upload', () => ({
  completeTenantBackupUpload: state.uploadComplete,
}));
vi.mock('@authrim/ar-lib-core/services/tenant-portability/import-request', () => ({
  TenantBackupImportRequestStore: class {
    create = state.importCreate;
  },
}));
vi.mock('../request-issuer', () => ({
  getCanonicalTenantBaseUrlAsync: async () => 'https://canonical.example',
}));
vi.mock('../admin-shared', () => ({ writeAdminAuditLog: state.audit }));
function request(
  path: string,
  method = 'GET',
  body?: BodyInit,
  env: Record<string, unknown> = {},
  contentType = 'application/json'
) {
  const app = new Hono();
  app.route('/api/admin/tenant-backups', tenantBackupsRouter as never);
  return app.request(
    '/api/admin/tenant-backups/' + path,
    { method, body, headers: body ? { 'Content-Type': contentType } : undefined },
    env
  );
}
beforeEach(() => {
  vi.clearAllMocks();
  auth = {
    userId: 'admin',
    tenantId: 'tenant-a',
    authMethod: 'session',
    actorType: 'human',
    roles: [],
    permissions: [
      ADMIN_PERMISSIONS.BACKUPS_READ,
      ADMIN_PERMISSIONS.BACKUPS_MANAGE,
      ADMIN_PERMISSIONS.BACKUPS_EXPORT,
      ADMIN_PERMISSIONS.BACKUPS_IMPORT,
    ],
    mfaVerified: true,
    authenticationTimeMs: Date.now(),
  };
  state.get.mockImplementation(async (tenant: string) =>
    tenant === 'tenant-a'
      ? {
          id: 'operation',
          kind: 'export',
          state: 'queued',
          phase: 'prepare',
          revision: 0,
          created_at: 1,
          updated_at: 1,
          cursor_json: 'PRIVATE',
          request_digest: 'PRIVATE',
          lease_owner: 'PRIVATE',
        }
      : null
  );
  state.cancel.mockResolvedValue({ state: 'cancelling' });
  state.resume.mockResolvedValue({
    id: 'operation',
    state: 'queued',
    phase: 'await_restore_approval',
    revision: 4,
  });
  state.audit.mockResolvedValue('audit');
  state.create.mockResolvedValue({
    id: 'created-operation',
    kind: 'export',
    state: 'waiting',
    phase: 'unlock',
    revision: 0,
  });
  state.load.mockResolvedValue({
    kind: 'export',
    selection: { logs: { sensitive: false } },
    source: { tenantId: 'tenant-a', issuer: 'https://canonical.example', productVersion: '0.5.2' },
  });
  state.importStartable.mockResolvedValue(true);
  state.startImport.mockResolvedValue({
    id: 'operation',
    state: 'queued',
    phase: 'prepare',
    revision: 1,
  });
  state.platformQueryOne.mockResolvedValue({ lifecycle_state: 'provisioning' });
  const upload = {
    id: 'upload-original',
    tenant_id: 'tenant-a',
    actor_id: 'admin',
    expected_bytes: 174,
    expected_sha256: 'a'.repeat(64),
    expires_at: Date.now() + 60_000,
    state: 'uploading',
  };
  state.uploadCreate.mockResolvedValue(upload);
  state.uploadGet.mockResolvedValue(upload);
  state.uploadAllocate.mockResolvedValue(upload);
  state.uploadPart.mockResolvedValue({ partNumber: 1, etag: 'etag-1' });
  state.uploadComplete.mockResolvedValue({ version: 'version-1', etag: 'etag-1', size: 174 });
  state.uploadPrepare.mockResolvedValue({ upload: { ...upload, state: 'completing' }, parts: [] });
  state.uploadCancel.mockResolvedValue({ ...upload, state: 'cancelling' });
  state.importCreate.mockResolvedValue({
    id: 'created-import',
    kind: 'import',
    state: 'waiting',
    phase: 'unlock',
    revision: 0,
  });
  state.mappingStatus.mockResolvedValue({
    revision: 1,
    state: 'open',
    sourceCount: 1,
    mappedCount: 1,
    complete: true,
    digest: null,
  });
  state.mappingSources.mockResolvedValue({
    entries: [
      {
        sourceAdminId: 'source-admin',
        targetAdminId: 'target-admin',
        targetEmail: 'target@example.test',
        targetName: 'Target',
      },
    ],
    nextCursor: 'source-admin',
    done: true,
  });
  state.mappingTargets.mockResolvedValue({
    entries: [{ id: 'target-admin', email: 'target@example.test', name: 'Target' }],
    nextCursor: 'target-admin',
    done: true,
  });
  state.mappingPut.mockResolvedValue({
    revision: 1,
    state: 'open',
    sourceCount: 1,
    mappedCount: 1,
    complete: true,
    digest: null,
  });
  state.mappingApprove.mockResolvedValue({
    operation: { id: 'operation', state: 'queued', phase: 'await_restore_approval', revision: 4 },
    mappingDigest: 'ef'.repeat(32),
  });
  state.listViews.mockResolvedValue([
    {
      id: 'operation',
      kind: 'export',
      state: 'queued',
      phase: 'prepare',
      revision: 0,
      createdAt: 1,
      updatedAt: 1,
      lastErrorCode: null,
    },
  ]);
  state.getView.mockResolvedValue({
    operation: {
      id: 'operation',
      kind: 'export',
      state: 'queued',
      phase: 'prepare',
      revision: 0,
      created_at: 1,
      updated_at: 1,
      last_error_code: null,
      request_digest: 'ab'.repeat(32),
    },
    intent: {
      kind: 'export',
      selection,
      source: {
        tenantId: 'tenant-a',
        issuer: 'https://canonical.example',
        productVersion: '0.5.2',
      },
    },
    view: {
      id: 'operation',
      kind: 'export',
      state: 'queued',
      phase: 'prepare',
      revision: 0,
      createdAt: 1,
      updatedAt: 1,
      lastErrorCode: null,
      selection,
      publication: null,
      preview: null,
    },
  });
});

it('allocates an idempotent encrypted import upload after durable audit evidence', async () => {
  const body = JSON.stringify({
    idempotencyKey: 'upload-request',
    sizeBytes: 174,
    sha256: 'a'.repeat(64),
  });
  const response = await request('uploads', 'POST', body, { IMPORT_ARTIFACTS: {} });
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({
    id: 'upload-original',
    state: 'uploading',
    partSize: 8 * 1024 * 1024,
    partCount: 1,
    expiresAt: expect.any(Number),
  });
  expect(state.uploadCreate).toHaveBeenCalledWith(
    expect.objectContaining({
      tenantId: 'tenant-a',
      actorId: 'admin',
      idempotencyKey: 'upload-request',
      bytes: 174,
      sha256: 'a'.repeat(64),
    })
  );
  expect(state.audit).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      action: 'tenant_backup.upload_requested',
      resourceId: 'upload-original',
    })
  );
  expect(state.uploadAllocate).toHaveBeenCalledAfter(state.audit);
});

it('reads only the authenticated actor-owned upload progress', async () => {
  const response = await request('uploads/upload-original');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    id: 'upload-original',
    state: 'uploading',
    sizeBytes: 174,
    sha256: 'a'.repeat(64),
    expiresAt: expect.any(Number),
  });
  expect(state.uploadGet).toHaveBeenCalledWith(
    { tenantId: 'tenant-a', actorId: 'admin', uploadId: 'upload-original' },
    expect.any(Number)
  );
  state.uploadGet.mockRejectedValueOnce(new Error('not owned'));
  expect((await request('uploads/upload-original')).status).toBe(404);
});

it('fails upload allocation closed on permission, input, storage, audit and identity conflicts', async () => {
  const valid = JSON.stringify({
    idempotencyKey: 'upload-request',
    sizeBytes: 174,
    sha256: 'a'.repeat(64),
  });
  auth.permissions = auth.permissions?.filter(
    (permission) => permission !== ADMIN_PERMISSIONS.BACKUPS_IMPORT
  );
  expect((await request('uploads', 'POST', valid, { IMPORT_ARTIFACTS: {} })).status).toBe(403);
  auth.permissions?.push(ADMIN_PERMISSIONS.BACKUPS_IMPORT);
  expect((await request('uploads', 'POST', '{}', { IMPORT_ARTIFACTS: {} })).status).toBe(400);
  expect((await request('uploads', 'POST', valid)).status).toBe(503);
  state.audit.mockResolvedValueOnce(null);
  expect((await request('uploads', 'POST', valid, { IMPORT_ARTIFACTS: {} })).status).toBe(503);
  expect(state.uploadAllocate).not.toHaveBeenCalled();
  state.uploadCreate.mockRejectedValueOnce(new Error('conflict'));
  expect((await request('uploads', 'POST', valid, { IMPORT_ARTIFACTS: {} })).status).toBe(409);
});

it('uploads bounded binary parts and verifies small uploads without accepting incomplete input', async () => {
  const env = { IMPORT_ARTIFACTS: {} };
  const part = await request(
    'uploads/upload-original/parts/1',
    'PUT',
    new Uint8Array([1, 2, 3]),
    env,
    'application/octet-stream'
  );
  expect(part.status).toBe(200);
  expect(await part.json()).toEqual({ partNumber: 1, etag: 'etag-1' });
  expect(state.uploadPart).toHaveBeenCalledWith(
    expect.objectContaining({
      owner: { tenantId: 'tenant-a', actorId: 'admin', uploadId: 'upload-original' },
      number: 1,
    })
  );
  expect(
    (
      await request(
        'uploads/upload-original/parts/1',
        'PUT',
        new Uint8Array(5000),
        env,
        'application/octet-stream'
      )
    ).status
  ).toBe(200);
  expect((await request('uploads/upload-original/parts/0', 'PUT', '{}', env)).status).toBe(400);

  const complete = await request('uploads/upload-original/complete', 'POST', undefined, env);
  expect(complete.status).toBe(200);
  expect(await complete.json()).toEqual({ id: 'upload-original', state: 'uploaded' });
  expect(state.uploadComplete).toHaveBeenCalledWith(
    expect.objectContaining({
      owner: { tenantId: 'tenant-a', actorId: 'admin', uploadId: 'upload-original' },
    })
  );
  state.uploadPrepare.mockRejectedValueOnce(new Error('incomplete'));
  expect((await request('uploads/upload-original/complete', 'POST', undefined, env)).status).toBe(
    409
  );
});

it('keeps large upload completion asynchronous', async () => {
  state.uploadPrepare.mockResolvedValueOnce({
    upload: { id: 'upload-large', state: 'completing', expected_bytes: 16 * 1024 * 1024 + 1 },
    parts: [],
  });
  const response = await request('uploads/upload-large/complete', 'POST', undefined, {
    IMPORT_ARTIFACTS: {},
  });
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ id: 'upload-large', state: 'completing' });
  expect(state.uploadComplete).not.toHaveBeenCalled();
});

it('returns a retryable failure when synchronous upload verification is unavailable', async () => {
  state.uploadComplete.mockRejectedValueOnce(new Error('r2 unavailable'));
  const response = await request('uploads/upload-original/complete', 'POST', undefined, {
    IMPORT_ARTIFACTS: {},
  });
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: 'backup_upload_verification_unavailable' });
});

it('queues actor-owned upload cancellation for asynchronous R2 cleanup', async () => {
  const env = { IMPORT_ARTIFACTS: {} };
  const response = await request('uploads/upload-original/cancel', 'POST', undefined, env);
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ id: 'upload-original', state: 'cancelling' });
  expect(state.audit).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      action: 'tenant_backup.upload_cancel_requested',
      resourceId: 'upload-original',
    })
  );
  expect(state.uploadCancel).toHaveBeenCalledWith(
    { tenantId: 'tenant-a', actorId: 'admin', uploadId: 'upload-original' },
    expect.any(Number)
  );
  state.uploadCancel.mockRejectedValueOnce(new Error('bound'));
  expect((await request('uploads/upload-original/cancel', 'POST', undefined, env)).status).toBe(
    409
  );
});

it('creates an import from verified upload handles with the bundle source identity', async () => {
  const source = {
    tenantId: 'tenant-a',
    issuer: 'https://source.example',
    productVersion: '0.5.2',
  };
  const response = await request(
    'imports',
    'POST',
    JSON.stringify({
      idempotencyKey: 'import-request',
      selection,
      source,
      uploadIds: ['upload-original'],
    }),
    { TENANT_BACKUP_WRAPPING_KEY: 'ab'.repeat(32), IMPORT_ARTIFACTS: {} }
  );
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({
    id: 'created-import',
    kind: 'import',
    state: 'waiting',
    phase: 'unlock',
    revision: 0,
  });
  expect(state.importCreate).toHaveBeenCalledWith(
    expect.objectContaining({
      tenantId: 'tenant-a',
      actorId: 'admin',
      idempotencyKey: 'import-request',
      source,
      selection,
      uploadIds: ['upload-original'],
      // A tenant-only admin may grant neither settings only the platform may change nor global
      // Admin access, so the restore refuses such rows of the bundle.
      authority: {
        actorId: 'admin',
        platformSettingsCategories: [],
        globalAdmin: { permitted: false, hierarchyLevel: 0 },
      },
    })
  );
  expect(state.audit).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      action: 'tenant_backup.import_requested',
      resourceId: expect.any(String),
      metadata: expect.objectContaining({
        authority: expect.objectContaining({ actorId: 'admin' }),
      }),
    })
  );
});

it('records the authority of a platform operator who asks for an import', async () => {
  auth = {
    ...auth,
    roles: ['ar_super_admin'],
    globalRoles: ['ar_super_admin'],
    tenantScope: ['*'],
    globalPermissions: ['*'],
    globalHierarchyLevel: 100,
  };
  const response = await request(
    'imports',
    'POST',
    JSON.stringify({
      idempotencyKey: 'import-request',
      selection,
      source: { tenantId: 'tenant-a', issuer: 'https://source.example', productVersion: '0.5.2' },
      uploadIds: ['upload-original'],
    }),
    { TENANT_BACKUP_WRAPPING_KEY: 'ab'.repeat(32), IMPORT_ARTIFACTS: {} }
  );
  expect(response.status).toBe(201);
  expect(state.importCreate).toHaveBeenCalledWith(
    expect.objectContaining({
      authority: {
        actorId: 'admin',
        platformSettingsCategories: [
          'dataset-admin-federation-trust-sources-metadata-url',
          'dataset-core-check-api-keys',
          'dataset-core-external-identity-providers',
          'dataset-core-external-identity-providers-metadata-url',
          'dataset-core-oauth-clients-registered-endpoints',
          'dataset-integrations-builtin-notifiers',
          'dcr',
          'directory-connectors',
          'email-settings',
          'institution',
          'plugin',
        ],
        globalAdmin: { permitted: true, hierarchyLevel: 100 },
      },
    })
  );
});

it('rejects import creation without permission, storage, key service or valid handles', async () => {
  const body = JSON.stringify({
    idempotencyKey: 'import-request',
    selection,
    source: {
      tenantId: 'tenant-a',
      issuer: 'https://source.example',
      productVersion: '0.5.2',
    },
    uploadIds: ['upload-original'],
  });
  auth.permissions = auth.permissions?.filter(
    (permission) => permission !== ADMIN_PERMISSIONS.BACKUPS_IMPORT
  );
  expect(
    (
      await request('imports', 'POST', body, {
        TENANT_BACKUP_WRAPPING_KEY: 'ab'.repeat(32),
        IMPORT_ARTIFACTS: {},
      })
    ).status
  ).toBe(403);
  auth.permissions?.push(ADMIN_PERMISSIONS.BACKUPS_IMPORT);
  expect((await request('imports', 'POST', body)).status).toBe(503);
  expect((await request('imports', 'POST', body, { IMPORT_ARTIFACTS: {} })).status).toBe(503);
  expect(
    (
      await request(
        'imports',
        'POST',
        JSON.stringify({
          idempotencyKey: 'import-request',
          selection,
          source: {
            tenantId: 'tenant-a',
            issuer: 'https://source.example',
            productVersion: '0.5.2',
          },
          uploadIds: [],
        }),
        { TENANT_BACKUP_WRAPPING_KEY: 'ab'.repeat(32), IMPORT_ARTIFACTS: {} }
      )
    ).status
  ).toBe(400);
  expect(state.importCreate).not.toHaveBeenCalled();
});
it('scopes status by authenticated tenant and returns only public progress', async () => {
  const response = await request('operation');
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual({
    id: 'operation',
    kind: 'export',
    state: 'queued',
    phase: 'prepare',
    revision: 0,
    createdAt: 1,
    updatedAt: 1,
    lastErrorCode: null,
    selection,
    publication: null,
    preview: null,
  });
  expect(state.getView).toHaveBeenCalledWith('tenant-a', 'operation', expect.any(Number));
  auth.tenantId = 'tenant-b';
  expect((await request('operation')).status).toBe(403);
  auth.tenantId = 'tenant-a';
  state.getView.mockResolvedValueOnce(null);
  expect((await request('operation')).status).toBe(404);
});

it('lists recent operation progress for recovery after reopening Admin UI', async () => {
  const response = await request('operations');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    operations: await state.listViews.mock.results[0]?.value,
  });
  expect(state.listViews).toHaveBeenCalledWith('tenant-a');
});

it('approves only the exact current blocker-free import preview after audit persistence', async () => {
  state.getView.mockResolvedValueOnce({
    operation: {
      id: 'operation',
      kind: 'import',
      state: 'waiting',
      phase: 'await_restore_approval',
      revision: 3,
      request_digest: 'ab'.repeat(32),
    },
    intent: { kind: 'import', selection },
    view: {
      preview: { planDigest: 'cd'.repeat(32), canApprove: true },
    },
  });
  const response = await request(
    'operation/approve',
    'POST',
    JSON.stringify({ revision: 3, planDigest: 'cd'.repeat(32) })
  );
  expect(response.status).toBe(202);
  expect(state.audit).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      action: 'tenant_backup.restore_approved',
      metadata: { revision: 3, planDigest: 'cd'.repeat(32) },
    })
  );
  expect(state.resume).toHaveBeenCalledWith(
    'tenant-a',
    'operation',
    3,
    'ab'.repeat(32),
    expect.any(Number)
  );
});

it('lists, updates and freezes Admin mappings before resuming an Admin restore', async () => {
  const adminSelection = { ...selection, admin: true };
  state.getView.mockResolvedValue({
    operation: {
      id: 'operation',
      kind: 'import',
      state: 'waiting',
      phase: 'await_restore_approval',
      revision: 3,
      request_digest: 'ab'.repeat(32),
    },
    intent: { kind: 'import', selection: adminSelection },
    view: {
      adminMapping: {
        revision: 1,
        state: 'open',
        sourceCount: 1,
        mappedCount: 1,
        complete: true,
        digest: null,
      },
      preview: { planDigest: 'cd'.repeat(32), canApprove: true },
    },
  });
  const listed = await request('operation/admin-mappings');
  expect(listed.status).toBe(200);
  expect(await listed.json()).toEqual({
    status: await state.mappingStatus.mock.results[0]?.value,
    sources: await state.mappingSources.mock.results[0]?.value,
    targets: await state.mappingTargets.mock.results[0]?.value,
  });

  const updated = await request(
    'operation/admin-mappings',
    'PUT',
    JSON.stringify({ sourceAdminId: 'source-admin', targetAdminId: 'target-admin' })
  );
  expect(updated.status).toBe(200);
  expect(state.audit).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ action: 'tenant_backup.admin_mapping_requested' })
  );
  expect(state.mappingPut).toHaveBeenCalledWith(
    expect.objectContaining({
      tenantId: 'tenant-a',
      operationId: 'operation',
      sourceAdminId: 'source-admin',
      targetAdminId: 'target-admin',
      actorId: 'admin',
    })
  );

  const approved = await request(
    'operation/approve',
    'POST',
    JSON.stringify({
      revision: 3,
      planDigest: 'cd'.repeat(32),
      adminMappingRevision: 1,
    })
  );
  expect(approved.status).toBe(202);
  expect(state.mappingApprove).toHaveBeenCalledWith(
    expect.objectContaining({ operationRevision: 3, mappingRevision: 1 })
  );
  expect(state.resume).not.toHaveBeenCalled();
});

it('rejects stale or blocked restore approval before audit and resume', async () => {
  state.getView.mockResolvedValueOnce({
    operation: {
      id: 'operation',
      kind: 'import',
      state: 'waiting',
      phase: 'await_restore_approval',
      revision: 3,
      request_digest: 'ab'.repeat(32),
    },
    intent: { kind: 'import', selection },
    view: {
      preview: { planDigest: 'cd'.repeat(32), canApprove: false },
    },
  });
  const response = await request(
    'operation/approve',
    'POST',
    JSON.stringify({ revision: 3, planDigest: 'cd'.repeat(32) })
  );
  expect(response.status).toBe(409);
  expect(state.audit).not.toHaveBeenCalled();
  expect(state.resume).not.toHaveBeenCalled();
});
it.each(['permission', 'tenant', 'mfa', 'stale', 'machine'])(
  'rejects cancel without %s assurance before mutation',
  async (mode) => {
    if (mode === 'permission') auth.permissions = [ADMIN_PERMISSIONS.BACKUPS_READ];
    if (mode === 'tenant') auth.tenantId = undefined;
    if (mode === 'mfa') auth.mfaVerified = false;
    if (mode === 'stale') auth.authenticationTimeMs = 1;
    if (mode === 'machine') auth.authMethod = 'machine_access_token';
    expect((await request('operation/cancel', 'POST')).status).toBe(403);
    expect(state.cancel).not.toHaveBeenCalled();
  }
);
it('requires audit persistence before accepting cancellation and reports conflict', async () => {
  state.audit.mockResolvedValueOnce(null);
  expect((await request('operation/cancel', 'POST')).status).toBe(503);
  expect(state.cancel).not.toHaveBeenCalled();
  expect((await request('operation/cancel', 'POST')).status).toBe(202);
  expect(state.audit).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ action: 'tenant_backup.cancel_requested', resourceId: 'operation' })
  );
  state.cancel.mockResolvedValue(null);
  expect((await request('operation/cancel', 'POST')).status).toBe(409);
});
it('requires the operation-specific permission before cancellation', async () => {
  state.load.mockResolvedValue({ kind: 'import', selection: { logs: { sensitive: false } } });
  auth.permissions = [ADMIN_PERMISSIONS.BACKUPS_READ, ADMIN_PERMISSIONS.BACKUPS_MANAGE];
  expect((await request('operation/cancel', 'POST')).status).toBe(403);
  expect(state.audit).not.toHaveBeenCalled();
  expect(state.cancel).not.toHaveBeenCalled();
});
it('rejects malformed key input and fails closed without a wrapping key', async () => {
  expect(
    (
      await request(
        'operation/key-challenges/c/accept',
        'POST',
        '{"passphrase":"must not be accepted"}'
      )
    ).status
  ).toBe(400);
  expect((await request('operation/key-challenges', 'POST')).status).toBe(503);
  expect(state.audit).not.toHaveBeenCalled();
});

it('requires an operation-owned input identifier for each import key challenge', async () => {
  state.load.mockResolvedValue({
    kind: 'import',
    selection: { logs: { sensitive: false } },
    source: { tenantId: 'tenant-a', issuer: 'https://canonical.example', productVersion: '0.5.2' },
  });
  expect((await request('operation/key-challenges', 'POST')).status).toBe(400);
  expect(
    (
      await request(
        'operation/key-challenges',
        'POST',
        JSON.stringify({ inputId: 'upload-original' })
      )
    ).status
  ).toBe(503);
  auth.permissions = auth.permissions?.filter(
    (permission) => permission !== ADMIN_PERMISSIONS.BACKUPS_IMPORT
  );
  expect(
    (
      await request(
        'operation/key-challenges',
        'POST',
        JSON.stringify({ inputId: 'upload-original' })
      )
    ).status
  ).toBe(403);
});

const selection = {
  settings: true,
  users: false,
  admin: false,
  artifacts: false,
  logs: { audit: false, other: false, sensitive: false, period: 'all' },
};
it('creates an export with the canonical source and returns only waiting progress', async () => {
  const response = await request(
    'exports',
    'POST',
    JSON.stringify({ idempotencyKey: 'request', selection }),
    { TENANT_BACKUP_WRAPPING_KEY: 'ab'.repeat(32), EXPORT_ARTIFACTS: {} }
  );
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({
    id: 'created-operation',
    kind: 'export',
    state: 'waiting',
    phase: 'unlock',
    revision: 0,
  });
  expect(state.create).toHaveBeenCalledWith(
    expect.objectContaining({
      tenantId: 'tenant-a',
      actorId: 'admin',
      idempotencyKey: 'request',
      intent: expect.objectContaining({
        source: {
          tenantId: 'tenant-a',
          issuer: 'https://canonical.example',
          productVersion: '0.5.2',
        },
        selection,
        inputs: [],
      }) as unknown,
    })
  );
});
it('needs step-up to create an export, bound to the operation and what it selects', async () => {
  const env = { TENANT_BACKUP_WRAPPING_KEY: 'ab'.repeat(32), EXPORT_ARTIFACTS: {} };
  const chosen = {
    ...selection,
    users: true,
    logs: { audit: true, other: false, sensitive: false, period: 30 },
  };
  const send = (key: string) =>
    request('exports', 'POST', JSON.stringify({ idempotencyKey: key, selection: chosen }), env);

  stepUp.gate.mockResolvedValueOnce(stepUpRefusal());
  const refused = await send('request');
  expect(refused.status).toBe(403);
  expect(await refused.json()).toEqual({ error: 'step_up_required' });
  expect(state.audit).not.toHaveBeenCalled();
  expect(state.create).not.toHaveBeenCalled();

  expect((await send('request')).status).toBe(201);
  expect((await send('other')).status).toBe(201);
  const descriptors = (stepUp.gate.mock.calls as unknown[][]).map(
    (call) => call[1] as { targetIds: string[]; approvalSummary: Record<string, string> }
  );
  expect(descriptors[1]).toEqual({
    operation: 'tenant.backup.export',
    targetTenantId: 'tenant-a',
    targetIds: [expect.any(String)],
    params: { selection: chosen },
    approvalSummary: {
      backup_id: descriptors[1].targetIds[0],
      selection: 'settings, users, logs.audit (logs: 30 days)',
    },
  });
  // The retry with the receipt is the same operation; another key is another one.
  expect(descriptors[0]).toEqual(descriptors[1]);
  expect(descriptors[2].targetIds).not.toEqual(descriptors[1].targetIds);
});
it('keeps an export that carries environment-wide SAML DR data to a global administrator', async () => {
  const env = {
    TENANT_BACKUP_WRAPPING_KEY: 'ab'.repeat(32),
    EXPORT_ARTIFACTS: {},
    ENABLE_SAML_DR_EXPORT: 'true',
  };
  const body = JSON.stringify({ idempotencyKey: 'request', selection });
  // The tenant's own export permission does not reach environment-wide settings and secrets.
  expect((await request('exports', 'POST', body, env)).status).toBe(403);
  expect(state.create).not.toHaveBeenCalled();
  auth = {
    ...auth,
    tenantScope: ['*'],
    globalPermissions: [ADMIN_PERMISSIONS.BACKUPS_EXPORT],
  };
  expect((await request('exports', 'POST', body, env)).status).toBe(201);
  expect(state.create).toHaveBeenCalledTimes(1);
});
it('rejects source injection, missing export permission and sensitive detail without permission', async () => {
  const env = { TENANT_BACKUP_WRAPPING_KEY: 'ab'.repeat(32), EXPORT_ARTIFACTS: {} };
  expect(
    (
      await request(
        'exports',
        'POST',
        JSON.stringify({ idempotencyKey: 'request', selection, source: { tenantId: 'other' } }),
        env
      )
    ).status
  ).toBe(400);
  expect(
    (
      await request(
        'exports',
        'POST',
        JSON.stringify({
          idempotencyKey: 'request',
          selection: { ...selection, logs: { ...selection.logs, sensitive: true } },
        }),
        env
      )
    ).status
  ).toBe(403);
  auth.permissions = [ADMIN_PERMISSIONS.BACKUPS_READ, ADMIN_PERMISSIONS.BACKUPS_MANAGE];
  expect(
    (
      await request(
        'exports',
        'POST',
        JSON.stringify({ idempotencyKey: 'request', selection }),
        env
      )
    ).status
  ).toBe(403);
  expect(state.create).not.toHaveBeenCalled();
  expect(stepUp.gate).not.toHaveBeenCalled();
});

it('starts only a current export source and propagates key or revision conflicts', async () => {
  const env = { TENANT_BACKUP_WRAPPING_KEY: 'ab'.repeat(32), EXPORT_ARTIFACTS: {} };
  state.load.mockResolvedValue({
    kind: 'export',
    selection,
    source: { tenantId: 'tenant-a', issuer: 'https://canonical.example', productVersion: '0.5.2' },
  });
  state.start.mockResolvedValue({
    id: 'operation',
    state: 'queued',
    phase: 'prepare',
    revision: 1,
  });
  const body = JSON.stringify({ challengeId: 'challenge', revision: 0 });
  expect((await request('operation/start', 'POST', body, env)).status).toBe(202);
  expect(state.start).toHaveBeenCalledWith(
    expect.objectContaining({
      tenantId: 'tenant-a',
      operationId: 'operation',
      actorId: 'admin',
      challengeId: 'challenge',
      revision: 0,
    })
  );
  state.start.mockResolvedValue(null);
  expect((await request('operation/start', 'POST', body, env)).status).toBe(409);
  state.start.mockClear();
  state.load.mockResolvedValue({
    kind: 'export',
    selection,
    source: { tenantId: 'tenant-a', issuer: 'https://changed.example', productVersion: '0.5.2' },
  });
  expect((await request('operation/start', 'POST', body, env)).status).toBe(409);
  expect(state.start).not.toHaveBeenCalled();
});

it('starts an import with import permission and import storage', async () => {
  state.load.mockResolvedValue({
    kind: 'import',
    selection,
    source: { tenantId: 'tenant-a', issuer: 'https://canonical.example', productVersion: '0.5.2' },
  });
  const body = JSON.stringify({
    challenges: [{ inputId: 'upload-original', challengeId: 'challenge' }],
    revision: 0,
  });
  const env = { TENANT_BACKUP_WRAPPING_KEY: 'ab'.repeat(32), IMPORT_ARTIFACTS: {} };
  expect((await request('operation/start', 'POST', body, env)).status).toBe(202);
  expect(state.startImport).toHaveBeenCalledWith(
    expect.objectContaining({
      challenges: [{ inputId: 'upload-original', challengeId: 'challenge' }],
    })
  );
  auth.permissions = auth.permissions?.filter(
    (permission) => permission !== ADMIN_PERMISSIONS.BACKUPS_IMPORT
  );
  expect((await request('operation/start', 'POST', body, env)).status).toBe(403);
  auth.permissions?.push(ADMIN_PERMISSIONS.BACKUPS_IMPORT);
  expect(
    (
      await request('operation/start', 'POST', body, {
        TENANT_BACKUP_WRAPPING_KEY: 'ab'.repeat(32),
      })
    ).status
  ).toBe(503);
});

it('rejects import start before enqueueing when the restore tenant is still active', async () => {
  state.load.mockResolvedValue({
    kind: 'import',
    selection,
    source: { tenantId: 'tenant-a', issuer: 'https://canonical.example', productVersion: '0.5.2' },
  });
  state.platformQueryOne.mockResolvedValue({ lifecycle_state: 'active' });
  const response = await request(
    'operation/start',
    'POST',
    JSON.stringify({
      challenges: [{ inputId: 'upload-original', challengeId: 'challenge' }],
      revision: 0,
    }),
    { TENANT_BACKUP_WRAPPING_KEY: 'ab'.repeat(32), IMPORT_ARTIFACTS: {}, DB: {} }
  );

  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: 'backup_restore_target_not_provisioning' });
  expect(state.startImport).not.toHaveBeenCalled();
});

it('rejects creation and start without artifact storage before enqueueing work', async () => {
  const env = { TENANT_BACKUP_WRAPPING_KEY: 'ab'.repeat(32) };
  const create = await request(
    'exports',
    'POST',
    JSON.stringify({ idempotencyKey: 'request', selection }),
    env
  );
  expect(create.status).toBe(503);
  expect(await create.json()).toEqual({ error: 'backup_storage_unavailable' });
  expect(state.create).not.toHaveBeenCalled();
  state.load.mockResolvedValue({
    kind: 'export',
    selection,
    source: { tenantId: 'tenant-a', issuer: 'https://canonical.example', productVersion: '0.5.2' },
  });
  const start = await request(
    'operation/start',
    'POST',
    JSON.stringify({ challengeId: 'challenge', revision: 0 }),
    env
  );
  expect(start.status).toBe(503);
  expect(await start.json()).toEqual({ error: 'backup_storage_unavailable' });
  expect(state.start).not.toHaveBeenCalled();
  expect(state.audit).not.toHaveBeenCalled();
});

it('downloads ciphertext only after authorization and audit persistence', async () => {
  state.load.mockResolvedValue({ kind: 'export', selection: { logs: { sensitive: false } } });
  state.download.mockResolvedValue({
    byteCount: 3,
    chunks: (async function* () {
      expect(state.audit).toHaveBeenCalled();
      yield new Uint8Array([1, 2, 3]);
    })(),
  });
  const response = await request('operation/download', 'GET', undefined, { EXPORT_ARTIFACTS: {} });
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(response.headers.get('Content-Disposition')).toContain('attachment');
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  expect(state.download).toHaveBeenCalledWith(
    expect.objectContaining({ tenantId: 'tenant-a', operationId: 'operation' })
  );
});
it('rejects download without export permission, fresh authentication, or sensitive-log permission', async () => {
  auth.permissions = [ADMIN_PERMISSIONS.BACKUPS_READ];
  expect((await request('operation/download')).status).toBe(403);
  auth.permissions.push(ADMIN_PERMISSIONS.BACKUPS_EXPORT);
  auth.authenticationTimeMs = Date.now() - 600000;
  expect((await request('operation/download')).status).toBe(403);
  auth.authenticationTimeMs = Date.now();
  state.load.mockResolvedValue({ kind: 'export', selection: { logs: { sensitive: true } } });
  expect((await request('operation/download')).status).toBe(403);
  expect(state.download).not.toHaveBeenCalled();
});
it('does not stream when audit fails and reports expired downloads without audit success', async () => {
  state.load.mockResolvedValue({ kind: 'export', selection: { logs: { sensitive: false } } });
  const started = vi.fn();
  state.download.mockResolvedValue({
    byteCount: 3,
    chunks: (async function* () {
      started();
      yield new Uint8Array([1, 2, 3]);
    })(),
  });
  state.audit.mockResolvedValue(false);
  expect(
    (await request('operation/download', 'GET', undefined, { EXPORT_ARTIFACTS: {} })).status
  ).toBe(503);
  expect(started).not.toHaveBeenCalled();
  state.audit.mockClear();
  state.download.mockRejectedValue(new Error('expired'));
  expect(
    (await request('operation/download', 'GET', undefined, { EXPORT_ARTIFACTS: {} })).status
  ).toBe(409);
  expect(state.audit).not.toHaveBeenCalled();
});

it('returns an independently authenticated export receipt only after a successful audit', async () => {
  const receipt = {
    formatVersion: 1,
    operationId: 'operation',
    receipt: { parts: [{ size: 7, sha256: 'a'.repeat(64) }] },
  };
  state.receipt.mockResolvedValue(receipt);
  const response = await request('operation/export-receipt');
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual(receipt);
  expect(state.receipt).toHaveBeenCalledWith(
    expect.objectContaining({
      tenantId: 'tenant-a',
      operationId: 'operation',
      intent: expect.objectContaining({ kind: 'export' }) as unknown,
    })
  );
  expect(state.audit).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      action: 'tenant_backup.export_receipt_read',
      resourceId: 'operation',
    })
  );
  state.audit.mockResolvedValue(null);
  expect((await request('operation/export-receipt')).status).toBe(503);
});
it.each(['permission', 'stale', 'no-mfa', 'machine', 'tenant', 'sensitive'])(
  'denies export receipt for %s without reading metadata',
  async (kind) => {
    if (kind === 'permission') auth.permissions = [ADMIN_PERMISSIONS.BACKUPS_READ];
    if (kind === 'stale') auth.authenticationTimeMs = 1;
    if (kind === 'no-mfa') auth.mfaVerified = false;
    if (kind === 'machine') auth.actorType = 'agent';
    if (kind === 'tenant') auth.tenantId = 'tenant-b';
    if (kind === 'sensitive')
      state.load.mockResolvedValue({ kind: 'export', selection: { logs: { sensitive: true } } });
    expect((await request('operation/export-receipt')).status).toBe(403);
    expect(state.receipt).not.toHaveBeenCalled();
  }
);
it('redacts receipt failures and never audits unavailable metadata as successful', async () => {
  state.receipt.mockRejectedValue(new Error('PRIVATE: source object or database details'));
  const response = await request('operation/export-receipt');
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: 'backup_export_receipt_unavailable' });
  expect(state.audit).not.toHaveBeenCalled();
});

const stepUpRefusal = () =>
  new Response(JSON.stringify({ error: 'step_up_required' }), {
    status: 403,
    headers: { 'Content-Type': 'application/json' },
  });
const importPreview = (adminMapping = false) => ({
  operation: {
    id: 'operation',
    kind: 'import',
    state: 'waiting',
    phase: 'await_restore_approval',
    revision: 3,
    request_digest: 'ab'.repeat(32),
  },
  intent: { kind: 'import', selection: adminMapping ? { ...selection, admin: true } : selection },
  view: {
    ...(adminMapping
      ? {
          adminMapping: {
            revision: 1,
            state: 'open',
            sourceCount: 1,
            mappedCount: 1,
            complete: true,
            digest: null,
          },
        }
      : {}),
    preview: { planDigest: 'cd'.repeat(32), canApprove: true },
  },
});

it('needs step-up to approve a restore, bound to the plan digest and revision', async () => {
  state.getView.mockResolvedValue(importPreview());
  const body = JSON.stringify({ revision: 3, planDigest: 'cd'.repeat(32) });
  expect((await request('operation/approve', 'POST', body)).status).toBe(202);
  expect(stepUp.gate).toHaveBeenCalledTimes(1);
  expect(stepUp.gate).toHaveBeenCalledWith(expect.anything(), {
    operation: 'dr.restore',
    targetTenantId: 'tenant-a',
    targetIds: ['operation'],
    params: {
      step: 'approve',
      plan_digest: 'cd'.repeat(32),
      revision: 3,
      admin_mapping_revision: null,
    },
  });
});

it('binds the Admin mapping revision into the restore approval', async () => {
  state.getView.mockResolvedValue(importPreview(true));
  const body = JSON.stringify({
    revision: 3,
    planDigest: 'cd'.repeat(32),
    adminMappingRevision: 1,
  });
  expect((await request('operation/approve', 'POST', body)).status).toBe(202);
  expect(stepUp.gate).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      params: expect.objectContaining({ admin_mapping_revision: 1 }) as unknown,
    })
  );
});

it('does not approve a restore, audit it or resume it when step-up is refused', async () => {
  state.getView.mockResolvedValue(importPreview());
  stepUp.gate.mockResolvedValueOnce(stepUpRefusal());
  const response = await request(
    'operation/approve',
    'POST',
    JSON.stringify({ revision: 3, planDigest: 'cd'.repeat(32) })
  );
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: 'step_up_required' });
  expect(state.audit).not.toHaveBeenCalled();
  expect(state.resume).not.toHaveBeenCalled();
});

it('does not spend a receipt on a stale or invalid restore approval', async () => {
  state.getView.mockResolvedValue(importPreview());
  const stale = await request(
    'operation/approve',
    'POST',
    JSON.stringify({ revision: 2, planDigest: 'cd'.repeat(32) })
  );
  expect(stale.status).toBe(409);
  const invalid = await request('operation/approve', 'POST', JSON.stringify({ revision: 3 }));
  expect(invalid.status).toBe(400);
  expect(stepUp.gate).not.toHaveBeenCalled();
});

it('needs step-up to start a restore, and not to start an export', async () => {
  const source = {
    tenantId: 'tenant-a',
    issuer: 'https://canonical.example',
    productVersion: '0.5.2',
  };
  const env = { TENANT_BACKUP_WRAPPING_KEY: 'ab'.repeat(32), IMPORT_ARTIFACTS: {} };
  state.load.mockResolvedValue({ kind: 'import', selection, source });
  const body = JSON.stringify({
    challenges: [{ inputId: 'upload-original', challengeId: 'challenge' }],
    revision: 0,
  });

  stepUp.gate.mockResolvedValueOnce(stepUpRefusal());
  expect((await request('operation/start', 'POST', body, env)).status).toBe(403);
  expect(state.startImport).not.toHaveBeenCalled();
  expect(state.audit).not.toHaveBeenCalled();

  expect((await request('operation/start', 'POST', body, env)).status).toBe(202);
  expect(stepUp.gate).toHaveBeenLastCalledWith(expect.anything(), {
    operation: 'dr.restore',
    targetTenantId: 'tenant-a',
    targetIds: ['operation'],
    params: {
      step: 'start',
      revision: 0,
      challenges: [{ inputId: 'upload-original', challengeId: 'challenge' }],
    },
  });

  // Duplicated challenges, or an operation not waiting at this revision, never reach the gate.
  stepUp.gate.mockClear();
  const duplicated = JSON.stringify({
    challenges: [
      { inputId: 'upload-original', challengeId: 'challenge' },
      { inputId: 'upload-original', challengeId: 'challenge-2' },
    ],
    revision: 0,
  });
  expect((await request('operation/start', 'POST', duplicated, env)).status).toBe(400);
  state.importStartable.mockResolvedValueOnce(false);
  expect((await request('operation/start', 'POST', body, env)).status).toBe(409);
  expect(stepUp.gate).not.toHaveBeenCalled();

  stepUp.gate.mockClear();
  state.start.mockResolvedValue({
    id: 'operation',
    state: 'queued',
    phase: 'prepare',
    revision: 1,
  });
  state.load.mockResolvedValue({ kind: 'export', selection, source });
  const exportBody = JSON.stringify({ challengeId: 'challenge', revision: 0 });
  expect(
    (await request('operation/start', 'POST', exportBody, { ...env, EXPORT_ARTIFACTS: {} })).status
  ).toBe(202);
  expect(stepUp.gate).not.toHaveBeenCalled();
});

it('does not spend a receipt when a restore start is invalid or its target is not provisioning', async () => {
  const source = {
    tenantId: 'tenant-a',
    issuer: 'https://canonical.example',
    productVersion: '0.5.2',
  };
  const env = { TENANT_BACKUP_WRAPPING_KEY: 'ab'.repeat(32), IMPORT_ARTIFACTS: {} };
  state.load.mockResolvedValue({ kind: 'import', selection, source });
  const bad = JSON.stringify({ challenges: [], revision: 0 });
  expect((await request('operation/start', 'POST', bad, env)).status).toBe(400);
  expect(stepUp.gate).not.toHaveBeenCalled();

  state.platformQueryOne.mockResolvedValue({ lifecycle_state: 'active' });
  const body = JSON.stringify({
    challenges: [{ inputId: 'upload-original', challengeId: 'challenge' }],
    revision: 0,
  });
  expect((await request('operation/start', 'POST', body, env)).status).toBe(409);
  expect(stepUp.gate).not.toHaveBeenCalled();
});

it('leaves request, mapping and key steps to the approval and start gates', async () => {
  state.getView.mockResolvedValue(importPreview(true));
  const updated = await request(
    'operation/admin-mappings',
    'PUT',
    JSON.stringify({ sourceAdminId: 'source-admin', targetAdminId: 'target-admin' })
  );
  expect(updated.status).toBe(200);
  expect(stepUp.gate).not.toHaveBeenCalled();
});
