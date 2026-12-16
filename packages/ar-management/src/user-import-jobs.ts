import {
  AccountCreationOperationRepository,
  hashAccountCreationRequest,
} from './account-creation-operation';
import { accountLifecycleAuditFromJob } from './account-lifecycle-audit';
import { executeDurableInitialAccountDirectoryWrite } from './account-directory-producer';
import { writeCanonicalAccountAuthoritative } from './account-authoritative-write';
import { CrossShardAccountExactSearchService } from './cross-shard-account-list';
import {
  decryptObjectArtifact,
  type DatabaseAdapter,
  type DatabaseSource,
  type Env,
  encryptObjectArtifact,
  CanonicalRuntimeUserStore,
  ensureDatabaseAdapter,
  generateUserIdFromSettings,
  invalidateUserCache,
  persistCustomClaimWrite,
  withGroupInputWrite,
  resolveAuthCorePersistenceAdapterFromEnv,
  resolveCustomClaimRuntimeSourcesFromEnv,
  syncUserLifecycleState,
  createEnvAccountAuthStateFollower,
  type AccountLifecycleAudit,
  transitionAccountLifecycleOnCore,
  validateCustomClaimWrite,
  DefaultIALUnavailableError,
  ProfileUpdateInProgressError,
  InitialAssuranceRecordError,
  resolveTenantPolicyInitialAssurance,
  type InitialAssuranceEvidence,
} from '@authrim/ar-lib-core';
import { loadCatalogObjectJson } from '@authrim/ar-lib-core/services/object-artifact-store';
import {
  ADMIN_USER_CREATE_RESERVED_FIELDS,
  ASSURANCE_IMPORT_COLUMNS,
  extractCustomClaimInput,
  VALID_USER_LIFECYCLE_STATES,
} from './admin-shared';
import { materializeEncryptedObjectArtifact } from './object-artifact-materialization';
import {
  BULK_JOBS_CAPABILITY_BLOCKED_ERROR,
  isAdminJobAllowedForTenantLifecycle,
  isBulkJobBlocked,
  readAdminJobTenantLifecycleState,
} from './admin-job-executor';
import {
  applyImportedAssurance,
  importedAssuranceEvidence,
  assertAssuranceColumnsFree,
  parseImportedAssurance,
  type ImportedAssurance,
} from './user-import-assurance';

export const USER_IMPORT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const USER_IMPORT_BATCH_SIZE = 100;
export const USER_IMPORT_ORPHAN_RETENTION_MS = 24 * 60 * 60 * 1000;
const USER_IMPORT_CLEANUP_CURSOR_KEY = 'jobs:r2-maintenance:import-artifacts-cursor';
const USER_IMPORT_CLEANUP_BATCH_SIZE = 200;

const USER_IMPORT_MAX_RESULT_ARTIFACT_BYTES = 10 * 1024 * 1024;
const USER_IMPORT_MAX_FAILURE_DETAILS = 1000;
const USER_IMPORT_MAX_LOG_ENTRIES = 2000;
const IMPORT_RESULT_FAILURE_PREVIEW_LIMIT = 25;
const IMPORT_RESULT_LOG_PREVIEW_LIMIT = 40;
const ENCRYPTED_OBJECT_CONTENT_TYPE = 'application/vnd.authrim.object-envelope+json';

const USER_IMPORT_DEFAULT_HEADERS = [
  'email',
  'name',
  'given_name',
  'family_name',
  'nickname',
  'preferred_username',
  'picture',
  'email_verified',
  'phone_number',
  'phone_number_verified',
  'user_type',
  'status',
  'lifecycle_state',
] as const;

const USER_IMPORT_ALLOWED_STATUSES = new Set(['active', 'suspended', 'locked']);
const USER_IMPORT_ALLOWED_TYPES = new Set(['end_user', 'admin', 'm2m']);
const USER_IMPORT_FORBIDDEN_CREDENTIAL_FIELDS = new Set([
  'password',
  'password_hash',
  'password_hash_envelope',
  'legacy_password_hash',
  'legacy_hash',
  'hash_algorithm',
  'salt',
]);

async function readR2ObjectTextWithLimit(object: R2ObjectBody, maxBytes: number): Promise<string> {
  if (typeof object.size === 'number' && object.size > maxBytes) {
    throw new Error(`Object exceeds maximum size: ${object.size} > ${maxBytes} bytes`);
  }
  if (!object.body) {
    const text = await object.text();
    const byteLength = new TextEncoder().encode(text).byteLength;
    if (byteLength > maxBytes) {
      throw new Error(`Object exceeds maximum size: ${byteLength} > ${maxBytes} bytes`);
    }
    return text;
  }

  const reader = object.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new Error(`Object exceeds maximum size: ${totalBytes} > ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

const IMPORT_RESERVED_FIELDS = new Set<string>([
  ...ADMIN_USER_CREATE_RESERVED_FIELDS,
  'status',
  'lifecycle_state',
  // The identity assurance columns: evidence, never custom attributes.
  ...ASSURANCE_IMPORT_COLUMNS,
]);

interface JobProgressState {
  total: number;
  processed: number;
  succeeded: number;
  failed: number;
  skipped: number;
  percentage: number;
  current_item?: string;
  stage: 'queued' | 'processing' | 'completed' | 'validation';
}

export interface ImportJobFailure {
  row?: number;
  error_code: string;
  /** The row may succeed if imported again (nothing is wrong with it). */
  retryable?: boolean;
  field?: string;
  message?: string;
  email?: string;
}

export interface ImportJobLogEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  code: string;
  message: string;
  row?: number;
  email?: string;
}

interface ImportJobArtifact {
  job_id: string;
  tenant_id: string;
  input_r2_key: string;
  options: UserImportJobOptions;
  summary: {
    total: number;
    succeeded: number;
    failed: number;
    skipped: number;
  };
  failures: ImportJobFailure[];
  logs: ImportJobLogEntry[];
  updated_at: string;
  completed_at?: string;
}

interface UserImportJobOptions {
  skip_header: boolean;
  on_duplicate: 'update' | 'skip' | 'error';
  validate_only: boolean;
}

interface UserImportArtifactPin {
  checksum_sha256: string;
  etag: string;
  size_bytes: number;
  content_type: string;
}

interface UserImportJobConfig extends UserImportJobOptions {
  artifact: UserImportArtifactPin;
}

interface UserImportJobRow {
  id: string;
  tenant_id: string;
  status: 'pending' | 'processing' | 'completed' | 'failed' | 'partial_failure';
  progress: string | null;
  config: string | null;
  input_r2_key: string | null;
  result_r2_key: string | null;
  object_catalog_id: string | null;
  created_at: number;
}

export interface UserImportArtifactCleanupSummary {
  scanned: number;
  deleted: number;
  retainedActive: number;
  retainedYoung: number;
  failures: number;
  cursor: string | null;
}

interface ImportedUserRowInput {
  email: string;
  name?: string;
  given_name?: string;
  family_name?: string;
  nickname?: string;
  preferred_username?: string;
  picture?: string;
  email_verified?: boolean;
  phone_number?: string;
  phone_number_verified?: boolean;
  user_type?: 'end_user' | 'admin' | 'm2m';
  status?: 'active' | 'suspended' | 'locked';
  lifecycle_state?: string;
  [key: string]: string | boolean | number | null | undefined;
}

interface ImportedUserRowResult {
  outcome: 'created' | 'updated' | 'skipped' | 'validated' | 'pending';
  userId?: string;
  message: string;
}

interface UserImportJobRuntime {
  tenantId: string;
  jobId: string;
  /** When the job was created (epoch ms): see UserImportRuntime. */
  importedAt?: number;
  env: Env;
  metadata: DatabaseAdapter;
}
interface UserImportRuntime {
  tenantId: string;
  jobId: string;
  /** When the job was created: the time an asserted IAL counts from when its row gives none. */
  importedAt?: number;
  env: Env;
  coreAdapter: DatabaseAdapter;
  piiAdapter: DatabaseAdapter;
  runtimeUsers: CanonicalRuntimeUserStore;
  customClaimSources: {
    schemaDb: DatabaseAdapter;
    nonPiiDb: DatabaseAdapter;
    piiDb: DatabaseAdapter;
  };
}

/** The audit an imported row's lifecycle change co-commits (fails closed without DB_ADMIN). */
function importLifecycleAudit(
  runtime: { env: Env; jobId: string },
  target: string
): AccountLifecycleAudit {
  const action =
    target === 'suspended'
      ? 'user.suspended'
      : target === 'locked'
        ? 'user.locked'
        : target === 'active'
          ? 'user.activated'
          : 'user.lifecycle_changed';
  return accountLifecycleAuditFromJob(runtime.env, action, 'user-import', {
    job_id: runtime.jobId,
  });
}

interface CsvRecordParseResult {
  records: Array<Record<string, string>>;
  headers: string[];
}

function computeProgress(
  progress: Omit<JobProgressState, 'percentage'> & Partial<Pick<JobProgressState, 'percentage'>>
): JobProgressState {
  const percentage =
    progress.total > 0 ? Math.min(100, Math.round((progress.processed / progress.total) * 100)) : 0;

  return {
    total: progress.total,
    processed: progress.processed,
    succeeded: progress.succeeded,
    failed: progress.failed,
    skipped: progress.skipped,
    percentage,
    current_item: progress.current_item,
    stage: progress.stage,
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

function toPreviewFailures(failures: ImportJobFailure[]): ImportJobFailure[] {
  return failures.slice(0, IMPORT_RESULT_FAILURE_PREVIEW_LIMIT);
}

function toPreviewLogs(logs: ImportJobLogEntry[]): ImportJobLogEntry[] {
  return logs.slice(-IMPORT_RESULT_LOG_PREVIEW_LIMIT);
}

export function sanitizeUserImportFilename(filename: string): string {
  const trimmed = filename.trim();
  const fallback = 'users-import.csv';
  if (!trimmed) {
    return fallback;
  }

  const safe = trimmed
    .replace(/[/\\?%*:|"<>]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  return safe || fallback;
}

export function buildUserImportUploadKey(
  tenantId: string,
  uploadId: string,
  filename: string
): string {
  return `imports/${tenantId}/${uploadId}/${sanitizeUserImportFilename(filename)}`;
}

export function buildUserImportResultKey(tenantId: string, jobId: string): string {
  return `exports/${tenantId}/users-import/${jobId}/result.json`;
}

export async function deleteTerminalUserImportInput(
  bucket: R2Bucket,
  job: Pick<UserImportJobRow, 'id' | 'tenant_id' | 'input_r2_key'>,
  logger: { error: (message: string, meta?: Record<string, unknown>, err?: Error) => void }
): Promise<void> {
  if (!job.input_r2_key || !job.input_r2_key.startsWith(`imports/${job.tenant_id}/`)) {
    return;
  }
  try {
    await bucket.delete(job.input_r2_key);
  } catch (error) {
    logger.error(
      'Terminal user import input cleanup failed',
      { job_id: job.id, tenant_id: job.tenant_id },
      error as Error
    );
  }
}

export async function cleanupOrphanedUserImportUploads(
  env: Env,
  logger: {
    info: (message: string, meta?: Record<string, unknown>) => void;
    error: (message: string, meta?: Record<string, unknown>, err?: Error) => void;
  },
  nowMs = Date.now()
): Promise<UserImportArtifactCleanupSummary> {
  const bucket = env.IMPORT_ARTIFACTS;
  if (!bucket) {
    return {
      scanned: 0,
      deleted: 0,
      retainedActive: 0,
      retainedYoung: 0,
      failures: 0,
      cursor: null,
    };
  }

  const adapter = await resolveAuthCorePersistenceAdapterFromEnv(
    env,
    'management-user-import-artifact-cleanup'
  );
  const storedCursor = env.AUTHRIM_CONFIG
    ? (await env.AUTHRIM_CONFIG.get(USER_IMPORT_CLEANUP_CURSOR_KEY))?.trim() || undefined
    : undefined;
  const listOptions: R2ListOptions = {
    prefix: 'imports/',
    limit: USER_IMPORT_CLEANUP_BATCH_SIZE,
    cursor: storedCursor,
    include: ['customMetadata'],
  };
  const listed = await bucket.list(listOptions);
  const summary: UserImportArtifactCleanupSummary = {
    scanned: listed.objects.length,
    deleted: 0,
    retainedActive: 0,
    retainedYoung: 0,
    failures: 0,
    cursor: listed.truncated ? (listed.cursor ?? null) : null,
  };

  for (const object of listed.objects) {
    const metadata = (object as R2Object & { customMetadata?: Record<string, string> })
      .customMetadata;
    const expiresAt = Number.parseInt(metadata?.expires_at ?? '', 10);
    const uploadedAt = object.uploaded instanceof Date ? object.uploaded.getTime() : nowMs;
    const eligibleAt = Number.isFinite(expiresAt)
      ? expiresAt
      : uploadedAt + USER_IMPORT_ORPHAN_RETENTION_MS;
    if (eligibleAt > nowMs) {
      summary.retainedYoung += 1;
      continue;
    }

    const activeJob = await adapter.queryOne<{ id: string }>(
      `SELECT id
       FROM admin_jobs
       WHERE input_object_key = ?
         AND status IN ('pending', 'processing')
       LIMIT 1`,
      [object.key]
    );
    if (activeJob) {
      summary.retainedActive += 1;
      continue;
    }

    try {
      await bucket.delete(object.key);
      summary.deleted += 1;
    } catch (error) {
      summary.failures += 1;
      logger.error(
        'Orphaned user import upload cleanup failed',
        { object_key: object.key },
        error as Error
      );
    }
  }

  if (env.AUTHRIM_CONFIG) {
    if (summary.cursor) {
      await env.AUTHRIM_CONFIG.put(USER_IMPORT_CLEANUP_CURSOR_KEY, summary.cursor);
    } else {
      await env.AUTHRIM_CONFIG.delete(USER_IMPORT_CLEANUP_CURSOR_KEY);
    }
  }
  logger.info('User import artifact cleanup completed', { ...summary });
  if (summary.failures > 0) {
    throw new Error('user_import_artifact_cleanup_partial_failure');
  }
  return summary;
}

export function assertUserImportJobStorageKeys(job: {
  id: string;
  tenant_id: string;
  input_r2_key: string | null;
  result_r2_key?: string | null;
}): asserts job is {
  id: string;
  tenant_id: string;
  input_r2_key: string;
  result_r2_key?: string | null;
} {
  if (!job.input_r2_key) {
    throw new Error('input_r2_key is missing');
  }

  if (!job.input_r2_key.startsWith(`imports/${job.tenant_id}/`)) {
    throw new Error('input_r2_key does not belong to the job tenant');
  }

  if (job.result_r2_key && !job.result_r2_key.startsWith(`exports/${job.tenant_id}/`)) {
    throw new Error('result_r2_key does not belong to the job tenant');
  }
}

export function parseUserImportCsv(
  csvText: string,
  options: Pick<UserImportJobOptions, 'skip_header'>
): CsvRecordParseResult {
  const rows = parseCsvRows(csvText).filter((row) => row.some((cell) => cell.trim().length > 0));
  if (rows.length === 0) {
    return { records: [], headers: [] };
  }

  let headers: string[];
  let dataRows: string[][];

  if (options.skip_header) {
    headers = rows[0].map((value, index) => normalizeHeader(value, index));
    dataRows = rows.slice(1);
  } else {
    headers = rows[0].map(
      (_, index) => USER_IMPORT_DEFAULT_HEADERS[index] ?? `column_${index + 1}`
    );
    dataRows = rows;
  }

  const records = dataRows.map((row) => {
    const record: Record<string, string> = {};
    for (let index = 0; index < headers.length; index += 1) {
      record[headers[index]] = row[index] ?? '';
    }
    return record;
  });

  return { records, headers };
}

function parseCsvRows(csvText: string): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = '';
  let inQuotes = false;

  const text = csvText.replace(/^\uFEFF/, '');

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];

    if (inQuotes) {
      if (char === '"') {
        if (next === '"') {
          currentCell += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        currentCell += char;
      }
      continue;
    }

    if (char === '"') {
      inQuotes = true;
      continue;
    }

    if (char === ',') {
      currentRow.push(currentCell);
      currentCell = '';
      continue;
    }

    if (char === '\r') {
      if (next === '\n') {
        index += 1;
      }
      currentRow.push(currentCell);
      rows.push(currentRow);
      currentRow = [];
      currentCell = '';
      continue;
    }

    if (char === '\n') {
      currentRow.push(currentCell);
      rows.push(currentRow);
      currentRow = [];
      currentCell = '';
      continue;
    }

    currentCell += char;
  }

  if (currentCell.length > 0 || currentRow.length > 0) {
    currentRow.push(currentCell);
    rows.push(currentRow);
  }

  return rows;
}

function normalizeHeader(value: string, index: number): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');

  return normalized || `column_${index + 1}`;
}

function parseImportCellValue(value: string): string | boolean | number | null | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  if (trimmed === 'null') {
    return null;
  }

  if (trimmed === 'true') {
    return true;
  }

  if (trimmed === 'false') {
    return false;
  }

  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }

  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed) as string | boolean | number | null;
    } catch {
      return trimmed;
    }
  }

  return trimmed;
}

function parseOptionalBoolean(
  value: string | undefined,
  field: 'email_verified' | 'phone_number_verified'
): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }

  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }

  if (['true', '1', 'yes', 'y'].includes(normalized)) {
    return true;
  }

  if (['false', '0', 'no', 'n'].includes(normalized)) {
    return false;
  }

  throw new Error(`Invalid boolean value for ${field}: ${value}`);
}

export function normalizeImportRecord(record: Record<string, string>): ImportedUserRowInput {
  return normalizeImportRow(record).input;
}

/** A CSV row as the user it describes and the identity assurance it asserts (null: none). */
export function normalizeImportRow(
  record: Record<string, string>,
  now: number = Date.now()
): { input: ImportedUserRowInput; assurance: ImportedAssurance | null } {
  if (Object.keys(record).some((key) => key.trim().toLowerCase() === 'registration_state')) {
    throw new Error('registration_state is read-only');
  }
  const email = record.email?.trim();
  if (!email) {
    throw new Error('Email is required');
  }

  for (const [key, value] of Object.entries(record)) {
    if (USER_IMPORT_FORBIDDEN_CREDENTIAL_FIELDS.has(key.trim().toLowerCase())) {
      throw new Error(`Unsupported credential field in user import: ${key}`);
    }
    if (key.trim().toLowerCase().startsWith('password_') && value.trim()) {
      throw new Error(`Unsupported credential field in user import: ${key}`);
    }
  }

  const result: ImportedUserRowInput = {
    email,
  };

  const reservedStringFields = [
    'name',
    'given_name',
    'family_name',
    'nickname',
    'preferred_username',
    'picture',
    'phone_number',
  ] as const;

  for (const field of reservedStringFields) {
    const raw = record[field]?.trim();
    if (raw) {
      result[field] = raw;
    }
  }

  result.email_verified = parseOptionalBoolean(record.email_verified, 'email_verified');
  result.phone_number_verified = parseOptionalBoolean(
    record.phone_number_verified,
    'phone_number_verified'
  );

  const userType = record.user_type?.trim() as ImportedUserRowInput['user_type'] | undefined;
  if (userType) {
    if (!USER_IMPORT_ALLOWED_TYPES.has(userType)) {
      throw new Error(`Unsupported user_type: ${userType}`);
    }
    result.user_type = userType;
  }

  const status = record.status?.trim() as ImportedUserRowInput['status'] | undefined;
  if (status) {
    if (!USER_IMPORT_ALLOWED_STATUSES.has(status)) {
      throw new Error(`Unsupported status: ${status}`);
    }
    result.status = status;
  }

  const lifecycleState = record.lifecycle_state?.trim();
  if (lifecycleState) {
    if (!VALID_USER_LIFECYCLE_STATES.has(lifecycleState)) {
      throw new Error(`Unsupported lifecycle_state: ${lifecycleState}`);
    }
    result.lifecycle_state = lifecycleState;
  }

  for (const [key, rawValue] of Object.entries(record)) {
    if (IMPORT_RESERVED_FIELDS.has(key) || key === 'email') {
      continue;
    }
    result[key] = parseImportCellValue(rawValue);
  }

  return { input: result, assurance: parseImportedAssurance(record, now) };
}

async function createUserImportRuntime(
  env: Env,
  tenantId: string,
  jobId: string,
  createdAt?: number
): Promise<UserImportJobRuntime> {
  const sources = await resolveCustomClaimRuntimeSourcesFromEnv(env, tenantId);
  return {
    env,
    tenantId,
    jobId,
    // Seconds or milliseconds, as admin_jobs holds them.
    importedAt: createdAt ? (createdAt < 1e12 ? createdAt * 1000 : createdAt) : undefined,
    metadata: ensureDatabaseAdapter(sources.schemaDb, 'csv-metadata'),
  };
}

/** The job's request time (admin_jobs.created_at); a runtime without one asks now. */
function importRequestedAtMs(runtime: { importedAt?: number }): number {
  return runtime.importedAt ?? Date.now();
}

function isImportedUserActive(input: Pick<ImportedUserRowInput, 'status' | 'lifecycle_state'>) {
  if (input.lifecycle_state) {
    return input.lifecycle_state === 'active';
  }
  if (input.status) {
    return input.status === 'active';
  }
  return true;
}

function importedAccountAuthenticationLifecycle(
  input: Pick<ImportedUserRowInput, 'status' | 'lifecycle_state'>
): 'active' | 'suspended' | 'locked' | 'inactive' | null {
  const state = input.lifecycle_state ?? input.status;
  if (!state) return null;
  if (state === 'active' || state === 'suspended' || state === 'locked') return state;
  return 'inactive';
}

async function createImportedUser(
  runtime: UserImportJobRuntime,
  input: ImportedUserRowInput,
  assurance: ImportedAssurance | null,
  validateOnly: boolean,
  rowNumber: number,
  resuming = false
): Promise<ImportedUserRowResult> {
  const validation = await validateCustomClaimWrite({
    db: runtime.metadata,
    schemaDb: runtime.metadata,
    dbPii: null,
    piiStorageAvailable: true,
    tenantId: runtime.tenantId,
    submitted: extractCustomClaimInput(input, IMPORT_RESERVED_FIELDS),
    requireCompleteRecord: true,
  });
  if (!validation.ok) throw new Error(validation.error ?? 'Invalid custom claim input');
  if (validateOnly) return { outcome: 'validated', message: `Validated create for ${input.email}` };
  // What the row asserts, else the tenant's default IAL for accounts the organisation creates,
  // recorded as evidence with the account. Not knowing the default, the row fails (to import
  // again) rather than create the account without the evidence.
  let initialAssurance: InitialAssuranceEvidence | null;
  try {
    initialAssurance = assurance
      ? importedAssuranceEvidence(assurance, runtime.jobId, runtime.importedAt)
      : await resolveTenantPolicyInitialAssurance(runtime.env, runtime.tenantId);
  } catch (error) {
    // An unfinished creation of this row (its operation exists) is resumed once the default can
    // be read; a row not begun simply fails.
    if (resuming && error instanceof DefaultIALUnavailableError) {
      throw new ImportAssuranceStepError(error, 'create');
    }
    throw error;
  }
  const operationId = await importRowOperationId(runtime, rowNumber);
  const result = await executeDurableInitialAccountDirectoryWrite(
    runtime.env,
    {
      tenantId: runtime.tenantId,
      actorId: `csv-import:${runtime.jobId}`,
      idempotencyKey: operationId,
      candidateOperationId: operationId,
      requestHash: await hashAccountCreationRequest(JSON.parse(JSON.stringify(input))),
      candidateUserId: await generateUserIdFromSettings(runtime.env, runtime.tenantId, runtime.env),
      email: input.email,
      residencyPolicyId: runtime.env.DEFAULT_RESIDENCY_PROFILE_ID ?? 'builtin:residency:default',
      residencyPartition: 'default',
    },
    {
      operationRepository: new AccountCreationOperationRepository(runtime.metadata),
      async writeAuthoritative(context) {
        const userId = context.publication.accountId.slice('account:'.length);
        // The Core account (unpublished) and its PII records first, outside any boundary; then the
        // group-input boundary around the custom fields and the lifecycle, as admin create does.
        // A crash in between leaves an unpublished account that the replay of this creation (the
        // same operation id) finds and completes: the boundary is begun and settled then.
        await writeCanonicalAccountAuthoritative({
          ...context,
          runtimeUser: {
            // A resumed creation finds the account and syncs it under the profile update lease.
            profileLease: true,
            active: isImportedUserActive(input),
            emailVerified: input.email_verified ?? false,
            phoneNumberVerified: input.phone_number_verified ?? false,
            userType: input.user_type ?? 'end_user',
            sourceRef: 'management:user-import',
            piiFields: {
              email: true,
              name: true,
              phone_number: true,
              given_name: true,
              family_name: true,
              nickname: true,
              preferred_username: true,
              picture: true,
            },
            sensitiveValues: {
              email: input.email,
              name: input.name ?? null,
              phone_number: input.phone_number ?? null,
              given_name: input.given_name ?? null,
              family_name: input.family_name ?? null,
              nickname: input.nickname ?? null,
              preferred_username: input.preferred_username ?? null,
              picture: input.picture ?? null,
            },
            inlineProfileFields: {
              ...(input.status ? { 'runtime.status': input.status } : {}),
              ...(input.lifecycle_state
                ? { 'runtime.lifecycle_state': input.lifecycle_state }
                : {}),
            },
          },
          initialAssurance,
        });
        await withGroupInputWrite(
          context.tenantCoreUsers,
          runtime.tenantId,
          userId,
          'csv:user-create',
          async () => {
            await persistCustomClaimWrite({
              db: context.tenantCoreUsers,
              dbPii: context.tenantPii,
              schemaDb: runtime.metadata,
              tenantId: runtime.tenantId,
              userId,
              validation,
            });
            const lifecycle = importedAccountAuthenticationLifecycle(input) ?? 'active';
            if (lifecycle !== 'active')
              // Core decides the imported restriction; a retry of this creation finds it applied.
              await transitionAccountLifecycleOnCore(
                {
                  core: ensureDatabaseAdapter(context.tenantCoreUsers, 'csv-account-lifecycle'),
                  authState: createEnvAccountAuthStateFollower(runtime.env),
                },
                {
                  tenantId: runtime.tenantId,
                  userId,
                  lifecycleState: lifecycle,
                  status: lifecycle,
                  operationId: context.publication.operationId,
                  // The job's request time: an administrator's change requested after the job
                  // was submitted wins over the imported state.
                  requestedVersionMs: importRequestedAtMs(runtime),
                  audit: importLifecycleAudit(runtime, lifecycle),
                }
              );
            else
              await syncUserLifecycleState({
                db: context.tenantCoreUsers,
                dbPii: context.tenantPii,
                schemaDb: runtime.metadata,
                stateDb: context.tenantCoreUsers,
                tenantId: runtime.tenantId,
                userId,
                accountAuthenticationEnv: runtime.env,
                requestedAtMs: importRequestedAtMs(runtime),
                lifecycleAudit: importLifecycleAudit(runtime, 'user.lifecycle_changed'),
              });
          }
        );
      },
    }
  ).catch((error: unknown) => {
    // The account is written; only its evidence is not. Writing the same creation again (the
    // operation is found by the row) records it once.
    if (error instanceof InitialAssuranceRecordError) {
      throw new ImportAssuranceStepError(error, 'create');
    }
    throw error;
  });
  return {
    outcome: result.delivery.status === 201 ? 'created' : 'pending',
    userId: result.operation.userId,
    message:
      result.delivery.status === 201
        ? `Created user ${input.email}`
        : 'Waiting for account directory publication',
  };
}
async function importRowOperationId(
  runtime: UserImportJobRuntime,
  rowNumber: number
): Promise<string> {
  return `csv-${await sha256Hex(JSON.stringify([runtime.tenantId, runtime.jobId, rowNumber]))}`;
}

/** Importing a public classification must not commit guest registration. */
export function resolveImportedAccountUserType(
  registrationState: string,
  requestedType: ImportedUserRowInput['user_type']
): string | undefined {
  if (registrationState !== 'guest') return requestedType;
  if (requestedType !== undefined && requestedType !== 'end_user') {
    throw new Error('Guest registration changes require the account upgrade flow');
  }
  return requestedType;
}

async function updateImportedUser(
  runtime: UserImportRuntime,
  userId: string,
  input: ImportedUserRowInput,
  assurance: ImportedAssurance | null,
  validateOnly: boolean,
  rowNumber: number
): Promise<ImportedUserRowResult> {
  const existingUser = await runtime.runtimeUsers.findById(userId, { includeInactive: true });
  if (!existingUser) {
    throw new Error(`User ${userId} not found`);
  }

  const userType = resolveImportedAccountUserType(existingUser.registration_state, input.user_type);

  const customFieldInput = extractCustomClaimInput(input, IMPORT_RESERVED_FIELDS);
  const customFieldValidation = await validateCustomClaimWrite({
    db: runtime.customClaimSources.nonPiiDb,
    dbPii: runtime.customClaimSources.piiDb,
    schemaDb: runtime.customClaimSources.schemaDb,
    tenantId: runtime.tenantId,
    userId,
    submitted: customFieldInput,
    requireCompleteRecord: true,
  });

  if (!customFieldValidation.ok) {
    const detail = customFieldValidation.error ?? 'Invalid custom claim input';
    throw new Error(detail);
  }

  if (validateOnly) {
    return {
      outcome: 'validated',
      userId,
      message: `Validated update for ${input.email}`,
    };
  }

  return withGroupInputWrite(
    runtime.coreAdapter,
    runtime.tenantId,
    userId,
    'csv:user-update',
    async () => {
      const targetLifecycle = importedAccountAuthenticationLifecycle(input);

      await runtime.runtimeUsers.syncUser(
        {
          userId,
          email: input.email,
          name: input.name ?? existingUser.name,
          active:
            input.status !== undefined || input.lifecycle_state !== undefined
              ? isImportedUserActive(input)
              : existingUser.active === 1,
          emailVerified: input.email_verified ?? Boolean(existingUser.email_verified),
          phoneNumberVerified:
            input.phone_number_verified ?? Boolean(existingUser.phone_number_verified),
          userType,
          sourceRef: 'management:user-import',
          piiFields: {
            email: true,
            name: input.name !== undefined,
            phone_number: input.phone_number !== undefined,
            given_name: input.given_name !== undefined,
            family_name: input.family_name !== undefined,
            nickname: input.nickname !== undefined,
            preferred_username: input.preferred_username !== undefined,
            picture: input.picture !== undefined,
          },
          sensitiveValues: {
            email: input.email,
            name: input.name,
            phone_number: input.phone_number,
            given_name: input.given_name,
            family_name: input.family_name,
            nickname: input.nickname,
            preferred_username: input.preferred_username,
            picture: input.picture,
          },
          inlineProfileFields: {
            ...(input.status ? { 'runtime.status': input.status } : {}),
            ...(input.lifecycle_state ? { 'runtime.lifecycle_state': input.lifecycle_state } : {}),
          },
        },
        // An administrative whole-record write: under the profile update lease.
        { keepExistingLifecycle: true, profileLease: true }
      );
      // The runtime sync above kept the lifecycle: a status the row asks for is a lifecycle
      // transition of its own, audited (Core decides; the authentication state follows). Core
      // already there: settled only.
      let lifecycleKept: string | null = null;
      if (targetLifecycle) {
        const transition = await transitionAccountLifecycleOnCore(
          {
            core: runtime.coreAdapter,
            authState: createEnvAccountAuthStateFollower(runtime.env),
          },
          {
            tenantId: runtime.tenantId,
            userId,
            lifecycleState: targetLifecycle,
            status: targetLifecycle,
            operationId: crypto.randomUUID(),
            // The job's request time, as every job path orders by: a change an administrator
            // requested after the job was submitted is never lifted by this row.
            requestedVersionMs: importRequestedAtMs(runtime),
            audit: importLifecycleAudit(runtime, targetLifecycle),
            convergeOnTarget: true,
          }
        );
        if (transition.outcome === 'superseded') lifecycleKept = transition.snapshot.lifecycleState;
      }

      const hasCustomFieldChanges =
        Object.keys(customFieldValidation.nonPiiValues).length > 0 ||
        Object.keys(customFieldValidation.piiValues).length > 0 ||
        customFieldValidation.nonPiiKeysToDelete.length > 0 ||
        customFieldValidation.piiKeysToDelete.length > 0;

      if (hasCustomFieldChanges) {
        await persistCustomClaimWrite({
          db: runtime.customClaimSources.nonPiiDb,
          dbPii: runtime.customClaimSources.piiDb,
          schemaDb: runtime.customClaimSources.schemaDb,
          tenantId: runtime.tenantId,
          userId,
          validation: customFieldValidation,
        });
        await syncUserLifecycleState({
          db: runtime.customClaimSources.nonPiiDb,
          dbPii: runtime.customClaimSources.piiDb,
          schemaDb: runtime.customClaimSources.schemaDb,
          stateDb: runtime.coreAdapter,
          tenantId: runtime.tenantId,
          userId,
          accountAuthenticationEnv: runtime.env,
          requestedAtMs: importRequestedAtMs(runtime),
          lifecycleAudit: importLifecycleAudit(runtime, 'user.lifecycle_changed'),
        });
      }

      // Only once the user is written: a row that fails changes no evidence. A row with an IAL
      // replaces what earlier imports asserted; one without keeps it. If this step fails the
      // row fails to be imported again (the user write and the evidence are both safe to repeat).
      try {
        await applyImportedAssurance(
          runtime.coreAdapter,
          runtime.tenantId,
          userId,
          runtime.jobId,
          runtime.importedAt ?? Date.now(),
          assurance
        );
      } catch (error) {
        throw new ImportAssuranceStepError(error);
      }

      await invalidateUserCache(runtime.env, runtime.tenantId, userId);

      return {
        outcome: 'updated',
        userId,
        // Not applied: a later request decided the state, and the row says so.
        message:
          lifecycleKept === null
            ? `Updated user ${input.email}`
            : `Updated user ${input.email}; status kept as ${lifecycleKept} (changed after this import was requested)`,
      };
    }
  );
}

export async function processImportedRow(
  runtime: UserImportJobRuntime,
  record: Record<string, string>,
  rowNumber: number,
  options: UserImportJobOptions
): Promise<ImportedUserRowResult> {
  const { input, assurance } = normalizeImportRow(record);
  // The ial columns are read as assurance only where no custom attribute has the name.
  await assertAssuranceColumnsFree(runtime.metadata, runtime.tenantId, record);
  // Resume this pinned job/row before duplicate handling: our own successful create is not a duplicate.
  const operation = options.validate_only
    ? null
    : await new AccountCreationOperationRepository(runtime.metadata).findForActor({
        tenantId: runtime.tenantId,
        actorId: `csv-import:${runtime.jobId}`,
        operationId: await importRowOperationId(runtime, rowNumber),
      });
  if (operation) return createImportedUser(runtime, input, assurance, false, rowNumber, true);
  const matches = await new CrossShardAccountExactSearchService(runtime.env).find({
    tenantId: runtime.tenantId,
    identifier: input.email,
    purpose: 'account_lifecycle',
    indexKind: 'email_exact',
  });
  if (matches.length > 1) throw new Error('csv_account_ambiguous');
  const existing = matches[0];
  if (existing) {
    if (options.on_duplicate === 'skip')
      return {
        outcome: 'skipped',
        userId: existing.legacyUserId,
        message: `Skipped duplicate email ${input.email}`,
      };
    if (options.on_duplicate === 'error') throw new Error(`Duplicate email: ${input.email}`);
    const bindings = runtime.env as unknown as Record<string, DatabaseSource>;
    const coreAdapter = ensureDatabaseAdapter(
      bindings[existing.coreBindingRef],
      'csv-account-core'
    );
    const piiAdapter = ensureDatabaseAdapter(bindings[existing.piiBindingRef], 'csv-account-pii');
    return updateImportedUser(
      {
        env: runtime.env,
        tenantId: runtime.tenantId,
        jobId: runtime.jobId,
        importedAt: runtime.importedAt,
        coreAdapter,
        piiAdapter,
        runtimeUsers: new CanonicalRuntimeUserStore({
          coreAdapter,
          piiAdapter,
          tenantId: runtime.tenantId,
        }),
        customClaimSources: {
          schemaDb: runtime.metadata,
          nonPiiDb: coreAdapter,
          piiDb: piiAdapter,
        },
      },
      existing.legacyUserId,
      input,
      assurance,
      options.validate_only,
      rowNumber
    );
  }
  return createImportedUser(runtime, input, assurance, options.validate_only, rowNumber);
}

function parseJobOptions(config: string | null): UserImportJobOptions {
  if (!config) {
    return {
      skip_header: true,
      on_duplicate: 'skip',
      validate_only: false,
    };
  }

  const parsed = JSON.parse(config) as Partial<UserImportJobOptions>;
  return {
    skip_header: parsed.skip_header ?? true,
    on_duplicate: parsed.on_duplicate ?? 'skip',
    validate_only: parsed.validate_only ?? false,
  };
}

function parseArtifactPin(config: string | null): UserImportArtifactPin {
  if (!config) {
    throw new Error('user_import_artifact_pin_missing');
  }
  const parsed = JSON.parse(config) as Partial<UserImportJobConfig>;
  const artifact = parsed.artifact;
  if (
    !artifact ||
    !/^[0-9a-f]{64}$/u.test(artifact.checksum_sha256) ||
    typeof artifact.etag !== 'string' ||
    artifact.etag.length === 0 ||
    !Number.isSafeInteger(artifact.size_bytes) ||
    artifact.size_bytes <= 0 ||
    artifact.size_bytes > USER_IMPORT_MAX_UPLOAD_BYTES ||
    artifact.content_type !== 'text/csv'
  ) {
    throw new Error('user_import_artifact_pin_invalid');
  }
  return artifact;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function parseProgress(progress: string | null): JobProgressState {
  if (!progress) {
    return computeProgress({
      total: 0,
      processed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      stage: 'queued',
    });
  }

  try {
    const parsed = JSON.parse(progress) as Partial<JobProgressState>;
    return computeProgress({
      total: parsed.total ?? 0,
      processed: parsed.processed ?? 0,
      succeeded: parsed.succeeded ?? 0,
      failed: parsed.failed ?? 0,
      skipped: parsed.skipped ?? 0,
      stage: parsed.stage ?? 'queued',
      current_item: parsed.current_item,
      percentage: parsed.percentage,
    });
  } catch {
    return computeProgress({
      total: 0,
      processed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      stage: 'queued',
    });
  }
}

async function loadImportArtifact(
  env: Env,
  adapter: DatabaseAdapter,
  bucket: R2Bucket,
  key: string,
  job: UserImportJobRow,
  options: UserImportJobOptions
): Promise<ImportJobArtifact> {
  if (job.object_catalog_id && env.OBJECT_ENCRYPTION_ROOT_KEY) {
    const loaded = await loadCatalogObjectJson<ImportJobArtifact>(adapter, env, {
      tenantId: job.tenant_id,
      objectCatalogId: job.object_catalog_id,
      expectedClass: 'user_import_result',
      expectedBucketBinding: 'EXPORT_ARTIFACTS',
      allowPlaintextFallback: false,
    });
    if (loaded) {
      return loaded.value;
    }
  }

  const existing = await bucket.get(key);
  if (existing) {
    try {
      const text = await readR2ObjectTextWithLimit(existing, USER_IMPORT_MAX_RESULT_ARTIFACT_BYTES);
      if (text.startsWith('{') && text.includes('"ciphertext"') && env.OBJECT_ENCRYPTION_ROOT_KEY) {
        const envelope = JSON.parse(text) as Parameters<typeof decryptObjectArtifact>[0];
        const decrypted = await decryptObjectArtifact(envelope, {
          rootKeyHex: env.OBJECT_ENCRYPTION_ROOT_KEY,
          context: {
            tenantId: job.tenant_id,
            objectKey: key,
            objectClass: 'user_import_result',
          },
        });
        return JSON.parse(decrypted) as ImportJobArtifact;
      }
      return JSON.parse(text) as ImportJobArtifact;
    } catch {
      // Fall through and rebuild cleanly.
    }
  }

  return {
    job_id: job.id,
    tenant_id: job.tenant_id,
    input_r2_key: job.input_r2_key ?? '',
    options,
    summary: {
      total: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
    },
    failures: [],
    logs: [],
    updated_at: nowIso(),
  };
}

async function saveImportArtifact(
  env: Env,
  adapter: DatabaseAdapter,
  bucket: R2Bucket,
  key: string,
  job: UserImportJobRow,
  artifact: ImportJobArtifact,
  options?: {
    materializeCatalog?: boolean;
  }
): Promise<{ objectCatalogId: string | null; publicArtifactId: string | null }> {
  artifact.updated_at = nowIso();
  const payload = JSON.stringify(artifact, null, 2);

  if (env.OBJECT_ENCRYPTION_ROOT_KEY) {
    const keyVersion = Number.parseInt(env.OBJECT_ENCRYPTION_KEY_VERSION || '1', 10) || 1;
    if (options?.materializeCatalog) {
      const created = await materializeEncryptedObjectArtifact(adapter, bucket, {
        tenantId: job.tenant_id,
        objectClass: 'user_import_result',
        representation: 'canonical_json',
        objectKeyBase: key,
        content: payload,
        contentType: 'application/json',
        rootKeyHex: env.OBJECT_ENCRYPTION_ROOT_KEY,
        keyVersion,
      });
      return {
        objectCatalogId: created.catalogId,
        publicArtifactId: created.publicArtifactId,
      };
    }

    const envelope = await encryptObjectArtifact(payload, {
      rootKeyHex: env.OBJECT_ENCRYPTION_ROOT_KEY,
      plane: 'EXPORT_ARTIFACTS',
      keyVersion,
      contentType: 'application/json',
      context: {
        tenantId: job.tenant_id,
        objectKey: key,
        objectClass: 'user_import_result',
      },
    });
    const envelopeJson = JSON.stringify(envelope);
    await bucket.put(key, envelopeJson, {
      httpMetadata: {
        contentType: ENCRYPTED_OBJECT_CONTENT_TYPE,
      },
    });

    return {
      objectCatalogId: job.object_catalog_id ?? null,
      publicArtifactId: null,
    };
  }

  await bucket.put(key, payload, {
    httpMetadata: {
      contentType: 'application/json',
    },
  });

  return {
    objectCatalogId: job.object_catalog_id ?? null,
    publicArtifactId: null,
  };
}

function previewResultPayload(artifact: ImportJobArtifact) {
  return {
    summary: {
      total: artifact.summary.total,
      succeeded: artifact.summary.succeeded,
      failed: artifact.summary.failed,
      skipped: artifact.summary.skipped,
    },
    failures: toPreviewFailures(artifact.failures),
    logs: toPreviewLogs(artifact.logs),
  };
}

function pushLog(artifact: ImportJobArtifact, entry: Omit<ImportJobLogEntry, 'timestamp'>) {
  artifact.logs.push({
    timestamp: nowIso(),
    ...entry,
  });
  if (artifact.logs.length > USER_IMPORT_MAX_LOG_ENTRIES) {
    artifact.logs.splice(0, artifact.logs.length - USER_IMPORT_MAX_LOG_ENTRIES);
  }
}

function pushFailure(artifact: ImportJobArtifact, failure: ImportJobFailure): void {
  if (artifact.failures.length < USER_IMPORT_MAX_FAILURE_DETAILS) {
    artifact.failures.push(failure);
  }
}

/**
 * The user of a row was written but the evidence of its IAL could not be: the row fails, and
 * importing it again completes it (nothing is taken for "no evidence").
 */
export class ImportAssuranceStepError extends Error {
  /**
   * 'update': the user of an existing account was written, its evidence was not.
   * 'create': the new account was written (its creation is unfinished), its evidence was not.
   */
  readonly phase: 'create' | 'update';

  constructor(cause: unknown, phase: 'create' | 'update' = 'update') {
    super('import_assurance_step_failed');
    this.name = 'ImportAssuranceStepError';
    this.cause = cause;
    this.phase = phase;
  }
}

/** How many times a job tries a row whose new account is written but whose evidence is not. */
export const IMPORT_INITIAL_ASSURANCE_MAX_ATTEMPTS = 5;

/**
 * What the job does with a row that threw. A row whose new account was written but whose evidence
 * could not be recorded is tried again by the job (it is not counted as processed): the creation
 * is unfinished, and the next run finds its operation by the row and completes it, recording the
 * evidence once. After `IMPORT_INITIAL_ASSURANCE_MAX_ATTEMPTS` attempts it fails like any row.
 */
export function importRowErrorDisposition(
  error: unknown,
  previousAttempts: number
): 'retry' | 'fail' {
  return error instanceof ImportAssuranceStepError &&
    error.phase === 'create' &&
    previousAttempts + 1 < IMPORT_INITIAL_ASSURANCE_MAX_ATTEMPTS
    ? 'retry'
    : 'fail';
}

export function createFailureEntry(
  rowNumber: number,
  record: Record<string, string>,
  error: unknown
): ImportJobFailure {
  if (error instanceof DefaultIALUnavailableError) {
    // Nothing is wrong with the row: the tenant's default IAL could not be read, so the account
    // was not created. Importing the row again creates it.
    return {
      row: rowNumber,
      email: record.email?.trim() || undefined,
      error_code: 'default_ial_unavailable',
      retryable: true,
      message: 'The default identity assurance level could not be read; import this row again',
    };
  }
  if (error instanceof ProfileUpdateInProgressError) {
    // Another update of this user held its update lease: the profile sync wrote nothing.
    // Importing the row again updates it.
    return {
      row: rowNumber,
      email: record.email?.trim() || undefined,
      error_code: 'user_update_in_progress',
      retryable: true,
      message: 'Another update of this user was in progress; import this row again',
    };
  }
  if (error instanceof ImportAssuranceStepError) {
    return error.phase === 'create'
      ? {
          row: rowNumber,
          email: record.email?.trim() || undefined,
          error_code: 'assurance_initial_failed',
          retryable: true,
          message:
            'The account was written but its identity assurance could not be recorded after several attempts; its creation is unfinished',
        }
      : {
          row: rowNumber,
          email: record.email?.trim() || undefined,
          error_code: 'assurance_update_failed',
          retryable: true,
          message:
            'The user was updated but the identity assurance could not be recorded; import this row again',
        };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    row: rowNumber,
    email: record.email?.trim() || undefined,
    error_code: 'import_row_failed',
    message,
  };
}

async function processUserImportJob(
  env: Env,
  coreAdapter: DatabaseAdapter,
  inputBucket: R2Bucket,
  resultBucket: R2Bucket,
  job: UserImportJobRow,
  logger: {
    info: (message: string, meta?: Record<string, unknown>) => void;
    error: (message: string, meta?: Record<string, unknown>, err?: Error) => void;
  }
) {
  assertUserImportJobStorageKeys(job);

  const inputObject = await inputBucket.get(job.input_r2_key);
  if (!inputObject) {
    throw new Error(`Import source not found: ${job.input_r2_key}`);
  }

  const artifactPin = parseArtifactPin(job.config);
  if (inputObject.etag !== artifactPin.etag) {
    throw new Error('user_import_artifact_etag_mismatch');
  }
  const csvText = await readR2ObjectTextWithLimit(inputObject, USER_IMPORT_MAX_UPLOAD_BYTES);
  const inputBytes = new TextEncoder().encode(csvText).byteLength;
  if (inputBytes !== artifactPin.size_bytes) {
    throw new Error('user_import_artifact_size_mismatch');
  }
  if ((await sha256Hex(csvText)) !== artifactPin.checksum_sha256) {
    throw new Error('user_import_artifact_checksum_mismatch');
  }
  const options = parseJobOptions(job.config);
  const resultKey = job.result_r2_key ?? buildUserImportResultKey(job.tenant_id, job.id);
  const parsed = parseUserImportCsv(csvText, { skip_header: options.skip_header });
  const progress = parseProgress(job.progress);
  const runtime = await createUserImportRuntime(env, job.tenant_id, job.id, job.created_at);
  const artifact = await loadImportArtifact(
    env,
    coreAdapter,
    resultBucket,
    resultKey,
    job,
    options
  );
  let currentObjectCatalogId = job.object_catalog_id;

  const totalRows = parsed.records.length;
  artifact.summary.total = totalRows;

  if (progress.total !== totalRows || progress.stage === 'queued') {
    const initialized = computeProgress({
      total: totalRows,
      processed: progress.processed,
      succeeded: progress.succeeded,
      failed: progress.failed,
      skipped: progress.skipped,
      stage: options.validate_only ? 'validation' : 'processing',
      current_item: progress.current_item,
    });

    await coreAdapter.execute(
      'UPDATE admin_jobs SET progress = ?, result_object_key = ?, updated_at = ? WHERE id = ? AND tenant_id = ?',
      [JSON.stringify(initialized), resultKey, Math.floor(Date.now() / 1000), job.id, job.tenant_id]
    );
  }

  const startIndex = Math.min(progress.processed, totalRows);
  const endIndex = Math.min(startIndex + USER_IMPORT_BATCH_SIZE, totalRows);
  const rowOffset = options.skip_header ? 2 : 1;

  let processed = progress.processed;
  let succeeded = progress.succeeded;
  let failed = progress.failed;
  let skipped = progress.skipped;

  for (let index = startIndex; index < endIndex; index += 1) {
    const record = parsed.records[index];
    const rowNumber = index + rowOffset;
    const currentEmail = record.email?.trim() || `row-${rowNumber}`;

    try {
      const result = await processImportedRow(runtime, record, rowNumber, options);
      if (result.outcome === 'pending') {
        const last = artifact.logs.at(-1);
        if (last?.code !== 'directory_pending' || last.row !== rowNumber)
          pushLog(artifact, {
            level: 'info',
            code: 'directory_pending',
            row: rowNumber,
            message: result.message,
          });
        break;
      }
      processed += 1;

      if (result.outcome === 'skipped') {
        skipped += 1;
        pushLog(artifact, {
          level: 'info',
          code: 'duplicate_skipped',
          row: rowNumber,
          email: record.email?.trim() || undefined,
          message: result.message,
        });
      } else {
        succeeded += 1;
        pushLog(artifact, {
          level: 'info',
          code: result.outcome,
          row: rowNumber,
          email: record.email?.trim() || undefined,
          message: result.message,
        });
      }
    } catch (error) {
      const previousAttempts = artifact.logs.filter(
        (entry) => entry.code === 'assurance_initial_failed' && entry.row === rowNumber
      ).length;
      if (importRowErrorDisposition(error, previousAttempts) === 'retry') {
        // The account is written, its evidence is not: the row is not counted, and the next run
        // of the job resumes the creation (the operation is found by the row).
        pushLog(artifact, {
          level: 'warn',
          code: 'assurance_initial_failed',
          row: rowNumber,
          email: record.email?.trim() || undefined,
          message: 'The identity assurance of a new account could not be recorded; trying again',
        });
        logger.error(
          'User import row awaiting its identity assurance',
          { job_id: job.id, tenant_id: job.tenant_id, row: rowNumber, email: currentEmail },
          error as Error
        );
        break;
      }
      processed += 1;
      failed += 1;
      const failure = createFailureEntry(rowNumber, record, error);
      pushFailure(artifact, failure);
      pushLog(artifact, {
        level: 'error',
        code: failure.error_code,
        row: rowNumber,
        email: failure.email,
        message: failure.message ?? 'Import row failed',
      });
      logger.error(
        'User import row failed',
        { job_id: job.id, tenant_id: job.tenant_id, row: rowNumber, email: currentEmail },
        error as Error
      );
    }
  }

  artifact.summary = {
    total: totalRows,
    succeeded,
    failed,
    skipped,
  };

  const initialPointer = await saveImportArtifact(
    env,
    coreAdapter,
    resultBucket,
    resultKey,
    { ...job, object_catalog_id: currentObjectCatalogId },
    artifact,
    { materializeCatalog: false }
  );
  currentObjectCatalogId = initialPointer.objectCatalogId ?? currentObjectCatalogId;

  if (processed < totalRows) {
    const nextProgress = computeProgress({
      total: totalRows,
      processed,
      succeeded,
      failed,
      skipped,
      stage: options.validate_only ? 'validation' : 'processing',
      current_item: parsed.records[processed]?.email?.trim() || undefined,
    });

    await coreAdapter.execute(
      'UPDATE admin_jobs SET progress = ?, result = ?, result_object_key = ?, object_catalog_id = COALESCE(?, object_catalog_id), updated_at = ? WHERE id = ? AND tenant_id = ?',
      [
        JSON.stringify(nextProgress),
        JSON.stringify(previewResultPayload(artifact)),
        resultKey,
        currentObjectCatalogId,
        Math.floor(Date.now() / 1000),
        job.id,
        job.tenant_id,
      ]
    );

    logger.info('User import batch processed', {
      job_id: job.id,
      tenant_id: job.tenant_id,
      processed,
      total: totalRows,
    });
    return;
  }

  artifact.completed_at = nowIso();
  const finalPointer = await saveImportArtifact(
    env,
    coreAdapter,
    resultBucket,
    resultKey,
    { ...job, object_catalog_id: currentObjectCatalogId },
    artifact,
    { materializeCatalog: true }
  );
  currentObjectCatalogId = finalPointer.objectCatalogId ?? currentObjectCatalogId;

  const completedTs = Math.floor(Date.now() / 1000);
  const finalProgress = computeProgress({
    total: totalRows,
    processed,
    succeeded,
    failed,
    skipped,
    stage: 'completed',
  });
  const finalStatus = failed > 0 ? 'partial_failure' : 'completed';

  await coreAdapter.execute(
    `UPDATE admin_jobs
     SET status = ?, progress = ?, result = ?, result_object_key = ?, object_catalog_id = COALESCE(?, object_catalog_id), completed_at = ?, updated_at = ?
     WHERE id = ? AND tenant_id = ?`,
    [
      finalStatus,
      JSON.stringify(finalProgress),
      JSON.stringify(previewResultPayload(artifact)),
      resultKey,
      currentObjectCatalogId,
      completedTs,
      completedTs,
      job.id,
      job.tenant_id,
    ]
  );

  await deleteTerminalUserImportInput(inputBucket, job, logger);

  logger.info('User import job completed', {
    job_id: job.id,
    tenant_id: job.tenant_id,
    status: finalStatus,
    summary: artifact.summary,
  });
}

export async function processPendingUserImportJobs(
  env: Env,
  logger: {
    info: (message: string, meta?: Record<string, unknown>) => void;
    error: (message: string, meta?: Record<string, unknown>, err?: Error) => void;
  }
): Promise<void> {
  const inputBucket = env.IMPORT_ARTIFACTS;
  if (!inputBucket) {
    logger.info('Skipping user import jobs because IMPORT_ARTIFACTS is not configured');
    return;
  }
  const resultBucket = env.EXPORT_ARTIFACTS;
  if (!resultBucket) {
    logger.info('Skipping user import jobs because EXPORT_ARTIFACTS is not configured');
    return;
  }

  const coreAdapter = await resolveAuthCorePersistenceAdapterFromEnv(
    env,
    'management-user-import-jobs'
  );
  const pendingJobs = await coreAdapter.query<UserImportJobRow>(
    `SELECT id, tenant_id, status, progress, config,
            input_object_key AS input_r2_key, result_object_key AS result_r2_key,
            object_catalog_id, created_at
     FROM admin_jobs
     WHERE job_type = 'users/import' AND status IN ('pending', 'processing')
     ORDER BY created_at ASC
     LIMIT 3`
  );

  for (const job of pendingJobs) {
    const startedTs = Math.floor(Date.now() / 1000);

    // Each run's batch, as the generic admin jobs: an import queued while the tenant was active
    // changes no account once it is suspended, frozen or being deleted.
    const lifecycleState = await readAdminJobTenantLifecycleState(env, job.tenant_id);
    if (!isAdminJobAllowedForTenantLifecycle(lifecycleState, 'users/import')) {
      const blocked = await coreAdapter.execute(
        `UPDATE admin_jobs
            SET status = 'partial_failure', error_message = ?, completed_at = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status IN ('pending', 'processing')`,
        [`tenant_lifecycle_blocked:${lifecycleState}`, startedTs, startedTs, job.id, job.tenant_id]
      );
      if ((blocked.rowsAffected ?? 0) > 0) {
        await deleteTerminalUserImportInput(inputBucket, job, logger);
      }
      continue;
    }

    // The platform turned bulk jobs off for tenants: the import ends as blocked, as a lifecycle
    // block ends it, and is not retried.
    if (await isBulkJobBlocked(env, 'users/import')) {
      const blocked = await coreAdapter.execute(
        `UPDATE admin_jobs
            SET status = 'partial_failure', error_message = ?, completed_at = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status IN ('pending', 'processing')`,
        [BULK_JOBS_CAPABILITY_BLOCKED_ERROR, startedTs, startedTs, job.id, job.tenant_id]
      );
      if ((blocked.rowsAffected ?? 0) > 0) {
        await deleteTerminalUserImportInput(inputBucket, job, logger);
      }
      continue;
    }

    if (job.status === 'pending') {
      const claimed = await coreAdapter.execute(
        "UPDATE admin_jobs SET status = 'processing', started_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ? AND status = 'pending'",
        [startedTs, startedTs, job.id, job.tenant_id]
      );
      if ((claimed.rowsAffected ?? 0) === 0) {
        continue;
      }
    }

    try {
      await processUserImportJob(env, coreAdapter, inputBucket, resultBucket, job, logger);
    } catch (error) {
      const failedTs = Math.floor(Date.now() / 1000);
      await coreAdapter.execute(
        "UPDATE admin_jobs SET status = 'failed', error_message = ?, completed_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ?",
        [String(error), failedTs, failedTs, job.id, job.tenant_id]
      );
      await deleteTerminalUserImportInput(inputBucket, job, logger);
      logger.error(
        'User import job failed',
        { job_id: job.id, tenant_id: job.tenant_id },
        error as Error
      );
    }
  }
}
