import { describe, expect, it } from 'vitest';
import {
  AWS_ADMIN_API_CORE_WRITER_DATABASE_URL_REQUIRED,
  AWS_ADMIN_API_PROFILE_WRITES,
  AWS_ADMIN_API_PROFILE_WRITES_CORE,
  AWS_ADMIN_API_PROFILE_WRITES_LOOKUP,
  AWS_ADMIN_API_LOOKUP_WRITER_DATABASE_URL_REQUIRED,
  AWS_ADMIN_API_PII_WRITER_DATABASE_URL_REQUIRED,
  AWS_ADMIN_API_PROFILE_WRITES_PII,
  awsAdminLookupDatabaseUrl,
  awsAdminPiiDatabaseUrl,
  assertAwsAdminApiSecrets,
  awsAdminCoreDatabaseUrl,
  assertAwsAdminApiDeployment,
  assertAwsAdminAuditComposition,
  assertAwsAdminControlComposition,
  awsAdminApiComposesWrites,
  normalizeAwsAdminApiConfig,
  sharesAwsAdminHost,
} from './admin-api-config';

const valid = { profile: 'm0', mode: 'read_only', origin: 'https://admin.example.test' };
const ISSUER = 'https://tenant-a.example.test';
const secrets = {
  adminDatabaseUrl: 'postgres://u:p@admin.example.test/admin?sslmode=verify-full',
  adminCoreDatabaseUrl: 'postgres://p_core_reader:p@db.example.test/p_core?sslmode=verify-full',
  adminPiiDatabaseUrl: 'postgres://p_pii_reader:p@db.example.test/p_pii?sslmode=verify-full',
  coreDatabaseUrl: 'postgres://p_core:p@db.example.test/p_core?sslmode=verify-full',
  piiDatabaseUrl: 'postgres://p_pii:p@db.example.test/p_pii?sslmode=verify-full',
  loggingCursorHmacSecret: 'A'.repeat(43),
};

describe('normalizeAwsAdminApiConfig', () => {
  it('accepts the M0 read-only profile with an HTTPS origin, as a fresh object', () => {
    const input = { ...valid };
    const config = normalizeAwsAdminApiConfig(input);
    expect(config).toEqual(valid);
    expect(config).not.toBe(input);
  });

  it('accepts m1_settings with read_write only, and read_write with m1_settings only', () => {
    const writing = { ...valid, profile: 'm1_settings', mode: 'read_write' };
    expect(normalizeAwsAdminApiConfig(writing)).toEqual(writing);
    for (const value of [
      { ...valid, profile: 'm1_settings' },
      { ...valid, mode: 'read_write' },
      { ...valid, profile: 'm0_setup', mode: 'read_write' },
    ])
      expect(() => normalizeAwsAdminApiConfig(value)).toThrow(
        /^aws_admin_api_mode_profile_mismatch$/u
      );
  });

  it('accepts m2_admin with read_write only; read_write still refuses the read-only profiles', () => {
    const writing = { ...valid, profile: 'm2_admin', mode: 'read_write' };
    expect(normalizeAwsAdminApiConfig(writing)).toEqual(writing);
    for (const value of [
      { ...valid, profile: 'm2_admin' },
      { ...valid, profile: 'm0', mode: 'read_write' },
      { ...valid, profile: 'm0_setup', mode: 'read_write' },
    ])
      expect(() => normalizeAwsAdminApiConfig(value)).toThrow(
        /^aws_admin_api_mode_profile_mismatch$/u
      );
  });

  it('accepts the m0_setup profile, still read-only', () => {
    expect(normalizeAwsAdminApiConfig({ ...valid, profile: 'm0_setup' })).toEqual({
      ...valid,
      profile: 'm0_setup',
    });
  });

  it.each([
    ['an unknown mode', { ...valid, mode: 'readonly' }],
    ['a near spelling of m1_settings', { ...valid, profile: 'M1_settings', mode: 'read_write' }],
    ['an unknown profile', { ...valid, profile: 'm1' }],
    ['a near spelling of m2_admin', { ...valid, profile: 'M2_admin', mode: 'read_write' }],
    ['a dashed m2_admin', { ...valid, profile: 'm2-admin', mode: 'read_write' }],
    ['a bare administration profile', { ...valid, profile: 'administration', mode: 'read_write' }],
    ['a non-string profile', { ...valid, profile: 0 }],
    ['a near spelling of m0_setup', { ...valid, profile: 'M0_setup' }],
    ['a dashed m0_setup', { ...valid, profile: 'm0-setup' }],
    ['a padded m0_setup', { ...valid, profile: ' m0_setup' }],
    ['a bare setup profile', { ...valid, profile: 'setup' }],
    ['an http origin', { ...valid, origin: 'http://admin.example.test' }],
    ['an origin with a path', { ...valid, origin: 'https://admin.example.test/console' }],
    ['an origin with a trailing slash', { ...valid, origin: 'https://admin.example.test/' }],
    ['an origin with a query', { ...valid, origin: 'https://admin.example.test?x=1' }],
    ['an origin with credentials', { ...valid, origin: 'https://u:p@admin.example.test' }],
    ['a non-URL origin', { ...valid, origin: 'admin.example.test' }],
    ['a missing key', { profile: 'm0', mode: 'read_only' }],
    ['an extra key', { ...valid, bff: true }],
    ['null', null],
    ['an array', [valid]],
    ['a string', 'm0'],
  ])('rejects %s', (_name, value) => {
    expect(() => normalizeAwsAdminApiConfig(value)).toThrow('aws_admin_api_config_invalid');
  });
});

describe('assertAwsAdminApiDeployment', () => {
  const config = normalizeAwsAdminApiConfig(valid);

  it('accepts no adminApi whatever the secret holds', () => {
    expect(() => assertAwsAdminApiDeployment(undefined, {}, ISSUER)).not.toThrow();
    expect(() => assertAwsAdminApiDeployment(undefined, secrets, ISSUER)).not.toThrow();
  });

  it('accepts adminApi with every required secret', () => {
    expect(() => assertAwsAdminApiDeployment(config, secrets, ISSUER)).not.toThrow();
  });

  it('refuses adminApi without the admin database URL', () => {
    expect(() =>
      assertAwsAdminApiDeployment(
        config,
        { loggingCursorHmacSecret: secrets.loggingCursorHmacSecret },
        ISSUER
      )
    ).toThrow('aws_admin_api_database_url_required');
  });

  it('refuses adminApi without the cursor HMAC secret', () => {
    expect(() =>
      assertAwsAdminApiDeployment(config, { adminDatabaseUrl: secrets.adminDatabaseUrl }, ISSUER)
    ).toThrow('aws_admin_api_logging_cursor_secret_required');
  });

  it.each([
    ['adminCoreDatabaseUrl', 'aws_admin_api_core_database_url_required'],
    ['adminPiiDatabaseUrl', 'aws_admin_api_pii_database_url_required'],
  ] as const)('refuses adminApi without %s (no owner-URL fallback)', (field, error) => {
    const { [field]: _omitted, ...rest } = secrets;
    // The tenant's owner URLs are present and must not stand in for the reader.
    expect(rest.coreDatabaseUrl).toBeDefined();
    expect(() => assertAwsAdminApiDeployment(config, rest, ISSUER)).toThrow(error);
  });

  it.each([
    ['the Core owner as Core reader', { adminCoreDatabaseUrl: secrets.coreDatabaseUrl }],
    ['the PII owner as PII reader', { adminPiiDatabaseUrl: secrets.piiDatabaseUrl }],
    ['the Core owner as PII reader', { adminPiiDatabaseUrl: secrets.coreDatabaseUrl }],
    ['a reader URL without a user', { adminCoreDatabaseUrl: 'postgres://db.example.test/p_core' }],
    ['a reader value that is not a URL', { adminPiiDatabaseUrl: 'not a url' }],
  ])('refuses %s', (_label, change) => {
    expect(() => assertAwsAdminApiDeployment(config, { ...secrets, ...change }, ISSUER)).toThrow(
      'aws_admin_api_reader_database_url_invalid'
    );
  });

  it('refuses an admin console on the tenant issuer origin', () => {
    expect(() =>
      assertAwsAdminApiDeployment({ ...config, origin: ISSUER }, secrets, ISSUER)
    ).toThrow('aws_admin_api_origin_conflict');
  });

  it('refuses an admin console on the issuer host under another port, and a non-URL issuer', () => {
    const config = { profile: 'm0', mode: 'read_only', origin: 'https://id.example.test:8443' };
    expect(() =>
      assertAwsAdminApiDeployment(config as never, secrets, 'https://id.example.test')
    ).toThrow('aws_admin_api_origin_conflict');
    expect(() => assertAwsAdminApiDeployment(config as never, secrets, 'not a url')).toThrow(
      'aws_admin_api_origin_conflict'
    );
    expect(() =>
      assertAwsAdminApiDeployment(config as never, secrets, 'https://other.example.test')
    ).not.toThrow();
  });
});

describe('sharesAwsAdminHost parity with the setup tooling', () => {
  // The setup scripts are plain JavaScript and refuse the same console at plan time; one table of
  // cases runs against both implementations so that they cannot drift.
  const cases: ReadonlyArray<[string, string, boolean]> = [
    ['https://admin.example.test', 'https://tenant-a.example.test', false],
    ['https://admin.example.test', 'https://admin.example.test', true],
    ['https://admin.example.test', 'https://admin.example.test/issuer', true],
    ['https://admin.example.test', 'https://admin.example.test:8443', true],
    ['https://admin.example.test:8443', 'https://admin.example.test', true],
    ['https://admin.example.test', 'http://admin.example.test', true],
    ['https://ADMIN.example.test', 'https://admin.example.test', true],
    ['https://admin.example.test', 'https://example.test', false],
    ['https://a.admin.example.test', 'https://admin.example.test', false],
    [
      'https://admin.example.test',
      'https://abcdefghij.execute-api.ap-northeast-1.amazonaws.com',
      false,
    ],
    ['https://admin.example.test', 'admin.example.test', true],
    ['https://admin.example.test', '', true],
    ['not a url', 'https://admin.example.test', true],
  ];

  it.each(cases)('%s vs %s', async (adminOrigin, issuer, shared) => {
    const setup = (await import(
      new URL('../../scripts/setup-admin-api.mjs', import.meta.url).href
    )) as { sharesSetupAdminHost: (adminOrigin: string, issuer: string) => boolean };
    expect(sharesAwsAdminHost(adminOrigin, issuer)).toBe(shared);
    expect(setup.sharesSetupAdminHost(adminOrigin, issuer)).toBe(shared);
  });
});

describe('the Control rule (writes need the Control database)', () => {
  it('finds five writing compositions: m1_settings, m2_admin, m3_directory, m4_clients and m5_users, each with read_write', () => {
    expect(AWS_ADMIN_API_PROFILE_WRITES).toEqual({
      m0: false,
      m0_setup: false,
      m1_settings: true,
      m2_admin: true,
      m3_directory: true,
      m4_clients: true,
      m5_users: true,
      m6_tenants: true,
    });
    for (const profile of ['m0', 'm0_setup'] as const)
      expect(awsAdminApiComposesWrites({ ...valid, profile, mode: 'read_only' })).toBe(false);
    for (const profile of [
      'm1_settings',
      'm2_admin',
      'm3_directory',
      'm4_clients',
      'm5_users',
    ] as const)
      expect(awsAdminApiComposesWrites({ ...valid, profile, mode: 'read_write' })).toBe(true);
    // Any mode other than read_only counts as writing, whatever the profile.
    expect(awsAdminApiComposesWrites({ ...valid, mode: 'read_write' } as never)).toBe(true);
  });

  it('refuses a writing composition without the Control database, by name', () => {
    const url = 'postgres://p_control_runtime:p@db.example.test/p_control?sslmode=verify-full';
    expect(() =>
      assertAwsAdminControlComposition({ composesWrites: true, controlDatabaseUrl: undefined })
    ).toThrow(/^aws_admin_api_control_database_required$/u);
    for (const [composesWrites, controlDatabaseUrl] of [
      [true, url],
      [false, url],
      [false, undefined],
    ] as const)
      expect(() =>
        assertAwsAdminControlComposition({ composesWrites, controlDatabaseUrl })
      ).not.toThrow();
  });
});

describe('the audit rule (writes need the admin audit log store)', () => {
  it('refuses a writing composition without the store, by name', () => {
    expect(() =>
      assertAwsAdminAuditComposition({ composesWrites: true, auditStorePresent: false })
    ).toThrow(/^aws_admin_api_audit_store_required$/u);
    for (const [composesWrites, auditStorePresent] of [
      [true, true],
      [false, true],
      [false, false],
    ] as const)
      expect(() =>
        assertAwsAdminAuditComposition({ composesWrites, auditStorePresent })
      ).not.toThrow();
  });
});

describe('the Admin API Core writer URL', () => {
  const WRITER = 'postgres://p_core_admin_writer:p@db.example.test/p_core?sslmode=verify-full';

  it('is used by m3_directory, m4_clients and m5_users alone, which refuse to compose without it', () => {
    expect(AWS_ADMIN_API_PROFILE_WRITES_CORE).toEqual({
      m0: false,
      m0_setup: false,
      m1_settings: false,
      m2_admin: false,
      m3_directory: true,
      m4_clients: true,
      m5_users: true,
      m6_tenants: true,
    });
    const urls = {
      adminCoreDatabaseUrl: secrets.adminCoreDatabaseUrl,
      adminCoreWriterDatabaseUrl: WRITER,
    };
    expect(awsAdminCoreDatabaseUrl({ profile: 'm3_directory' }, urls)).toBe(WRITER);
    for (const profile of ['m0', 'm0_setup', 'm1_settings', 'm2_admin'] as const)
      expect(awsAdminCoreDatabaseUrl({ profile }, urls)).toBe(secrets.adminCoreDatabaseUrl);
    expect(() =>
      awsAdminCoreDatabaseUrl(
        { profile: 'm3_directory' },
        { adminCoreDatabaseUrl: secrets.adminCoreDatabaseUrl }
      )
    ).toThrow(AWS_ADMIN_API_CORE_WRITER_DATABASE_URL_REQUIRED);
  });

  it('accepts its own role', () => {
    expect(() =>
      assertAwsAdminApiSecrets({ ...secrets, adminCoreWriterDatabaseUrl: WRITER })
    ).not.toThrow();
  });

  it.each([
    ['the Core owner', secrets.coreDatabaseUrl],
    ['the PII owner', secrets.piiDatabaseUrl],
    ['the Core reader', secrets.adminCoreDatabaseUrl],
    ['the PII reader', secrets.adminPiiDatabaseUrl],
    ['a URL without a user', 'postgres://db.example.test/p_core'],
    ['a value that is not a URL', 'not a url'],
  ])('refuses %s as the writer', (_label, url) => {
    expect(() => assertAwsAdminApiSecrets({ ...secrets, adminCoreWriterDatabaseUrl: url })).toThrow(
      'aws_admin_api_writer_database_url_invalid'
    );
  });
});

describe('the Admin API Lookup writer URL', () => {
  const WRITER = 'postgres://p_lookup_admin_writer:p@db.example.test/p_lookup?sslmode=verify-full';
  const LOOKUP_OWNER = 'postgres://p_lookup:p@db.example.test/p_lookup?sslmode=verify-full';
  const CORE_WRITER = 'postgres://p_core_admin_writer:p@db.example.test/p_core?sslmode=verify-full';

  it('is used by m4_clients and m5_users alone, which refuse to compose without it', () => {
    expect(AWS_ADMIN_API_PROFILE_WRITES_LOOKUP).toEqual({
      m0: false,
      m0_setup: false,
      m1_settings: false,
      m2_admin: false,
      m3_directory: false,
      m4_clients: true,
      m5_users: true,
      m6_tenants: true,
    });
    expect(
      awsAdminLookupDatabaseUrl({ profile: 'm4_clients' }, { adminLookupWriterDatabaseUrl: WRITER })
    ).toBe(WRITER);
    for (const profile of ['m0', 'm0_setup', 'm1_settings', 'm2_admin', 'm3_directory'] as const)
      expect(
        awsAdminLookupDatabaseUrl({ profile }, { adminLookupWriterDatabaseUrl: WRITER })
      ).toBeUndefined();
    expect(() => awsAdminLookupDatabaseUrl({ profile: 'm4_clients' }, {})).toThrow(
      AWS_ADMIN_API_LOOKUP_WRITER_DATABASE_URL_REQUIRED
    );
  });

  it('accepts its own role', () => {
    expect(() =>
      assertAwsAdminApiSecrets({
        ...secrets,
        adminCoreWriterDatabaseUrl: CORE_WRITER,
        lookupDatabaseOwnerUrl: LOOKUP_OWNER,
        adminLookupWriterDatabaseUrl: WRITER,
      })
    ).not.toThrow();
  });

  it.each([
    ['the Lookup owner', LOOKUP_OWNER],
    ['the Core owner', secrets.coreDatabaseUrl],
    ['the PII owner', secrets.piiDatabaseUrl],
    ['the Core reader', secrets.adminCoreDatabaseUrl],
    ['the PII reader', secrets.adminPiiDatabaseUrl],
    ['the Core writer', CORE_WRITER],
    ['the Admin runtime role', secrets.adminDatabaseUrl],
    ['a URL without a user', 'postgres://db.example.test/p_lookup'],
    ['a value that is not a URL', 'not a url'],
  ])('refuses %s as the writer', (_label, url) => {
    expect(() =>
      assertAwsAdminApiSecrets({
        ...secrets,
        adminCoreWriterDatabaseUrl: CORE_WRITER,
        lookupDatabaseOwnerUrl: LOOKUP_OWNER,
        adminLookupWriterDatabaseUrl: url,
      })
    ).toThrow('aws_admin_api_writer_database_url_invalid');
  });
});

describe('the Admin API PII writer URL', () => {
  const WRITER = 'postgres://p_pii_admin_writer:p@db.example.test/p_pii?sslmode=verify-full';
  const LOOKUP_OWNER = 'postgres://p_lookup:p@db.example.test/p_lookup?sslmode=verify-full';
  const LOOKUP_WRITER =
    'postgres://p_lookup_admin_writer:p@db.example.test/p_lookup?sslmode=verify-full';
  const CORE_WRITER = 'postgres://p_core_admin_writer:p@db.example.test/p_core?sslmode=verify-full';
  const all = {
    ...secrets,
    adminCoreWriterDatabaseUrl: CORE_WRITER,
    lookupDatabaseOwnerUrl: LOOKUP_OWNER,
    adminLookupWriterDatabaseUrl: LOOKUP_WRITER,
  };

  it('is used by m5_users alone: every other profile connects with the reader', () => {
    expect(AWS_ADMIN_API_PROFILE_WRITES_PII).toEqual({
      m0: false,
      m0_setup: false,
      m1_settings: false,
      m2_admin: false,
      m3_directory: false,
      m4_clients: false,
      m5_users: true,
      m6_tenants: true,
    });
    expect(
      awsAdminPiiDatabaseUrl(
        { profile: 'm5_users' },
        { adminPiiDatabaseUrl: secrets.adminPiiDatabaseUrl, adminPiiWriterDatabaseUrl: WRITER }
      )
    ).toBe(WRITER);
    expect(() =>
      awsAdminPiiDatabaseUrl(
        { profile: 'm5_users' },
        { adminPiiDatabaseUrl: secrets.adminPiiDatabaseUrl }
      )
    ).toThrow(AWS_ADMIN_API_PII_WRITER_DATABASE_URL_REQUIRED);
    for (const profile of (
      Object.keys(AWS_ADMIN_API_PROFILE_WRITES_PII) as Array<
        keyof typeof AWS_ADMIN_API_PROFILE_WRITES_PII
      >
    ).filter((name) => !AWS_ADMIN_API_PROFILE_WRITES_PII[name])) {
      expect(
        awsAdminPiiDatabaseUrl(
          { profile },
          { adminPiiDatabaseUrl: secrets.adminPiiDatabaseUrl, adminPiiWriterDatabaseUrl: WRITER }
        )
      ).toBe(secrets.adminPiiDatabaseUrl);
      expect(
        awsAdminPiiDatabaseUrl({ profile }, { adminPiiDatabaseUrl: secrets.adminPiiDatabaseUrl })
      ).toBe(secrets.adminPiiDatabaseUrl);
    }
    expect(AWS_ADMIN_API_PII_WRITER_DATABASE_URL_REQUIRED).toBe(
      'aws_admin_api_pii_writer_database_url_required'
    );
  });

  it('accepts its own role', () => {
    expect(() =>
      assertAwsAdminApiSecrets({ ...all, adminPiiWriterDatabaseUrl: WRITER })
    ).not.toThrow();
  });

  it.each([
    ['the PII owner', secrets.piiDatabaseUrl],
    ['the Core owner', secrets.coreDatabaseUrl],
    ['the Lookup owner', LOOKUP_OWNER],
    ['the Core reader', secrets.adminCoreDatabaseUrl],
    ['the PII reader', secrets.adminPiiDatabaseUrl],
    ['the Core writer', CORE_WRITER],
    ['the Lookup writer', LOOKUP_WRITER],
    ['the Admin runtime role', secrets.adminDatabaseUrl],
    ['a URL without a user', 'postgres://db.example.test/p_pii'],
    ['a value that is not a URL', 'not a url'],
  ])('refuses %s as the writer', (_label, url) => {
    expect(() => assertAwsAdminApiSecrets({ ...all, adminPiiWriterDatabaseUrl: url })).toThrow(
      'aws_admin_api_writer_database_url_invalid'
    );
  });
});
