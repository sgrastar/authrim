import type { DatabaseAdapter } from '../db/adapter';
import type { Env } from '../types/env';
import { readR2ObjectTextWithLimit } from '../utils/body-limits';
import { decryptObjectArtifact } from './object-artifact-crypto';
import {
  type ObjectCatalogBucketBinding,
  type ObjectCatalogListResult,
  type ObjectCatalogPhysicalRecord,
  type ObjectCatalogLookupResult,
  type ObjectClass,
  type ObjectRepresentation,
  getObjectCatalogObjectRecord,
  getObjectCatalogObjectRecordByPublicArtifactId,
  listObjectCatalogObjects,
} from './object-catalog';

const MAX_CATALOG_OBJECT_ARTIFACT_BYTES = 10 * 1024 * 1024;

export interface LoadCatalogObjectArtifactOptions {
  tenantId: string;
  objectCatalogId: string;
  representation?: ObjectRepresentation;
  objectIndex?: number;
  expectedClass?: ObjectClass;
  expectedBucketBinding?: ObjectCatalogBucketBinding;
  allowPlaintextFallback?: boolean;
}

export interface LoadPublicCatalogObjectArtifactOptions {
  tenantId: string;
  publicArtifactId: string;
  representation?: ObjectRepresentation;
  objectIndex?: number;
  expectedClass?: ObjectClass;
  expectedBucketBinding?: ObjectCatalogBucketBinding;
  allowPlaintextFallback?: boolean;
}

export interface LoadedCatalogObjectArtifact {
  logical: ObjectCatalogLookupResult['logical'];
  physical: ObjectCatalogLookupResult['physical'];
  content: string;
  contentType: string;
  encrypted: boolean;
}

export interface LoadedCatalogObjectRepresentation {
  logical: ObjectCatalogLookupResult['logical'];
  physical: ObjectCatalogPhysicalRecord[];
  content: string;
  contentType: string;
  encrypted: boolean;
}

async function getCatalogObjectRecord(
  adapter: DatabaseAdapter,
  tenantId: string,
  identifierColumn: 'oc.id' | 'oc.public_artifact_id',
  identifierValue: string,
  representation: ObjectRepresentation,
  objectIndex: number
): Promise<ObjectCatalogLookupResult | null> {
  if (identifierColumn === 'oc.public_artifact_id') {
    return getObjectCatalogObjectRecordByPublicArtifactId(
      adapter,
      tenantId,
      identifierValue,
      representation,
      objectIndex
    );
  }
  return getObjectCatalogObjectRecord(
    adapter,
    tenantId,
    identifierValue,
    representation,
    objectIndex
  );
}

async function listCatalogObjectRecords(
  adapter: DatabaseAdapter,
  tenantId: string,
  catalogId: string,
  representation?: ObjectRepresentation
): Promise<ObjectCatalogListResult | null> {
  return listObjectCatalogObjects(adapter, tenantId, catalogId, representation);
}

function resolveObjectBucket(env: Env, binding: ObjectCatalogBucketBinding): R2Bucket | null {
  switch (binding) {
    case 'EXPORT_ARTIFACTS':
      return env.EXPORT_ARTIFACTS ?? null;
    case 'IMPORT_ARTIFACTS':
      return env.IMPORT_ARTIFACTS ?? null;
    case 'SENSITIVE_DETAILS':
      return env.SENSITIVE_DETAILS ?? null;
    default:
      return null;
  }
}

function isDecryptableBinding(
  binding: ObjectCatalogBucketBinding
): binding is 'EXPORT_ARTIFACTS' | 'SENSITIVE_DETAILS' {
  return binding === 'EXPORT_ARTIFACTS' || binding === 'SENSITIVE_DETAILS';
}

async function sha256Hex(content: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export async function loadCatalogObjectArtifact(
  adapter: DatabaseAdapter,
  env: Env,
  options: LoadCatalogObjectArtifactOptions
): Promise<LoadedCatalogObjectArtifact | null> {
  const record = await getCatalogObjectRecord(
    adapter,
    options.tenantId,
    'oc.id',
    options.objectCatalogId,
    options.representation ?? 'canonical_json',
    options.objectIndex ?? 0
  );
  if (!record || record.logical.tenantId !== options.tenantId) {
    return null;
  }
  if (options.expectedClass && record.logical.objectClass !== options.expectedClass) {
    return null;
  }
  if (
    options.expectedBucketBinding &&
    record.physical.bucketBinding !== options.expectedBucketBinding
  ) {
    return null;
  }

  const bucket = resolveObjectBucket(env, record.physical.bucketBinding);
  if (!bucket) {
    return null;
  }

  const object = await bucket.get(record.physical.objectKey);
  if (!object) {
    return null;
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  const rawContentType = headers.get('Content-Type') || 'application/octet-stream';
  const rawPayload = await readR2ObjectTextWithLimit(object, MAX_CATALOG_OBJECT_ARTIFACT_BYTES);
  if (record.physical.checksumSha256) {
    const actualChecksum = await sha256Hex(rawPayload);
    if (actualChecksum !== record.physical.checksumSha256) {
      return null;
    }
  }

  if (env.OBJECT_ENCRYPTION_ROOT_KEY && isDecryptableBinding(record.physical.bucketBinding)) {
    try {
      const envelope = JSON.parse(rawPayload) as Parameters<typeof decryptObjectArtifact>[0];
      const content = await decryptObjectArtifact(envelope, {
        rootKeyHex: env.OBJECT_ENCRYPTION_ROOT_KEY,
        context: {
          tenantId: options.tenantId,
          objectKey: record.physical.objectKey,
          objectClass: record.logical.objectClass,
        },
      });
      return {
        logical: record.logical,
        physical: record.physical,
        content,
        contentType: envelope.contentType,
        encrypted: true,
      };
    } catch {
      if (options.allowPlaintextFallback === false) {
        return null;
      }
    }
  }

  return {
    logical: record.logical,
    physical: record.physical,
    content: rawPayload,
    contentType: rawContentType,
    encrypted: false,
  };
}

export async function loadPublicCatalogObjectArtifact(
  adapter: DatabaseAdapter,
  env: Env,
  options: LoadPublicCatalogObjectArtifactOptions
): Promise<LoadedCatalogObjectArtifact | null> {
  const record = await getCatalogObjectRecord(
    adapter,
    options.tenantId,
    'oc.public_artifact_id',
    options.publicArtifactId,
    options.representation ?? 'canonical_json',
    options.objectIndex ?? 0
  );
  if (!record || record.logical.tenantId !== options.tenantId) {
    return null;
  }
  if (options.expectedClass && record.logical.objectClass !== options.expectedClass) {
    return null;
  }
  if (
    options.expectedBucketBinding &&
    record.physical.bucketBinding !== options.expectedBucketBinding
  ) {
    return null;
  }

  const bucket = resolveObjectBucket(env, record.physical.bucketBinding);
  if (!bucket) {
    return null;
  }

  const object = await bucket.get(record.physical.objectKey);
  if (!object) {
    return null;
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  const rawContentType = headers.get('Content-Type') || 'application/octet-stream';
  const rawPayload = await readR2ObjectTextWithLimit(object, MAX_CATALOG_OBJECT_ARTIFACT_BYTES);
  if (record.physical.checksumSha256) {
    const actualChecksum = await sha256Hex(rawPayload);
    if (actualChecksum !== record.physical.checksumSha256) {
      return null;
    }
  }

  if (env.OBJECT_ENCRYPTION_ROOT_KEY && isDecryptableBinding(record.physical.bucketBinding)) {
    try {
      const envelope = JSON.parse(rawPayload) as Parameters<typeof decryptObjectArtifact>[0];
      const content = await decryptObjectArtifact(envelope, {
        rootKeyHex: env.OBJECT_ENCRYPTION_ROOT_KEY,
        context: {
          tenantId: options.tenantId,
          objectKey: record.physical.objectKey,
          objectClass: record.logical.objectClass,
        },
      });
      return {
        logical: record.logical,
        physical: record.physical,
        content,
        contentType: envelope.contentType,
        encrypted: true,
      };
    } catch {
      if (options.allowPlaintextFallback === false) {
        return null;
      }
    }
  }

  return {
    logical: record.logical,
    physical: record.physical,
    content: rawPayload,
    contentType: rawContentType,
    encrypted: false,
  };
}

export async function loadCatalogObjectJson<T>(
  adapter: DatabaseAdapter,
  env: Env,
  options: LoadCatalogObjectArtifactOptions
): Promise<(LoadedCatalogObjectArtifact & { value: T }) | null> {
  const loaded = await loadCatalogObjectArtifact(adapter, env, options);
  if (!loaded) {
    return null;
  }

  try {
    return {
      ...loaded,
      value: JSON.parse(loaded.content) as T,
    };
  } catch {
    return null;
  }
}

export async function loadCatalogObjectRepresentation(
  adapter: DatabaseAdapter,
  env: Env,
  options: Omit<LoadCatalogObjectArtifactOptions, 'objectIndex'>
): Promise<LoadedCatalogObjectRepresentation | null> {
  const catalog = await listCatalogObjectRecords(
    adapter,
    options.tenantId,
    options.objectCatalogId,
    options.representation ?? 'canonical_json'
  );
  if (!catalog || catalog.logical.tenantId !== options.tenantId) {
    return null;
  }
  if (options.expectedClass && catalog.logical.objectClass !== options.expectedClass) {
    return null;
  }

  const representation = options.representation ?? 'canonical_json';
  const physical = catalog.physical.filter(
    (entry) =>
      entry.representation === representation &&
      (!options.expectedBucketBinding || entry.bucketBinding === options.expectedBucketBinding)
  );
  if (physical.length === 0) {
    return null;
  }

  const single = physical.find((entry) => entry.objectKind === 'single');
  if (single) {
    const loaded = await loadCatalogObjectArtifact(adapter, env, {
      ...options,
      objectIndex: single.chunkIndex ?? 0,
    });
    if (!loaded) {
      return null;
    }

    return {
      logical: loaded.logical,
      physical,
      content: loaded.content,
      contentType: loaded.contentType,
      encrypted: loaded.encrypted,
    };
  }

  const chunks = physical
    .filter((entry) => entry.objectKind === 'chunk' && (entry.chunkIndex ?? -1) >= 0)
    .sort((left, right) => (left.chunkIndex ?? 0) - (right.chunkIndex ?? 0));
  if (chunks.length === 0) {
    return null;
  }

  const parts: string[] = [];
  let contentType = 'application/octet-stream';
  let encrypted = false;

  for (const chunk of chunks) {
    const loaded = await loadCatalogObjectArtifact(adapter, env, {
      ...options,
      objectIndex: chunk.chunkIndex ?? 0,
    });
    if (!loaded) {
      return null;
    }
    parts.push(loaded.content);
    contentType = loaded.contentType || contentType;
    encrypted = encrypted || loaded.encrypted;
  }

  return {
    logical: catalog.logical,
    physical,
    content: parts.join(''),
    contentType,
    encrypted,
  };
}

export async function loadPublicCatalogObjectJson<T>(
  adapter: DatabaseAdapter,
  env: Env,
  options: LoadPublicCatalogObjectArtifactOptions
): Promise<(LoadedCatalogObjectArtifact & { value: T }) | null> {
  const loaded = await loadPublicCatalogObjectArtifact(adapter, env, options);
  if (!loaded) {
    return null;
  }

  try {
    return {
      ...loaded,
      value: JSON.parse(loaded.content) as T,
    };
  } catch {
    return null;
  }
}
