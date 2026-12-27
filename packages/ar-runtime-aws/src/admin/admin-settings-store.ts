/**
 * The admin Env's `SETTINGS` binding in a fresh environment: a KV-shaped reader over the Admin
 * database's `settings_documents`, the canonical settings store the Settings API writes.
 *
 * Why not config-kv.ts: that adapter serves a restored tenant's whole persistent key set, loaded
 * per tenant and cached for seconds, and refuses every key outside the runtime key table. Here the
 * source is one row per settings document with its own version, every other key must keep reading
 * as absent (as before, when the binding had no keys at all), and a projection needs a conditional
 * acknowledgement (below), which that adapter has no notion of.
 *
 * - `get(key)`: a settings document key (`settings:platform:<category>`,
 *   `settings:tenant:<tenant>:<category>`, `settings:client:<tenant>:<client>:<category>` of a known
 *   category) answers the canonical document, read on every call: one indexed query on the unique
 *   document key through the restricted Admin runtime connection. No cache here, and
 *   `runtimeCacheTtlMs: 0` asks the shared runtime readers (effective-settings.ts) not to cache
 *   either, so a saved document is seen by the next read on any instance. Any other key answers
 *   null. A document that cannot be read is thrown, never read as absent.
 * - `put(key, value)`: the projection step of a save (projectLatestSettingsDocument). There is no
 *   copy to write, so it only acknowledges a settings document key whose canonical document already
 *   holds exactly `value` (same version); every other key or value is refused. A save then ends
 *   `applied`, and nothing can be written through this binding.
 *   The authentication methods cache revision keys (global and per tenant) are acknowledged too,
 *   with nothing kept: a save moves them so that answers cached under the old revision are not
 *   served again, and this runtime keeps no copy of that answer which a revision would invalidate
 *   (there is no edge cache here, and the settings are read on every call). They keep reading as
 *   absent.
 * - `list({ prefix })`: only one client's documents (`settings:client:<tenant>:<client>:`), read
 *   from the canonical rows; what a copy of an application's policy asks for. Any other prefix, and
 *   a list without one, is refused: nothing here enumerates tenants or clients.
 * - `delete`: refused.
 *
 * Rows are read and checked by the canonical store itself (DatabaseSettingsCanonicalStore.load:
 * row selection, version format, size bound, digest).
 */
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { DatabaseSettingsCanonicalStore } from '@authrim/ar-lib-core/services/settings-canonical-store';
import type { SettingsRuntimeCachePolicy } from '@authrim/ar-lib-core/services/effective-settings';
import { ALL_CATEGORY_META } from '@authrim/ar-lib-core/types/settings/catalog';
import {
  generateVersion,
  settingsStorageKey,
  type SettingScope,
} from '@authrim/ar-lib-core/utils/settings-manager';
import { sanitizeObject } from '@authrim/ar-lib-core/utils/security';
import {
  AUTHENTICATION_METHODS_CACHE_GLOBAL_REVISION_KEY,
  buildAuthenticationMethodsTenantCacheRevisionKey,
} from '@authrim/ar-lib-core/utils/authentication-methods-cache';

const PART = '([A-Za-z0-9_-]{1,128})';
const PLATFORM_KEY = new RegExp(`^settings:platform:${PART}$`, 'u');
const TENANT_KEY = new RegExp(`^settings:tenant:${PART}:${PART}$`, 'u');
const CLIENT_KEY = new RegExp(`^settings:client:${PART}:${PART}:${PART}$`, 'u');
const EXTRA_CANONICAL_CATEGORIES = new Set<string>([
  'email-settings',
  'directory-connectors',
  'audit-routing',
  'audit-pii',
]);

function isKnownSettingsCategory(category: string): boolean {
  return Object.hasOwn(ALL_CATEGORY_META, category) || EXTRA_CANONICAL_CATEGORIES.has(category);
}

/** The document a key names, or null when it names none (any other key). */
function documentOf(key: string): { category: string; scope: SettingScope } | null {
  let parsed: { category: string; scope: SettingScope } | null = null;
  let match: RegExpExecArray | null;
  if ((match = PLATFORM_KEY.exec(key)))
    parsed = { category: match[1] ?? '', scope: { type: 'platform' } };
  else if ((match = TENANT_KEY.exec(key)))
    parsed = { category: match[2] ?? '', scope: { type: 'tenant', id: match[1] ?? '' } };
  else if ((match = CLIENT_KEY.exec(key)))
    parsed = {
      category: match[3] ?? '',
      scope: { type: 'client', tenantId: match[1] ?? '', id: match[2] ?? '' },
    };
  if (!parsed || !isKnownSettingsCategory(parsed.category)) return null;
  // Exactly the key the Settings API stores the document under, nothing that merely parses.
  return settingsStorageKey(parsed.category, parsed.scope) === key ? parsed : null;
}

const TENANT_ID = new RegExp(`^${PART}$`, 'u');
const TENANT_REVISION_PREFIX = buildAuthenticationMethodsTenantCacheRevisionKey('');

/** Whether `key` is exactly a revision key of the authentication methods answer. */
function isAuthenticationMethodsRevisionKey(key: string): boolean {
  if (key === AUTHENTICATION_METHODS_CACHE_GLOBAL_REVISION_KEY) return true;
  return (
    key.startsWith(TENANT_REVISION_PREFIX) &&
    TENANT_ID.test(key.slice(TENANT_REVISION_PREFIX.length))
  );
}

type ConfigGetType = 'text' | 'json' | { type: 'text' | 'json' };

export interface AwsAdminSettingsStore extends SettingsRuntimeCachePolicy {
  get(key: string, type?: 'text' | { type: 'text' }): Promise<string | null>;
  get<T = unknown>(key: string, type: 'json' | { type: 'json' }): Promise<T | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; cursor?: string }): Promise<AwsAdminSettingsList>;
}

/** One complete page: a client holds at most one document per known category. */
export interface AwsAdminSettingsList {
  keys: Array<{ name: string }>;
  list_complete: true;
  cacheStatus: null;
}

const CLIENT_PREFIX = new RegExp(`^settings:client:${PART}:${PART}:$`, 'u');

function refused(): never {
  throw new Error('aws_admin_settings_write_refused');
}

/** Pure: opens nothing; every call is one query on `admin`. */
export function createAwsAdminSettingsStore(admin: DatabaseAdapter): AwsAdminSettingsStore {
  const store = new DatabaseSettingsCanonicalStore(admin);
  async function get(key: string, type?: ConfigGetType): Promise<unknown> {
    const named = documentOf(key);
    // Every other key reads as absent, whatever type is asked for (as before this binding).
    if (!named) return null;
    const mode = typeof type === 'object' && type !== null ? type.type : (type ?? 'text');
    if (mode !== 'text' && mode !== 'json') throw new Error('aws_admin_settings_get_type');
    const document = await store.load(named.category, named.scope);
    if (!document) return null;
    return mode === 'json' ? document.data : JSON.stringify(document.data);
  }
  return Object.freeze({
    runtimeCacheTtlMs: 0,
    get: get as AwsAdminSettingsStore['get'],
    async put(key: string, value: string): Promise<void> {
      if (isAuthenticationMethodsRevisionKey(key)) return;
      const named = documentOf(key);
      if (!named || typeof value !== 'string') refused();
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        return refused();
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) refused();
      const current = await store.load(named.category, named.scope);
      if (!current || current.version !== generateVersion(sanitizeObject(parsed))) refused();
    },
    delete: async (_key: string): Promise<void> => refused(),
    async list(options?: { prefix?: string; cursor?: string }): Promise<AwsAdminSettingsList> {
      const match = CLIENT_PREFIX.exec(options?.prefix ?? '');
      if (!match || options?.cursor !== undefined) refused();
      const tenantId = match[1] ?? '';
      const clientId = match[2] ?? '';
      const rows = await admin.query<{ category: string }>(
        `SELECT category_or_key AS category FROM settings_documents
          WHERE doc_kind = 'settings_document' AND tenant_id = ?
            AND scope_kind = 'client' AND scope_id = ?
          ORDER BY category_or_key`,
        [tenantId, clientId]
      );
      const keys = rows
        .map((row) => `${options?.prefix ?? ''}${row.category}`)
        // Only keys `get` answers: a known category under exactly the stored key.
        .filter((name) => documentOf(name) !== null)
        .map((name) => ({ name }));
      return { keys, list_complete: true, cacheStatus: null };
    },
  });
}
