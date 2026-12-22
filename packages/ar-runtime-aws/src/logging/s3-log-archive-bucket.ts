import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { R2Bucket } from '@cloudflare/workers-types';

export interface AwsS3LogArchiveClient {
  send(command: unknown, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
  destroy?(): void;
}

export interface CreateS3LogArchiveBucketInput {
  bucket: string;
  bucketOwner: string;
  region: string;
  /** Enforces read-only access in process in addition to the serving IAM role boundary. */
  readOnly?: boolean;
  client?: AwsS3LogArchiveClient;
  requestTimeoutMs?: number;
}

function httpStatusOf(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const meta = (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata;
  return typeof meta?.httpStatusCode === 'number' ? meta.httpStatusCode : undefined;
}

function errorNameOf(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const candidate = error as { name?: unknown; Code?: unknown };
  if (typeof candidate.Code === 'string' && candidate.Code) return candidate.Code;
  return typeof candidate.name === 'string' ? candidate.name : '';
}

function isNotFoundError(error: unknown): boolean {
  const status = httpStatusOf(error);
  if (status === 404) return true;
  const name = errorNameOf(error);
  return name === 'NoSuchKey' || name === 'NotFound';
}

function isConditionalConflictError(error: unknown): boolean {
  const status = httpStatusOf(error);
  if (status === 412 || status === 409) return true;
  const name = errorNameOf(error);
  return name === 'PreconditionFailed' || name === 'ConditionalRequestConflict';
}

function stripEtagQuotes(etag: string | undefined): string {
  if (!etag) return '';
  return etag.replace(/^W\//u, '').replace(/^"|"$/gu, '');
}

function formatHttpEtag(etag: string | undefined): string {
  if (!etag) return '""';
  return etag.startsWith('"') || etag.startsWith('W/"') ? etag : `"${etag}"`;
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary);
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return hex;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function buildChecksums(sha256Base64?: string): R2Checksums {
  const bytes = sha256Base64 ? base64ToBytes(sha256Base64) : undefined;
  const sha256 = bytes ? bytes.slice().buffer : undefined;
  return {
    ...(sha256 ? { sha256 } : {}),
    toJSON: () => (bytes ? { sha256: bytesToHex(bytes) } : {}),
  };
}

function buildR2ObjectMetadata(input: {
  key: string;
  size: number;
  etag?: string;
  versionId?: string;
  lastModified?: Date;
  contentType?: string;
  cacheControl?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  contentLanguage?: string;
  metadata?: Record<string, string>;
  checksumSha256?: string;
  range?: R2Range;
}): R2Object {
  const httpMetadata: R2HTTPMetadata = {
    ...(input.contentType ? { contentType: input.contentType } : {}),
    ...(input.cacheControl ? { cacheControl: input.cacheControl } : {}),
    ...(input.contentDisposition ? { contentDisposition: input.contentDisposition } : {}),
    ...(input.contentEncoding ? { contentEncoding: input.contentEncoding } : {}),
    ...(input.contentLanguage ? { contentLanguage: input.contentLanguage } : {}),
  };
  return {
    key: input.key,
    version: input.versionId ?? 'unversioned',
    size: input.size,
    etag: stripEtagQuotes(input.etag),
    httpEtag: formatHttpEtag(input.etag),
    checksums: buildChecksums(input.checksumSha256),
    uploaded: input.lastModified ?? new Date(0),
    httpMetadata,
    customMetadata: input.metadata ? { ...input.metadata } : {},
    ...(input.range ? { range: input.range } : {}),
    storageClass: 'Standard',
    writeHttpMetadata(headers: Headers) {
      if (httpMetadata.contentType) headers.set('content-type', httpMetadata.contentType);
      if (httpMetadata.cacheControl) headers.set('cache-control', httpMetadata.cacheControl);
      if (httpMetadata.contentDisposition) {
        headers.set('content-disposition', httpMetadata.contentDisposition);
      }
      if (httpMetadata.contentEncoding) {
        headers.set('content-encoding', httpMetadata.contentEncoding);
      }
      if (httpMetadata.contentLanguage) {
        headers.set('content-language', httpMetadata.contentLanguage);
      }
    },
  };
}

function buildR2ObjectBody(meta: R2Object, bytes: Uint8Array): R2ObjectBody {
  let bodyUsed = false;
  const copyArrayBuffer = (): ArrayBuffer => {
    bodyUsed = true;
    const out = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(out).set(bytes);
    return out;
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      bodyUsed = true;
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
  return Object.assign(Object.create(meta) as R2Object, meta, {
    body: stream,
    get bodyUsed() {
      return bodyUsed;
    },
    async arrayBuffer() {
      return copyArrayBuffer();
    },
    async bytes() {
      bodyUsed = true;
      return new Uint8Array(bytes);
    },
    async text() {
      bodyUsed = true;
      return new TextDecoder().decode(bytes);
    },
    async json<T>() {
      bodyUsed = true;
      return JSON.parse(new TextDecoder().decode(bytes)) as T;
    },
    async blob() {
      return new Blob([copyArrayBuffer()]);
    },
  });
}

function formatRangeHeader(range: R2GetOptions['range']): {
  header?: string;
  normalized?: R2Range;
  zeroLengthOffset?: number;
} {
  if (!range) return {};
  if (typeof Headers !== 'undefined' && range instanceof Headers) {
    const raw = range.get('range') ?? undefined;
    return raw ? { header: raw } : {};
  }
  const r = range as R2Range;
  if ('suffix' in r && typeof r.suffix === 'number') {
    if (!Number.isSafeInteger(r.suffix) || r.suffix < 0) {
      throw new Error('aws_log_archive_invalid_range');
    }
    if (r.suffix === 0) return { zeroLengthOffset: 0, normalized: { suffix: 0 } };
    return { header: `bytes=-${r.suffix}`, normalized: { suffix: r.suffix } };
  }
  const offset = 'offset' in r && typeof r.offset === 'number' ? r.offset : 0;
  const length = 'length' in r && typeof r.length === 'number' ? r.length : undefined;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    (length !== undefined && (!Number.isSafeInteger(length) || length < 0))
  ) {
    throw new Error('aws_log_archive_invalid_range');
  }
  if (length === 0) {
    return { zeroLengthOffset: offset, normalized: { offset, length: 0 } };
  }
  const end = length !== undefined ? String(offset + length - 1) : '';
  return {
    header: `bytes=${offset}-${end}`,
    normalized: length !== undefined ? { offset, length } : { offset },
  };
}

function parseTotalSizeFromContentRange(
  contentRange: string | undefined,
  contentLength: number | undefined,
  fallbackLength: number
): number {
  if (typeof contentRange === 'string') {
    const match = /^bytes (?:(\d+-\d+)|\*)?\/(\d+)$/iu.exec(contentRange.trim());
    if (match?.[2]) {
      const parsed = Number.parseInt(match[2], 10);
      if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
    }
  }
  if (
    typeof contentLength === 'number' &&
    Number.isSafeInteger(contentLength) &&
    contentLength >= 0
  ) {
    return contentLength;
  }
  return fallbackLength;
}

async function readSdkBodyBytes(body: unknown): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (typeof (body as { transformToByteArray?: unknown }).transformToByteArray === 'function') {
    return await (body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray();
  }
  if (typeof body === 'object' && Symbol.asyncIterator in body) {
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for await (const chunk of body as AsyncIterable<Uint8Array | ArrayBuffer | string>) {
        const bytes =
          typeof chunk === 'string'
            ? new TextEncoder().encode(chunk)
            : chunk instanceof Uint8Array
              ? chunk
              : new Uint8Array(chunk);
        chunks.push(bytes);
        total += bytes.byteLength;
      }
    } finally {
      if ('destroy' in body && typeof (body as { destroy?: unknown }).destroy === 'function') {
        (body as unknown as { destroy(): void }).destroy();
      }
    }
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return combined;
  }
  throw new Error('aws_log_archive_unsupported_body');
}

async function normalizePutBody(
  value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob
): Promise<Uint8Array> {
  if (value === null) return new Uint8Array(0);
  if (typeof value === 'string') return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return new Uint8Array(await value.arrayBuffer());
  }
  if (typeof ReadableStream !== 'undefined' && value instanceof ReadableStream) {
    const reader = (value as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      if (chunk) {
        chunks.push(chunk);
        total += chunk.byteLength;
      }
    }
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return combined;
  }
  throw new Error('aws_log_archive_unsupported_put_body');
}

function normalizeSha256Base64(sha256: R2PutOptions['sha256']): string | undefined {
  if (!sha256) return undefined;
  if (typeof sha256 === 'string') {
    const trimmed = sha256.trim();
    if (/^[a-fA-F0-9]{64}$/u.test(trimmed)) {
      return bytesToBase64(hexToBytes(trimmed));
    }
    return trimmed;
  }
  if (sha256 instanceof ArrayBuffer) {
    return bytesToBase64(new Uint8Array(sha256));
  }
  return undefined;
}

function conditionalHeaders(onlyIf: R2Conditional | Headers | undefined): {
  IfMatch?: string;
  IfNoneMatch?: string;
  IfModifiedSince?: Date;
  IfUnmodifiedSince?: Date;
} {
  if (!onlyIf) return {};
  if (typeof Headers !== 'undefined' && onlyIf instanceof Headers) {
    const ifMatch = onlyIf.get('if-match') ?? undefined;
    const ifNoneMatch = onlyIf.get('if-none-match') ?? undefined;
    return {
      ...(ifMatch ? { IfMatch: ifMatch } : {}),
      ...(ifNoneMatch ? { IfNoneMatch: ifNoneMatch } : {}),
    };
  }
  const cond = onlyIf as R2Conditional;
  const normEtagHeader = (raw: string): string => (raw === '*' ? '*' : formatHttpEtag(raw));
  return {
    ...(cond.etagMatches ? { IfMatch: normEtagHeader(cond.etagMatches) } : {}),
    ...(cond.etagDoesNotMatch ? { IfNoneMatch: normEtagHeader(cond.etagDoesNotMatch) } : {}),
    ...(cond.uploadedAfter ? { IfModifiedSince: cond.uploadedAfter } : {}),
    ...(cond.uploadedBefore ? { IfUnmodifiedSince: cond.uploadedBefore } : {}),
  };
}

export function createAwsLogArchiveS3Client(region: string): S3Client {
  return new S3Client({
    region,
    maxAttempts: 3,
    ignoreConfiguredEndpointUrls: true,
    requestHandler: {
      connectionTimeout: 3_000,
      requestTimeout: 30_000,
    },
  });
}

/**
 * Thin AWS S3 adapter implementing Cloudflare's `R2Bucket` contract for the shared Iceberg log
 * archive (`log-iceberg-export`, `log-iceberg-reader`, `log-iceberg-retention`,
 * `log-iceberg-object-catalog`). Uses S3 over the existing private S3 Gateway VPC Endpoint (`0`
 * fixed hourly cost).
 */
export function createS3LogArchiveBucket(input: CreateS3LogArchiveBucketInput): R2Bucket {
  if (
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(input.bucket) ||
    !/^\d{12}$/u.test(input.bucketOwner) ||
    !/^[a-z]{2}(?:-[a-z]+)+-\d$/u.test(input.region)
  ) {
    throw new Error('aws_log_archive_bucket_config_invalid');
  }
  const readOnly = input.readOnly === true;
  const timeoutMs = input.requestTimeoutMs ?? 30_000;
  let ownedClient: S3Client | undefined;
  const s3 = (): AwsS3LogArchiveClient => {
    if (input.client) return input.client;
    ownedClient ??= createAwsLogArchiveS3Client(input.region);
    return ownedClient;
  };

  async function headObject(key: string): Promise<R2Object | null> {
    try {
      const response = (await s3().send(
        new HeadObjectCommand({
          Bucket: input.bucket,
          Key: key,
          ExpectedBucketOwner: input.bucketOwner,
        }),
        { abortSignal: AbortSignal.timeout(timeoutMs) }
      )) as {
        ContentLength?: number;
        ETag?: string;
        VersionId?: string;
        LastModified?: Date;
        ContentType?: string;
        CacheControl?: string;
        ContentDisposition?: string;
        ContentEncoding?: string;
        ContentLanguage?: string;
        Metadata?: Record<string, string>;
        ChecksumSHA256?: string;
      };
      return buildR2ObjectMetadata({
        key,
        size: response.ContentLength ?? 0,
        etag: response.ETag,
        versionId: response.VersionId,
        lastModified: response.LastModified,
        contentType: response.ContentType,
        cacheControl: response.CacheControl,
        contentDisposition: response.ContentDisposition,
        contentEncoding: response.ContentEncoding,
        contentLanguage: response.ContentLanguage,
        metadata: response.Metadata,
        checksumSha256: response.ChecksumSHA256,
      });
    } catch (error) {
      if (isNotFoundError(error)) return null;
      throw error;
    }
  }

  const bucket = {
    head: headObject,

    async get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | R2Object | null> {
      const rangeSpec = formatRangeHeader(options?.range);
      if (rangeSpec.zeroLengthOffset !== undefined) {
        const head = await headObject(key);
        if (!head) return null;
        return buildR2ObjectBody(head, new Uint8Array(0));
      }
      const cond = conditionalHeaders(options?.onlyIf);
      try {
        const response = (await s3().send(
          new GetObjectCommand({
            Bucket: input.bucket,
            Key: key,
            ExpectedBucketOwner: input.bucketOwner,
            ...(rangeSpec.header ? { Range: rangeSpec.header } : {}),
            ...cond,
          }),
          { abortSignal: AbortSignal.timeout(timeoutMs) }
        )) as {
          Body?: unknown;
          ContentLength?: number;
          ContentRange?: string;
          ETag?: string;
          VersionId?: string;
          LastModified?: Date;
          ContentType?: string;
          CacheControl?: string;
          ContentDisposition?: string;
          ContentEncoding?: string;
          ContentLanguage?: string;
          Metadata?: Record<string, string>;
          ChecksumSHA256?: string;
        };
        const bytes = await readSdkBodyBytes(response.Body);
        const totalSize = parseTotalSizeFromContentRange(
          response.ContentRange,
          response.ContentLength,
          bytes.byteLength
        );
        const meta = buildR2ObjectMetadata({
          key,
          size: totalSize,
          etag: response.ETag,
          versionId: response.VersionId,
          lastModified: response.LastModified,
          contentType: response.ContentType,
          cacheControl: response.CacheControl,
          contentDisposition: response.ContentDisposition,
          contentEncoding: response.ContentEncoding,
          contentLanguage: response.ContentLanguage,
          metadata: response.Metadata,
          checksumSha256: response.ChecksumSHA256,
          range: rangeSpec.normalized,
        });
        return buildR2ObjectBody(meta, bytes);
      } catch (error) {
        if (isNotFoundError(error)) return null;
        const status = httpStatusOf(error);
        if (
          options?.onlyIf &&
          (status === 304 || status === 412 || errorNameOf(error) === 'PreconditionFailed')
        ) {
          return await headObject(key);
        }
        throw error;
      }
    },

    async put(
      key: string,
      value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
      options?: R2PutOptions
    ): Promise<R2Object | null> {
      if (readOnly) {
        throw new Error('aws_log_archive_bucket_read_only');
      }
      const bytes = await normalizePutBody(value);
      const cond = conditionalHeaders(options?.onlyIf);
      const sha256Base64 = normalizeSha256Base64(options?.sha256);
      const httpMeta =
        options?.httpMetadata &&
        !(typeof Headers !== 'undefined' && options.httpMetadata instanceof Headers)
          ? (options.httpMetadata as R2HTTPMetadata)
          : undefined;
      try {
        const response = (await s3().send(
          new PutObjectCommand({
            Bucket: input.bucket,
            Key: key,
            Body: bytes,
            ContentLength: bytes.byteLength,
            ExpectedBucketOwner: input.bucketOwner,
            ...(httpMeta?.contentType ? { ContentType: httpMeta.contentType } : {}),
            ...(httpMeta?.cacheControl ? { CacheControl: httpMeta.cacheControl } : {}),
            ...(httpMeta?.contentDisposition
              ? { ContentDisposition: httpMeta.contentDisposition }
              : {}),
            ...(httpMeta?.contentEncoding ? { ContentEncoding: httpMeta.contentEncoding } : {}),
            ...(httpMeta?.contentLanguage ? { ContentLanguage: httpMeta.contentLanguage } : {}),
            ...(options?.customMetadata ? { Metadata: { ...options.customMetadata } } : {}),
            ...(sha256Base64 ? { ChecksumAlgorithm: 'SHA256', ChecksumSHA256: sha256Base64 } : {}),
            ...(cond.IfMatch ? { IfMatch: cond.IfMatch } : {}),
            ...(cond.IfNoneMatch ? { IfNoneMatch: cond.IfNoneMatch } : {}),
          }),
          { abortSignal: AbortSignal.timeout(timeoutMs) }
        )) as {
          ETag?: string;
          VersionId?: string;
          ChecksumSHA256?: string;
        };
        return buildR2ObjectMetadata({
          key,
          size: bytes.byteLength,
          etag: response.ETag,
          versionId: response.VersionId,
          lastModified: new Date(),
          contentType: httpMeta?.contentType,
          cacheControl: httpMeta?.cacheControl,
          contentDisposition: httpMeta?.contentDisposition,
          contentEncoding: httpMeta?.contentEncoding,
          contentLanguage: httpMeta?.contentLanguage,
          metadata: options?.customMetadata,
          checksumSha256: response.ChecksumSHA256 ?? sha256Base64,
        });
      } catch (error) {
        if (options?.onlyIf && isConditionalConflictError(error)) {
          return null;
        }
        throw error;
      }
    },

    async delete(keys: string | string[]): Promise<void> {
      if (readOnly) {
        throw new Error('aws_log_archive_bucket_read_only');
      }
      const list = Array.isArray(keys) ? keys : [keys];
      for (const key of list) {
        try {
          await s3().send(
            new DeleteObjectCommand({
              Bucket: input.bucket,
              Key: key,
              ExpectedBucketOwner: input.bucketOwner,
            }),
            { abortSignal: AbortSignal.timeout(timeoutMs) }
          );
        } catch (error) {
          if (!isNotFoundError(error)) throw error;
        }
      }
    },

    async deleteWithOptions(key: string, options?: { timeoutMs?: number }): Promise<void> {
      if (readOnly) {
        throw new Error('aws_log_archive_bucket_read_only');
      }
      const effectiveTimeoutMs =
        options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
          ? Math.max(1, Math.min(timeoutMs, Math.floor(options.timeoutMs)))
          : timeoutMs;
      try {
        await s3().send(
          new DeleteObjectCommand({
            Bucket: input.bucket,
            Key: key,
            ExpectedBucketOwner: input.bucketOwner,
          }),
          { abortSignal: AbortSignal.timeout(effectiveTimeoutMs) }
        );
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
      }
    },

    async list(options?: R2ListOptions): Promise<R2Objects> {
      const response = (await s3().send(
        new ListObjectsV2Command({
          Bucket: input.bucket,
          ExpectedBucketOwner: input.bucketOwner,
          ...(options?.prefix ? { Prefix: options.prefix } : {}),
          ...(options?.limit !== undefined ? { MaxKeys: options.limit } : {}),
          ...(options?.cursor ? { ContinuationToken: options.cursor } : {}),
          ...(options?.delimiter ? { Delimiter: options.delimiter } : {}),
        }),
        { abortSignal: AbortSignal.timeout(timeoutMs) }
      )) as {
        Contents?: Array<{
          Key?: string;
          Size?: number;
          ETag?: string;
          LastModified?: Date;
        }>;
        CommonPrefixes?: Array<{ Prefix?: string }>;
        IsTruncated?: boolean;
        NextContinuationToken?: string;
      };
      const objects = (response.Contents ?? [])
        .filter((item): item is typeof item & { Key: string } => typeof item.Key === 'string')
        .map((item) =>
          buildR2ObjectMetadata({
            key: item.Key,
            size: item.Size ?? 0,
            etag: item.ETag,
            lastModified: item.LastModified,
          })
        );
      const delimitedPrefixes = (response.CommonPrefixes ?? []).flatMap((entry) =>
        typeof entry.Prefix === 'string' ? [entry.Prefix] : []
      );
      if (response.IsTruncated && response.NextContinuationToken) {
        return {
          objects,
          truncated: true,
          cursor: response.NextContinuationToken,
          delimitedPrefixes,
        };
      }
      return {
        objects,
        truncated: false,
        delimitedPrefixes,
      };
    },

    async createMultipartUpload(): Promise<never> {
      throw new Error('aws_log_archive_multipart_unsupported');
    },

    resumeMultipartUpload(): never {
      throw new Error('aws_log_archive_multipart_unsupported');
    },

    close(): void {
      ownedClient?.destroy();
      ownedClient = undefined;
    },
  };

  return bucket as unknown as R2Bucket & { close(): void };
}
