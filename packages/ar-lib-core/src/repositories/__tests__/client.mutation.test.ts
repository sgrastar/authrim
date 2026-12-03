/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-non-null-assertion */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { ClientRepository, clientRowForCreate, type CreateClientInput } from '../core/client';
import { sqliteAdapter } from './sqlite-core-schema';

const TENANT = 'tenant-a';
const NOW = 1_800_000_000_000;
const BASE: CreateClientInput = {
  client_id: 'c1',
  client_name: 'Client One',
  redirect_uris: ['https://a.example/cb'],
};

describe('clientRowForCreate defaults', () => {
  const row = (input: Partial<CreateClientInput> = {}) =>
    clientRowForCreate({ ...BASE, ...input }, TENANT, 'cid', NOW);

  it('applies the persistence defaults', () => {
    expect(row()).toEqual({
      enabled: true,
      client_id: 'cid',
      client_secret_hash: null,
      client_name: 'Client One',
      description: null,
      tenant_id: TENANT,
      application_type: 'web',
      trust_group: null,
      trust_group_id: null,
      browser_public_client_mode: null,
      browser_refresh_token_policy: 'disabled',
      native_sso_enabled: null,
      native_channel_allowed: null,
      allowed_channels: null,
      device_secret_revoke_enabled: null,
      device_secret_revoke_trust_groups: null,
      device_secret_introspection_enabled: null,
      device_secret_introspection_trust_groups: null,
      redirect_uris: '["https://a.example/cb"]',
      grant_types: '["authorization_code"]',
      response_types: '["code"]',
      scope: null,
      logo_uri: null,
      client_uri: null,
      policy_uri: null,
      tos_uri: null,
      contacts: null,
      post_logout_redirect_uris: null,
      subject_type: 'public',
      sector_identifier_uri: null,
      token_endpoint_auth_method: 'client_secret_basic',
      token_endpoint_auth_signing_alg: null,
      jwks: null,
      jwks_uri: null,
      is_trusted: false,
      skip_consent: false,
      allow_claims_without_scope: false,
      claims_parameter_policy: null,
      identity_mapping: null,
      information_release_consent: null,
      asc_enabled: true,
      asc_protected_request_required: true,
      asc_sao_enabled: true,
      asc_transformed_claims_enabled: true,
      asc_allowed_transformed_claims: null,
      token_exchange_allowed: false,
      allowed_subject_token_clients: null,
      allowed_token_exchange_resources: null,
      delegation_mode: 'delegation',
      client_credentials_allowed: false,
      allowed_scopes: null,
      default_scope: null,
      default_audience: null,
      default_resource: null,
      backchannel_token_delivery_mode: null,
      backchannel_client_notification_endpoint: null,
      backchannel_authentication_request_signing_alg: null,
      backchannel_user_code_parameter: false,
      tls_client_certificate_bound_access_tokens: false,
      id_token_signed_response_alg: null,
      userinfo_signed_response_alg: null,
      authorization_signed_response_alg: null,
      authorization_encrypted_response_alg: null,
      authorization_encrypted_response_enc: null,
      backchannel_logout_uri: null,
      backchannel_logout_session_required: false,
      frontchannel_logout_uri: null,
      frontchannel_logout_session_required: false,
      allowed_redirect_origins: null,
      software_id: null,
      software_version: null,
      requestable_scopes: null,
      require_pkce: false,
      minimum_ial: null,
      webauthn_related_origins: null,
      initiate_login_uri: null,
      login_ui_url: null,
      created_at: NOW,
      updated_at: NOW,
    });
  });

  it('keeps supplied values and serializes structured ones', () => {
    const full = row({
      enabled: false,
      client_secret_hash: 'h',
      description: 'd',
      application_type: 'native',
      trust_group: 'tg',
      browser_public_client_mode: 'strict',
      browser_refresh_token_policy: 'dpop_bound',
      native_sso_enabled: false,
      native_channel_allowed: true,
      allowed_channels: ['native'],
      device_secret_revoke_enabled: false,
      device_secret_revoke_trust_groups: ['a'],
      device_secret_introspection_enabled: true,
      device_secret_introspection_trust_groups: ['b'],
      grant_types: ['client_credentials'],
      response_types: ['token'],
      scope: 'openid',
      logo_uri: 'l',
      client_uri: 'c',
      policy_uri: 'p',
      tos_uri: 't',
      contacts: ['x@y'],
      post_logout_redirect_uris: ['https://a/out'],
      subject_type: 'pairwise',
      sector_identifier_uri: 's',
      token_endpoint_auth_method: 'private_key_jwt',
      token_endpoint_auth_signing_alg: 'ES256',
      jwks: { keys: [] },
      jwks_uri: 'ju',
      is_trusted: true,
      skip_consent: true,
      allow_claims_without_scope: true,
      claims_parameter_policy: { mode: 'x' },
      identity_mapping: { a: 1 },
      information_release_consent: { b: 2 },
      asc_enabled: false,
      asc_protected_request_required: false,
      asc_sao_enabled: false,
      asc_transformed_claims_enabled: false,
      asc_allowed_transformed_claims: ['q'],
      token_exchange_allowed: true,
      allowed_subject_token_clients: ['s'],
      allowed_token_exchange_resources: ['r'],
      delegation_mode: 'impersonation',
      client_credentials_allowed: true,
      allowed_scopes: ['a'],
      default_scope: 'ds',
      default_audience: 'da',
      default_resource: 'dr',
      backchannel_token_delivery_mode: 'ping',
      backchannel_client_notification_endpoint: 'n',
      backchannel_authentication_request_signing_alg: 'RS256',
      backchannel_user_code_parameter: true,
      tls_client_certificate_bound_access_tokens: true,
      id_token_signed_response_alg: 'RS256',
      userinfo_signed_response_alg: 'RS256',
      authorization_signed_response_alg: 'RS256',
      authorization_encrypted_response_alg: 'RSA-OAEP',
      authorization_encrypted_response_enc: 'A256GCM',
      backchannel_logout_uri: 'bl',
      backchannel_logout_session_required: true,
      frontchannel_logout_uri: 'fl',
      frontchannel_logout_session_required: true,
      allowed_redirect_origins: ['https://o'],
      software_id: 'si',
      software_version: 'sv',
      requestable_scopes: ['rs'],
      require_pkce: true,
      minimum_ial: 'IAL2',
      webauthn_related_origins: ['https://w'],
      initiate_login_uri: 'il',
      login_ui_url: 'lu',
    } as any);
    expect(full).toMatchObject({
      enabled: false,
      client_secret_hash: 'h',
      trust_group: 'tg',
      trust_group_id: 'tg',
      allowed_channels: '["native"]',
      device_secret_revoke_trust_groups: '["a"]',
      device_secret_introspection_trust_groups: '["b"]',
      grant_types: '["client_credentials"]',
      response_types: '["token"]',
      contacts: '["x@y"]',
      post_logout_redirect_uris: '["https://a/out"]',
      jwks: '{"keys":[]}',
      claims_parameter_policy: '{"mode":"x"}',
      identity_mapping: '{"a":1}',
      information_release_consent: '{"b":2}',
      asc_allowed_transformed_claims: '["q"]',
      allowed_subject_token_clients: '["s"]',
      allowed_token_exchange_resources: '["r"]',
      allowed_scopes: '["a"]',
      allowed_redirect_origins: '["https://o"]',
      requestable_scopes: '["rs"]',
      webauthn_related_origins: '["https://w"]',
      minimum_ial: 'IAL2',
      native_sso_enabled: false,
      native_channel_allowed: true,
      device_secret_revoke_enabled: false,
      device_secret_introspection_enabled: true,
      asc_enabled: false,
      delegation_mode: 'impersonation',
      subject_type: 'pairwise',
    });
    expect(row({ trust_group: 'tg', trust_group_id: 'id' } as any).trust_group_id).toBe('id');
    expect(row({ webauthn_related_origins: [] } as any).webauthn_related_origins).toBeNull();
  });
});

describe('ClientRepository (real core schema)', () => {
  let db: DatabaseSync;
  let repo: ClientRepository;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const fixture = sqliteAdapter('core');
    db = fixture.db;
    repo = new ClientRepository(fixture.adapter, TENANT);
  });
  afterEach(() => vi.useRealTimers());

  const raw = (clientId = 'c1', tenant = TENANT) =>
    db
      .prepare('SELECT * FROM oauth_clients WHERE tenant_id = ? AND client_id = ?')
      .get(tenant, clientId) as Record<string, unknown> | undefined;

  describe('construction and tenant rules', () => {
    it('requires a non-blank tenant', () => {
      const adapter = sqliteAdapter('core').adapter;
      expect(() => new ClientRepository(adapter, '  ')).toThrow(
        'ClientRepository requires tenantId'
      );
      expect(() => new ClientRepository(adapter, '')).toThrow('ClientRepository requires tenantId');
    });

    it('trims the repository tenant', async () => {
      const spaced = new ClientRepository(sqliteAdapter('core').adapter, ` ${TENANT} `);
      expect((await spaced.create(BASE)).tenant_id).toBe(TENANT);
    });

    it('accepts a matching input tenant and refuses others', async () => {
      expect((await repo.create({ ...BASE, tenant_id: ` ${TENANT} ` } as any)).tenant_id).toBe(
        TENANT
      );
      await expect(
        repo.create({ ...BASE, client_id: 'x', tenant_id: 'other' } as any)
      ).rejects.toThrow('ClientRepository.create tenantId does not match repository tenant');
      await expect(repo.create({ ...BASE, client_id: 'y', tenant_id: ' ' } as any)).rejects.toThrow(
        'ClientRepository.create requires tenantId'
      );
    });
  });

  describe('create and read', () => {
    it('persists the row and returns it as the repository reads it back', async () => {
      const created = await repo.create(BASE);
      expect(created).toMatchObject({
        client_id: 'c1',
        created_at: NOW,
        updated_at: NOW,
        enabled: true,
      });
      const found = await repo.findByClientId('c1');
      expect(found).toMatchObject({
        client_id: 'c1',
        tenant_id: TENANT,
        client_name: 'Client One',
        enabled: true,
        is_trusted: false,
        skip_consent: false,
        asc_enabled: true,
        asc_protected_request_required: true,
        asc_sao_enabled: true,
        asc_transformed_claims_enabled: true,
        native_sso_enabled: null,
        native_channel_allowed: null,
        device_secret_revoke_enabled: null,
        device_secret_introspection_enabled: null,
        token_exchange_allowed: false,
        client_credentials_allowed: false,
        backchannel_user_code_parameter: false,
        backchannel_logout_session_required: false,
        frontchannel_logout_session_required: false,
        tls_client_certificate_bound_access_tokens: false,
        require_pkce: false,
        application_type: 'web',
        browser_refresh_token_policy: 'disabled',
        created_at: NOW,
        updated_at: NOW,
      });
    });

    it('generates a client id when none is given', async () => {
      const created = await repo.create({ client_name: 'n', redirect_uris: ['https://a/cb'] });
      expect(created.client_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(await repo.exists(created.client_id)).toBe(true);
    });

    it('stores booleans and nullable booleans as 0/1/NULL', async () => {
      await repo.create({
        ...BASE,
        enabled: false,
        is_trusted: true,
        skip_consent: true,
        allow_claims_without_scope: true,
        asc_enabled: false,
        asc_protected_request_required: false,
        asc_sao_enabled: false,
        asc_transformed_claims_enabled: false,
        token_exchange_allowed: true,
        client_credentials_allowed: true,
        backchannel_user_code_parameter: true,
        tls_client_certificate_bound_access_tokens: true,
        backchannel_logout_session_required: true,
        frontchannel_logout_session_required: true,
        require_pkce: true,
        native_sso_enabled: false,
        native_channel_allowed: true,
        device_secret_revoke_enabled: false,
        device_secret_introspection_enabled: true,
      });
      expect(raw()).toMatchObject({
        enabled: 0,
        is_trusted: 1,
        skip_consent: 1,
        allow_claims_without_scope: 1,
        asc_enabled: 0,
        asc_protected_request_required: 0,
        asc_sao_enabled: 0,
        asc_transformed_claims_enabled: 0,
        token_exchange_allowed: 1,
        client_credentials_allowed: 1,
        backchannel_user_code_parameter: 1,
        tls_client_certificate_bound_access_tokens: 1,
        backchannel_logout_session_required: 1,
        frontchannel_logout_session_required: 1,
        require_pkce: 1,
        native_sso_enabled: 0,
        native_channel_allowed: 1,
        device_secret_revoke_enabled: 0,
        device_secret_introspection_enabled: 1,
      });
      const found = await repo.findByClientId('c1');
      expect(found).toMatchObject({
        enabled: false,
        is_trusted: true,
        asc_enabled: false,
        native_sso_enabled: false,
        native_channel_allowed: true,
        device_secret_revoke_enabled: false,
        device_secret_introspection_enabled: true,
      });
    });

    it('stores every supplied attribute in its own column', async () => {
      const input: any = {
        ...BASE,
        client_secret_hash: 'hash',
        description: 'desc',
        application_type: 'native',
        trust_group: 'tg',
        browser_public_client_mode: 'strict',
        browser_refresh_token_policy: 'dpop_bound',
        allowed_channels: ['native'],
        device_secret_revoke_trust_groups: ['a'],
        device_secret_introspection_trust_groups: ['b'],
        scope: 'openid',
        logo_uri: 'https://a/logo',
        client_uri: 'https://a/c',
        policy_uri: 'https://a/p',
        tos_uri: 'https://a/t',
        contacts: ['x@y.z'],
        post_logout_redirect_uris: ['https://a/out'],
        subject_type: 'pairwise',
        sector_identifier_uri: 'https://a/s',
        token_endpoint_auth_method: 'private_key_jwt',
        token_endpoint_auth_signing_alg: 'ES256',
        jwks: { keys: [] },
        jwks_uri: 'https://a/jwks',
        claims_parameter_policy: { m: 1 },
        identity_mapping: { i: 1 },
        information_release_consent: { r: 1 },
        asc_allowed_transformed_claims: ['q'],
        allowed_subject_token_clients: ['s'],
        allowed_token_exchange_resources: ['r'],
        delegation_mode: 'impersonation',
        allowed_scopes: ['a'],
        default_scope: 'ds',
        default_audience: 'da',
        default_resource: 'dr',
        backchannel_token_delivery_mode: 'ping',
        backchannel_client_notification_endpoint: 'https://a/n',
        backchannel_authentication_request_signing_alg: 'RS256',
        id_token_signed_response_alg: 'RS256',
        userinfo_signed_response_alg: 'ES256',
        authorization_signed_response_alg: 'PS256',
        authorization_encrypted_response_alg: 'RSA-OAEP',
        authorization_encrypted_response_enc: 'A256GCM',
        backchannel_logout_uri: 'https://a/bl',
        frontchannel_logout_uri: 'https://a/fl',
        allowed_redirect_origins: ['https://o'],
        software_id: 'sid',
        software_version: 'sv',
        requestable_scopes: ['rs'],
        minimum_ial: 'IAL2',
        webauthn_related_origins: ['https://w'],
        initiate_login_uri: 'https://a/il',
        login_ui_url: 'https://a/ui',
        grant_types: ['client_credentials'],
        response_types: ['token'],
      };
      await repo.create(input);
      const stored = raw()!;
      const expected: Record<string, unknown> = {
        client_secret_hash: 'hash',
        description: 'desc',
        application_type: 'native',
        trust_group: 'tg',
        trust_group_id: 'tg',
        browser_public_client_mode: 'strict',
        browser_refresh_token_policy: 'dpop_bound',
        allowed_channels: '["native"]',
        device_secret_revoke_trust_groups: '["a"]',
        device_secret_introspection_trust_groups: '["b"]',
        scope: 'openid',
        logo_uri: 'https://a/logo',
        client_uri: 'https://a/c',
        policy_uri: 'https://a/p',
        tos_uri: 'https://a/t',
        contacts: '["x@y.z"]',
        post_logout_redirect_uris: '["https://a/out"]',
        subject_type: 'pairwise',
        sector_identifier_uri: 'https://a/s',
        token_endpoint_auth_method: 'private_key_jwt',
        token_endpoint_auth_signing_alg: 'ES256',
        jwks: '{"keys":[]}',
        jwks_uri: 'https://a/jwks',
        claims_parameter_policy: '{"m":1}',
        identity_mapping: '{"i":1}',
        information_release_consent: '{"r":1}',
        asc_allowed_transformed_claims: '["q"]',
        allowed_subject_token_clients: '["s"]',
        allowed_token_exchange_resources: '["r"]',
        delegation_mode: 'impersonation',
        allowed_scopes: '["a"]',
        default_scope: 'ds',
        default_audience: 'da',
        default_resource: 'dr',
        backchannel_token_delivery_mode: 'ping',
        backchannel_client_notification_endpoint: 'https://a/n',
        backchannel_authentication_request_signing_alg: 'RS256',
        id_token_signed_response_alg: 'RS256',
        userinfo_signed_response_alg: 'ES256',
        authorization_signed_response_alg: 'PS256',
        authorization_encrypted_response_alg: 'RSA-OAEP',
        authorization_encrypted_response_enc: 'A256GCM',
        backchannel_logout_uri: 'https://a/bl',
        frontchannel_logout_uri: 'https://a/fl',
        allowed_redirect_origins: '["https://o"]',
        software_id: 'sid',
        software_version: 'sv',
        requestable_scopes: '["rs"]',
        minimum_ial: 'IAL2',
        webauthn_related_origins: '["https://w"]',
        initiate_login_uri: 'https://a/il',
        login_ui_url: 'https://a/ui',
        grant_types: '["client_credentials"]',
        response_types: '["token"]',
        redirect_uris: '["https://a.example/cb"]',
      };
      for (const [column, value] of Object.entries(expected)) {
        expect([column, stored[column]]).toEqual([column, value]);
      }
    });

    it('keeps clients of different tenants apart', async () => {
      await repo.create(BASE);
      const other = new ClientRepository((repo as any).adapter, 'tenant-b');
      expect(await other.findByClientId('c1')).toBeNull();
      expect(await other.exists('c1')).toBe(false);
      expect(await other.delete('c1')).toBe(false);
      expect(await repo.findByClientId('missing')).toBeNull();
      expect(await repo.exists('c1')).toBe(true);
      expect(await repo.exists('missing')).toBe(false);
    });

    it('defaults old rows with missing optional columns', async () => {
      await repo.create(BASE);
      const adapter = (repo as any).adapter;
      const queryOne = adapter.queryOne.bind(adapter);
      adapter.queryOne = async (sql: string, params: unknown[]) => {
        const row = await queryOne(sql, params);
        return (
          row && {
            ...row,
            enabled: undefined,
            application_type: null,
            browser_refresh_token_policy: null,
            asc_enabled: undefined,
            asc_protected_request_required: null,
            asc_sao_enabled: undefined,
            asc_transformed_claims_enabled: null,
            created_at: String(row.created_at),
            updated_at: String(row.updated_at),
          }
        );
      };
      expect(await repo.findByClientId('c1')).toMatchObject({
        enabled: true,
        application_type: 'web',
        browser_refresh_token_policy: 'disabled',
        asc_enabled: true,
        asc_protected_request_required: true,
        asc_sao_enabled: true,
        asc_transformed_claims_enabled: true,
        created_at: NOW,
        updated_at: NOW,
      });
    });
  });

  describe('update', () => {
    const cases: Array<[string, unknown, string, unknown]> = [
      ['enabled', false, 'enabled', 0],
      ['enabled', true, 'enabled', 1],
      ['client_name', 'New', 'client_name', 'New'],
      ['description', 'D', 'description', 'D'],
      ['description', null, 'description', null],
      ['client_secret_hash', 'sh', 'client_secret_hash', 'sh'],
      ['redirect_uris', ['https://n/cb'], 'redirect_uris', '["https://n/cb"]'],
      ['grant_types', ['implicit'], 'grant_types', '["implicit"]'],
      ['response_types', ['token'], 'response_types', '["token"]'],
      ['scope', 'a b', 'scope', 'a b'],
      ['logo_uri', 'l', 'logo_uri', 'l'],
      ['client_uri', 'c', 'client_uri', 'c'],
      ['policy_uri', 'p', 'policy_uri', 'p'],
      ['tos_uri', 't', 'tos_uri', 't'],
      ['contacts', ['a@b'], 'contacts', '["a@b"]'],
      ['contacts', null, 'contacts', null],
      ['post_logout_redirect_uris', ['https://o'], 'post_logout_redirect_uris', '["https://o"]'],
      ['post_logout_redirect_uris', null, 'post_logout_redirect_uris', null],
      ['subject_type', 'pairwise', 'subject_type', 'pairwise'],
      ['sector_identifier_uri', 's', 'sector_identifier_uri', 's'],
      ['token_endpoint_auth_method', 'none', 'token_endpoint_auth_method', 'none'],
      ['token_endpoint_auth_signing_alg', 'ES256', 'token_endpoint_auth_signing_alg', 'ES256'],
      ['jwks', { keys: [1] }, 'jwks', '{"keys":[1]}'],
      ['jwks', null, 'jwks', null],
      ['jwks_uri', 'ju', 'jwks_uri', 'ju'],
      ['is_trusted', true, 'is_trusted', 1],
      ['skip_consent', true, 'skip_consent', 1],
      ['allow_claims_without_scope', true, 'allow_claims_without_scope', 1],
      ['claims_parameter_policy', { a: 1 }, 'claims_parameter_policy', '{"a":1}'],
      ['claims_parameter_policy', null, 'claims_parameter_policy', null],
      ['identity_mapping', { m: 1 }, 'identity_mapping', '{"m":1}'],
      ['identity_mapping', null, 'identity_mapping', null],
      ['information_release_consent', { c: 1 }, 'information_release_consent', '{"c":1}'],
      ['information_release_consent', null, 'information_release_consent', null],
      ['asc_enabled', false, 'asc_enabled', 0],
      ['asc_protected_request_required', false, 'asc_protected_request_required', 0],
      ['asc_sao_enabled', false, 'asc_sao_enabled', 0],
      ['asc_transformed_claims_enabled', false, 'asc_transformed_claims_enabled', 0],
      ['asc_allowed_transformed_claims', ['x'], 'asc_allowed_transformed_claims', '["x"]'],
      ['asc_allowed_transformed_claims', null, 'asc_allowed_transformed_claims', null],
      ['application_type', 'spa', 'application_type', 'spa'],
      ['trust_group_id', 'tgid', 'trust_group_id', 'tgid'],
      [
        'browser_public_client_mode',
        'cookie_fallback',
        'browser_public_client_mode',
        'cookie_fallback',
      ],
      ['browser_refresh_token_policy', 'dpop_bound', 'browser_refresh_token_policy', 'dpop_bound'],
      ['browser_refresh_token_policy', null, 'browser_refresh_token_policy', 'disabled'],
      ['native_sso_enabled', true, 'native_sso_enabled', 1],
      ['native_sso_enabled', false, 'native_sso_enabled', 0],
      ['native_sso_enabled', null, 'native_sso_enabled', null],
      ['native_channel_allowed', true, 'native_channel_allowed', 1],
      ['native_channel_allowed', false, 'native_channel_allowed', 0],
      ['native_channel_allowed', null, 'native_channel_allowed', null],
      ['allowed_channels', ['browser'], 'allowed_channels', '["browser"]'],
      ['allowed_channels', null, 'allowed_channels', null],
      ['device_secret_revoke_enabled', true, 'device_secret_revoke_enabled', 1],
      ['device_secret_revoke_enabled', false, 'device_secret_revoke_enabled', 0],
      ['device_secret_revoke_enabled', null, 'device_secret_revoke_enabled', null],
      ['device_secret_revoke_trust_groups', ['g'], 'device_secret_revoke_trust_groups', '["g"]'],
      ['device_secret_revoke_trust_groups', null, 'device_secret_revoke_trust_groups', null],
      ['device_secret_introspection_enabled', true, 'device_secret_introspection_enabled', 1],
      ['device_secret_introspection_enabled', false, 'device_secret_introspection_enabled', 0],
      ['device_secret_introspection_enabled', null, 'device_secret_introspection_enabled', null],
      [
        'device_secret_introspection_trust_groups',
        ['g'],
        'device_secret_introspection_trust_groups',
        '["g"]',
      ],
      [
        'device_secret_introspection_trust_groups',
        null,
        'device_secret_introspection_trust_groups',
        null,
      ],
      ['token_exchange_allowed', true, 'token_exchange_allowed', 1],
      ['allowed_subject_token_clients', ['s'], 'allowed_subject_token_clients', '["s"]'],
      ['allowed_subject_token_clients', null, 'allowed_subject_token_clients', null],
      ['allowed_token_exchange_resources', ['r'], 'allowed_token_exchange_resources', '["r"]'],
      ['allowed_token_exchange_resources', null, 'allowed_token_exchange_resources', null],
      ['delegation_mode', 'none', 'delegation_mode', 'none'],
      ['client_credentials_allowed', true, 'client_credentials_allowed', 1],
      ['allowed_scopes', ['a'], 'allowed_scopes', '["a"]'],
      ['allowed_scopes', null, 'allowed_scopes', null],
      ['default_scope', 'ds', 'default_scope', 'ds'],
      ['default_audience', 'da', 'default_audience', 'da'],
      ['default_resource', 'dr', 'default_resource', 'dr'],
      ['backchannel_token_delivery_mode', 'push', 'backchannel_token_delivery_mode', 'push'],
      [
        'backchannel_client_notification_endpoint',
        'bn',
        'backchannel_client_notification_endpoint',
        'bn',
      ],
      [
        'backchannel_authentication_request_signing_alg',
        'PS256',
        'backchannel_authentication_request_signing_alg',
        'PS256',
      ],
      ['backchannel_user_code_parameter', true, 'backchannel_user_code_parameter', 1],
      [
        'tls_client_certificate_bound_access_tokens',
        true,
        'tls_client_certificate_bound_access_tokens',
        1,
      ],
      ['id_token_signed_response_alg', 'ES256', 'id_token_signed_response_alg', 'ES256'],
      ['userinfo_signed_response_alg', 'PS256', 'userinfo_signed_response_alg', 'PS256'],
      ['authorization_signed_response_alg', 'RS512', 'authorization_signed_response_alg', 'RS512'],
      [
        'authorization_encrypted_response_alg',
        'ECDH-ES',
        'authorization_encrypted_response_alg',
        'ECDH-ES',
      ],
      [
        'authorization_encrypted_response_enc',
        'A128GCM',
        'authorization_encrypted_response_enc',
        'A128GCM',
      ],
      ['backchannel_logout_uri', 'bl', 'backchannel_logout_uri', 'bl'],
      ['backchannel_logout_session_required', true, 'backchannel_logout_session_required', 1],
      ['frontchannel_logout_uri', 'fl', 'frontchannel_logout_uri', 'fl'],
      ['frontchannel_logout_session_required', true, 'frontchannel_logout_session_required', 1],
      ['allowed_redirect_origins', ['https://o'], 'allowed_redirect_origins', '["https://o"]'],
      ['allowed_redirect_origins', null, 'allowed_redirect_origins', null],
      ['software_id', 'sid', 'software_id', 'sid'],
      ['software_version', 'sv', 'software_version', 'sv'],
      ['requestable_scopes', ['r'], 'requestable_scopes', '["r"]'],
      ['requestable_scopes', null, 'requestable_scopes', null],
      ['require_pkce', true, 'require_pkce', 1],
      ['webauthn_related_origins', ['https://w'], 'webauthn_related_origins', '["https://w"]'],
      ['webauthn_related_origins', [], 'webauthn_related_origins', null],
      ['minimum_ial', 'IAL3', 'minimum_ial', 'IAL3'],
      ['minimum_ial', null, 'minimum_ial', null],
      ['initiate_login_uri', 'il', 'initiate_login_uri', 'il'],
      ['login_ui_url', 'lu', 'login_ui_url', 'lu'],
    ];

    it.each(cases)('updates %s=%j into column %s', async (field, value, column, expected) => {
      // start from the opposite of boolean-ish targets so the update is observable
      await repo.create({
        ...BASE,
        enabled: field === 'enabled' ? !value : true,
        asc_enabled: true,
        native_sso_enabled: true,
        native_channel_allowed: false,
        device_secret_revoke_enabled: false,
        device_secret_introspection_enabled: false,
        description: 'old',
        contacts: ['old@x'],
        jwks: { old: true },
        minimum_ial: 'IAL1',
        browser_refresh_token_policy: 'dpop_bound',
        allowed_channels: ['native'],
        requestable_scopes: ['old'],
        webauthn_related_origins: ['https://old'],
      } as any);
      // make sure the update has something to change: seed the column with a different value
      if (raw()![column] === expected) {
        const seed =
          expected === null ? '["seed"]' : typeof expected === 'number' ? 1 - expected : 'seed';
        db.prepare(`UPDATE oauth_clients SET ${column} = ? WHERE client_id = ?`).run(seed, 'c1');
      }
      const before = raw()!;
      expect(before[column]).not.toBe(expected);
      vi.setSystemTime(NOW + 1000);
      const updated = await repo.update('c1', { [field]: value });
      expect(updated).not.toBeNull();
      const after = raw()!;
      expect(after[column]).toBe(expected);
      expect(after.updated_at).toBe(NOW + 1000);
      expect(after.created_at).toBe(NOW);
      // nothing else changed
      for (const key of Object.keys(before)) {
        if (key === column || key === 'updated_at') continue;
        if (field === 'trust_group' && key === 'trust_group_id') continue;
        expect([key, after[key]]).toEqual([key, before[key]]);
      }
    });

    it('sets both trust group columns from trust_group, and trust_group_id wins afterwards', async () => {
      await repo.create(BASE);
      await repo.update('c1', { trust_group: 'tg' });
      expect(raw()).toMatchObject({ trust_group: 'tg', trust_group_id: 'tg' });
      await repo.update('c1', { trust_group: 'tg2', trust_group_id: 'id2' });
      expect(raw()).toMatchObject({ trust_group: 'tg2', trust_group_id: 'id2' });
    });

    it('updates several fields together and only for its own tenant', async () => {
      await repo.create(BASE);
      const other = new ClientRepository((repo as any).adapter, 'tenant-b');
      await other.create(BASE);
      vi.setSystemTime(NOW + 10);
      await repo.update('c1', { client_name: 'A', description: 'B', enabled: false });
      expect(raw()).toMatchObject({ client_name: 'A', description: 'B', enabled: 0 });
      expect(raw('c1', 'tenant-b')).toMatchObject({ client_name: 'Client One', updated_at: NOW });
    });

    it('returns null for an unknown client', async () => {
      expect(await repo.update('missing', { client_name: 'x' })).toBeNull();
    });

    it('returns the refreshed client with the bumped version', async () => {
      await repo.create(BASE);
      vi.setSystemTime(NOW + 50);
      const updated = await repo.update('c1', { client_name: 'Z' });
      expect(updated).toMatchObject({ client_name: 'Z', updated_at: NOW + 50, enabled: true });
    });

    it('never moves the version backwards or leaves it unchanged', async () => {
      await repo.create(BASE);
      const first = await repo.update('c1', { client_name: 'one' });
      expect(first!.updated_at).toBe(NOW + 1);
      const second = await repo.update('c1', { client_name: 'two' });
      expect(second!.updated_at).toBe(NOW + 2);
      vi.setSystemTime(NOW - 5000);
      expect((await repo.update('c1', { client_name: 'three' }))!.updated_at).toBe(NOW + 3);
    });

    it('applies the version check only against the version that was read', async () => {
      await repo.create(BASE);
      expect(
        await repo.update('c1', { client_name: 'x' }, { expectedUpdatedAt: NOW - 1 })
      ).toBeNull();
      expect(raw()).toMatchObject({ client_name: 'Client One' });
      vi.setSystemTime(NOW + 500);
      const ok = await repo.update('c1', { client_name: 'y' }, { expectedUpdatedAt: NOW });
      expect(ok).toMatchObject({ client_name: 'y', updated_at: NOW + 500 });
      // a stale expectation after the write now fails
      expect(await repo.update('c1', { client_name: 'z' }, { expectedUpdatedAt: NOW })).toBeNull();
      expect(raw()).toMatchObject({ client_name: 'y' });
    });

    it('does not apply a delayed write that lost the race', async () => {
      await repo.create(BASE);
      const adapter = (repo as any).adapter;
      const execute = adapter.execute.bind(adapter);
      adapter.execute = async (sql: string, params: unknown[]) => {
        // another writer bumps the version between the read and the write
        db.prepare(
          'UPDATE oauth_clients SET updated_at = updated_at + 100 WHERE client_id = ?'
        ).run('c1');
        return execute(sql, params);
      };
      expect(await repo.update('c1', { client_name: 'late' })).toBeNull();
      expect(raw()).toMatchObject({ client_name: 'Client One' });
    });

    it('rejects a history receipt that does not match the update', async () => {
      await repo.create(BASE);
      const receipt = {
        tenantId: TENANT,
        clientId: 'c1',
        historyId: 'h',
        beforeJson: 'null',
        afterJson: 'null',
      } as any;
      await expect(
        repo.update('c1', { client_name: 'x' }, { identityMappingHistoryReceipt: receipt })
      ).rejects.toThrow('history_receipt_update_mismatch');
      await expect(
        repo.update(
          'c1',
          { identity_mapping: { a: 1 } as any },
          { identityMappingHistoryReceipt: receipt }
        )
      ).rejects.toThrow('history_receipt_update_mismatch');
      await expect(
        repo.update(
          'c1',
          { identity_mapping: { a: 1 } as any },
          {
            identityMappingHistoryReceipt: { ...receipt, tenantId: 'other' },
            expectedUpdatedAt: NOW,
          }
        )
      ).rejects.toThrow('history_receipt_update_mismatch');
      await expect(
        repo.update(
          'c1',
          { identity_mapping: { a: 1 } as any },
          {
            identityMappingHistoryReceipt: { ...receipt, clientId: 'other' },
            expectedUpdatedAt: NOW,
          }
        )
      ).rejects.toThrow('history_receipt_update_mismatch');
      expect(raw()).toMatchObject({ client_name: 'Client One', identity_mapping: null });
    });
  });

  describe('delete', () => {
    it('removes only the repository tenant client', async () => {
      await repo.create(BASE);
      const other = new ClientRepository((repo as any).adapter, 'tenant-b');
      await other.create(BASE);
      expect(await repo.delete('c1')).toBe(true);
      expect(await repo.delete('c1')).toBe(false);
      expect(raw()).toBeUndefined();
      expect(raw('c1', 'tenant-b')).toBeDefined();
    });

    it('bulk deletes and reports the ones that were not there', async () => {
      await repo.create(BASE);
      await repo.create({ ...BASE, client_id: 'c2' });
      expect(await repo.bulkDelete(['c1', 'nope', 'c2'])).toEqual({ deleted: 2, failed: ['nope'] });
      expect(await repo.bulkDelete([])).toEqual({ deleted: 0, failed: [] });
    });

    it('treats a failing delete as a failed id', async () => {
      await repo.create(BASE);
      const spy = vi.spyOn(repo, 'delete').mockRejectedValueOnce(new Error('boom'));
      expect(await repo.bulkDelete(['c1', 'c1'])).toEqual({ deleted: 1, failed: ['c1'] });
      spy.mockRestore();
    });
  });

  describe('boolean flags can be switched off again', () => {
    it('writes false over true for every plain flag', async () => {
      const flags = [
        'is_trusted',
        'skip_consent',
        'allow_claims_without_scope',
        'token_exchange_allowed',
        'client_credentials_allowed',
        'backchannel_user_code_parameter',
        'tls_client_certificate_bound_access_tokens',
        'backchannel_logout_session_required',
        'frontchannel_logout_session_required',
        'require_pkce',
        'asc_enabled',
        'asc_protected_request_required',
        'asc_sao_enabled',
        'asc_transformed_claims_enabled',
        'enabled',
      ];
      await repo.create({ ...BASE, ...Object.fromEntries(flags.map((f) => [f, true])) });
      expect(raw()).toMatchObject(Object.fromEntries(flags.map((f) => [f, 1])));
      await repo.update('c1', Object.fromEntries(flags.map((f) => [f, false])));
      expect(raw()).toMatchObject(Object.fromEntries(flags.map((f) => [f, 0])));
    });
  });

  describe('listing', () => {
    async function seed(count: number) {
      for (let i = 1; i <= count; i++) {
        vi.setSystemTime(NOW + i);
        await repo.create({
          ...BASE,
          client_id: `client-${String(i).padStart(2, '0')}`,
          client_name: `Name ${String(count - i).padStart(2, '0')}`,
          description: i % 2 === 0 ? 'even one' : null,
        });
      }
    }

    it('counts and lists per tenant, newest first by default', async () => {
      await seed(3);
      const other = new ClientRepository((repo as any).adapter, 'tenant-b');
      await other.create(BASE);
      expect(await repo.countByTenant(TENANT)).toBe(3);
      expect(await repo.countByTenant('tenant-b')).toBe(1);
      expect(await repo.countByTenant('none')).toBe(0);
      const page = await repo.listByTenant(TENANT);
      expect(page.items.map((c) => c.client_id)).toEqual(['client-03', 'client-02', 'client-01']);
      expect(page).toMatchObject({
        total: 3,
        page: 1,
        limit: 20,
        totalPages: 1,
        hasNext: false,
        hasPrev: false,
      });
      expect(page.items[0]).toMatchObject({ enabled: true, is_trusted: false });
      const empty = await repo.listByTenant('none');
      expect(empty).toMatchObject({
        items: [],
        total: 0,
        totalPages: 0,
        hasNext: false,
        hasPrev: false,
      });
    });

    it('sorts by an allowed field and direction, falling back to created_at desc', async () => {
      await seed(3);
      const ids = async (options: any) =>
        (await repo.listByTenant(TENANT, options)).items.map((c) => c.client_id);
      expect(await ids({ sortBy: 'client_id', sortOrder: 'asc' })).toEqual([
        'client-01',
        'client-02',
        'client-03',
      ]);
      expect(await ids({ sortBy: 'client_id', sortOrder: 'DESC' })).toEqual([
        'client-03',
        'client-02',
        'client-01',
      ]);
      expect(await ids({ sortBy: 'client_name', sortOrder: 'asc' })).toEqual([
        'client-03',
        'client-02',
        'client-01',
      ]);
      expect(await ids({ sortBy: 'created_at', sortOrder: 'ASC' })).toEqual([
        'client-01',
        'client-02',
        'client-03',
      ]);
      expect(await ids({ sortBy: 'updated_at', sortOrder: 'asc' })).toEqual([
        'client-01',
        'client-02',
        'client-03',
      ]);
      expect(await ids({ sortBy: 'tenant_id', sortOrder: 'asc' })).toHaveLength(3);
      expect(
        await ids({ sortBy: 'client_secret_hash; DROP TABLE oauth_clients', sortOrder: 'x' })
      ).toEqual(['client-03', 'client-02', 'client-01']);
      expect(await repo.countByTenant(TENANT)).toBe(3);
    });

    it('sorts by each allowed column rather than the default', async () => {
      // created order is the reverse of the id, name, tenant and update order
      const rows: Array<[string, string, number, number]> = [
        ['b-client', 'Charlie', 300, 100],
        ['a-client', 'Bravo', 200, 200],
        ['c-client', 'Alpha', 100, 300],
      ];
      for (const [id, name, created, updated] of rows) {
        await repo.create({ ...BASE, client_id: id, client_name: name });
        db.prepare(
          'UPDATE oauth_clients SET created_at = ?, updated_at = ? WHERE client_id = ?'
        ).run(created, updated, id);
      }
      const ids = async (sortBy: string) =>
        (await repo.listByTenant(TENANT, { sortBy, sortOrder: 'asc' } as any)).items.map(
          (c) => c.client_id
        );
      expect(await ids('client_id')).toEqual(['a-client', 'b-client', 'c-client']);
      expect(await ids('client_name')).toEqual(['c-client', 'a-client', 'b-client']);
      expect(await ids('created_at')).toEqual(['c-client', 'a-client', 'b-client']);
      expect(await ids('updated_at')).toEqual(['b-client', 'a-client', 'c-client']);
      expect(await ids('nonsense')).toEqual(['c-client', 'a-client', 'b-client']);
    });

    it('paginates and bounds the page and limit', async () => {
      await seed(5);
      const p1 = await repo.listByTenant(TENANT, {
        page: 1,
        limit: 2,
        sortBy: 'client_id',
        sortOrder: 'asc',
      });
      expect(p1.items.map((c) => c.client_id)).toEqual(['client-01', 'client-02']);
      expect(p1).toMatchObject({
        total: 5,
        totalPages: 3,
        hasNext: true,
        hasPrev: false,
        page: 1,
        limit: 2,
      });
      const p3 = await repo.listByTenant(TENANT, {
        page: 3,
        limit: 2,
        sortBy: 'client_id',
        sortOrder: 'asc',
      });
      expect(p3.items.map((c) => c.client_id)).toEqual(['client-05']);
      expect(p3).toMatchObject({ hasNext: false, hasPrev: true, page: 3 });
      const p2 = await repo.listByTenant(TENANT, { page: 2, limit: 2 });
      expect(p2).toMatchObject({ hasNext: true, hasPrev: true });

      for (const page of [0, -3, 1.5, NaN]) {
        expect((await repo.listByTenant(TENANT, { page, limit: 2 })).page).toBe(1);
      }
      for (const limit of [0, -4, 0.5, NaN]) {
        expect((await repo.listByTenant(TENANT, { limit })).limit).toBe(1);
      }
      expect((await repo.listByTenant(TENANT, { limit: 100 })).limit).toBe(100);
      expect((await repo.listByTenant(TENANT, { limit: 101 })).limit).toBe(100);
      expect((await repo.listByTenant(TENANT, { limit: 1 })).limit).toBe(1);
    });

    it('searches name, id and description with wildcards escaped', async () => {
      await repo.create({ ...BASE, client_id: 'plain', client_name: 'Plain' });
      await repo.create({ ...BASE, client_id: 'pct', client_name: '100% match' });
      await repo.create({ ...BASE, client_id: 'under_score', client_name: 'x' });
      await repo.create({ ...BASE, client_id: 'back', client_name: 'a\\b' });
      await repo.create({
        ...BASE,
        client_id: 'byDesc',
        client_name: 'zzz',
        description: 'secret words',
      });
      const ids = async (search: string) =>
        (
          await repo.listByTenant(TENANT, { search, sortBy: 'client_id', sortOrder: 'asc' })
        ).items.map((c) => c.client_id);
      expect(await ids('plain')).toEqual(['plain']);
      expect(await ids('PLAIN')).toEqual(['plain']);
      expect(await ids('100%')).toEqual(['pct']);
      expect(await ids('%')).toEqual(['pct']);
      expect(await ids('_')).toEqual(['under_score']);
      expect(await ids('a\\b')).toEqual(['back']);
      expect(await ids('secret')).toEqual(['byDesc']);
      expect(await ids('nothing-like-this')).toEqual([]);
      expect((await repo.listByTenant(TENANT, { search: 'secret' })).total).toBe(1);
      expect((await repo.listByTenant(TENANT, { search: '' })).total).toBe(5);
      const other = new ClientRepository((repo as any).adapter, 'tenant-b');
      await other.create({ ...BASE, client_id: 'plain-b', client_name: 'Plain' });
      expect(await ids('plain')).toEqual(['plain']);
    });
  });
});
