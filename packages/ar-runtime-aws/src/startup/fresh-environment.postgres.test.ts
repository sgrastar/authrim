// A fresh environment end to end on a real PostgreSQL 17 over TLS (gated like the maintenance
// tests): the maintenance initialise code path migrates empty Admin, Core, PII and state databases
// with the Admin runtime role under the `setup` grant and the two readers (no fixture rows), the
// maintenance `issue-admin-setup` action issues a token, and the real fresh loader and admin host
// serve the first administrator's enrolment with a software passkey, sign-in, the session check
// and sign-out. `close-admin-setup` then withdraws the setup grant.
//
// The maintenance handler's `initialize` cannot run without a restore fixture today, so this test
// drives initializeMaintenanceDatabases directly (what the handler calls).
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { expect, it } from 'vitest';
import { createSoftwarePasskey } from '../__tests__/software-passkey';
import { createAwsSamlRuntime } from '../http-runtime';
import { closeAdminSetup, issueAdminSetup } from '../maintenance/admin-setup';
import {
  DATABASE_FAMILIES,
  createMaintenanceSqlClient,
  initializeMaintenanceDatabases,
  loadMaintenanceMigrations,
  withMaintenanceLock,
  type MaintenanceDatabase,
  type MaintenanceReaderRole,
  type MaintenanceSqlClient,
} from '../maintenance/database';
import { loadAwsFreshEnvironment } from './load-fresh-environment';
import { dropTestDatabase } from '../__tests__/postgres-test-database';

const databaseUrl = process.env.AUTHRIM_AWS_MAINTENANCE_TEST_DATABASE_URL;
const postgresIt = databaseUrl ? it : it.skip;
const ADMIN = 'https://admin.example.test';
const SOURCE_IP = '203.0.113.9';

postgresIt(
  'enrols, signs in and closes setup in a fresh environment on PostgreSQL',
  { timeout: 180_000 },
  async () => {
    if (!databaseUrl) throw new Error('maintenance_test_database_missing');
    const source = new URL(databaseUrl);
    if (
      !['localhost', '127.0.0.1', '[::1]'].includes(source.hostname) ||
      source.searchParams.get('sslmode') !== 'verify-full'
    )
      throw new Error('maintenance_test_requires_local_tls');
    const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
    const initializationId = randomUUID();
    const administrator = `fresh_admin_${suffix}`;
    const password = 'a'.repeat(43);
    const adminUrl = new URL(source);
    adminUrl.username = administrator;
    adminUrl.password = password;
    const families = [...DATABASE_FAMILIES, 'admin'] as const;
    const targets = Object.fromEntries(
      families.map((family) => {
        const name = `fresh_${suffix}_${family}`;
        const url = new URL(source);
        url.pathname = `/${name}`;
        url.username = name;
        url.password = password;
        return [family, { name, user: name, password, connectionString: url.toString() }];
      })
    ) as Record<(typeof families)[number], MaintenanceDatabase>;
    const runtimeUser = `${targets.admin.name}_runtime`;
    const runtimeUrl = new URL(targets.admin.connectionString);
    runtimeUrl.username = runtimeUser;
    runtimeUrl.password = 'r'.repeat(43);
    const readers = Object.fromEntries(
      (['core', 'pii'] as const).map((family) => {
        const url = new URL(targets[family].connectionString);
        url.username = `${targets[family].name}_reader`;
        url.password = (family === 'core' ? 'c' : 'p').repeat(43);
        return [
          family,
          { user: url.username, password: url.password, connectionString: url.toString() },
        ];
      })
    ) as Record<'core' | 'pii', MaintenanceReaderRole>;
    const superuser = new Client({ connectionString: source.toString() });
    await superuser.connect();
    let administratorCreated = false;
    let loaded: Awaited<ReturnType<typeof loadAwsFreshEnvironment>> | undefined;
    const asOwner = async <T>(run: (client: MaintenanceSqlClient) => Promise<T>) => {
      const client = createMaintenanceSqlClient(targets.admin.connectionString);
      await client.connect();
      try {
        return await run(client);
      } finally {
        await client.end();
      }
    };
    try {
      await superuser.query(
        `CREATE ROLE "${administrator}" LOGIN PASSWORD '${password}' NOSUPERUSER CREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS`
      );
      administratorCreated = true;
      const migrations = Object.fromEntries(
        await Promise.all(
          families.map(async (family) => [
            family,
            await loadMaintenanceMigrations(
              family,
              family === 'state'
                ? new URL('../', import.meta.url)
                : new URL('../../../../', import.meta.url)
            ),
          ])
        )
      ) as Parameters<typeof initializeMaintenanceDatabases>[0]['migrations'];
      await withMaintenanceLock(adminUrl.toString(), initializationId, (master) =>
        initializeMaintenanceDatabases({
          master,
          initializationId,
          databases: targets,
          migrations,
          adminRuntime: {
            user: runtimeUser,
            password: 'r'.repeat(43),
            connectionString: runtimeUrl.toString(),
            profile: 'setup',
          },
          adminReaders: readers,
        })
      );
      const issued = await asOwner((owner) =>
        issueAdminSetup(owner, { email: 'first@example.test', ttlSeconds: 600 })
      );

      loaded = await loadAwsFreshEnvironment({
        environmentName: 'fresh-postgres-test',
        adminApi: {
          config: { profile: 'm0_setup', mode: 'read_only', origin: ADMIN },
          adminDatabaseUrl: runtimeUrl.toString(),
          adminCoreDatabaseUrl: readers.core.connectionString,
          adminPiiDatabaseUrl: readers.pii.connectionString,
          loggingCursorHmacSecret: 'C'.repeat(43),
        },
        state: { connectionString: targets.state.connectionString },
        lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
        ingress: { originVerifySecret: 'V'.repeat(43) },
      });
      const { app } = createAwsSamlRuntime({ tenants: [], platformAdmin: loaded.platformAdmin });
      const send = async (path: string, body?: unknown, cookie?: string) => {
        // As CloudFront forwards it: the origin-verify header and the viewer address.
        const headers: Record<string, string> = {
          accept: 'application/json',
          'x-authrim-origin-verify': 'V'.repeat(43),
          'cloudfront-viewer-address': `${SOURCE_IP}:46532`,
        };
        if (body !== undefined) {
          headers.origin = ADMIN;
          headers['content-type'] = 'application/json';
        }
        if (cookie) headers.cookie = cookie;
        const response = await app.fetch(
          new Request(`${ADMIN}${path}`, {
            method: body === undefined ? 'GET' : 'POST',
            headers,
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
          { requestContext: { http: { sourceIp: '130.176.0.1' } } }
        );
        const text = await response.text();
        return {
          status: response.status,
          body: (text ? JSON.parse(text) : {}) as Record<string, unknown>,
          cookie: response.headers.get('set-cookie'),
        };
      };

      expect(await send('/health/ready')).toMatchObject({ status: 200, body: { status: 'ready' } });
      expect(await send('/api/admin/setup-token/verify', { token: issued.token })).toMatchObject({
        status: 200,
        body: { valid: true, user: { id: issued.adminUserId } },
      });
      const passkey = await createSoftwarePasskey(ADMIN);
      const options = await send('/api/admin/setup-token/passkey/options', {
        token: issued.token,
        rp_id: 'admin.example.test',
      });
      expect(options.status).toBe(200);
      const registration = options.body.options as { challenge: string; user: { id: string } };
      expect(
        await send('/api/admin/setup-token/passkey/complete', {
          token: issued.token,
          challenge_id: options.body.challenge_id,
          passkey_response: await passkey.register(registration.challenge),
          origin: ADMIN,
        })
      ).toMatchObject({ status: 200, body: { success: true } });

      // The token is spent and setup is closed: replaying it is refused at the host.
      expect(await send('/api/admin/setup-token/verify', { token: issued.token })).toMatchObject({
        status: 404,
        body: { error: 'not_found' },
      });
      const token = await asOwner((owner) =>
        owner.query<{ status: string }>('SELECT status FROM admin_setup_tokens WHERE id = $1', [
          issued.token,
        ])
      );
      expect(token.rows).toEqual([{ status: 'used' }]);

      const signIn = await send('/api/admin/auth/passkey/options', {});
      expect(signIn.status).toBe(200);
      const verified = await send('/api/admin/auth/passkey/verify', {
        challengeId: signIn.body.challengeId,
        credential: await passkey.assert(
          (signIn.body.options as { challenge: string }).challenge,
          registration.user.id
        ),
      });
      expect(verified).toMatchObject({
        status: 200,
        body: { verified: true, userId: issued.adminUserId },
      });
      const cookie = /authrim_admin_session=[^;]+/u.exec(verified.cookie ?? '')?.[0];
      expect(cookie).toBeDefined();
      const session = await send('/api/admin/me/session', undefined, cookie);
      expect(session.status).toBe(200);
      expect(JSON.stringify(session.body)).toContain(issued.adminUserId);
      expect(JSON.stringify(session.body)).toContain('ar_super_admin');

      // close-admin-setup (as the owner) withdraws the setup grant.
      expect(await asOwner((owner) => closeAdminSetup(owner, runtimeUser, 'setup'))).toMatchObject({
        status: 'admin-setup-closed',
        runtimeProfile: 'read_only',
      });
      expect(
        await send('/api/admin/setup-token/passkey/options', {
          token: issued.token,
          rp_id: 'admin.example.test',
        })
      ).toMatchObject({ status: 404, body: { error: 'not_found' } });
      const runtime = createMaintenanceSqlClient(runtimeUrl.toString());
      await runtime.connect();
      try {
        for (const sql of [
          "UPDATE admin_setup_tokens SET status = 'used', used_at = 1, used_ip = 'x'",
          `INSERT INTO admin_credentials (
             id, admin_user_id, factor_role, status, credential_id, public_key, created_at, updated_at
           ) VALUES ('p9', '${issued.adminUserId}', 'primary_passkey', 'active', 'cred-9', 'key', 1, 1)`,
          'UPDATE admin_users SET passkey_setup_completed = 1, updated_at = 1',
        ])
          await expect(runtime.query(sql), sql).rejects.toThrow(/permission denied/u);
      } finally {
        await runtime.end();
      }

      // Sign-in writes stay under read_only: the session still answers, and sign-out works.
      expect((await send('/api/admin/me/session', undefined, cookie)).status).toBe(200);
      expect((await send('/api/admin/logout', {}, cookie)).status).toBe(200);
      expect((await send('/api/admin/me/session', undefined, cookie)).status).toBe(401);
    } finally {
      await loaded?.close();
      // All names above were generated by this test; no other database is touched.
      for (const target of Object.values(targets)) {
        await dropTestDatabase(superuser, target.name, { ifExists: true });
        await superuser.query(`DROP ROLE IF EXISTS "${target.user}"`);
      }
      await superuser.query(`DROP ROLE IF EXISTS "${runtimeUser}"`);
      for (const reader of Object.values(readers))
        await superuser.query(`DROP ROLE IF EXISTS "${reader.user}"`);
      if (administratorCreated) await superuser.query(`DROP ROLE "${administrator}"`);
      await superuser.end();
    }
  }
);
