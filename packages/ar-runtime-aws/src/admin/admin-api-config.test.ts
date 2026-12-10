import { describe, expect, it } from 'vitest';
import { assertAwsAdminApiDeployment, normalizeAwsAdminApiConfig } from './admin-api-config';

const valid = { profile: 'm0', mode: 'read_only', origin: 'https://admin.example.test' };
const ISSUER = 'https://tenant-a.example.test';
const secrets = {
  adminDatabaseUrl: 'postgres://u:p@admin.example.test/admin?sslmode=verify-full',
  loggingCursorHmacSecret: 'A'.repeat(43),
};

describe('normalizeAwsAdminApiConfig', () => {
  it('accepts the M0 read-only profile with an HTTPS origin, as a fresh object', () => {
    const input = { ...valid };
    const config = normalizeAwsAdminApiConfig(input);
    expect(config).toEqual(valid);
    expect(config).not.toBe(input);
  });

  it.each([
    ['read_write mode (added when AWS becomes primary)', { ...valid, mode: 'read_write' }],
    ['an unknown mode', { ...valid, mode: 'readonly' }],
    ['an unknown profile', { ...valid, profile: 'm1' }],
    ['a non-string profile', { ...valid, profile: 0 }],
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

  it('accepts adminApi with both secrets', () => {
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

  it('refuses an admin console on the tenant issuer origin', () => {
    expect(() =>
      assertAwsAdminApiDeployment({ ...config, origin: ISSUER }, secrets, ISSUER)
    ).toThrow('aws_admin_api_origin_conflict');
  });

  it('refuses an admin console on the issuer host under another port, and a non-URL issuer', () => {
    const config = { profile: 'm0', mode: 'read_only', origin: 'https://id.example.test:8443' };
    const secrets = { adminDatabaseUrl: 'postgres://x', loggingCursorHmacSecret: 's' };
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
