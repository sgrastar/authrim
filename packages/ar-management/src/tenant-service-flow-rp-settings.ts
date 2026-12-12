/** Portable per-RP policy, without callback trust, credentials or key material. */
import {
  ALL_CATEGORY_META,
  type SettingMeta,
  buildContractKey,
  generateVersion,
  type DatabaseAdapter,
  type Env,
  type CreateClientInput,
} from '@authrim/ar-lib-core';
import { DatabaseSettingsCanonicalStore } from '@authrim/ar-lib-core/services/settings-canonical-store';
import { classifySettingsKey, sanitizeCopiedSettingsValue } from './admin-tenant-clone';
type Row = Record<string, unknown>;
export interface RpPolicySnapshot {
  settings: Array<{ category: string; data: Row }>;
  contract?: Row;
}
const record = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const parsed = (value: string): Row => record(JSON.parse(value));

function portable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(portable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([key, item]) =>
          (!/(?:jwks?|certificate|redirect|callback|origin|logout|login_ui|initiate_login)/iu.test(
            key
          ) ||
            typeof item === 'boolean' ||
            typeof item === 'number' ||
            (item !== null && !Array.isArray(item) && typeof item === 'object')) &&
          (!/(?:secret|password|(?:private|public|signing|encryption)[_-]?key|^keys?$|[._-]key(?:[._-]?id)?$)/iu.test(
            key
          ) ||
            typeof item === 'boolean' ||
            typeof item === 'number')
      )
      .map(([key, item]) => [key, portable(item)])
  );
}

export async function captureRpPolicy(
  env: Env,
  admin: DatabaseAdapter,
  tenantId: string,
  clientId: string,
  input: CreateClientInput,
  keptIds: Set<string>
): Promise<RpPolicySnapshot> {
  const result: RpPolicySnapshot = { settings: [] };
  const prefix = `settings:client:${tenantId}:${clientId}:`;
  const documents = new Map<string, string>();
  if (env.SETTINGS) {
    let cursor: string | undefined;
    do {
      const page = await env.SETTINGS.list({ prefix, ...(cursor ? { cursor } : {}) });
      for (const key of page.keys) {
        if (documents.size >= 100) throw new Error('The RP has too many policy settings to copy');
        const category = key.name.slice(prefix.length);
        if (classifySettingsKey(key.name, prefix) !== 'safe') continue;
        const value = await env.SETTINGS.get(key.name);
        if (value) documents.set(category, value);
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }
  // Canonical documents take precedence over an eventually consistent KV projection.
  const canonical = await admin.query<{ category: string; document_json: string; version: string }>(
    "SELECT category_or_key AS category,document_json,version_hash AS version FROM settings_documents WHERE doc_kind='settings_document' AND tenant_id=? AND scope_kind='client' AND scope_id=?",
    [tenantId, clientId]
  );
  for (const row of canonical) {
    if (classifySettingsKey(`${prefix}${row.category}`, prefix) !== 'safe') continue;
    if (generateVersion(parsed(row.document_json)) !== row.version)
      throw new Error('The RP policy snapshot is inconsistent');
    documents.set(row.category, row.document_json);
  }
  for (const [category, value] of documents) {
    const sanitized = sanitizeCopiedSettingsValue(category, value, false, {
      targetTenantId: tenantId,
      includeClients: true,
      keptMappingSetIds: keptIds,
    });
    if (!sanitized) throw new Error('The RP policy could not be copied');
    if (!Object.hasOwn(ALL_CATEGORY_META, category)) continue;
    const meta = ALL_CATEGORY_META[category as keyof typeof ALL_CATEGORY_META] as {
      settings: Record<string, SettingMeta>;
    };
    const data = Object.fromEntries(
      Object.entries(parsed(sanitized)).filter(([key]) => {
        const setting = Object.values(meta.settings).find((setting) => setting.key === key);
        return setting !== undefined && (!setting.scopes || setting.scopes.includes('client'));
      })
    );
    result.settings.push({ category, data: record(portable(data)) });
  }
  const serialized = await env.AUTHRIM_CONFIG?.get(
    buildContractKey(env, 'client', tenantId, clientId)
  );
  if (serialized) {
    const source = parsed(serialized);
    const authMethods = record(source.authMethods);
    if (
      Array.isArray(authMethods.allowedExternalIdpIds) &&
      authMethods.allowedExternalIdpIds.length > 0
    )
      throw new Error(
        'The RP policy names tenant-specific identity providers; select a portable preset'
      );
    const encryption = record(source.encryption);
    const sourceType = record(source.clientType);
    result.contract = {
      clientId: input.client_id,
      version: 1,
      tenantContractVersion: 1,
      preset: source.preset,
      clientType: {
        type: sourceType.type,
        authenticationMethod: sourceType.authenticationMethod,
        applicationType: input.application_type,
        displayName: input.client_name,
        isFirstParty: false,
      },
      oauth: portable(source.oauth),
      scopes: portable(source.scopes),
      authMethods: portable(authMethods),
      consent: portable(source.consent),
      tokens: portable(source.tokens),
      guestAuth: portable(source.guestAuth),
      encryption: {
        keyEncryptionAlg: encryption.keyEncryptionAlg,
        contentEncryptionAlg: encryption.contentEncryptionAlg,
        encryptIdToken: encryption.encryptIdToken,
        encryptUserInfo: encryption.encryptUserInfo,
      },
      redirect: {
        allowedRedirectUris: [...input.redirect_uris],
        allowLocalhost: input.redirect_uris.some((uri) => new URL(uri).protocol === 'http:'),
      },
    };
  }
  return result;
}

export async function installRpPolicy(
  env: Env,
  admin: DatabaseAdapter,
  tenantId: string,
  clientId: string,
  snapshot: RpPolicySnapshot,
  rewrite: (value: unknown) => unknown
): Promise<void> {
  const store = new DatabaseSettingsCanonicalStore(admin);
  const scope = { type: 'client' as const, tenantId, id: clientId };
  for (const item of snapshot.settings) {
    const data = record(rewrite(item.data)),
      version = generateVersion(data);
    await store.replace(item.category, scope, { data, version });
    if (env.SETTINGS) {
      await env.SETTINGS.put(
        `settings:client:${tenantId}:${clientId}:${item.category}`,
        JSON.stringify(data)
      );
      await store.markProjected(item.category, scope, version);
    }
  }
  if (snapshot.contract && env.AUTHRIM_CONFIG) {
    const now = new Date().toISOString();
    const contract = {
      ...record(rewrite(snapshot.contract)),
      clientId,
      tenantContractVersion: 1,
      metadata: {
        createdAt: now,
        updatedAt: now,
        createdBy: 'tenant-service-flow-copy',
        status: 'active',
      },
    };
    await env.AUTHRIM_CONFIG.put(
      buildContractKey(env, 'client', tenantId, clientId),
      JSON.stringify(contract)
    );
  }
}
