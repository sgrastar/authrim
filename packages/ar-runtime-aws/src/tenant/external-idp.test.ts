import type { Env, ExternalIdpHttpPort } from '@authrim/ar-lib-core';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { createAwsExternalIdpOverlay, pruneExternalSignInStates } from './external-idp';

describe('external sign-in states past their use', () => {
  it('removes the expired and the long consumed, and keeps the rest', async () => {
    const core = openSqlite();
    const streams = resolve(__dirname, '../../../../migrations/core/d1/');
    for (const sql of readCurrentStreamSql(streams)) core.exec(sql);
    const now = 10_000_000;
    core.exec('PRAGMA foreign_keys = OFF');
    const add = core.prepare(
      `INSERT INTO external_idp_auth_states
         (id, tenant_id, provider_id, state, redirect_uri, expires_at, created_at, consumed_at)
       VALUES (?, 'default', 'provider-1', ?, 'https://id.example.test/', ?, 1, ?)`
    );
    add.run('waiting', 's1', now + 1, null);
    add.run('expired', 's2', now - 1, null);
    add.run('just-consumed', 's3', now + 1, now - 1);
    add.run('long-consumed', 's4', now + 1, now - 3_600_001);
    expect(await pruneExternalSignInStates(sqliteAdapter(core), now)).toBe(2);
    expect(core.prepare('SELECT id FROM external_idp_auth_states ORDER BY id').all()).toEqual([
      { id: 'just-consumed' },
      { id: 'waiting' },
    ]);
  });
});

describe('the Env external sign-in runs with', () => {
  it('takes the writers and leaves the key out where the tenant has none', async () => {
    const provisioner = {} as NonNullable<Env['EXTERNAL_IDP_ACCOUNT_PROVISIONER']>;
    const http = {} as ExternalIdpHttpPort;
    const overlay = createAwsExternalIdpOverlay({
      writerEnv: (env) => ({ ...env, ISSUER_URL: 'writer' }),
      provisioner,
      http,
    });
    const env = await overlay.getExternalIdpEnv({ DEFAULT_TENANT_ID: 'default' } as Env);
    expect(env.ISSUER_URL).toBe('writer');
    expect(env.EXTERNAL_IDP_ACCOUNT_PROVISIONER).toBe(provisioner);
    expect(env.EXTERNAL_IDP_HTTP_PORT).toBe(http);
    expect(env.RP_TOKEN_ENCRYPTION_KEY).toBeUndefined();
    expect(env.EMAIL_DOMAIN_HASH_SECRET).toBeUndefined();
  });
});
