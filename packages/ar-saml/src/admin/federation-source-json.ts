export const SAML_RUNTIME_DOCUMENT_TYPE = 'saml_aggregate_runtime_snapshot';

export interface StoredFederationMetadataDocument {
  id: string;
  document_type: string;
  source_url: string | null;
  document_hash: string;
  document_ref: string | null;
  fetched_at: number | null;
  validated_at: number | null;
  validation_state: string;
  created_at: number;
  updated_at: number;
}

export interface StoredFederationTrustContextSnapshot {
  id?: string;
  snapshot_hash: string;
  trust_context_json?: string;
  lifecycle_state: string;
  created_at?: number;
  activated_at?: number | null;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseFederationMetadataDocuments(
  raw: string | null | undefined
): StoredFederationMetadataDocument[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      if (!isObjectRecord(entry)) return [];
      if (
        typeof entry.id !== 'string' ||
        !entry.id ||
        typeof entry.document_type !== 'string' ||
        typeof entry.document_hash !== 'string' ||
        typeof entry.validation_state !== 'string'
      ) {
        return [];
      }
      return [
        {
          id: entry.id,
          document_type: entry.document_type,
          source_url: typeof entry.source_url === 'string' ? entry.source_url : null,
          document_hash: entry.document_hash,
          document_ref: typeof entry.document_ref === 'string' ? entry.document_ref : null,
          fetched_at: typeof entry.fetched_at === 'number' ? entry.fetched_at : null,
          validated_at: typeof entry.validated_at === 'number' ? entry.validated_at : null,
          validation_state: entry.validation_state,
          created_at: typeof entry.created_at === 'number' ? entry.created_at : 0,
          updated_at: typeof entry.updated_at === 'number' ? entry.updated_at : 0,
        },
      ];
    });
  } catch {
    return [];
  }
}

export function parseFederationTrustContextSnapshots(
  raw: string | null | undefined
): StoredFederationTrustContextSnapshot[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      if (!isObjectRecord(entry)) return [];
      if (
        typeof entry.snapshot_hash !== 'string' ||
        !entry.snapshot_hash ||
        typeof entry.lifecycle_state !== 'string'
      ) {
        return [];
      }
      return [
        {
          ...(typeof entry.id === 'string' ? { id: entry.id } : {}),
          snapshot_hash: entry.snapshot_hash,
          ...(typeof entry.trust_context_json === 'string'
            ? { trust_context_json: entry.trust_context_json }
            : {}),
          lifecycle_state: entry.lifecycle_state,
          created_at: typeof entry.created_at === 'number' ? entry.created_at : 0,
          activated_at: typeof entry.activated_at === 'number' ? entry.activated_at : null,
        },
      ];
    });
  } catch {
    return [];
  }
}

export function resolveActiveFederationSnapshotHash(row: {
  active_snapshot_hash?: string | null;
  snapshots_json?: string | null;
}): string | null {
  const snapshots = parseFederationTrustContextSnapshots(row.snapshots_json);
  if (snapshots.length > 0) {
    const active = snapshots
      .filter((snapshot) => snapshot.lifecycle_state === 'active')
      .sort(
        (left, right) =>
          (right.activated_at ?? 0) - (left.activated_at ?? 0) ||
          (right.created_at ?? 0) - (left.created_at ?? 0) ||
          (right.id ?? '').localeCompare(left.id ?? '')
      );
    return active[0]?.snapshot_hash ?? null;
  }
  if (typeof row.active_snapshot_hash === 'string' && row.active_snapshot_hash.length > 0) {
    return row.active_snapshot_hash;
  }
  return null;
}

export function findActiveFederationMetadataDocument(
  row: {
    active_metadata_document_id?: string | null;
    metadata_documents_json?: string | null;
  },
  documentType = SAML_RUNTIME_DOCUMENT_TYPE
): StoredFederationMetadataDocument | null {
  const activeId = row.active_metadata_document_id;
  if (typeof activeId !== 'string' || !activeId) return null;
  return (
    parseFederationMetadataDocuments(row.metadata_documents_json).find(
      (doc) => doc.id === activeId && doc.document_type === documentType
    ) ?? null
  );
}

export function findValidActiveFederationRuntimeDocument(row: {
  active_metadata_document_id?: string | null;
  metadata_documents_json?: string | null;
}): StoredFederationMetadataDocument | null {
  const doc = findActiveFederationMetadataDocument(row, SAML_RUNTIME_DOCUMENT_TYPE);
  return doc && doc.validation_state === 'valid' ? doc : null;
}
