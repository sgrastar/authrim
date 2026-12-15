import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { KVNamespace } from '@cloudflare/workers-types';
import { ALL_CATEGORY_META } from '../../../types/settings/catalog';
import {
  getTenantSettingsDocument,
  TenantSettingsUnavailableError,
} from '../../../utils/tenant-settings';
import { loadWalletAllowlist, parseWalletAllowlist } from '../../../vc/wallet-allowlist-read';
import { parseStoredAuditRoutingRules } from '../../../utils/audit-log';
import { calculateRetentionUntil, sanitizeEventDetails } from '../../audit/utils';
import { DEFAULT_PII_CONFIG, type TenantPIIConfig } from '../../audit/types';
import { BUILTIN_RUNTIME_PROFILES } from '../../../types/runtime-profile';
import { readStoredTenantPIIConfig } from '../../../utils/pii-config';
import { settingsStorageKey } from '../../../utils/settings-manager';
import { AUDIT_PII_CONFIG_KEY } from '../../../types/settings/audit-pii';
import {
  AUDIT_ROUTING_CATEGORY,
  AUDIT_ROUTING_RULES_KEY,
} from '../../../types/settings/audit-routing';
import type { Env } from '../../../types/env';
import { classifyLegacyKvKey } from '../legacy-kv-contract';
import {
  directoryConnectorSecretKeyOwnership,
  settingsKeyOwnership,
} from '../settings-key-ownership';
import * as keyClasses from '../runtime-kv-key-classes';
import {
  classifyRuntimeKvKey,
  effectiveReadBinding,
  matchingRuntimeKvRows,
  runtimeKvPatternSpecificity,
  RUNTIME_FLAG_NAMES_READ_BY_TARGETS,
  RUNTIME_KV_KEY_ROWS,
  RUNTIME_KV_PERSISTENT_CONTRACTS,
  type RuntimeKvBinding,
  type RuntimeKvKeyRow,
} from '../runtime-kv-key-classes';

const here = fileURLToPath(new URL('.', import.meta.url));
const packagesDir = join(here, '../../../../..');
const legacyContext = {
  tenantId: 'tenant-a',
  clientIds: new Set(['client-a']),
  environment: 'test',
};

/** A real key for each row, where the pattern's loose placeholders would not be one. */
const SAMPLE_OVERRIDES: Record<string, string> = {
  'oauth-config': 'oauth:config:TOKEN_EXPIRY',
  'vc-config': 'vc:config:HAIP_POLICY_VERSION',
  'consent-config': 'consent:granular_scopes',
};

function sampleKey(entry: RuntimeKvKeyRow): string {
  return (
    SAMPLE_OVERRIDES[entry.id] ??
    entry.pattern
      .replace('{t}', 'tenant-a')
      .replace('{c}', 'client-a')
      .replace('{category}', 'session')
      .replace('{env}', 'test')
      .replace('{kind}', 'audit')
      .replace(/\{id\}/g, 'x1')
      .replace('{rest}', 'a:b')
  );
}

describe('runtime KV key table', () => {
  it('has unique ids and patterns, and a real reader for every row', () => {
    expect(new Set(RUNTIME_KV_KEY_ROWS.map((r) => r.id)).size).toBe(RUNTIME_KV_KEY_ROWS.length);
    expect(new Set(RUNTIME_KV_KEY_ROWS.map((r) => r.pattern)).size).toBe(
      RUNTIME_KV_KEY_ROWS.length
    );
    for (const entry of RUNTIME_KV_KEY_ROWS) expect(entry.read.reader).not.toBe('');
  });

  it('classifies every row to itself under each binding it lists', () => {
    for (const entry of RUNTIME_KV_KEY_ROWS) {
      for (const binding of entry.bindings) {
        const result = classifyRuntimeKvKey(binding, sampleKey(entry));
        expect(result, `${entry.id} / ${binding}`).toMatchObject({
          kind: 'known',
          runtimeClass: entry.runtimeClass,
        });
        expect(result.kind === 'known' && result.row.id, `${entry.id} / ${binding}`).toBe(entry.id);
      }
    }
  });

  it.each([
    ['SETTINGS', 'settings:platform:session', 'P'],
    ['SETTINGS', 'settings:tenant:t1:saml', 'P'],
    ['SETTINGS', 'settings:tenant:t1:directory-connector-secret:c1', 'P'],
    ['SETTINGS', 'settings:tenant:t1:authentication-methods', 'P'],
    ['SETTINGS', 'settings:client:t1:c1:client', 'P'],
    ['SETTINGS', 'settings:logout', 'P'],
    ['SETTINGS', 'plugins:enabled:turnstile:tenant:t1', 'P'],
    ['SETTINGS', 'plugins:provider-projection:desired:p1', 'J'],
    ['SETTINGS', 'saml_metadata_polling:provider_cursor:t1', 'J'],
    ['SETTINGS', 'role_assignment_rules_cache:t1', 'C'],
    ['SETTINGS', 'tenant:t1:rate_limit:external_idp:start:2001:db8::1', 'T'],
    ['SETTINGS', 'logout:pending:s1:c1', 'T'],
    ['STATE_STORE', 'bcl_jti:j1', 'T'],
    ['AUTHRIM_CONFIG', 'prod:contract:tenant:t1', 'P'],
    ['AUTHRIM_CONFIG', 'flag:ENABLE_FLOW_ENGINE', 'P'],
    ['AUTHRIM_CONFIG', 'flag:tenant:t1:ENABLE_X', 'P'],
    ['AUTHRIM_CONFIG', 'region_shard_config:t1', 'P'],
    ['AUTHRIM_CONFIG', 'refresh-token-shards:__global__', 'P'],
    ['AUTHRIM_CONFIG', 'refresh-token-shards:client-1', 'P'],
    ['AUTHRIM_CONFIG', 'refresh-token-shards:tenant:t1:__global__', 'P'],
    ['KV', 'refresh-token-shards:tenant:t1:client-1', 'P'],
    ['AUTHRIM_CONFIG', 'v1:key-version:t1', 'C'],
    ['AUTHRIM_CONFIG', 'v1:discovery:t1:abcd', 'C'],
    ['AUTHRIM_CONFIG', 'v1:tenant-exists:t1', 'C'],
    ['AUTHRIM_CONFIG', 'step_up:pending:t1:d1', 'T'],
    ['AUTHRIM_CONFIG', 'setup:token', 'S'],
    ['AUTHRIM_CONFIG', 'jobs:r2-maintenance:last', 'J'],
    ['KV', 'consent:ip_salt:t1', 'P'],
    ['AUTHRIM_CONFIG', 'audit_routing_rules', 'P'],
    ['SETTINGS', 'profile-registry:audit:custom-audit', 'P'],
    ['AUTHRIM_CONFIG', 'profile-registry:audit:builtin:audit:standard', 'P'],
    ['SETTINGS', 'settings:platform:audit-routing', 'P'],
    ['SETTINGS', 'settings:tenant:t1:audit-pii', 'P'],
    ['AUTHRIM_CONFIG', 'pii_config:t1', 'P'],
    ['STATE_STORE', 'saml:transient-nameid:tenant:t1:sp:sp1:id:i1', 'T'],
    ['STATE_STORE', 'saml:session-index:tenant:t1:sp:sp1:id:i1', 'T'],
    ['STATE_STORE', 'saml:logout-request:tenant:t1:id:r1', 'T'],
    ['STATE_STORE', 'saml:logout-fanout:tenant:t1:id:x1', 'T'],
    ['STATE_STORE', 'saml:logout-fanout:observation-cursor', 'J'],
    ['KV', 'saml:persistent-nameid:tenant:t1:sp:https%3A%2F%2Fsp:subject:s1', 'P'],
  ])('%s %s is class %s', (binding, key, runtimeClass) => {
    expect(classifyRuntimeKvKey(binding, key)).toMatchObject({ kind: 'known', runtimeClass });
  });

  it.each([
    ['AUTHRIM_CONFIG', 'something:never:seen'],
    ['SETTINGS', 'flag:ENABLE_FLOW_ENGINE'],
    ['SETTINGS', 'config:native-sso'],
    ['AUTHRIM_CONFIG', 'settings:tenant:bad id:session'],
    ['AUTHRIM_CONFIG', 'refresh-token-shards:'],
    ['KV', 'flag:x'],
    ['UNKNOWN_BINDING', 'settings:platform:session'],
    ['AUTHRIM_CONFIG', 'x'.repeat(513)],
    ['AUTHRIM_CONFIG', 'profile-registry:other:p1'],
    ['AUTHRIM_CONFIG', ''],
  ])('refuses %s %s as unknown', (binding, key) => {
    expect(classifyRuntimeKvKey(binding, key)).toEqual({ kind: 'unknown' });
  });
});

describe('overlapping patterns', () => {
  it('lets each row win its own representative key, and only by being more specific', () => {
    for (const entry of RUNTIME_KV_KEY_ROWS) {
      for (const binding of entry.bindings) {
        const matches = matchingRuntimeKvRows(sampleKey(entry));
        expect(matches[0].id, `${entry.id} / ${binding}`).toBe(entry.id);
        const own = runtimeKvPatternSpecificity(entry.pattern);
        // Anything else that matches is strictly less specific: no ties, so no order dependence.
        for (const other of matches.slice(1)) {
          expect(
            runtimeKvPatternSpecificity(other.pattern),
            `${entry.id} vs ${other.id}`
          ).toBeLessThan(own);
        }
      }
    }
  });

  it('keeps specific tenant documents out of the generic category row', () => {
    for (const category of [
      'saml',
      'email-settings',
      'wallet-attestation-allowlist',
      'agent-access',
    ]) {
      const row = classifyRuntimeKvKey('SETTINGS', `settings:tenant:t1:${category}`);
      expect(row.kind === 'known' && row.row.id).not.toBe('settings-tenant-category');
    }
    expect(classifyRuntimeKvKey('SETTINGS', 'settings:tenant:t1:session')).toMatchObject({
      row: { id: 'settings-tenant-category' },
    });
  });

  it('does not describe caches kept in other namespaces', () => {
    for (const key of [
      'rbac:v6:t1:u1',
      'rbac:v2:tenant-version:t1',
      'tenant:t1:web-origin-registry:c1',
    ]) {
      expect(classifyRuntimeKvKey('AUTHRIM_CONFIG', key)).toEqual({ kind: 'unknown' });
    }
  });
});

describe('binding is checked after the most specific row is chosen', () => {
  it('refuses a key under any binding its row does not list', () => {
    const all: RuntimeKvBinding[] = ['SETTINGS', 'AUTHRIM_CONFIG', 'KV', 'STATE_STORE'];
    for (const entry of RUNTIME_KV_KEY_ROWS) {
      for (const binding of all.filter((b) => !entry.bindings.includes(b))) {
        expect(classifyRuntimeKvKey(binding, sampleKey(entry)), `${entry.id} / ${binding}`).toEqual(
          {
            kind: 'unknown',
          }
        );
      }
    }
  });

  it('does not fall back to the generic category row for specific tenant documents', () => {
    for (const category of ['saml', 'directory-connector-secret:c1', 'audit-pii']) {
      expect(classifyRuntimeKvKey('AUTHRIM_CONFIG', `settings:tenant:t1:${category}`)).toEqual({
        kind: 'unknown',
      });
    }
    // Listed in both bindings, so both stay readable.
    for (const category of ['email-settings', 'wallet-attestation-allowlist', 'agent-access']) {
      for (const binding of ['SETTINGS', 'AUTHRIM_CONFIG']) {
        expect(classifyRuntimeKvKey(binding, `settings:tenant:t1:${category}`).kind).toBe('known');
      }
    }
    expect(classifyRuntimeKvKey('AUTHRIM_CONFIG', 'settings:tenant:t1:session').kind).toBe('known');
  });

  it('knows the refused-wallet diagnostic as transient state of its tenant, in both bindings', () => {
    for (const binding of ['SETTINGS', 'AUTHRIM_CONFIG']) {
      expect(classifyRuntimeKvKey(binding, 'diag:tenant:t1:wallet-refusals')).toMatchObject({
        kind: 'known',
        row: { id: 'wallet-refusal-window', runtimeClass: 'T' },
      });
      expect(
        classifyRuntimeKvKey(
          binding,
          'diag:tenant:t1:wallet-refusals:6f1c2a34-0000-4000-8000-000000000000'
        )
      ).toMatchObject({ kind: 'known', row: { id: 'wallet-refusal-items', runtimeClass: 'T' } });
    }
  });
});

describe('legacy keys superseded by a settings document', () => {
  it('models audit_routing_rules as an AUTHRIM_CONFIG key with a cross-key rule', () => {
    const legacy = RUNTIME_KV_KEY_ROWS.find((r) => r.id === 'audit-routing-rules-legacy')!;
    expect(legacy.bindings).toEqual(['AUTHRIM_CONFIG']);
    expect(legacy.conflict).toBeUndefined();
    expect(legacy.crossKey).toMatchObject({
      canonicalKey: 'settings:platform:audit-routing',
      canonicalBinding: 'SETTINGS',
      documentField: 'audit-routing.rules',
      legacyReadWhen: 'canonical_document_absent',
      documentWithoutField: 'no_value',
      onCanonicalUnreadable: 'fail_closed',
    });
    // The canonical key is the one the settings store really uses, and it is classified.
    expect(settingsStorageKey(AUDIT_ROUTING_CATEGORY, { type: 'platform' })).toBe(
      legacy.crossKey!.canonicalKey
    );
    expect(classifyRuntimeKvKey('SETTINGS', legacy.crossKey!.canonicalKey)).toMatchObject({
      kind: 'known',
      runtimeClass: 'P',
      row: { id: 'settings-platform-audit-routing' },
    });
    expect(legacy.crossKey!.documentField).toBe(AUDIT_ROUTING_RULES_KEY);
  });

  it('tenant PII config: the document wins; the legacy key only while no document exists', async () => {
    const legacy = RUNTIME_KV_KEY_ROWS.find((r) => r.id === 'pii-config')!;
    expect(legacy.crossKey).toMatchObject({
      canonicalKey: 'settings:tenant:{t}:audit-pii',
      documentField: AUDIT_PII_CONFIG_KEY,
      legacyReadWhen: 'canonical_document_absent',
      documentWithoutField: 'no_value',
    });
    const store = (entries: Record<string, string>): KVNamespace =>
      ({ get: async (k: string) => entries[k] ?? null }) as unknown as KVNamespace;
    const docKey = 'settings:tenant:acme:audit-pii';
    const legacyStore = store({ 'pii_config:acme': JSON.stringify({ from: 'legacy' }) });
    const docStore = (document: unknown) => store({ [docKey]: JSON.stringify(document) });
    const read = (settings?: KVNamespace) =>
      readStoredTenantPIIConfig({ settings, legacy: legacyStore }, 'acme');
    // No document: the legacy value is read.
    expect(await read(store({}))).toEqual({ from: 'legacy' });
    // A document with the field wins; a document without it means no value, legacy ignored.
    expect(await read(docStore({ [AUDIT_PII_CONFIG_KEY]: { from: 'document' } }))).toEqual({
      from: 'document',
    });
    expect(await read(docStore({}))).toBeNull();
    // An unreadable document fails closed rather than reading the legacy value.
    await expect(
      read({
        get: async () => {
          throw new Error('down');
        },
      } as unknown as KVNamespace)
    ).rejects.toThrow();
  });
});

describe('consistency with the existing contracts', () => {
  it('exports nothing that reads as a copy or replication permission', () => {
    for (const name of Object.keys(keyClasses)) {
      expect(name).not.toMatch(/copy|replic|permit|allowlist_|exportable|mayCapture/i);
    }
    const fields = new Set(RUNTIME_KV_KEY_ROWS.flatMap((r) => Object.keys(r)));
    expect(fields).toEqual(
      new Set([
        'id',
        'pattern',
        'bindings',
        'runtimeClass',
        'read',
        'conflict',
        'crossKey',
        'aliasable',
        'existing',
        'note',
      ])
    );
  });

  it('marks as L exactly the keys the legacy contract reviews, and only as P', () => {
    for (const entry of RUNTIME_KV_KEY_ROWS) {
      for (const binding of entry.bindings) {
        const claimed = classifyLegacyKvKey(binding, sampleKey(entry), legacyContext).kind;
        const legacyReviewed = claimed !== 'unsupported';
        const marksL = entry.existing === 'L' || entry.existing === 'L+O';
        // Not every binding of a row is one the legacy contract looks at (it reads two).
        if (marksL && ['AUTHRIM_CONFIG', 'SETTINGS', 'KV'].includes(binding)) {
          if (legacyReviewed) expect(entry.runtimeClass, entry.id).toBe('P');
        }
        if (!marksL) expect(legacyReviewed, `${entry.id} / ${binding}`).toBe(false);
      }
      if (entry.existing === 'L') {
        const accepted = entry.bindings.some(
          (b) => classifyLegacyKvKey(b, sampleKey(entry), legacyContext).kind !== 'unsupported'
        );
        expect(accepted, entry.id).toBe(true);
      }
    }
  });

  it('agrees with the settings ownership shape for every settings:* row', () => {
    const reviewed = new Set(Object.keys(ALL_CATEGORY_META));
    const context = {
      tenantId: 'tenant-a',
      reviewedCategories: reviewed,
      clientIds: new Set(['client-a']),
    };
    for (const entry of RUNTIME_KV_KEY_ROWS.filter((r) => r.pattern.startsWith('settings:'))) {
      if (entry.id === 'settings-tenant-directory-connector-secret') {
        // A five-part key with its own ownership function.
        expect(
          directoryConnectorSecretKeyOwnership(sampleKey(entry), {
            tenantId: 'tenant-a',
            connectorIds: new Set(['x1']),
          }).kind
        ).toBe('tenant_secret');
        continue;
      }
      const owned = settingsKeyOwnership(sampleKey(entry), context);
      if (entry.existing === 'O') {
        expect(owned.kind, entry.id).not.toBe('unsupported');
        expect(entry.runtimeClass).toBe('P');
      }
    }
    // The two-part logout keys do not fit the ownership shape: the exception the table records.
    for (const key of ['settings:logout', 'settings:logout_webhook']) {
      expect(settingsKeyOwnership(key, context)).toEqual({
        kind: 'unsupported',
        reason: 'key_shape',
      });
      expect(classifyRuntimeKvKey('SETTINGS', key)).toMatchObject({
        kind: 'known',
        runtimeClass: 'P',
      });
    }
  });

  it('keeps non-P keys away from the existing copy contracts', () => {
    for (const entry of RUNTIME_KV_KEY_ROWS.filter((r) => r.runtimeClass !== 'P')) {
      expect(entry.existing, entry.id).toBe('none');
    }
  });
});

describe('binding presence and conflict rules', () => {
  const dual = RUNTIME_KV_KEY_ROWS.filter((r) => r.bindings.length > 1);

  it('gives every two-binding row a conflict rule, and only those', () => {
    for (const entry of RUNTIME_KV_KEY_ROWS) {
      expect(Boolean(entry.conflict), entry.id).toBe(entry.bindings.length > 1);
      if (entry.conflict) expect(entry.bindings[0]).toBe(entry.read.primary);
    }
  });

  it('is aliasable only where every reader resolves one value', () => {
    for (const entry of RUNTIME_KV_KEY_ROWS) {
      if (entry.conflict && !entry.conflict.readersAgree)
        expect(entry.aliasable, entry.id).toBe(false);
      if (entry.aliasable && entry.conflict)
        expect(entry.conflict.readersAgree, entry.id).toBe(true);
    }
    expect(dual.filter((r) => !r.aliasable).map((r) => r.id)).toEqual([
      'settings-tenant-email-settings',
      'settings-tenant-category',
    ]);
  });

  it('reads the primary whenever a runtime passes both bindings (AWS)', () => {
    const both = new Set<RuntimeKvBinding>(['SETTINGS', 'AUTHRIM_CONFIG', 'KV', 'STATE_STORE']);
    for (const entry of dual) expect(effectiveReadBinding(entry, both)).toBe(entry.read.primary);
    const agent = RUNTIME_KV_KEY_ROWS.find((r) => r.id === 'settings-tenant-agent-access')!;
    // `SETTINGS ?? AUTHRIM_CONFIG` is about the binding, so a value only in AUTHRIM_CONFIG is not
    // read while SETTINGS is bound, and the copy is used only when the binding is absent.
    expect(effectiveReadBinding(agent, new Set(['SETTINGS', 'AUTHRIM_CONFIG']))).toBe('SETTINGS');
    expect(effectiveReadBinding(agent, new Set(['AUTHRIM_CONFIG']))).toBe('AUTHRIM_CONFIG');
    expect(effectiveReadBinding(agent, new Set())).toBeNull();
    // Key-level fallback rule: a runtime with only the fallback binding reads it.
    const category = RUNTIME_KV_KEY_ROWS.find((r) => r.id === 'settings-tenant-category')!;
    expect(effectiveReadBinding(category, new Set(['SETTINGS']))).toBe('SETTINGS');
    expect(effectiveReadBinding(category, new Set(['AUTHRIM_CONFIG']))).toBe('AUTHRIM_CONFIG');
    expect(effectiveReadBinding(category, new Set(['SETTINGS', 'AUTHRIM_CONFIG']))).toBe(
      'SETTINGS'
    );
    expect(effectiveReadBinding(category, new Set())).toBeNull();
    const profile = RUNTIME_KV_KEY_ROWS.find((r) => r.id === 'profile-registry')!;
    expect(profile.bindings).toEqual(['AUTHRIM_CONFIG', 'SETTINGS']);
    expect(profile.conflict).toMatchObject({
      canonical: 'AUTHRIM_CONFIG',
      copyReadWhen: 'binding_absent',
    });
    expect(effectiveReadBinding(profile, new Set(['SETTINGS', 'AUTHRIM_CONFIG']))).toBe(
      'AUTHRIM_CONFIG'
    );
    expect(effectiveReadBinding(profile, new Set(['SETTINGS']))).toBe('SETTINGS');
    const audit = RUNTIME_KV_KEY_ROWS.find((r) => r.id === 'audit-routing-rules-legacy')!;
    expect(effectiveReadBinding(audit, new Set(['AUTHRIM_CONFIG']))).toBe('AUTHRIM_CONFIG');
    const email = RUNTIME_KV_KEY_ROWS.find((r) => r.id === 'settings-tenant-email-settings')!;
    expect(effectiveReadBinding(email, both)).toBe('AUTHRIM_CONFIG');
  });

  function kv(entries: Record<string, string>, failing = false): KVNamespace {
    return {
      get: async (key: string) => {
        if (failing) throw new Error('kv down');
        return key in entries ? entries[key] : null;
      },
    } as unknown as KVNamespace;
  }

  it('tenant documents: an older AUTHRIM_CONFIG copy never overrides SETTINGS', async () => {
    const entry = RUNTIME_KV_KEY_ROWS.find((r) => r.id === 'settings-tenant-category')!;
    expect(entry.conflict).toMatchObject({
      canonical: 'SETTINGS',
      copyReadWhen: 'canonical_document_absent',
      onCanonicalMissing: 'read_copy',
      onCanonicalUnreadable: 'fail_closed',
    });
    const key = 'settings:tenant:acme:tenant';
    const newer = JSON.stringify({ name: 'new' });
    const older = JSON.stringify({ name: 'old' });
    await expect(
      getTenantSettingsDocument(
        { SETTINGS: kv({ [key]: newer }), AUTHRIM_CONFIG: kv({ [key]: older }) },
        'acme',
        'tenant'
      )
    ).resolves.toEqual({ name: 'new' });
    // SETTINGS has no tenant document: the copy is read (the "document absent" rule).
    await expect(
      getTenantSettingsDocument(
        { SETTINGS: kv({}), AUTHRIM_CONFIG: kv({ [key]: older }) },
        'acme',
        'tenant'
      )
    ).resolves.toEqual({ name: 'old' });
    // SETTINGS cannot be read: fail closed, never the stale copy.
    await expect(
      getTenantSettingsDocument(
        { SETTINGS: kv({}, true), AUTHRIM_CONFIG: kv({ [key]: older }) },
        'acme',
        'tenant'
      )
    ).rejects.toBeInstanceOf(TenantSettingsUnavailableError);
  });

  it('wallet allowlist: SETTINGS wins; the copy is used only when the binding is absent', async () => {
    const entry = RUNTIME_KV_KEY_ROWS.find(
      (r) => r.id === 'settings-tenant-wallet-attestation-allowlist'
    )!;
    expect(entry.aliasable).toBe(true);
    expect(entry.conflict).toMatchObject({
      canonical: 'SETTINGS',
      copyReadWhen: 'binding_absent',
      onCanonicalMissing: 'treat_as_absent',
    });
    const key = 'settings:tenant:acme:wallet-attestation-allowlist';
    const doc = (revision: number) =>
      JSON.stringify({ version: 1, updatedAt: 1, revision, entries: [] });
    const env = (settings?: KVNamespace, config?: KVNamespace) =>
      ({ SETTINGS: settings, AUTHRIM_CONFIG: config }) as unknown as Env;
    expect(
      (await loadWalletAllowlist(env(kv({ [key]: doc(2) }), kv({ [key]: doc(1) })), 'acme'))
        .revision
    ).toBe(2);
    // SETTINGS bound but the key missing: the copy is NOT consulted.
    expect((await loadWalletAllowlist(env(kv({}), kv({ [key]: doc(1) })), 'acme')).revision).toBe(
      0
    );
    expect(
      (await loadWalletAllowlist(env(undefined, kv({ [key]: doc(1) })), 'acme')).revision
    ).toBe(1);
  });
});

describe('P keys the target runtimes read', () => {
  /** `(kind) key` pairs for SETTINGS / AUTHRIM_CONFIG reads found by scanning a package. */
  interface Found {
    file: string;
    bindings: RuntimeKvBinding[];
    key: string;
  }

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) return name === '__tests__' ? [] : sourceFiles(full);
      return name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')
        ? [full]
        : [];
    });
  }

  /** First argument of a call, up to the top-level comma or closing parenthesis. */
  function firstArgument(text: string, start: number): string {
    let depth = 0;
    let i = start;
    for (; i < text.length; i++) {
      const ch = text[i];
      if (ch === "'" || ch === '"') {
        const close = text.indexOf(ch, i + 1);
        if (close === -1) break;
        i = close;
      } else if (ch === '`') {
        let nest = 0;
        for (i++; i < text.length; i++) {
          if (text[i] === '$' && text[i + 1] === '{') nest++;
          else if (text[i] === '}' && nest > 0) nest--;
          else if (text[i] === '`' && nest === 0) break;
        }
      } else if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) {
        if (depth === 0) break;
        depth--;
      } else if ((ch === ',' || ch === ';') && depth === 0) break;
    }
    return text.slice(start, i).trim();
  }

  /** Builder functions whose result is a fixed key shape (found by reading the packages). */
  const BUILDERS: Record<string, string> = {
    buildSAMLSettingsKey: 'settings:tenant:x1:saml',
  };

  function resolve(arg: string, text: string, depth = 0): string | null {
    if (depth > 4) return null;
    const literal = /^(['"])(.*)\1$/s.exec(arg);
    if (literal) return literal[2];
    if (arg.startsWith('`') && arg.endsWith('`')) {
      return arg.slice(1, -1).replace(/\$\{([^}]*)\}/g, (_m, expr: string) => {
        const name = expr.trim();
        return /^\w+$/.test(name) ? (resolve(name, text, depth + 1) ?? 'x1') : 'x1';
      });
    }
    const builder = /^(\w+)\(/.exec(arg)?.[1];
    if (builder && BUILDERS[builder]) return BUILDERS[builder];
    if (/^\w+$/.test(arg)) {
      const versioned = new RegExp(
        `const ${arg}\\s*=\\s*buildVersionedKey\\(\\s*'([a-z:-]+)'\\s*,`
      ).exec(text);
      if (versioned) return `v1:${versioned[1]}:x1`;
      const declared = new RegExp(`const ${arg}\\s*=\\s*`).exec(text);
      if (declared) {
        const value = firstArgument(text, declared.index + declared[0].length).replace(/;$/, '');
        return value === arg ? null : resolve(value, text, depth + 1);
      }
    }
    return null;
  }

  function scan(packageName: string): { found: Found[]; unresolved: string[] } {
    const found: Found[] = [];
    const unresolved: string[] = [];
    for (const file of sourceFiles(join(packagesDir, packageName, 'src'))) {
      const text = readFileSync(file, 'utf8');
      const aliases = new Map<string, RuntimeKvBinding[]>();
      for (const m of text.matchAll(
        /const\s+(\w+)\s*=\s*([^;]*?\.(?:SETTINGS|AUTHRIM_CONFIG|KV|STATE_STORE)\b[^;]*);/g
      )) {
        const bindings = [...m[2].matchAll(/\.(SETTINGS|AUTHRIM_CONFIG|KV|STATE_STORE)\b/g)].map(
          (b) => b[1] as RuntimeKvBinding
        );
        aliases.set(m[1], bindings);
      }
      const aliasNames = [...aliases.keys()].join('|');
      const access = new RegExp(
        `(?:\\.(SETTINGS|AUTHRIM_CONFIG|KV|STATE_STORE)|\\b(${aliasNames || '(?!)'}))\\??\\.(get|put|delete|list)\\(\\s*`,
        'g'
      );
      for (const m of text.matchAll(access)) {
        const bindings = m[1] ? [m[1] as RuntimeKvBinding] : (aliases.get(m[2]) ?? []);
        const arg = firstArgument(text, m.index + m[0].length);
        if (m[3] === 'list') continue;
        const key = resolve(arg, text);
        const where = file.slice(packagesDir.length + 1);
        if (key === null) unresolved.push(`${where}: ${arg}`);
        else found.push({ file: where, bindings, key });
      }
      // Keys of the store-passing helpers (ar-saml/idp/subject.ts, slo-state.ts): they reach
      // KV / STATE_STORE through functions, so they are found by their literal shape.
      for (const m of text.matchAll(
        /(['"`])(saml:[a-z]+(?:-[a-z]+)*:(?:tenant:|observation-cursor)[^'"`]*)\1/g
      )) {
        const key = resolve(`\`${m[2]}\``, text);
        if (key && !key.endsWith(':')) {
          found.push({
            file: file.slice(packagesDir.length + 1),
            bindings: ['KV', 'STATE_STORE'],
            key,
          });
        }
      }
    }
    return { found, unresolved };
  }

  const classified = (found: Found) =>
    found.bindings.map((b) => classifyRuntimeKvKey(b, found.key)).find((r) => r.kind === 'known');

  // Keys read through ar-lib-core helpers that these packages call, found by grepping the helpers
  // (utils/native-sso-config, request-cache, cache-config, contract-loader, issuer, tenant-settings,
  // effective-settings, default-profile-layer, vc/wallet-allowlist-read) for SETTINGS/AUTHRIM_CONFIG
  // access, starting from the helper calls in ar-discovery/src/discovery.ts, passkey-endpoints.ts
  // and the SAML routes. They cannot be found by scanning the two packages' own sources.
  const HELPER_KEYS: Array<[RuntimeKvBinding, string]> = [
    // createAuditLog (ar-saml/idp/audit.ts, scheduled.ts, sp/acs.ts) -> resolveTenantAuditRetention
    // FromEnv / resolveAuditDeliveryPlanFromEnv in utils/audit-log.ts, which read: the audit
    // profile (services/runtime-profile-resolver.ts -> profile registry, AUTHRIM_CONFIG ?? SETTINGS,
    // and settings:platform:infrastructure), the routing rules (settings:platform:audit-routing,
    // else audit_routing_rules), the tenant PII config (utils/pii-config.ts) and the published
    // log policy snapshot (utils/logging-runtime-policy).
    ['AUTHRIM_CONFIG', 'profile-registry:audit:custom-audit'],
    ['SETTINGS', 'profile-registry:audit:custom-audit'],
    ['AUTHRIM_CONFIG', 'audit_routing_rules'],
    ['SETTINGS', 'settings:platform:audit-routing'],
    ['SETTINGS', 'settings:platform:infrastructure'],
    ['SETTINGS', 'settings:tenant:tenant-a:audit-pii'],
    ['AUTHRIM_CONFIG', 'pii_config:tenant-a'],
    [
      'AUTHRIM_CONFIG',
      '__authrim_log_archive_private__/policy-snapshots/v1/current/platform/p1.json',
    ],
    ['AUTHRIM_CONFIG', 'flag:ENABLE_FLOW_ENGINE'],
    ['AUTHRIM_CONFIG', 'config:native-sso'],
    ['AUTHRIM_CONFIG', 'v1:cache-mode:platform'],
    ['AUTHRIM_CONFIG', 'v1:tenant-profile:tenant-a'],
    ['AUTHRIM_CONFIG', 'test:contract:tenant:tenant-a'],
    ['AUTHRIM_CONFIG', 'v1:tenant-exists:tenant-a'],
    ['SETTINGS', 'settings:platform:profiles'],
    ['SETTINGS', 'settings:platform:feature-flags'],
    ['SETTINGS', 'settings:tenant:tenant-a:feature-flags'],
    ['SETTINGS', 'settings:tenant:tenant-a:session'],
    ['SETTINGS', 'settings:tenant:tenant-a:discovery'],
    ['SETTINGS', 'settings:tenant:tenant-a:assurance'],
    ['SETTINGS', 'settings:tenant:tenant-a:tokens'],
    ['SETTINGS', 'settings:tenant:tenant-a:oauth'],
    ['SETTINGS', 'settings:tenant:tenant-a:wallet-attestation-allowlist'],
    ['AUTHRIM_CONFIG', 'settings:tenant:tenant-a:tenant'],
  ];

  const scans = { 'ar-saml': scan('ar-saml'), 'ar-discovery': scan('ar-discovery') };

  it.each(Object.keys(scans))('%s: every KV key read directly is classified', (name) => {
    const { found, unresolved } = scans[name as keyof typeof scans];
    // A key the scan cannot resolve must be added to BUILDERS or classified by hand, not skipped.
    expect(unresolved).toEqual([]);
    expect(found.length).toBeGreaterThan(0);
    const unknown = found.filter((f) => !classified(f)).map((f) => `${f.file}: ${f.key}`);
    expect(unknown).toEqual([]);
  });

  it('finds the keys it is known to see (the scan is not vacuous)', () => {
    const keys = (name: keyof typeof scans) => scans[name].found.map((f) => f.key);
    expect(keys('ar-saml')).toEqual(
      expect.arrayContaining([
        'SAML_STRICT_INRESPONSETO',
        'settings:tenant:x1:saml',
        'saml_metadata_polling:tenant_cursor',
        'saml_metadata_polling:federation_cursor',
        'saml_metadata_polling:provider_cursor:x1',
        'saml:logout-fanout:observation-cursor',
        'saml:logout-request:tenant:x1:id:x1',
        'saml:logout-fanout:tenant:x1:id:x1',
        'saml:session-index:tenant:x1:sp:x1:id:x1',
        'saml:transient-nameid:tenant:x1:sp:x1:id:x1',
        'saml:persistent-nameid:tenant:x1:sp:x1:subject:x1',
      ])
    );
    expect(keys('ar-discovery')).toEqual(
      expect.arrayContaining([
        'settings:tenant:x1:agent-access',
        'settings:tenant:x1:authentication-methods',
        'settings:tenant:x1:self-service',
        'settings:tenant:x1:login-ui',
        'v1:discovery:x1',
      ])
    );
  });

  it('classifies the helper-derived keys', () => {
    for (const [binding, key] of HELPER_KEYS) {
      expect(classifyRuntimeKvKey(binding, key).kind, `${binding} ${key}`).toBe('known');
    }
  });

  it('covers every P key those runtimes read by an existing contract or a per-key contract', () => {
    const reviewedCategories = new Set(Object.keys(ALL_CATEGORY_META));
    const reads: Found[] = [
      ...scans['ar-saml'].found,
      ...scans['ar-discovery'].found,
      ...HELPER_KEYS.map(([binding, key]) => ({ file: 'helper', bindings: [binding], key })),
    ].map((f) => ({ ...f, key: f.key.replace(/:x1(?=:|$)/, ':tenant-a') }));
    const uncovered: string[] = [];
    let checkedP = 0;
    for (const read of reads) {
      const result = classified(read);
      if (result?.kind !== 'known' || result.runtimeClass !== 'P') continue;
      checkedP++;
      const row = result.row;
      const legacy = read.bindings.some(
        (b) => classifyLegacyKvKey(b, read.key, legacyContext).kind !== 'unsupported'
      );
      const owned = settingsKeyOwnership(read.key, {
        tenantId: 'tenant-a',
        reviewedCategories,
        clientIds: new Set(),
      });
      const contract = RUNTIME_KV_PERSISTENT_CONTRACTS.some((c) => c.rowId === row.id);
      if (!legacy && owned.kind === 'unsupported' && !contract)
        uncovered.push(`${read.file}: ${read.key}`);
    }
    expect(checkedP).toBeGreaterThan(5);
    expect(uncovered).toEqual([]);
  });
});

describe('per-key persistent contracts', () => {
  const byRow = (id: string) => RUNTIME_KV_PERSISTENT_CONTRACTS.find((c) => c.rowId === id)!;
  const context = { tenantId: 'tenant-a' };

  it('exist only for P rows that no existing contract covers', async () => {
    const reviewedCategories = new Set(Object.keys(ALL_CATEGORY_META));
    for (const contract of RUNTIME_KV_PERSISTENT_CONTRACTS) {
      const entry = RUNTIME_KV_KEY_ROWS.find((r) => r.id === contract.rowId)!;
      expect(entry.runtimeClass).toBe('P');
      expect(entry.existing).toBe('none');
      expect(contract.readBy.length).toBeGreaterThan(0);
      for (const key of contract.captureKeys('tenant-a')) {
        for (const binding of contract.captureBindings) {
          expect(classifyRuntimeKvKey(binding, key)).toMatchObject({ kind: 'known' });
          expect(classifyLegacyKvKey(binding, key, legacyContext).kind).toBe('unsupported');
        }
        const owned = settingsKeyOwnership(key, {
          tenantId: 'tenant-a',
          reviewedCategories,
          clientIds: new Set(),
        });
        expect(['unsupported'].includes(owned.kind)).toBe(true);
        expect(contract.restoreTarget(key).kind).toBe('aws_pg_settings_row');
      }
      if (contract.capturePrefix) {
        const prefix = contract.capturePrefix('tenant-a');
        const record =
          contract.rowId === 'profile-registry'
            ? `${prefix}audit:custom-audit`
            : `${prefix}x1:subject:s1`;
        for (const binding of contract.captureBindings) {
          expect(classifyRuntimeKvKey(binding, record)).toMatchObject({
            kind: 'known',
          });
        }
      }
    }
    // These three are documents outside the Settings API catalog, which is why O does not cover them.
    for (const category of [
      'saml',
      'agent-access',
      'wallet-attestation-allowlist',
      'audit-routing',
      'audit-pii',
    ]) {
      expect(Object.keys(ALL_CATEGORY_META)).not.toContain(category);
    }
  });

  it('checks the SAML settings document', async () => {
    const c = byRow('settings-tenant-saml');
    const key = 'settings:tenant:tenant-a:saml';
    const valid = JSON.stringify({
      entityIdStyle: 'role_url',
      interactiveLoginUrlPolicy: 'tenant_host',
      certificateSubject: { commonName: 'x' },
      signingKeyPolicies: {},
      updatedAt: 1,
    });
    expect(await c.validate(key, valid, context)).toEqual({ ok: true });
    expect(await c.validate('settings:tenant:tenant-b:saml', valid, context)).toEqual({
      ok: false,
      reason: 'key_not_for_tenant',
    });
    expect((await c.validate(key, '[]', context)).ok).toBe(false);
    expect((await c.validate(key, '{', context)).ok).toBe(false);
    expect((await c.validate(key, JSON.stringify({ entityIdStyle: 'other' }), context)).ok).toBe(
      false
    );
    expect((await c.validate(key, JSON.stringify({ signingKeyPolicies: [] }), context)).ok).toBe(
      false
    );
    expect(c.restoreTarget(key)).toMatchObject({
      table: 'settings_documents',
      category: 'saml',
    });
  });

  it('checks the wallet allowlist, binding entries to the tenant and to unique clients', async () => {
    const c = byRow('settings-tenant-wallet-attestation-allowlist');
    const key = 'settings:tenant:tenant-a:wallet-attestation-allowlist';
    const doc = (entries: unknown[]) => JSON.stringify({ version: 1, entries });
    // An empty list is valid; so is what the real parser accepts.
    expect(await c.validate(key, doc([]), context)).toEqual({ ok: true });
    expect(
      (await c.validate('settings:tenant:tenant-b:wallet-attestation-allowlist', doc([]), context))
        .ok
    ).toBe(false);
    // The shape an earlier hand-written check accepted but parseWalletAllowlist rejects
    // (no label, roots or redirect URIs): the contract must refuse it too.
    const minimal = '{"version":1,"entries":[{"clientId":"w1","enabled":true}]}';
    await expect(parseWalletAllowlist(JSON.parse(minimal))).rejects.toThrow();
    expect((await c.validate(key, minimal, context)).ok).toBe(false);
    expect((await c.validate(key, doc([{ clientId: 'bad id' }]), context)).ok).toBe(false);
    expect((await c.validate(key, JSON.stringify({ version: 2, entries: [] }), context)).ok).toBe(
      false
    );
    expect((await c.validate(key, 'not json', context)).ok).toBe(false);
    expect(c.captureBindings).toEqual(['SETTINGS', 'AUTHRIM_CONFIG']);
  });

  it('checks the agent-access document', async () => {
    const c = byRow('settings-tenant-agent-access');
    const key = 'settings:tenant:tenant-a:agent-access';
    expect((await c.validate(key, 'true', context)).ok).toBe(true);
    expect(
      (await c.validate(key, JSON.stringify({ 'agent.mcp.enabled': false }), context)).ok
    ).toBe(true);
    expect(
      (await c.validate(key, JSON.stringify({ 'agent.mcp.enabled': 'yes' }), context)).ok
    ).toBe(false);
    expect((await c.validate(key, '"on"', context)).ok).toBe(false);
    expect((await c.validate('settings:tenant:tenant-b:agent-access', 'true', context)).ok).toBe(
      false
    );
  });

  it('checks the platform scalars and the flags the targets read', async () => {
    const strict = byRow('saml-strict-inresponseto');
    expect((await strict.validate('SAML_STRICT_INRESPONSETO', 'TRUE', context)).ok).toBe(true);
    expect((await strict.validate('SAML_STRICT_INRESPONSETO', '1', context)).ok).toBe(false);
    const native = byRow('native-sso-config');
    expect(
      (
        await native.validate(
          'config:native-sso',
          JSON.stringify({ enabled: true, deviceSecretTTLDays: 30 }),
          context
        )
      ).ok
    ).toBe(true);
    expect(
      (await native.validate('config:native-sso', JSON.stringify({ enabled: 'x' }), context)).ok
    ).toBe(false);
    expect(
      (
        await native.validate(
          'config:native-sso',
          JSON.stringify({ deviceSecretTTLDays: -1 }),
          context
        )
      ).ok
    ).toBe(false);
    const flag = byRow('flag');
    expect(flag.captureKeys('tenant-a')).toEqual(
      RUNTIME_FLAG_NAMES_READ_BY_TARGETS.map((n) => `flag:${n}`)
    );
    expect((await flag.validate('flag:ENABLE_FLOW_ENGINE', 'true', context)).ok).toBe(true);
    expect((await flag.validate('flag:ENABLE_FLOW_ENGINE', 'yes', context)).ok).toBe(false);
    expect(await flag.validate('flag:ENABLE_OTHER', 'true', context)).toMatchObject({
      reason: 'flag_not_read_by_target',
    });
    expect(strict.restoreTarget('SAML_STRICT_INRESPONSETO')).toMatchObject({
      scope: 'platform',
      field: 'SAML_STRICT_INRESPONSETO',
    });
  });

  it('checks persistent SAML NameID records against their keys', async () => {
    const c = byRow('saml-persistent-nameid');
    const sp = 'https://sp.example/metadata';
    const key = `saml:persistent-nameid:tenant:tenant-a:sp:${encodeURIComponent(sp)}:subject:user%201`;
    const record = (over: Record<string, unknown> = {}) =>
      JSON.stringify({
        version: 1,
        tenantId: 'tenant-a',
        spEntityId: sp,
        subjectId: 'user 1',
        nameId: 'abc',
        createdAt: 1,
        ...over,
      });
    expect(c.capturePrefix?.('tenant-a')).toBe('saml:persistent-nameid:tenant:tenant-a:sp:');
    expect(c.captureKeys('tenant-a')).toEqual([]);
    expect(c.captureBindings).toEqual(['KV', 'STATE_STORE']);
    expect(await c.validate(key, record(), context)).toEqual({ ok: true });
    expect((await c.validate(key, record({ tenantId: 'tenant-b' }), context)).ok).toBe(false);
    expect((await c.validate(key, record({ spEntityId: 'https://other' }), context)).ok).toBe(
      false
    );
    expect((await c.validate(key, record({ subjectId: 'user 2' }), context)).ok).toBe(false);
    expect((await c.validate(key, record({ nameId: '' }), context)).ok).toBe(false);
    expect((await c.validate(key, record({ version: 2 }), context)).ok).toBe(false);
    expect((await c.validate(key.replace('tenant-a', 'tenant-b'), record(), context)).reason).toBe(
      'key_not_for_tenant'
    );
    expect(c.restoreTarget(key)).toMatchObject({ kind: 'aws_pg_saml_persistent_nameid_row' });
  });

  it('checks the audit routing rules with the runtime parser, in the document and under the legacy key', async () => {
    const doc = byRow('settings-platform-audit-routing');
    const legacy = byRow('audit-routing-rules-legacy');
    const docKey = 'settings:platform:audit-routing';
    const rule = {
      name: 'short-event-logs',
      priority: 10,
      enabled: true,
      conditions: { logType: 'event' },
      targets: { primaryStore: 'd1-core', archiveStores: ['r2-archive'] },
      retention: { eventLogRetentionDays: 30 },
    };
    // The older shape the consumer still normalizes (`backend` instead of `targets`).
    const older = { ...rule, targets: undefined, backend: 'd1-core' };
    const wrapped = (rules: unknown) => JSON.stringify({ 'audit-routing.rules': rules });
    expect(await doc.validate(docKey, wrapped([rule]), context)).toEqual({ ok: true });
    expect(await doc.validate(docKey, wrapped([older]), context)).toEqual({ ok: true });
    expect(await legacy.validate('audit_routing_rules', JSON.stringify([rule]), context)).toEqual({
      ok: true,
    });
    // targets that the runtime's normalizer throws on (it would drop every saved rule).
    const broken = [{ ...rule, targets: { primaryStore: 42 } }];
    expect(() => parseStoredAuditRoutingRules(JSON.stringify(broken))).toThrow();
    expect((await legacy.validate('audit_routing_rules', JSON.stringify(broken), context)).ok).toBe(
      false
    );
    expect((await doc.validate(docKey, wrapped(broken), context)).ok).toBe(false);
    const looseShape = [{ enabled: true, conditions: {}, targets: { primaryStore: 42 } }];
    expect(
      (await legacy.validate('audit_routing_rules', JSON.stringify(looseShape), context)).ok
    ).toBe(false);
    // Missing fields the retention code reads, and non-string target entries.
    expect(
      (
        await legacy.validate(
          'audit_routing_rules',
          JSON.stringify([{ conditions: {}, targets: [] }]),
          context
        )
      ).ok
    ).toBe(false);
    expect(
      (
        await legacy.validate(
          'audit_routing_rules',
          JSON.stringify([{ ...rule, targets: { archiveStores: [1] } }]),
          context
        )
      ).ok
    ).toBe(false);
    expect(
      (
        await legacy.validate(
          'audit_routing_rules',
          JSON.stringify([{ ...rule, retention: { eventLogRetentionDays: 'x' } }]),
          context
        )
      ).ok
    ).toBe(false);
    expect((await doc.validate(docKey, wrapped({}), context)).ok).toBe(false);
    expect((await doc.validate(docKey, '[]', context)).ok).toBe(false);
    expect(
      (await legacy.validate('audit_routing_rules', JSON.stringify({ rules: [] }), context)).ok
    ).toBe(false);
    expect((await legacy.validate('audit_routing_rules', JSON.stringify([1]), context)).ok).toBe(
      false
    );
    expect((await legacy.validate('audit_routing_rules', '{', context)).ok).toBe(false);
    expect(legacy.restoreTarget('audit_routing_rules')).toMatchObject({
      category: 'audit-routing',
      field: 'audit-routing.rules',
    });
  });

  it('checks the tenant PII config as the audit code consumes it', async () => {
    const doc = byRow('settings-tenant-audit-pii');
    const legacy = byRow('pii-config');
    const docKey = 'settings:tenant:tenant-a:audit-pii';
    const config = {
      ...DEFAULT_PII_CONFIG,
      eventLogRetentionDays: 30,
      operationalLogRetentionDays: 60,
    };
    expect(() => sanitizeEventDetails({}, { a: 1 } as unknown as TenantPIIConfig)).toThrow();
    expect(
      await doc.validate(docKey, JSON.stringify({ 'audit-pii.config': config }), context)
    ).toEqual({ ok: true });
    expect(
      await doc.validate(docKey, JSON.stringify({ 'audit-pii.config': null }), context)
    ).toEqual({ ok: true });
    expect(
      (await doc.validate(docKey, JSON.stringify({ 'audit-pii.config': { a: 1 } }), context)).ok
    ).toBe(false);
    expect(
      (await doc.validate(docKey, JSON.stringify({ 'audit-pii.config': [] }), context)).ok
    ).toBe(false);
    expect((await doc.validate('settings:tenant:tenant-b:audit-pii', '{}', context)).ok).toBe(
      false
    );
    expect(await legacy.validate('pii_config:tenant-a', JSON.stringify(config), context)).toEqual({
      ok: true,
    });
    expect((await legacy.validate('pii_config:tenant-a', '{"a":1}', context)).ok).toBe(false);
    for (const bad of [
      { ...config, piiFields: undefined },
      { ...config, piiFields: { email: 'yes' } },
      { ...config, eventLogDetailLevel: 'verbose' },
      { ...config, eventLogRetentionDays: '90' },
      { ...config, piiLogRetentionDays: -1 },
      { ...config, operationalLogRetentionDays: 'x' },
    ]) {
      expect((await legacy.validate('pii_config:tenant-a', JSON.stringify(bad), context)).ok).toBe(
        false
      );
    }
    expect((await legacy.validate('pii_config:tenant-a', '[]', context)).ok).toBe(false);
    expect((await legacy.validate('pii_config:tenant-b', '{}', context)).ok).toBe(false);
  });

  it('checks profile registry records with the runtime builders', async () => {
    const c = byRow('profile-registry');
    const audit = (over: Record<string, unknown> = {}) =>
      JSON.stringify({
        id: 'custom-audit',
        kind: 'audit',
        label: 'L',
        primary: null,
        sinks: [],
        ...over,
      });
    const key = 'profile-registry:audit:custom-audit';
    expect(c.capturePrefix?.('tenant-a')).toBe('profile-registry:');
    expect(c.captureBindings).toEqual(['AUTHRIM_CONFIG', 'SETTINGS']);
    expect(await c.validate(key, audit(), context)).toEqual({ ok: true });
    // A sink the runtime dereferences (`sink.type`) and a target missing what its type needs.
    expect((await c.validate(key, audit({ sinks: [null] }), context)).ok).toBe(false);
    expect((await c.validate(key, audit({ sinks: [{ type: 'logpush' }] }), context)).ok).toBe(
      false
    );
    expect((await c.validate(key, audit({ sinks: [{ type: 'ftp' }] }), context)).ok).toBe(false);
    expect((await c.validate(key, audit({ primary: { type: 'r2' } }), context)).ok).toBe(false);
    expect((await c.validate(key, audit({ id: 'other' }), context)).ok).toBe(false);
    expect((await c.validate(key, audit({ kind: 'residency' }), context)).ok).toBe(false);
    expect((await c.validate(key, audit({ sinks: 'x' }), context)).ok).toBe(false);
    expect((await c.validate('profile-registry:other:x', audit(), context)).ok).toBe(false);
    // Retention days the runtime would turn into NaN or a past expiry are refused.
    for (const retention of [
      { eventLogRetentionDays: 'not-days' },
      { eventLogRetentionDays: -1 },
      { primaryDays: 0 },
      { piiLogRetentionDays: 1.5 },
      { eventLogRetentionDays: 1_000_000_000 },
      { eventLogRetentionDays: 9007199254740992 },
      { archiveBeforeDelete: 'yes' },
      { unknownField: 1 },
    ]) {
      expect(
        (await c.validate(key, audit({ retention }), context)).ok,
        JSON.stringify(retention)
      ).toBe(false);
    }
    expect(Number.isNaN(calculateRetentionUntil('not-days' as unknown as number))).toBe(true);
    expect(calculateRetentionUntil(-1)).toBeLessThan(Date.now());
    expect(Number.isNaN(calculateRetentionUntil(1_000_000_000))).toBe(true);
    // A valid retention (nulls allowed) gives a finite expiry in the future.
    const validRetention = {
      eventLogRetentionDays: 30,
      piiLogRetentionDays: null,
      archiveBeforeDelete: true,
    };
    expect(await c.validate(key, audit({ retention: validRetention }), context)).toEqual({
      ok: true,
    });
    const until = calculateRetentionUntil(validRetention.eventLogRetentionDays);
    expect(Number.isFinite(until)).toBe(true);
    expect(until).toBeGreaterThan(Date.now());
    // Every built-in audit profile is accepted (ids contain colons).
    for (const profile of BUILTIN_RUNTIME_PROFILES.filter((p) => p.kind === 'audit')) {
      expect(
        await c.validate(`profile-registry:audit:${profile.id}`, JSON.stringify(profile), context),
        profile.id
      ).toEqual({ ok: true });
    }
    const realistic = audit({
      sinks: [
        { type: 'logpush', destinationRef: 'LOGS', dataset: 'audit' },
        { type: 'http', urlRef: 'HOOK' },
      ],
      primary: { type: 'postgres', connectionRef: 'PG' },
      archive: { type: 'r2', bucketRef: 'AUDIT_ARCHIVE' },
    });
    expect(await c.validate(key, realistic, context)).toEqual({ ok: true });
    const residency = JSON.stringify({
      id: 'r1',
      kind: 'residency',
      label: 'R',
      locationHint: 'auto',
      jurisdiction: 'none',
    });
    expect(await c.validate('profile-registry:residency:r1', residency, context)).toEqual({
      ok: true,
    });
    expect(
      (
        await c.validate(
          'profile-registry:residency:r1',
          residency.replace('"auto"', '"mars"'),
          context
        )
      ).ok
    ).toBe(false);
    expect(c.restoreTarget(key)).toMatchObject({ kind: 'aws_pg_profile_registry_row' });
  });
});
