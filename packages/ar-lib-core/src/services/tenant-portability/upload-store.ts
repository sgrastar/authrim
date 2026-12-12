import { TENANT_BACKUP_MAX_INPUT_BYTES } from './pinned-input-object';
import type { DatabaseAdapter } from '../../db/adapter';

export const TENANT_BACKUP_UPLOAD_PART_BYTES = 8 * 1024 * 1024;
export interface TenantBackupUpload {
  id: string;
  tenant_id: string;
  created_by: string;
  expected_bytes: number;
  expected_sha256: string;
  object_key: string;
  multipart_id: string | null;
  object_version: string | null;
  object_etag: string | null;
  verified_sha256: string | null;
  completed_at: number | null;
  completion_lease_owner: string | null;
  completion_lease_until: number | null;
  state: 'allocating' | 'uploading' | 'completing' | 'uploaded' | 'cancelling' | 'deleted';
  created_at: number;
  expires_at: number;
}
interface Owner {
  tenantId: string;
  actorId: string;
  uploadId: string;
}
const UPLOAD_COLUMNS = `id,tenant_id,created_by,byte_count AS expected_bytes,checksum_sha256 AS expected_sha256,
  object_key,multipart_id,object_version,object_etag,verified_sha256,completed_at,
  lease_owner AS completion_lease_owner,lease_expires_at AS completion_lease_until,
  state,created_at,expires_at`;

function identifiers(...values: string[]) {
  if (values.some((value) => !/^[A-Za-z0-9_.:-]{1,256}$/.test(value)))
    throw new Error('backup_upload_input');
}
function timestamp(now: number) {
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + 86400000))
    throw new Error('backup_upload_clock');
}
function uploadPartRowId(uploadId: string, partNumber: number): string {
  return `upload_part:${uploadId}:${partNumber}`;
}
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

/** Durable reservations precede multipart writes. Uploaded bytes still require cryptographic validation. */
export class TenantBackupUploadStore {
  constructor(
    private readonly database: Pick<DatabaseAdapter, 'queryOne'> &
      Partial<Pick<DatabaseAdapter, 'query'>>
  ) {}

  async create(
    input: Owner & { idempotencyKey: string; bytes: number; sha256: string; now: number }
  ): Promise<TenantBackupUpload> {
    identifiers(input.uploadId, input.tenantId, input.actorId, input.idempotencyKey);
    timestamp(input.now);
    if (
      !Number.isSafeInteger(input.bytes) ||
      input.bytes < 174 ||
      input.bytes > TENANT_BACKUP_MAX_INPUT_BYTES ||
      !/^[a-f0-9]{64}$/.test(input.sha256)
    )
      throw new Error('backup_upload_input');
    const key = `tenant-backup-inputs/${encodeURIComponent(input.tenantId)}/${encodeURIComponent(input.uploadId)}`;
    await this.database.queryOne(
      `INSERT INTO tenant_backup_artifacts
        (id,tenant_id,artifact_kind,record_key,created_by,byte_count,checksum_sha256,object_key,state,created_at,updated_at,expires_at)
       VALUES (?,?,'upload',?,?,?,?,?,'allocating',?,?,?)
       ON CONFLICT DO NOTHING RETURNING id`,
      [
        input.uploadId,
        input.tenantId,
        input.idempotencyKey,
        input.actorId,
        input.bytes,
        input.sha256,
        key,
        input.now,
        input.now,
        input.now + 86400000,
      ]
    );
    const row = await this.database.queryOne<TenantBackupUpload>(
      `SELECT ${UPLOAD_COLUMNS} FROM tenant_backup_artifacts
       WHERE artifact_kind='upload' AND tenant_id=? AND record_key=?`,
      [input.tenantId, input.idempotencyKey]
    );
    if (
      !row ||
      row.created_by !== input.actorId ||
      row.expected_bytes !== input.bytes ||
      row.expected_sha256 !== input.sha256 ||
      row.expires_at <= input.now ||
      row.state === 'deleted' ||
      row.state === 'cancelling'
    )
      throw new Error('backup_upload_idempotency_conflict');
    return row;
  }

  async get(owner: Owner, now: number): Promise<TenantBackupUpload> {
    identifiers(owner.uploadId, owner.tenantId, owner.actorId);
    timestamp(now);
    const row = await this.database.queryOne<TenantBackupUpload>(
      `SELECT ${UPLOAD_COLUMNS} FROM tenant_backup_artifacts
       WHERE artifact_kind='upload' AND id=? AND tenant_id=? AND created_by=?
         AND expires_at>? AND created_at<=? AND state NOT IN ('cancelling','deleted')`,
      [owner.uploadId, owner.tenantId, owner.actorId, now, now]
    );
    if (!row) throw new Error('backup_upload_unavailable');
    return row;
  }

  async requestCancel(owner: Owner, now: number): Promise<TenantBackupUpload> {
    identifiers(owner.uploadId, owner.tenantId, owner.actorId);
    timestamp(now);
    const pattern = `%"upload_id":"${escapeLike(owner.uploadId)}"%`;
    const row = await this.database.queryOne<TenantBackupUpload>(
      `UPDATE tenant_backup_artifacts
       SET state='cancelling',lease_owner=NULL,lease_expires_at=NULL,updated_at=?
       WHERE artifact_kind='upload' AND id=? AND tenant_id=? AND created_by=?
         AND created_at<=? AND state!='deleted'
         AND NOT EXISTS (
           SELECT 1 FROM tenant_backup_operations o
           WHERE o.kind='import' AND o.inputs_json LIKE ? ESCAPE '\\'
         )
       RETURNING ${UPLOAD_COLUMNS}`,
      [now, owner.uploadId, owner.tenantId, owner.actorId, now, pattern]
    );
    if (!row || row.state !== 'cancelling') throw new Error('backup_upload_cancel_conflict');
    return row;
  }

  async attachMultipart(
    owner: Owner,
    multipartId: string,
    now: number
  ): Promise<TenantBackupUpload> {
    if (!multipartId || multipartId.length > 1024) throw new Error('backup_upload_input');
    await this.get(owner, now);
    await this.database.queryOne(
      `UPDATE tenant_backup_artifacts SET multipart_id=?,state='uploading',updated_at=?
       WHERE artifact_kind='upload' AND id=? AND tenant_id=? AND created_by=?
         AND state='allocating' AND multipart_id IS NULL AND expires_at>?
       RETURNING id`,
      [multipartId, now, owner.uploadId, owner.tenantId, owner.actorId, now]
    );
    const row = await this.get(owner, now);
    if (row.multipart_id !== multipartId || row.state !== 'uploading')
      throw new Error('backup_upload_allocation_conflict');
    return row;
  }

  async reservePart(
    owner: Owner,
    part: { number: number; bytes: number; sha256: string },
    now: number
  ): Promise<{ etag: string | null }> {
    const upload = await this.get(owner, now);
    const parts = Math.ceil(upload.expected_bytes / TENANT_BACKUP_UPLOAD_PART_BYTES);
    const bytes =
      part.number === parts
        ? upload.expected_bytes - (parts - 1) * TENANT_BACKUP_UPLOAD_PART_BYTES
        : TENANT_BACKUP_UPLOAD_PART_BYTES;
    if (
      upload.state !== 'uploading' ||
      !Number.isSafeInteger(part.number) ||
      part.number < 1 ||
      part.number > parts ||
      part.bytes !== bytes ||
      !/^[a-f0-9]{64}$/.test(part.sha256)
    )
      throw new Error('backup_upload_part_input');
    await this.database.queryOne(
      `INSERT INTO tenant_backup_artifacts
        (id,tenant_id,artifact_kind,parent_artifact_id,ordinal,byte_count,checksum_sha256,created_at,updated_at)
       SELECT ?,tenant_id,'upload_part',id,?,?,?,?,?
       FROM tenant_backup_artifacts
       WHERE artifact_kind='upload' AND id=? AND tenant_id=? AND created_by=?
         AND state='uploading' AND expires_at>?
       ON CONFLICT(id) DO NOTHING RETURNING id`,
      [
        uploadPartRowId(owner.uploadId, part.number),
        part.number,
        part.bytes,
        part.sha256,
        now,
        now,
        owner.uploadId,
        owner.tenantId,
        owner.actorId,
        now,
      ]
    );
    const row = await this.database.queryOne<{
      etag: string | null;
      byte_count: number;
      sha256: string;
    }>(
      `SELECT p.object_etag AS etag,p.byte_count,p.checksum_sha256 AS sha256
       FROM tenant_backup_artifacts p
       JOIN tenant_backup_artifacts u ON u.id=p.parent_artifact_id AND u.artifact_kind='upload'
       WHERE p.artifact_kind='upload_part' AND u.id=? AND u.tenant_id=? AND u.created_by=?
         AND u.state='uploading' AND u.expires_at>? AND p.ordinal=?`,
      [owner.uploadId, owner.tenantId, owner.actorId, now, part.number]
    );
    if (!row || row.byte_count !== part.bytes || row.sha256 !== part.sha256)
      throw new Error('backup_upload_part_conflict');
    return { etag: row.etag };
  }

  async acknowledgePart(
    owner: Owner,
    part: { number: number; bytes: number; sha256: string; etag: string },
    now: number
  ): Promise<void> {
    if (!part.etag || part.etag.length > 1024) throw new Error('backup_upload_part_input');
    await this.reservePart(owner, part, now);
    await this.database.queryOne(
      `UPDATE tenant_backup_artifacts SET object_etag=?,updated_at=?
       WHERE artifact_kind='upload_part' AND parent_artifact_id=? AND ordinal=? AND object_etag IS NULL
         AND EXISTS (
           SELECT 1 FROM tenant_backup_artifacts u
           WHERE u.artifact_kind='upload' AND u.id=tenant_backup_artifacts.parent_artifact_id
             AND u.tenant_id=? AND u.created_by=? AND u.state='uploading' AND u.expires_at>?
         )
       RETURNING parent_artifact_id`,
      [part.etag, now, owner.uploadId, part.number, owner.tenantId, owner.actorId, now]
    );
    const saved = await this.reservePart(owner, part, now);
    if (saved.etag !== part.etag) throw new Error('backup_upload_part_conflict');
  }

  async prepareCompletion(
    owner: Owner,
    now: number
  ): Promise<{ upload: TenantBackupUpload; parts: { partNumber: number; etag: string }[] }> {
    let upload = await this.get(owner, now);
    if (!['uploading', 'completing', 'uploaded'].includes(upload.state))
      throw new Error('backup_upload_completion_state');
    const expectedParts = Math.ceil(upload.expected_bytes / TENANT_BACKUP_UPLOAD_PART_BYTES);
    const aggregate = await this.database.queryOne<{
      count: number;
      bytes: number;
      first_part: number;
      last_part: number;
      incomplete: number;
    }>(
      `SELECT count(*) AS count,
              CAST(coalesce(sum(byte_count),0) AS BIGINT) AS bytes,
              coalesce(min(ordinal),0) AS first_part,
              coalesce(max(ordinal),0) AS last_part,
              CAST(coalesce(sum(CASE WHEN object_etag IS NULL THEN 1 ELSE 0 END),0) AS BIGINT) AS incomplete
       FROM tenant_backup_artifacts
       WHERE artifact_kind='upload_part' AND parent_artifact_id=?`,
      [owner.uploadId]
    );
    if (
      !aggregate ||
      Number(aggregate.count) !== expectedParts ||
      Number(aggregate.bytes) !== upload.expected_bytes ||
      Number(aggregate.first_part) !== 1 ||
      Number(aggregate.last_part) !== expectedParts ||
      Number(aggregate.incomplete) !== 0
    )
      throw new Error('backup_upload_incomplete');

    let parts: { partNumber: number; etag: string }[];
    if (this.database.query) {
      const rows = await this.database.query<{ partNumber: number; etag: string | null }>(
        `SELECT ordinal AS partNumber,object_etag AS etag
         FROM tenant_backup_artifacts
         WHERE artifact_kind='upload_part' AND parent_artifact_id=?
         ORDER BY ordinal`,
        [owner.uploadId]
      );
      parts = rows.map((r) => ({ partNumber: Number(r.partNumber), etag: r.etag ?? '' }));
    } else {
      parts = [];
      for (let partNumber = 1; partNumber <= expectedParts; partNumber++) {
        const row = await this.database.queryOne<{ etag: string | null }>(
          `SELECT object_etag AS etag FROM tenant_backup_artifacts
           WHERE artifact_kind='upload_part' AND parent_artifact_id=? AND ordinal=?`,
          [owner.uploadId, partNumber]
        );
        parts.push({ partNumber, etag: row?.etag ?? '' });
      }
    }
    if (
      parts.length !== expectedParts ||
      parts.some(
        (part, index) =>
          part.partNumber !== index + 1 ||
          typeof part.etag !== 'string' ||
          !part.etag ||
          part.etag.length > 1024
      )
    )
      throw new Error('backup_upload_incomplete');
    if (upload.state === 'uploading') {
      await this.database.queryOne(
        `UPDATE tenant_backup_artifacts SET state='completing',updated_at=?
         WHERE artifact_kind='upload' AND id=? AND tenant_id=? AND created_by=?
           AND state='uploading' AND expires_at>? RETURNING id`,
        [now, owner.uploadId, owner.tenantId, owner.actorId, now]
      );
      upload = await this.get(owner, now);
    }
    if (!['completing', 'uploaded'].includes(upload.state))
      throw new Error('backup_upload_completion_state');
    return { upload, parts };
  }

  /** Claim one durable completion job so overlapping scheduled ticks do not complete it concurrently. */
  async claimCompletion(workerId: string, now: number): Promise<TenantBackupUpload | null> {
    identifiers(workerId);
    timestamp(now);
    return this.database.queryOne<TenantBackupUpload>(
      `UPDATE tenant_backup_artifacts SET lease_owner=?,lease_expires_at=?,updated_at=?
       WHERE id=(
         SELECT id FROM tenant_backup_artifacts
         WHERE artifact_kind='upload' AND state='completing' AND expires_at>? AND created_at<=?
           AND (lease_expires_at IS NULL OR lease_expires_at<=?)
         ORDER BY created_at,id LIMIT 1
       ) AND artifact_kind='upload' AND state='completing'
         AND (lease_expires_at IS NULL OR lease_expires_at<=?)
       RETURNING ${UPLOAD_COLUMNS}`,
      [workerId, now + 30000, now, now, now, now, now]
    );
  }

  /** Claim one expired input whose importing operation no longer needs its ciphertext. */
  async claimCleanup(workerId: string, now: number): Promise<TenantBackupUpload | null> {
    identifiers(workerId);
    timestamp(now);
    return this.database.queryOne<TenantBackupUpload>(
      `UPDATE tenant_backup_artifacts
       SET state='cancelling',lease_owner=?,lease_expires_at=?,updated_at=?
       WHERE id=(
         SELECT u.id FROM tenant_backup_artifacts u
         WHERE u.artifact_kind='upload'
           AND (u.state='cancelling' OR u.expires_at<=?)
           AND u.created_at<=? AND u.state!='deleted'
           AND (u.lease_expires_at IS NULL OR u.lease_expires_at<=?)
           AND NOT EXISTS (
             SELECT 1 FROM tenant_backup_operations o
             WHERE o.kind='import'
               AND o.state NOT IN ('completed','cancelled','failed')
               AND o.inputs_json LIKE '%"upload_id":"' || replace(replace(replace(u.id,'\\','\\\\'),'%','\\%'),'_','\\_') || '"%' ESCAPE '\\'
           )
         ORDER BY u.expires_at,u.id LIMIT 1
       ) AND artifact_kind='upload' AND state!='deleted'
         AND (lease_expires_at IS NULL OR lease_expires_at<=?)
       RETURNING ${UPLOAD_COLUMNS}`,
      [workerId, now + 30000, now, now, now, now, now]
    );
  }

  /** Keep a tombstone and immutable identity after external object cleanup has succeeded. */
  async markDeleted(uploadId: string, workerId: string, now: number): Promise<void> {
    identifiers(uploadId, workerId);
    timestamp(now);
    const pattern = `%"upload_id":"${escapeLike(uploadId)}"%`;
    const saved = await this.database.queryOne<{ id: string }>(
      `UPDATE tenant_backup_artifacts
       SET state='deleted',lease_owner=NULL,lease_expires_at=NULL,updated_at=?
       WHERE artifact_kind='upload' AND id=? AND state='cancelling'
         AND lease_owner=? AND lease_expires_at>?
         AND NOT EXISTS (
           SELECT 1 FROM tenant_backup_operations o
           WHERE o.kind='import'
             AND o.state NOT IN ('completed','cancelled','failed')
             AND o.inputs_json LIKE ? ESCAPE '\\'
         )
       RETURNING id`,
      [now, uploadId, workerId, now, pattern]
    );
    if (!saved) throw new Error('backup_upload_cleanup_fenced');
    await this.database.queryOne(
      `DELETE FROM tenant_backup_artifacts
       WHERE artifact_kind='upload_part' AND parent_artifact_id=? RETURNING id`,
      [uploadId]
    );
  }

  async markUploaded(
    owner: Owner,
    object: { version: string; etag: string; size: number },
    verifiedSha256: string,
    now: number
  ): Promise<TenantBackupUpload> {
    const upload = await this.get(owner, now);
    if (
      upload.state === 'uploaded' &&
      upload.object_version === object.version &&
      upload.object_etag === object.etag &&
      upload.expected_bytes === object.size &&
      upload.verified_sha256 === verifiedSha256
    )
      return upload;
    if (
      upload.state !== 'completing' ||
      !object.version ||
      object.version.length > 1024 ||
      !object.etag ||
      object.etag.length > 1024 ||
      object.size !== upload.expected_bytes ||
      verifiedSha256 !== upload.expected_sha256
    )
      throw new Error('backup_upload_verification_failed');
    await this.database.queryOne(
      `UPDATE tenant_backup_artifacts
       SET state='uploaded',object_version=?,object_etag=?,verified_sha256=?,completed_at=?,
           lease_owner=NULL,lease_expires_at=NULL,updated_at=?
       WHERE artifact_kind='upload' AND id=? AND tenant_id=? AND created_by=?
         AND state='completing' AND byte_count=? AND checksum_sha256=? AND expires_at>?
       RETURNING id`,
      [
        object.version,
        object.etag,
        verifiedSha256,
        now,
        now,
        owner.uploadId,
        owner.tenantId,
        owner.actorId,
        object.size,
        verifiedSha256,
        now,
      ]
    );
    const saved = await this.get(owner, now);
    if (
      saved.state !== 'uploaded' ||
      saved.object_version !== object.version ||
      saved.object_etag !== object.etag ||
      saved.verified_sha256 !== verifiedSha256 ||
      saved.completed_at === null
    )
      throw new Error('backup_upload_verification_failed');
    return saved;
  }
}
