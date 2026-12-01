import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isRegisteredClientOrigin, isRpBrowserEndpoint } from '../registered-client-origin';

describe('registered client origins', () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE oauth_clients (client_id TEXT, tenant_id TEXT, enabled INTEGER, redirect_uris TEXT, webauthn_related_origins TEXT);
      CREATE TABLE web_origin_registry (client_id TEXT, tenant_id TEXT, origin TEXT, is_active INTEGER, cors_allowed INTEGER);`);
  });
  afterEach(() => db.close());
  const allowed = (origin: string, tenant = 'a') =>
    isRegisteredClientOrigin(
      {
        async query<T>(sql: string, params: unknown[] = []) {
          return db.prepare(sql).all(...(params as SQLInputValue[])) as T[];
        },
      },
      tenant,
      origin
    );
  const client = (uri: string, tenant = 'a', enabled = 1) =>
    db
      .prepare(
        'INSERT INTO oauth_clients (client_id,tenant_id,enabled,redirect_uris) VALUES (?, ?, ?, ?)'
      )
      .run(tenant, tenant, enabled, JSON.stringify([uri]));

  it('uses exact URL origins including scheme and port, normalizing callback hostnames', async () => {
    client('https://APP.example:8443/callback.html');
    expect(await allowed('https://app.example:8443')).toBe(true);
    for (const origin of [
      'https://app.example',
      'http://app.example:8443',
      'https://app.example.evil:8443',
      'https://sub.app.example:8443',
      'null',
      'https://app.example:8443/path',
    ])
      expect(await allowed(origin)).toBe(false);
  });
  it('never uses another tenant or a disabled client and observes a later disable immediately', async () => {
    client('https://app.example/callback');
    expect(await allowed('https://app.example', 'b')).toBe(false);
    expect(await allowed('https://app.example')).toBe(true);
    db.exec('UPDATE oauth_clients SET enabled = 0');
    expect(await allowed('https://app.example')).toBe(false);
  });
  it('checks only the requested RP when WebAuthn binds an origin to a client', async () => {
    client('https://app.example/callback');
    db.prepare(
      'INSERT INTO oauth_clients (client_id,tenant_id,enabled,redirect_uris) VALUES (?, ?, ?, ?)'
    ).run('other-rp', 'a', 1, '["https://other.example/callback"]');
    const adapter = {
      async query<T>(sql: string, params: unknown[] = []) {
        return db.prepare(sql).all(...(params as SQLInputValue[])) as T[];
      },
    };
    expect(await isRegisteredClientOrigin(adapter, 'a', 'https://app.example', 'a')).toBe(true);
    expect(await isRegisteredClientOrigin(adapter, 'a', 'https://other.example', 'a')).toBe(false);
    db.exec("UPDATE oauth_clients SET redirect_uris='[]' WHERE client_id='a'");
    expect(await isRegisteredClientOrigin(adapter, 'a', 'https://app.example', 'a')).toBe(false);
  });
  it('honors an explicit registry refusal for a callback and an explicit registry permission', async () => {
    client('https://app.example/callback');
    db.exec("INSERT INTO web_origin_registry VALUES ('a', 'a', 'https://app.example', 1, 0)");
    expect(await allowed('https://app.example')).toBe(false);
    db.exec('UPDATE web_origin_registry SET cors_allowed = 1');
    expect(await allowed('https://app.example')).toBe(true);
  });
  it('ignores malformed callbacks and native schemes', async () => {
    client('com.example.app:/callback');
    db.exec(
      "INSERT INTO oauth_clients (client_id,tenant_id,enabled,redirect_uris) VALUES ('bad', 'a', 1, 'bad-json')"
    );
    expect(await allowed('https://app.example')).toBe(false);
  });
  it('admits an opted-in related origin, with live disable and explicit registry refusal', async () => {
    client('https://callback.example/callback');
    db.prepare('UPDATE oauth_clients SET webauthn_related_origins=?').run('["https://rp.example"]');
    expect(await allowed('https://rp.example')).toBe(true);
    expect(await allowed('https://rp.example', 'b')).toBe(false);
    db.exec("INSERT INTO web_origin_registry VALUES ('a', 'a', 'https://rp.example', 1, 0)");
    expect(await allowed('https://rp.example')).toBe(false);
    db.exec('DELETE FROM web_origin_registry; UPDATE oauth_clients SET enabled=0');
    expect(await allowed('https://rp.example')).toBe(false);
    db.exec('UPDATE oauth_clients SET enabled=1,webauthn_related_origins=NULL');
    expect(await allowed('https://rp.example')).toBe(false);
  });
  it('limits automatic trust to browser protocol endpoints', () => {
    for (const path of [
      '/token',
      '/userinfo',
      '/.well-known/openid-configuration',
      '/api/v1/login/interactions/start',
      '/api/auth/email-codes/send',
    ])
      expect(isRpBrowserEndpoint(path)).toBe(true);
    for (const path of [
      '/api/admin/clients',
      '/api/account/passkeys',
      '/api/v1/login/interactions-evil',
      '/api/flow/start',
    ])
      expect(isRpBrowserEndpoint(path)).toBe(false);
  });
});
