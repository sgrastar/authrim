/**
 * The Admin users list through a runtime-supplied account directory (RuntimeDataPorts
 * .accountDirectory), for a runtime without the Cloudflare registry and D1 shard bindings. The
 * port returns plain keyset positions; this module keeps the cursor guarantees of the cross-shard
 * listing itself: the cursor is an HS256 JWS under LOGGING_CURSOR_HMAC_SECRET, bound to the tenant
 * and the query, valid for 15 minutes, and checked by validateCrossShardAccountCursor. A port never
 * sees a client-supplied cursor, only a position this module signed.
 */
import { CompactSign, compactVerify, decodeProtectedHeader } from 'jose';
import {
  isDatabaseSource,
  isValidPersistedUserId,
  validateCrossShardAccountCursor,
  type CrossShardAccountCursor,
} from '@authrim/ar-lib-core';
import type {
  RuntimeAccountDirectoryEntry,
  RuntimeAccountDirectoryPosition,
  RuntimeAccountDirectoryReadPort,
} from '@authrim/ar-lib-core/types/runtime-data-ports';

const MAX_LIMIT = 100;
const CURSOR_TTL_SECONDS = 15 * 60;
// Distinct from the cross-shard cursor type, so neither listing accepts the other's cursor.
const CURSOR_TYPE = 'authrim-runtime-account-directory+jws';
const CURSOR_SHARD_ID = 'runtime-directory';
// The port has no shard set: one fixed generation.
const CURSOR_SHARD_SET_GENERATION = 1;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const MAX_SEARCH_LENGTH = 320;
/** The lifecycle states the admin users list shows (cross-shard `includeRestricted`). */
const LIST_LIFECYCLE_STATES: readonly string[] = ['active', 'deprovisioned', 'suspended', 'locked'];
/** Exact search shows any state but being deleted or deleted (cross-shard `admin_view`). */
const HIDDEN_LIFECYCLE_STATES: ReadonlySet<string> = new Set(['deleting', 'deleted']);

function cursorKey(secret: string | undefined): Uint8Array {
  if (!secret || new TextEncoder().encode(secret).byteLength < 32) {
    throw new Error('cross_shard_cursor_signing_key_unavailable');
  }
  return new TextEncoder().encode(secret);
}

async function queryHash(tenantId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(
      JSON.stringify({
        source: 'runtime_account_directory',
        tenantId,
        accountType: 'user',
        publicationState: 'active',
        lifecycleState: LIST_LIFECYCLE_STATES,
        sort: 'created_at_desc,id_desc',
      })
    )
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function parsePosition(value: string | null): RuntimeAccountDirectoryPosition {
  if (value === null || value.length > 512) throw new Error('invalid_shard_cursor');
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new Error('invalid_shard_cursor');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid_shard_cursor');
  }
  const row = parsed as Record<string, unknown>;
  if (
    !Number.isSafeInteger(row.createdAt) ||
    (row.createdAt as number) < 0 ||
    typeof row.id !== 'string' ||
    !SAFE_ID.test(row.id)
  ) {
    throw new Error('invalid_shard_cursor');
  }
  return { createdAt: row.createdAt as number, id: row.id };
}

async function encodeCursor(
  input: {
    tenantId: string;
    queryHash: string;
    now: number;
    position: RuntimeAccountDirectoryPosition;
  },
  secret: string | undefined
): Promise<string> {
  const cursor: CrossShardAccountCursor = {
    schemaVersion: 1,
    tenantId: input.tenantId,
    shardSetGeneration: CURSOR_SHARD_SET_GENERATION,
    queryHash: input.queryHash,
    issuedAt: input.now,
    expiresAt: input.now + CURSOR_TTL_SECONDS,
    shardCursors: [
      {
        shardId: CURSOR_SHARD_ID,
        cursor: JSON.stringify({ createdAt: input.position.createdAt, id: input.position.id }),
      },
    ],
  };
  return new CompactSign(new TextEncoder().encode(JSON.stringify(cursor)))
    .setProtectedHeader({ alg: 'HS256', typ: CURSOR_TYPE })
    .sign(cursorKey(secret));
}

async function decodeCursor(
  token: string,
  secret: string | undefined,
  expected: { tenantId: string; queryHash: string; now: number }
): Promise<RuntimeAccountDirectoryPosition> {
  if (token.length > 16_384) throw new Error('invalid_cross_shard_cursor');
  let header;
  try {
    header = decodeProtectedHeader(token);
  } catch {
    throw new Error('invalid_cross_shard_cursor');
  }
  if (
    header.alg !== 'HS256' ||
    header.typ !== CURSOR_TYPE ||
    Object.keys(header).some((key) => key !== 'alg' && key !== 'typ')
  ) {
    throw new Error('invalid_cross_shard_cursor');
  }
  let payload: Uint8Array;
  try {
    payload = (await compactVerify(token, cursorKey(secret))).payload;
  } catch (error) {
    if (error instanceof Error && error.message === 'cross_shard_cursor_signing_key_unavailable') {
      throw error;
    }
    throw new Error('invalid_cross_shard_cursor');
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder().decode(payload)) as unknown;
  } catch {
    throw new Error('invalid_cross_shard_cursor');
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new Error('invalid_cross_shard_cursor');
  }
  const cursor = validateCrossShardAccountCursor(decoded as CrossShardAccountCursor, {
    tenantId: expected.tenantId,
    shardSetGeneration: CURSOR_SHARD_SET_GENERATION,
    queryHash: expected.queryHash,
    now: expected.now,
  });
  if (cursor.shardCursors.length !== 1 || cursor.shardCursors[0].shardId !== CURSOR_SHARD_ID) {
    throw new Error('invalid_shard_cursor');
  }
  return parsePosition(cursor.shardCursors[0].cursor);
}

/** Refuses anything a port returns that the cross-shard listing would never return. */
function checkEntry(
  entry: RuntimeAccountDirectoryEntry,
  tenantId: string,
  visibleState: (state: string) => boolean
): void {
  if (
    !entry ||
    typeof entry !== 'object' ||
    entry.tenantId !== tenantId ||
    entry.accountType !== 'user' ||
    typeof entry.id !== 'string' ||
    !SAFE_ID.test(entry.id) ||
    !isValidPersistedUserId(entry.legacyUserId) ||
    typeof entry.lifecycleState !== 'string' ||
    !visibleState(entry.lifecycleState) ||
    !Number.isSafeInteger(entry.createdAt) ||
    entry.createdAt < 0 ||
    typeof entry.coreBindingRef !== 'string' ||
    entry.coreBindingRef.length === 0 ||
    typeof entry.piiBindingRef !== 'string' ||
    entry.piiBindingRef.length === 0 ||
    !isDatabaseSource(entry.coreDb) ||
    !isDatabaseSource(entry.piiDb)
  ) {
    throw new Error('runtime_account_directory_page_invalid');
  }
}

/** One page of the admin users list, with the next cursor signed here. */
export async function listRuntimeDirectoryAdminUsers(
  directory: RuntimeAccountDirectoryReadPort,
  input: {
    tenantId: string;
    limit: number;
    cursor?: string;
    secret: string | undefined;
    now: number;
  }
): Promise<{ entries: RuntimeAccountDirectoryEntry[]; nextCursor: string | null }> {
  if (!SAFE_ID.test(input.tenantId)) throw new Error('invalid_cross_shard_account_tenant');
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > MAX_LIMIT) {
    throw new Error('invalid_cross_shard_account_limit');
  }
  const expectedQueryHash = await queryHash(input.tenantId);
  const after = input.cursor
    ? await decodeCursor(input.cursor, input.secret, {
        tenantId: input.tenantId,
        queryHash: expectedQueryHash,
        now: input.now,
      })
    : null;
  const page = await directory.listAdminUsers({
    tenantId: input.tenantId,
    limit: input.limit,
    after,
  });
  if (
    !page ||
    !Array.isArray(page.entries) ||
    page.entries.length > input.limit ||
    typeof page.hasMore !== 'boolean' ||
    (page.hasMore && page.entries.length === 0)
  ) {
    throw new Error('runtime_account_directory_page_invalid');
  }
  const seen = new Set<string>();
  let previous: RuntimeAccountDirectoryPosition | null = after;
  for (const entry of page.entries) {
    checkEntry(entry, input.tenantId, (state) => LIST_LIFECYCLE_STATES.includes(state));
    // Newest first and strictly after the position: never a repeat of an earlier page.
    if (
      seen.has(entry.id) ||
      (after !== null && entry.id === after.id) ||
      (previous !== null && entry.createdAt > previous.createdAt)
    ) {
      throw new Error('runtime_account_directory_page_invalid');
    }
    seen.add(entry.id);
    previous = { createdAt: entry.createdAt, id: entry.id };
  }
  const last = page.entries[page.entries.length - 1];
  const nextCursor =
    page.hasMore && last
      ? await encodeCursor(
          {
            tenantId: input.tenantId,
            queryHash: expectedQueryHash,
            now: input.now,
            position: { createdAt: last.createdAt, id: last.id },
          },
          input.secret
        )
      : null;
  return { entries: page.entries, nextCursor };
}

/** Exact search for one user (email or user id), as the cross-shard `admin_view` search. */
export async function findRuntimeDirectoryAdminUser(
  directory: RuntimeAccountDirectoryReadPort,
  input: { tenantId: string; identifier: string }
): Promise<RuntimeAccountDirectoryEntry[]> {
  if (!SAFE_ID.test(input.tenantId) || input.identifier.length > MAX_SEARCH_LENGTH) {
    throw new Error('invalid_cross_shard_account_search');
  }
  const identifier = input.identifier.trim();
  if (identifier === '') return [];
  const entries = await directory.findAdminUser({ tenantId: input.tenantId, identifier });
  if (!Array.isArray(entries) || entries.length > 1) {
    throw new Error('runtime_account_directory_page_invalid');
  }
  for (const entry of entries) {
    checkEntry(entry, input.tenantId, (state) => !HIDDEN_LIFECYCLE_STATES.has(state));
  }
  return entries;
}
