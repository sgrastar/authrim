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
  type DatabaseSource,
} from '@authrim/ar-lib-core';
import type {
  RuntimeAccountDirectoryEntry,
  RuntimeAccountDirectoryPosition,
  RuntimeAccountDirectoryReadPort,
  RuntimeAccountStore,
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
/** The most ids of one contacts read (cross-shard `findAdminContacts`). */
const MAX_CONTACT_IDS = 500;
/** The most account stores of a tenant (tenantCoreStores' bound). */
const MAX_ACCOUNT_STORES = 64;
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
  visibleState: (state: string) => boolean,
  // The keyset list carries ids in its cursor and keeps the cross-shard list's id limit. An exact
  // match has no cursor: like the cross-shard exact search, any valid user id is accepted, and
  // the account id must be that user's canonical one.
  idRule: 'cursor' | 'canonical' = 'cursor'
): void {
  if (
    !entry ||
    typeof entry !== 'object' ||
    entry.tenantId !== tenantId ||
    entry.accountType !== 'user' ||
    typeof entry.id !== 'string' ||
    !isValidPersistedUserId(entry.legacyUserId) ||
    (idRule === 'cursor'
      ? !SAFE_ID.test(entry.id)
      : entry.id !== `account:${entry.legacyUserId}`) ||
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
    checkEntry(entry, input.tenantId, (state) => !HIDDEN_LIFECYCLE_STATES.has(state), 'canonical');
  }
  return entries;
}

/**
 * The accounts of a page's user ids, for their contacts, as the cross-shard `findAdminContacts`:
 * keyed by user id; an id without an account the admin view shows (or without personal data) is
 * absent.
 */
export async function findRuntimeDirectoryAdminContacts(
  directory: RuntimeAccountDirectoryReadPort,
  input: { tenantId: string; userIds: readonly string[] }
): Promise<Map<string, RuntimeAccountDirectoryEntry>> {
  const userIds = [...new Set(input.userIds)];
  if (
    !SAFE_ID.test(input.tenantId) ||
    userIds.length > MAX_CONTACT_IDS ||
    userIds.some((id) => !isValidPersistedUserId(id))
  ) {
    throw new Error('invalid_cross_shard_account_search');
  }
  const found = new Map<string, RuntimeAccountDirectoryEntry>();
  if (!userIds.length) return found;
  const entries = await directory.findAdminContacts({ tenantId: input.tenantId, userIds });
  if (!Array.isArray(entries) || entries.length > userIds.length) {
    throw new Error('runtime_account_directory_page_invalid');
  }
  const requested = new Set(userIds);
  for (const entry of entries) {
    checkEntry(entry, input.tenantId, (state) => !HIDDEN_LIFECYCLE_STATES.has(state), 'canonical');
    if (
      !requested.has(entry.legacyUserId) ||
      found.has(entry.legacyUserId) ||
      entry.id !== `account:${entry.legacyUserId}`
    ) {
      throw new Error('runtime_account_directory_page_invalid');
    }
    found.set(entry.legacyUserId, entry);
  }
  return found;
}

/** The port's account stores; anything that could not be a tenant's set fails closed. */
async function validatedAccountStores(
  directory: RuntimeAccountDirectoryReadPort,
  input: { tenantId: string }
): Promise<RuntimeAccountStore[]> {
  if (!SAFE_ID.test(input.tenantId)) throw new Error('invalid_cross_shard_account_tenant');
  const stores = await directory.listAccountStores({ tenantId: input.tenantId });
  if (!Array.isArray(stores) || stores.length < 1 || stores.length > MAX_ACCOUNT_STORES) {
    throw new Error('runtime_account_directory_stores_invalid');
  }
  for (const store of stores) {
    if (
      !store ||
      typeof store !== 'object' ||
      typeof store.coreBindingRef !== 'string' ||
      store.coreBindingRef.length === 0 ||
      typeof store.piiBindingRef !== 'string' ||
      store.piiBindingRef.length === 0 ||
      !isDatabaseSource(store.coreDb) ||
      !isDatabaseSource(store.piiDb)
    ) {
      throw new Error('runtime_account_directory_stores_invalid');
    }
  }
  return stores;
}

/** One side of the stores, each binding once. */
function distinctStores(
  stores: readonly RuntimeAccountStore[],
  side: (store: RuntimeAccountStore) => [bindingRef: string, db: DatabaseSource]
): Array<{ bindingRef: string; db: DatabaseSource }> {
  const distinct = new Map<string, DatabaseSource>();
  for (const [bindingRef, db] of stores.map(side)) {
    const known = distinct.get(bindingRef);
    // One binding is one database: the same name for two databases is not a set of stores.
    if (known !== undefined && known !== db) {
      throw new Error('runtime_account_directory_stores_invalid');
    }
    distinct.set(bindingRef, db);
  }
  return [...distinct].map(([bindingRef, db]) => ({ bindingRef, db }));
}

/**
 * The tenant's account Core stores, each once, as tenantCoreStores gives them for
 * `tenant_core/users`. Anything a port returns that could not be such a set fails closed.
 */
export async function listRuntimeDirectoryAccountStores(
  directory: RuntimeAccountDirectoryReadPort,
  input: { tenantId: string }
): Promise<Array<{ bindingRef: string; db: DatabaseSource }>> {
  return distinctStores(await validatedAccountStores(directory, input), (store) => [
    store.coreBindingRef,
    store.coreDb,
  ]);
}

/**
 * The tenant's account PII stores, each once, from the same listing and under the same rules as
 * the Core stores above.
 */
export async function listRuntimeDirectoryPiiStores(
  directory: RuntimeAccountDirectoryReadPort,
  input: { tenantId: string }
): Promise<Array<{ bindingRef: string; db: DatabaseSource }>> {
  return distinctStores(await validatedAccountStores(directory, input), (store) => [
    store.piiBindingRef,
    store.piiDb,
  ]);
}
