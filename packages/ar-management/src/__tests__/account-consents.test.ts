import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Context } from 'hono';
import type { Env } from '@authrim/ar-lib-core';

const {
  mockSessionStore,
  mockGetSessionStoreBySessionId,
  mockGetTenantIdFromContext,
  mockCreateAuthContextFromHono,
  mockCreateAccountAuthContextFromHono,
  mockCoreAdapter,
  mockAccountCoreAdapter,
} = vi.hoisted(() => {
  const sessionStore = {
    getSessionRpc: vi.fn(),
  };
  // Tenant metadata (statements, clients) and the user's account database (OAuth consents).
  const coreAdapter = {
    query: vi.fn(),
  };
  const accountCoreAdapter = {
    query: vi.fn(),
  };
  return {
    mockSessionStore: sessionStore,
    mockGetSessionStoreBySessionId: vi.fn().mockReturnValue({ stub: sessionStore }),
    mockGetTenantIdFromContext: vi.fn().mockReturnValue('default'),
    mockCreateAuthContextFromHono: vi.fn().mockReturnValue({ coreAdapter }),
    mockCreateAccountAuthContextFromHono: vi.fn().mockReturnValue({
      coreAdapter: accountCoreAdapter,
    }),
    mockCoreAdapter: coreAdapter,
    mockAccountCoreAdapter: accountCoreAdapter,
  };
});

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    getSessionStoreBySessionId: mockGetSessionStoreBySessionId,
    getTenantIdFromContext: mockGetTenantIdFromContext,
    createAuthContextFromHono: mockCreateAuthContextFromHono,
    createAccountAuthContextFromHono: mockCreateAccountAuthContextFromHono,
    isShardedSessionId: vi.fn((sessionId: string) => sessionId.startsWith('g1:')),
    getLogger: () => ({
      module: () => ({
        error: vi.fn(),
      }),
    }),
  };
});

import { listAccountConsentsHandler } from '../account-consents';

function createMockContext(cookie?: string, acceptLanguage?: string) {
  const headers = new Headers();
  const request = new Request('https://op.example.com/api/account/consents', {
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(acceptLanguage ? { 'Accept-Language': acceptLanguage } : {}),
    },
  });
  return {
    env: {} as Env,
    req: {
      method: 'GET',
      url: request.url,
      raw: request,
      header: (name: string) => request.headers.get(name) ?? undefined,
    },
    header: (name: string, value: string) => {
      headers.set(name, value);
    },
    json: (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: {
          'Content-Type': 'application/json',
          ...Object.fromEntries(headers.entries()),
        },
      }),
  } as unknown as Context<{ Bindings: Env }>;
}

type Row = Record<string, unknown>;

interface Data {
  /** The user's statement consent records, in the account database. */
  records: Row[];
  /** Statement and localization definitions, in the tenant metadata database. */
  statements: Row[];
  localizations: Row[];
  /** Flow consent records (tenant metadata for now). */
  flow: Row[];
  /** OAuth client consents (account database) and their clients (metadata). */
  oauthConsents: Row[];
  clients: Row[];
  /** Active client trust policies (metadata) that skip the consent screen. */
  trustPolicies: Row[];
  /** SAML SP information release decisions (account database) and SAML SPs (metadata). */
  samlConsents: Row[];
  providers: Row[];
}

function record(overrides: Row): Row {
  return {
    id: 'record',
    tenant_id: 'default',
    user_id: 'user-001',
    statement_id: 'statement',
    version_id: 'version',
    version: '1',
    status: 'granted',
    granted_at: null,
    withdrawn_at: null,
    expires_at: null,
    retain_until: null,
    consent_settings_snapshot_at: null,
    record_retention_days_snapshot: null,
    reconsent_interval_days_snapshot: null,
    client_id: null,
    ip_address_hash: null,
    user_agent: null,
    receipt_id: null,
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

/** Each database answers only for the tables it owns; asking it for any other table fails. */
function serve(data: Partial<Data>) {
  const all: Data = {
    records: [],
    statements: [],
    localizations: [],
    flow: [],
    oauthConsents: [],
    clients: [],
    trustPolicies: [],
    samlConsents: [],
    providers: [],
    ...data,
  };
  const trustedClientIds = new Set(all.trustPolicies.map((p) => String(p.target_id)));
  const flowStatements = all.flow
    .filter((row) => row.slug != null || row.category != null)
    .map((row) => ({
      id: row.statement_id,
      slug: row.slug ?? String(row.statement_id),
      category: row.category ?? 'custom',
      withdrawal_allowed: 1,
    }));
  const flowLocalizations = all.flow
    .filter((row) => row.title != null || row.description != null)
    .map((row) => ({
      version_id: row.version_id,
      language: 'en',
      title: row.title ?? '',
      description: row.description ?? '',
    }));

  mockAccountCoreAdapter.query.mockReset().mockImplementation(async (sql: string) => {
    if (
      sql.includes('FROM user_consent_records') &&
      sql.includes("record_kind = 'flow_decision'")
    ) {
      return all.flow;
    }
    if (sql.includes('FROM user_consent_records')) return all.records;
    if (sql.includes('FROM protocol_release_consents') && sql.includes("protocol = 'oauth2'")) {
      return all.oauthConsents;
    }
    if (sql.includes('FROM protocol_release_consents') && sql.includes("protocol = 'saml'")) {
      return all.samlConsents;
    }
    throw new Error(`account database asked for a table it does not own: ${sql}`);
  });
  mockCoreAdapter.query
    .mockReset()
    .mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM consent_statements')) {
        const ids = new Set(params.slice(1).map(String));
        const combined = [...all.statements, ...flowStatements];
        return ids.size > 0 ? combined.filter((row) => ids.has(String(row.id))) : combined;
      }
      if (sql.includes('FROM consent_statement_versions')) {
        const ids = new Set(params.slice(1).map(String));
        const combined = [...all.localizations, ...flowLocalizations];
        const byVersion = new Map<string, Record<string, unknown>>();
        for (const loc of combined) {
          const vid = typeof loc.version_id === 'string' ? loc.version_id : '';
          if (!vid || (ids.size > 0 && !ids.has(vid))) continue;
          const map = byVersion.get(vid) ?? {};
          const lang = typeof loc.language === 'string' ? loc.language : 'en';
          map[lang] = {
            id: `loc-${vid}-${lang}`,
            title: typeof loc.title === 'string' ? loc.title : '',
            description: typeof loc.description === 'string' ? loc.description : '',
            document_url: null,
            inline_content: null,
            processing_purpose: null,
            withdrawal_impact: null,
            created_at: 1,
            updated_at: 1,
          };
          byVersion.set(vid, map);
        }
        return [...byVersion.entries()].map(([id, map]) => ({
          id,
          localizations_json: JSON.stringify(map),
        }));
      }
      if (sql.includes('FROM oauth_clients')) {
        return all.clients.map((client) => ({
          ...client,
          trust_policy_json: trustedClientIds.has(String(client.client_id))
            ? JSON.stringify({
                is_active: 1,
                first_party: 1,
                trusted: 1,
                skip_authorization_consent: 1,
              })
            : (client.trust_policy_json ?? null),
        }));
      }
      if (sql.includes('FROM tenants')) {
        return [{ sign_in_confirmation_policies_json: '[]' }];
      }
      if (sql.includes('FROM external_identity_providers')) return all.providers;
      throw new Error(`metadata database asked for a table it does not own: ${sql}`);
    });
}

interface ConsentsBody {
  total: number;
  consents: Array<Record<string, unknown>>;
}

async function bodyOf(response: Response): Promise<ConsentsBody> {
  return (await response.json()) as ConsentsBody;
}

const COOKIE = 'authrim_session=g1%3Aapac%3A3%3Asession_current';

describe('Account Page consents API', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-23T00:00:00Z'));
    vi.clearAllMocks();
    mockSessionStore.getSessionRpc.mockResolvedValue({
      id: 'g1:apac:3:session_current',
      tenantId: 'default',
      userId: 'user-001',
      createdAt: 1_777_000_000_000,
      expiresAt: Date.now() + 60_000,
      data: {},
    });
    serve({
      records: [
        record({
          id: 'record-1',
          statement_id: 'privacy-policy',
          version_id: 'version-1',
          version: '20260623',
          granted_at: 1_777_100_000,
          client_id: 'client-abc',
          receipt_id: 'receipt-1',
          updated_at: 1_777_100_000,
        }),
      ],
      statements: [
        {
          id: 'privacy-policy',
          slug: 'privacy',
          category: 'privacy_policy',
          withdrawal_allowed: 1,
        },
      ],
      localizations: [
        {
          version_id: 'version-1',
          language: 'en',
          title: 'Privacy Policy',
          description: 'Privacy policy consent',
        },
      ],
      flow: [
        {
          id: 'flow-consent-1',
          statement_id: 'terms-of-service',
          version_id: 'version-terms-1',
          version: '20260623',
          decision: 'accepted',
          record_status: 'active',
          granted_at: 1_777_150_000,
          withdrawn_at: null,
          expires_at: null,
          client_id: null,
          receipt_id: null,
          updated_at: 1_777_150_000,
          slug: 'terms_of_service',
          category: 'terms_of_service',
          title: 'Terms of Service',
          description: 'Terms consent',
        },
      ],
      oauthConsents: [
        {
          id: 'consent-1',
          client_id: 'client-abc',
          scope: 'openid profile email',
          selected_scopes: JSON.stringify(['openid', 'profile']),
          granted_at: 1_777_200_000,
          expires_at: null,
          privacy_policy_version: 'privacy-v1',
          tos_version: 'tos-v1',
          consent_version: 2,
          // The information release decision recorded with the consent; markers are not shown.
          release_approved_json: JSON.stringify(['email', 'name']),
          release_declined_json: JSON.stringify(['picture']),
          release_basis: 'user',
          release_decided_at: 1_777_200_000_000,
        },
      ],
      clients: [
        {
          client_id: 'client-abc',
          client_name: 'Example App',
          logo_uri: 'https://example.test/logo.png',
        },
      ],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('lists statement and OAuth consents for the authenticated Account Page session user', async () => {
    const response = await listAccountConsentsHandler(createMockContext(COOKIE));
    const body = await bodyOf(response);

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    // The user's statement records, flow decisions, and OAuth consents come from the user's account database.
    expect(mockAccountCoreAdapter.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM user_consent_records'),
      ['default', 'user-001']
    );
    expect(mockAccountCoreAdapter.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM protocol_release_consents'),
      ['default', 'user-001']
    );
    // What the records name (statements, texts, clients) is tenant metadata, read by id.
    expect(mockCoreAdapter.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM consent_statements'),
      ['default', 'privacy-policy']
    );
    expect(mockCoreAdapter.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM consent_statement_versions'),
      ['default', 'version-1']
    );
    expect(mockCoreAdapter.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM oauth_clients'),
      ['default', 'client-abc']
    );
    // Neither side is asked for the other's tables.
    for (const [sql] of mockCoreAdapter.query.mock.calls) {
      expect(sql).not.toContain('user_consent_records');
      expect(sql).not.toContain('protocol_release_consents');
    }
    for (const [sql] of mockAccountCoreAdapter.query.mock.calls) {
      expect(sql).not.toContain('consent_statements');
      expect(sql).not.toContain('consent_statement_versions');
    }
    expect(body).toEqual({
      consents: [
        {
          kind: 'statement',
          id: 'flow-consent-1',
          statementId: 'terms-of-service',
          versionId: 'version-terms-1',
          version: '20260623',
          status: 'granted',
          title: 'Terms of Service',
          description: 'Terms consent',
          slug: 'terms_of_service',
          category: 'terms_of_service',
          grantedAt: 1_777_150_000,
          updatedAt: 1_777_150_000,
        },
        {
          kind: 'statement',
          id: 'record-1',
          statementId: 'privacy-policy',
          versionId: 'version-1',
          version: '20260623',
          status: 'granted',
          title: 'Privacy Policy',
          description: 'Privacy policy consent',
          slug: 'privacy',
          category: 'privacy_policy',
          grantedAt: 1_777_100_000,
          clientId: 'client-abc',
          receiptId: 'receipt-1',
          updatedAt: 1_777_100_000,
          withdrawable: true,
        },
        {
          kind: 'oauth_client',
          id: 'consent-1',
          clientId: 'client-abc',
          clientName: 'Example App',
          clientLogoUri: 'https://example.test/logo.png',
          scopes: ['openid', 'profile', 'email'],
          selectedScopes: ['openid', 'profile'],
          grantedAt: 1_777_200_000,
          policyVersions: {
            privacyPolicyVersion: 'privacy-v1',
            tosVersion: 'tos-v1',
            consentVersion: 2,
          },
          informationRelease: {
            basis: 'user',
            approved: ['email', 'name'],
            declined: ['picture'],
            decidedAt: 1_777_200_000_000,
          },
        },
      ],
      total: 3,
    });
  });

  it('lists a SAML SP the person decided for, with its name and the items by key', async () => {
    const mail = '["attribute","mail",null]';
    serve({
      samlConsents: [
        {
          sp_entity_id: 'https://sp.example.edu/sp',
          approved_json: JSON.stringify([mail]),
          declined_json: '[]',
          basis: 'user',
          refused: 0,
          decided_at: 1_777_200_000_000,
          created_at: 1_777_200_000_000,
        },
      ],
      providers: [
        { name: 'Library', config_json: JSON.stringify({ entityId: 'https://sp.example.edu/sp' }) },
      ],
    });
    const saml = (
      await bodyOf(await listAccountConsentsHandler(createMockContext(COOKIE)))
    ).consents.find((entry) => entry.kind === 'saml_sp');
    expect(saml).toEqual({
      kind: 'saml_sp',
      id: 'https://sp.example.edu/sp',
      spEntityId: 'https://sp.example.edu/sp',
      spName: 'Library',
      decidedAt: 1_777_200_000_000,
      informationRelease: {
        basis: 'user',
        approved: [mail],
        declined: [],
        decidedAt: 1_777_200_000_000,
      },
    });
  });

  it('shows how a service is approved today when its policy decides, not the earlier choice', async () => {
    const consent = {
      id: 'consent-1',
      client_id: 'client-abc',
      scope: 'openid email',
      selected_scopes: null,
      granted_at: 1_777_200_000,
      expires_at: null,
      privacy_policy_version: null,
      tos_version: null,
      consent_version: 1,
      release_approved_json: JSON.stringify(['email']),
      release_declined_json: JSON.stringify(['name']),
      release_basis: 'user',
      release_decided_at: 1_777_200_000_000,
    };
    const client = { client_id: 'client-abc', client_name: 'Example App', logo_uri: null };
    const releaseOf = async () =>
      (await bodyOf(await listAccountConsentsHandler(createMockContext(COOKIE)))).consents.find(
        (entry) => entry.kind === 'oauth_client'
      )?.informationRelease;

    // Made trusted after the choice: a new authorization gets everything.
    serve({
      oauthConsents: [consent],
      clients: [client],
      trustPolicies: [{ target_id: 'client-abc' }],
    });
    await expect(releaseOf()).resolves.toEqual({
      basis: 'trust',
      approved: [],
      declined: [],
      decidedAt: 1_777_200_000_000,
    });

    // The service stopped asking: its required items only.
    serve({
      oauthConsents: [consent],
      clients: [{ ...client, information_release_consent: JSON.stringify({ enabled: false }) }],
    });
    await expect(releaseOf()).resolves.toMatchObject({ basis: 'not_asked', approved: [] });
  });

  it.each([
    ['zh-Hans', 'zh-CN'],
    ['zh-Hant-TW', 'zh-TW'],
    ['fr-FR', 'fr'],
    ['id-ID', 'id'],
    ['ar-SA', 'ar'],
    ['it-IT', 'it'],
    ['th-TH', 'th'],
    ['vi-VN', 'vi'],
    ['hi-IN', 'hi'],
    ['bn-BD', 'bn'],
    ['tr-TR', 'tr'],
    ['sw-KE', 'sw'],
    ['am-ET', 'am'],
    ['pl-PL', 'pl'],
  ])('selects %s consent localizations with language %s', async (header, language) => {
    serve({
      records: [
        record({
          id: 'record-1',
          statement_id: 'privacy-policy',
          version_id: 'version-1',
          version: '20260623',
        }),
      ],
      statements: [
        {
          id: 'privacy-policy',
          slug: 'privacy',
          category: 'privacy_policy',
          withdrawal_allowed: 1,
        },
      ],
      localizations: [
        {
          version_id: 'version-1',
          language: 'en',
          title: 'Privacy Policy',
          description: 'English',
        },
        {
          version_id: 'version-1',
          language,
          title: `Privacy (${language})`,
          description: `Desc (${language})`,
        },
      ],
    });
    const body = await bodyOf(await listAccountConsentsHandler(createMockContext(COOKIE, header)));

    expect(body.consents[0]).toMatchObject({
      id: 'record-1',
      title: `Privacy (${language})`,
      description: `Desc (${language})`,
    });
  });

  it('requires an account session before reading consent history', async () => {
    const response = await listAccountConsentsHandler(createMockContext());

    expect(response.status).toBe(401);
    expect(mockCoreAdapter.query).not.toHaveBeenCalled();
    expect(mockAccountCoreAdapter.query).not.toHaveBeenCalled();
  });

  it('still returns a record whose statement and texts are gone from the metadata database', async () => {
    serve({
      records: [
        record({ id: 'orphan', statement_id: 'statement-deleted', version_id: 'version-deleted' }),
      ],
    });

    const response = await listAccountConsentsHandler(createMockContext(COOKIE));
    const body = await bodyOf(response);

    expect(response.status).toBe(200);
    expect(body.consents).toEqual([
      expect.objectContaining({
        id: 'orphan',
        statementId: 'statement-deleted',
        versionId: 'version-deleted',
        title: 'statement-deleted',
        // Gone statements no longer forbid it: the withdrawal API allows it too.
        withdrawable: true,
      }),
    ]);
  });

  it('offers withdrawal only for a granted record whose statement allows it', async () => {
    serve({
      records: [
        record({ id: 'r-allowed', statement_id: 'news' }),
        record({ id: 'r-forbidden', statement_id: 'tos' }),
        record({ id: 'r-withdrawn', statement_id: 'news2', status: 'withdrawn' }),
      ],
      statements: [
        { id: 'news', slug: 'news', category: 'custom', withdrawal_allowed: 1 },
        { id: 'tos', slug: 'tos', category: 'terms_of_service', withdrawal_allowed: 0 },
        { id: 'news2', slug: 'news2', category: 'custom', withdrawal_allowed: 1 },
      ],
    });
    const body = await bodyOf(await listAccountConsentsHandler(createMockContext(COOKIE)));
    const byId: Record<string, unknown> = Object.fromEntries(
      body.consents.map((item) => [String(item.id), item.withdrawable])
    );
    expect(byId).toEqual({ 'r-allowed': true, 'r-forbidden': false, 'r-withdrawn': false });
  });

  it('does not answer from the metadata database when the account database cannot be read', async () => {
    serve({ records: [record({ id: 'in-metadata-only' })] });
    mockAccountCoreAdapter.query.mockReset().mockRejectedValue(new Error('account database down'));

    await expect(listAccountConsentsHandler(createMockContext(COOKIE))).rejects.toThrow(
      'account database down'
    );
    for (const [sql] of mockCoreAdapter.query.mock.calls) {
      expect(sql).not.toContain('user_consent_records');
    }
  });

  it('normalizes revoked/denied records and omits malformed optional consent data', async () => {
    serve({
      records: [
        record({
          id: 'statement-minimal',
          statement_id: 'statement-1',
          version_id: 'version-1',
          version: '1',
          status: 'withdrawn',
          updated_at: 10,
        }),
      ],
      flow: [
        {
          id: 'flow-revoked',
          statement_id: 'statement-2',
          version_id: 'version-2',
          version: '2',
          decision: 'accepted',
          selected_value: null,
          record_status: 'revoked',
          granted_at: null,
          withdrawn_at: 20,
          expires_at: null,
          client_id: null,
          receipt_id: null,
          updated_at: 20,
          slug: null,
          category: null,
          title: null,
          description: null,
        },
        {
          id: 'flow-denied',
          statement_id: 'statement-3',
          version_id: 'version-3',
          version: '3',
          decision: 'rejected',
          selected_value: 'no',
          record_status: 'active',
          granted_at: null,
          withdrawn_at: null,
          expires_at: null,
          client_id: null,
          receipt_id: null,
          updated_at: 30,
          slug: 'statement-three',
          category: null,
          title: null,
          description: null,
        },
      ],
      oauthConsents: [
        {
          id: 'oauth-minimal',
          client_id: 'client-1',
          scope: 'openid  email ',
          selected_scopes: '{bad json',
          granted_at: 40,
          expires_at: null,
          privacy_policy_version: null,
          tos_version: null,
          consent_version: null,
        },
      ],
    });

    const response = await listAccountConsentsHandler(createMockContext(COOKIE, 'ja-JP, en;q=0.8'));
    const body = await bodyOf(response);

    expect(response.status).toBe(200);
    expect(mockAccountCoreAdapter.query).toHaveBeenCalledWith(
      expect.stringContaining("record_kind = 'flow_decision'"),
      ['default', 'user-001']
    );
    expect(body.consents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'flow-revoked', status: 'withdrawn' }),
        expect.objectContaining({ id: 'flow-denied', status: 'denied', selectedValue: 'no' }),
        expect.objectContaining({ id: 'statement-minimal', title: 'statement-1' }),
        expect.objectContaining({ id: 'oauth-minimal', scopes: ['openid', 'email'] }),
      ])
    );
    const oauth = body.consents.find((consent) => consent.id === 'oauth-minimal');
    expect(oauth).not.toHaveProperty('selectedScopes');
    expect(oauth).not.toHaveProperty('policyVersions');
  });

  it.each([
    ['non-array JSON', JSON.stringify({ scope: 'openid' })],
    ['mixed array JSON', JSON.stringify(['openid', 42])],
    ['empty value', null],
  ])('omits selected scopes for %s', async (_label, selectedScopes) => {
    serve({
      oauthConsents: [
        {
          id: 'oauth-1',
          client_id: 'client-1',
          scope: 'openid',
          selected_scopes: selectedScopes,
          granted_at: 1,
          expires_at: null,
          privacy_policy_version: null,
          tos_version: null,
          consent_version: null,
        },
      ],
    });

    const response = await listAccountConsentsHandler(createMockContext(COOKIE));
    const body = await bodyOf(response);

    expect(response.status).toBe(200);
    expect(body.consents[0]).not.toHaveProperty('selectedScopes');
  });
});
