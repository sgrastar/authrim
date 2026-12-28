// What the admin console's attribute mapping pages read and try out, over the HTTP runtime of a
// fresh environment, for the SQLite and the PostgreSQL test of it: every read with the rows it is
// about, and the previews and explanations, which are POSTs that save nothing. Its own SQL runs on
// both engines. Not a test file itself.
import { randomUUID } from 'node:crypto';
import { beforeAll, expect, it } from 'vitest';
import { MAPPING_HASH_SECRET_REF } from '@authrim/ar-lib-core/services/mapping-hash-ref';
import type { KeyRuntimePorts } from '@authrim/ar-lib-core';
import { addHashedMapping, addSaltedMapping } from './resource-server-mapping';
import {
  type AdminRequest,
  type PagesContext,
  sendAdminRequest,
} from './service-flow-screen-pages';

type Json = Record<string, unknown>;

const MAPPING = '/api/admin/identity-mapping';
const EMAIL = 'person@example.test';
/** The tables a mapping, its parts and its records are kept in. */
const MAPPING_TABLES = [
  'field_mapping_sets',
  'field_mapping_versions',
  'schema_catalogs',
  'schema_catalog_versions',
  'mapping_profiles',
  'mapping_profile_versions',
  'identity_mapping_reviews',
  'admin_idempotency_records',
  'admin_config_history',
];

export interface MappingPagesContext extends PagesContext {
  /** Reads the tenants' key state, which has the secrets a tenant is set up with. */
  keys: Pick<KeyRuntimePorts, 'getSecret'>;
}

/** Registers the tests for one tenant; `context` is read when each test runs. */
export function testIdentityMappingPages(
  tenantId: string,
  context: () => MappingPagesContext
): void {
  const send = (path: string, init: Omit<AdminRequest, 'cookie' | 'tenantId'> = {}) =>
    sendAdminRequest(context().app, path, { ...init, cookie: context().cookie, tenantId });
  async function ok(path: string, body?: unknown, status = 200): Promise<Json> {
    const response = await send(`${MAPPING}${path}`, { body });
    expect(response.status, `${path}: ${JSON.stringify(response.body)}`).toBe(status);
    return response.body;
  }
  const ids = (rows: unknown) => (rows as { id: string }[]).map(({ id }) => id);

  const hashed = `hashed-${tenantId}`;
  const salted = `salted-${tenantId}`;
  const hashedSet = `set-${hashed}`;
  const saltedSet = `set-${salted}`;
  const testUser = `tu_${tenantId}`;
  const provider = (kind: 'op' | 'idp') => `${kind}-${tenantId}`;
  const clients = { hashed: '', salted: '' };

  async function createClient(setId: string): Promise<string> {
    const created = await send('/api/admin/clients', {
      body: {
        client_name: `App of ${setId}`,
        redirect_uris: ['https://rp.example.test/callback'],
        grant_types: ['authorization_code'],
        token_endpoint_auth_method: 'client_secret_basic',
        enabled: false,
      },
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const { client_id: clientId } = created.body.client as { client_id: string };
    await context().core.execute(
      `UPDATE oauth_clients SET scope = 'openid email' WHERE tenant_id = ? AND client_id = ?`,
      [tenantId, clientId]
    );
    return clientId;
  }

  beforeAll(async () => {
    const { admin, core } = context();
    await addHashedMapping(admin, { id: hashed, tenantId });
    await addSaltedMapping(admin, { id: salted, tenantId });
    // Their profiles let a sign-in release its subject besides the email address.
    const surfaces = ['id_token', 'userinfo'];
    const schema = JSON.stringify({
      destinationType: 'oidc',
      claims: [
        { claimName: 'sub', surfaces, required: true },
        { claimName: 'email', surfaces, requiredScopes: ['email'], classification: 'pii' },
      ],
    });
    for (const id of [hashed, salted])
      await admin.execute(
        'UPDATE mapping_profile_versions SET schema_json = ? WHERE tenant_id = ? AND id = ?',
        [schema, tenantId, `profile-${id}-v1`]
      );
    clients.hashed = await createClient(hashedSet);
    clients.salted = await createClient(saltedSet);
    // The app's own save, which leaves the change in the history.
    const saved = await send(`/api/admin/clients/${clients.hashed}`, {
      method: 'PUT',
      body: { identity_mapping: { fieldMappingSetId: hashedSet } },
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    // A save would refuse this one: no tenant here has the salt it names.
    await core.execute(
      'UPDATE oauth_clients SET identity_mapping = ? WHERE tenant_id = ? AND client_id = ?',
      [JSON.stringify({ fieldMappingSetId: saltedSet }), tenantId, clients.salted]
    );
    await admin.execute(
      `INSERT INTO identity_mapping_reviews
         (tenant_id, item_kind, id, status, label, payload_json, position, created_at, updated_at)
       VALUES (?, 'test_fixture', ?, 'active', 'Test user', ?, 0, 1, 1)`,
      [tenantId, testUser, JSON.stringify({ email: EMAIL })]
    );
    await admin.execute(
      `INSERT INTO identity_mapping_reviews
         (tenant_id, item_kind, id, status, client_id, failure_code, mapping_tier, mapping_set_id,
          occurrence_count, first_at, last_at, payload_json, created_at, updated_at)
       VALUES (?, 'failure_aggregate', ?, 'open', ?, 'mapping_not_found', 'client', ?, 3, 10, 20,
               '{}', 10, 20)`,
      [tenantId, tenantId.padEnd(64, '0'), clients.hashed, hashedSet]
    );
    for (const kind of ['op', 'idp'] as const)
      await core.execute(
        `INSERT INTO external_identity_providers
           (id, tenant_id, name, protocol, provider_type, entity_id, config_json, created_at,
            updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)`,
        [
          provider(kind),
          tenantId,
          `Provider ${kind}`,
          kind === 'op' ? 'oidc' : 'saml_idp',
          kind === 'op' ? 'oidc' : 'saml_idp',
          kind === 'op' ? null : `https://${tenantId}.idp.example.test`,
          kind === 'op'
            ? '{}'
            : JSON.stringify({ entityId: `https://${tenantId}.idp.example.test` }),
        ]
      );
  }, 60_000);

  it('lists the sets and reads one with its content and how much it is used', async () => {
    const { sets } = await ok('/sets');
    expect(ids(sets)).toEqual(expect.arrayContaining([hashedSet, saltedSet]));
    expect(await ok(`/sets/${hashedSet}`)).toMatchObject({
      id: hashedSet,
      owner: 'tenant',
      enabled: true,
      references: { count: 1, scan_complete: true },
    });
    await ok('/sets/set-of-nobody', undefined, 404);
  });

  it('compares two sets', async () => {
    const compared = await ok(`/sets/compare?a=${hashedSet}&b=${saltedSet}`);
    expect(compared).toMatchObject({ a: { setId: hashedSet }, b: { setId: saltedSet } });
    expect(compared.changes).not.toEqual([]);
  });

  it('tells where a set is used and what applies to an app', async () => {
    expect(await ok(`/usage?set_id=${hashedSet}`)).toMatchObject({
      usage: { count: 1, scanComplete: true },
    });
    expect(await ok(`/effective?client_id=${clients.hashed}`)).toMatchObject({
      tenantId,
      selection: { kind: 'bound', tier: 'client', setId: hashedSet },
    });
    expect(
      await ok('/preview-effective', {
        client_id: clients.hashed,
        proposal: { client: { fieldMappingSetId: saltedSet } },
      })
    ).toMatchObject({
      before: { selection: { setId: hashedSet } },
      after: { selection: { setId: saltedSet } },
    });
  });

  it('explains a release that hashes with the key of the tenant', async () => {
    const explain = (clientId: string) =>
      ok('/explain', {
        client_id: clientId,
        subject: { kind: 'test_user', id: testUser },
        surface: 'id_token',
      });
    const explained = await explain(clients.hashed);
    expect(explained).toMatchObject({
      selection: { kind: 'bound', setId: hashedSet },
      outcome: { kind: 'issued' },
    });
    expect(explained.claims).toContainEqual(
      expect.objectContaining({ claim: 'email', value: 'present', released: true })
    );
    // An identifier belongs to a real account, so for a test user it is not made.
    expect((await explain(clients.salted)).claims).toContainEqual(
      expect.objectContaining({ claim: 'email', value: 'not_evaluated', released: null })
    );
  });

  it('previews what a change of a set does', async () => {
    const { content } = await ok(`/sets/${hashedSet}`);
    expect(
      await ok(`/sets/${hashedSet}/preview-change`, {
        content,
        sample: { test_user_id: testUser },
      })
    ).toMatchObject({ changes: [] });
  });

  it('reads the failures, the test users and the history', async () => {
    expect(await ok(`/failures?client_id=${clients.hashed}`)).toMatchObject({
      entries: [{ client_id: clients.hashed, count: 3 }],
    });
    expect(await ok('/test-users')).toMatchObject({
      test_users: [{ user_id: testUser, attributes: { email: EMAIL } }],
    });
    expect(await ok(`/history?client_id=${clients.hashed}`)).toMatchObject({
      entries: [{ tier: 'client', client_id: clients.hashed }],
    });
  });

  it('reads the catalogs, schemas, profiles and the rest a mapping is made of', async () => {
    for (const [path, id] of [
      ['/catalogs', `catalog-def-${hashed}`],
      ['/destination-profiles', `profile-${hashed}`],
      ['/protocol-schemas', null],
      ['/external-schemas', null],
      ['/source-profiles', null],
      ['/attribute-groups', null],
      ['/attribute-fields', null],
      ['/templates', null],
    ] as const) {
      const body = await ok(path);
      if (id) expect(JSON.stringify(body), path).toContain(id);
    }
    // Read from the engine's own catalogue of tables and indexes.
    const readiness = (await ok('/schema-readiness')).rows as Json[];
    expect(readiness).toContainEqual(
      expect.objectContaining({ schemaObject: 'field_mapping_sets', schemaPresent: true })
    );
  });

  it('tries rows and releases out without a stored mapping', async () => {
    const field = (side: string, namespace: string, id: string) => ({
      side,
      namespace,
      path: 'email',
      catalogEntryId: id,
    });
    const entry = (id: string, namespace: string) => ({
      id,
      namespace,
      path: 'email',
      valueType: 'string',
      cardinality: 'single',
      classification: 'pii',
      targetType: 'canonical',
    });
    const canonical = field('canonical', 'authrim.profile', 'field.canonical.email');
    expect(
      await ok('/preview/csv', {
        rows: [{ email: EMAIL }],
        columnToPath: { email: 'email' },
        catalog: {
          identity: { id: 'c', version: '1', contentHash: 'h', compatibilityRange: '*' },
          entries: [
            entry('field.csv.email', 'csv'),
            entry('field.canonical.email', 'authrim.profile'),
          ],
        },
        edges: [
          {
            id: 'edge',
            sourceRef: field('source', 'csv', 'field.csv.email'),
            targetRef: canonical,
          },
        ],
      })
    ).toMatchObject({ status: 'success', preview: { protocol: 'csv', persisted: false } });
    for (const protocol of ['saml', 'oidc'])
      expect(
        await ok(`/preview/${protocol}`, {
          destination: { protocol, destinationId: 'destination', purpose: 'login' },
          values: [
            {
              fieldRef: canonical,
              outputName: 'email',
              classification: 'pii',
              valueType: 'string',
              legalBasis: 'contract',
              valueFingerprint: 'fp_email',
            },
          ],
        })
      ).toMatchObject({ preview: { protocol, persisted: false } });
  });

  it('reads and tries out what comes in from a connection, hashing with the key of the tenant', async () => {
    for (const kind of ['op', 'idp'] as const) {
      const path = `/inbound/${kind}/${provider(kind)}`;
      const inbound = await ok(path);
      expect(inbound).toMatchObject({ configured: false, enabled: true });
      const source =
        kind === 'op'
          ? { namespace: 'oidc.userinfo', path: 'email' }
          : { namespace: 'saml.attribute', path: 'mail' };
      const target = (inbound.targets as Json[]).find((item) => item.path === 'name') as Json;
      const targetRef = {
        side: 'destination',
        namespace: target.namespace,
        path: target.path,
      };
      const result = await ok(`${path}/preview`, {
        revision: inbound.revision,
        sources: [{ ...source, cardinality: 'single' }],
        rules: [
          {
            ruleKey: 'hash',
            ruleKind: 'transform',
            action: 'allow',
            targetRef,
            output: { stepIndex: 0 },
            edges: [{ sourceRef: { side: 'source', ...source }, targetRef }],
            transforms: [
              {
                operation: 'hash',
                parameters: { encoding: 'hex' },
                inputs: [{ edgeIndex: 0 }],
              },
            ],
          },
        ],
        sample: kind === 'op' ? { email: EMAIL } : { 'saml.attribute': { mail: EMAIL } },
      });
      const secret = await context().keys.getSecret({
        tenantId,
        secretRef: MAPPING_HASH_SECRET_REF,
      });
      const raw = (secret?.active.value ?? '').replaceAll('-', '+').replaceAll('_', '/');
      const key = await crypto.subtle.importKey(
        'raw',
        Uint8Array.from(atob(`${raw}=`), (char) => char.charCodeAt(0)),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
      );
      const signed = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(EMAIL));
      const expected = [...new Uint8Array(signed)]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
      expect(JSON.stringify(result), kind).toContain(expected);
    }
  });

  it('serves no write of what a mapping is made of, and leaves every row as it was', async () => {
    const { admin } = context();
    const rows = async () => {
      const all: Record<string, unknown> = {};
      for (const table of MAPPING_TABLES) {
        const found = await admin.query<Json>(`SELECT * FROM ${table}`);
        all[table] = found.map((row) => JSON.stringify(row)).sort();
      }
      return all;
    };
    const before = await rows();
    for (const [method, path] of [
      ['GET', '/oidc-scopes'],
      ['POST', '/oidc-scopes'],
      ['POST', '/history/entry/restore'],
      ['POST', '/catalogs'],
      ['PUT', '/destination-profiles/profile-1'],
    ])
      expect(
        (
          await send(`${MAPPING}${path}`, {
            method,
            body: method === 'GET' ? undefined : {},
            headers: { 'idempotency-key': randomUUID() },
          })
        ).status,
        `${method} ${path}`
      ).toBe(404);
    const { content } = await ok(`/sets/${hashedSet}`);
    await ok(`/sets/${hashedSet}/preview-change`, { content });
    await ok('/schema-readiness');
    expect(await rows()).toEqual(before);
  });
}
