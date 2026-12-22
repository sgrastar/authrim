import {
  listMigrationsAfterFreshBaseline,
  readRenderedMigrationSql,
} from '../../../../test/helpers/migration-source.mjs';

// @ts-expect-error node:sqlite is available in the required runtime but this package omits Node types.
import { DatabaseSync as SqliteDatabase } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter, Env } from '@authrim/ar-lib-core';
import { AdminNoticeRepository, encryptValue } from '@authrim/ar-lib-core';

interface Statement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes: number | bigint };
}
interface Database {
  exec(sql: string): void;
  prepare(sql: string): Statement;
}
// The package has no Node types, so the driver is typed by the little these tests use.
const DatabaseSync = SqliteDatabase as unknown as new (path: string) => Database;

const mocks = vi.hoisted(() => {
  const emails: Array<{ to: string; subject: string; owner: unknown }> = [];
  const state: { emailResult: string; emailThrows: boolean } = {
    emailResult: 'delivered',
    emailThrows: false,
  };
  return { emails, state };
});

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    produceNotificationDelivery: vi.fn(
      async (
        _env: unknown,
        input: { owner: unknown; payload: { to: string; subject: string } }
      ) => {
        if (mocks.state.emailThrows)
          throw new Error('notification_delivery_provider_order_unavailable');
        mocks.emails.push({
          to: input.payload.to,
          subject: input.payload.subject,
          owner: input.owner,
        });
        return { reference: 'r', bindingRef: 'b', delivery: mocks.state.emailResult };
      }
    ),
  };
});

import {
  MAX_ATTEMPTS,
  isSlackWebhookUrl,
  planNoticeDeliveries,
  processScheduledAdminNoticeDelivery,
  sendDueNoticeDeliveries,
} from '../admin-notice-delivery';
import { purgeHandledAdminNotices } from '../admin-notice-retention';

const ADMIN_MIGRATIONS = new URL('../../../../migrations/admin/d1/', import.meta.url);
const KEY = 'a'.repeat(64);
const SLACK = 'https://hooks.slack.com/services/T000/B000/XXXX';
const NOW = 2_000_000_000_000;

function database(): { db: Database; adapter: DatabaseAdapter } {
  const db = new DatabaseSync(':memory:');
  for (const file of [
    '001_0_5_0_admin_baseline.sql',
    ...listMigrationsAfterFreshBaseline(ADMIN_MIGRATIONS, '0.5.0'),
  ]) {
    db.exec(readRenderedMigrationSql(ADMIN_MIGRATIONS, file));
  }
  const run = (sql: string) => db.prepare(sql);
  const adapter = {
    query: async (sql: string, params: unknown[] = []) => run(sql).all(...params),
    queryOne: async (sql: string, params: unknown[] = []) => run(sql).get(...params) ?? null,
    execute: async (sql: string, params: unknown[] = []) => ({
      rowsAffected: Number(run(sql).run(...params).changes),
      success: true,
    }),
    batch: async (statements: Array<{ sql: string; params?: unknown[] }>) => {
      db.exec('BEGIN');
      try {
        const results = statements.map(({ sql, params = [] }) => ({
          rowsAffected: Number(run(sql).run(...params).changes),
          success: true,
        }));
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as DatabaseAdapter;
  return { db, adapter };
}

function setPref(
  db: Database,
  adminUserId: string,
  emailEnabled: boolean,
  minSeverity: 'critical' | 'high' | 'caution' | 'info'
): void {
  db.prepare(
    `INSERT INTO admin_notice_channels (
       id, record_kind, scope_type, tenant_id, admin_user_id, kind,
       min_severity, enabled, preferences_json, created_at, updated_at
     ) VALUES (?, 'user_preference', NULL, NULL, ?, 'email', ?, ?, ?, 1, 1)
     ON CONFLICT (admin_user_id) WHERE record_kind = 'user_preference'
     DO UPDATE SET
       min_severity = excluded.min_severity,
       enabled = excluded.enabled,
       preferences_json = excluded.preferences_json,
       updated_at = excluded.updated_at`
  ).run(
    `pref:${adminUserId}`,
    adminUserId,
    minSeverity,
    emailEnabled ? 1 : 0,
    JSON.stringify({ email_enabled: emailEnabled, email_min_severity: minSeverity })
  );
}

const env = {
  PII_ENCRYPTION_KEY: KEY,
  ADMIN_UI_URL: 'https://admin.example.com',
} as unknown as Env;

describe('admin notice delivery', () => {
  let db: Database;
  let adapter: DatabaseAdapter;
  let notices: AdminNoticeRepository;

  beforeEach(() => {
    ({ db, adapter } = database());
    notices = new AdminNoticeRepository(adapter);
    mocks.emails.length = 0;
    mocks.state.emailResult = 'delivered';
    mocks.state.emailThrows = false;
    const user = db.prepare(
      `INSERT INTO admin_users (id, tenant_id, email, created_at, updated_at)
       VALUES (?, ?, ?, 1, 1)`
    );
    const role = db.prepare(
      `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id,
         scope_type, scope_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`
    );
    user.run('lead', 'tenant-a', 'lead@a.example');
    role.run('ra-1', 'tenant-a', 'lead', 'role_ar_tenant_admin', 'tenant', 'tenant-a', null);
    user.run('watcher', 'tenant-a', 'watcher@a.example');
    role.run('ra-2', 'tenant-a', 'watcher', 'role_ar_viewer', 'tenant', 'tenant-a', null);
    user.run('expired', 'tenant-a', 'expired@a.example');
    // Lapsed an hour ago (role expiry is in milliseconds, as the auth middleware compares it).
    role.run(
      'ra-3',
      'tenant-a',
      'expired',
      'role_ar_tenant_admin',
      'tenant',
      'tenant-a',
      NOW - 3_600_000
    );
    user.run('other', 'tenant-b', 'other@b.example');
    role.run('ra-4', 'tenant-b', 'other', 'role_ar_tenant_admin', 'tenant', 'tenant-b', null);
    user.run('root', 'default', 'root@example.com');
    role.run('ra-5', 'default', 'root', 'role_ar_super_admin', 'global', null, null);
  });

  async function slackChannel(tenantId: string | null, minSeverity = 'high') {
    const sealed = await encryptValue(SLACK, KEY, 'AES-256-GCM', 1);
    db.prepare(
      `INSERT INTO admin_notice_channels (id, scope_type, tenant_id, kind, name,
         webhook_url_encrypted, webhook_url_hint, min_severity, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 'slack', 'Ops', ?, 'hint', ?, 1, 1, 1)`
    ).run(
      `ch-${tenantId ?? 'platform'}`,
      tenantId ? 'tenant' : 'platform',
      tenantId,
      sealed.encrypted,
      minSeverity
    );
  }

  const targets = (noticeId: string) =>
    (
      db
        .prepare(
          `SELECT channel || ':' || target_id AS t FROM admin_notice_deliveries
            WHERE notice_id = ? ORDER BY t`
        )
        .all(noticeId) as { t: string }[]
    ).map((row) => row.t);

  it('accepts only Slack Incoming Webhook URLs', () => {
    expect(isSlackWebhookUrl(SLACK)).toBe(true);
    for (const url of [
      'http://hooks.slack.com/services/T/B/X',
      'https://hooks.slack.com.evil.example/services/T/B/X',
      'https://hooks.slack.com:8443/services/T/B/X',
      'https://user@hooks.slack.com/services/T/B/X',
      'https://hooks.slack.com/api/x',
      'https://hooks.slack.com/services/T/B/X?redirect=1',
      'not a url',
    ]) {
      expect(isSlackWebhookUrl(url), url).toBe(false);
    }
  });

  it('emails the admins of the audience who hold what it needs and want its severity', async () => {
    await slackChannel('tenant-a');
    await slackChannel(null);
    const tenant = await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'T',
      },
      NOW
    );
    const writers = await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'critical',
        source: 'system',
        category: 'c',
        title: 'W',
        required_permission: 'admin:settings:write',
      },
      NOW
    );
    const platform = await notices.create(
      { scope_type: 'platform', severity: 'critical', source: 'system', category: 'c', title: 'P' },
      NOW
    );
    const personal = await notices.create(
      {
        scope_type: 'admin_user',
        tenant_id: 'tenant-a',
        admin_user_id: 'watcher',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'M',
      },
      NOW
    );
    const quiet = await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'caution',
        source: 'announcement',
        category: 'announcement',
        title: 'Q',
      },
      NOW
    );
    // The watcher wants no email at all.
    setPref(db, 'watcher', false, 'info');

    expect(await planNoticeDeliveries(adapter, NOW + 1)).toMatchObject({ planned: 5 });
    // A platform admin can open any tenant, so hears about it too.
    expect(targets(tenant.id)).toEqual(['email:lead', 'email:root', 'slack:ch-tenant-a']);
    // Behind a permission: the channel has no registering admin who sees it, so no post.
    expect(targets(writers.id)).toEqual(['email:lead', 'email:root']);
    expect(targets(platform.id)).toEqual(['email:root', 'slack:ch-platform']);
    // Personal notices are not posted to a shared channel; the watcher opted out of email.
    expect(targets(personal.id)).toEqual([]);
    // Below the default minimum (high) and the channel's.
    expect(targets(quiet.id)).toEqual([]);
    expect(await planNoticeDeliveries(adapter, NOW + 2)).toMatchObject({ planned: 0 });
  });

  it('plans nothing for notices already closed or too old when first seen', async () => {
    const old = await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'critical',
        source: 'system',
        category: 'c',
        title: 'old',
      },
      NOW - 2 * 24 * 3600 * 1000
    );
    const closed = await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'critical',
        source: 'system',
        category: 'c',
        title: 'closed',
      },
      NOW
    );
    await notices.resolve(closed.id, 'lead', NOW);
    await planNoticeDeliveries(adapter, NOW + 1);
    expect(targets(old.id)).toEqual([]);
    expect(targets(closed.id)).toEqual([]);
  });

  it('sends email through the outbox and Slack to the decrypted webhook', async () => {
    await slackChannel('tenant-a');
    await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: '<b>Down</b>',
      },
      NOW
    );
    await planNoticeDeliveries(adapter, NOW);
    const fetcher = vi.fn(async () => new Response('ok', { status: 200 }));

    expect(await sendDueNoticeDeliveries(env, adapter, NOW + 1, fetcher)).toEqual({ sent: 4 });
    // The viewer never chose, so gets the default (high and above); the lapsed admin nothing.
    expect(mocks.emails.map((email) => email.to).sort()).toEqual([
      'lead@a.example',
      'root@example.com',
      'watcher@a.example',
    ]);
    expect(mocks.emails[0]).toMatchObject({
      subject: '[Authrim] High: <b>Down</b>',
      owner: { owner: 'tenant', tenantId: 'tenant-a' },
    });
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, { body: string }];
    expect(url).toBe(SLACK);
    expect(JSON.parse(init.body)).toEqual({
      text: expect.stringContaining('&lt;b&gt;Down&lt;/b&gt;') as unknown,
    });
    expect(init.body).toContain('https://admin.example.com/admin/integrations/notifications');
    expect(await sendDueNoticeDeliveries(env, adapter, NOW + 2, fetcher)).toEqual({});
  });

  it('retries Slack with backoff, gives up on a refusal, and skips closed notices', async () => {
    await slackChannel('tenant-a');
    setPref(db, 'lead', false, 'info');
    setPref(db, 'watcher', false, 'info');
    setPref(db, 'root', false, 'info');
    const item = await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'x',
      },
      NOW
    );
    await planNoticeDeliveries(adapter, NOW);
    const busy = vi.fn(async () => new Response('', { status: 503 }));
    expect(await sendDueNoticeDeliveries(env, adapter, NOW, busy)).toEqual({ failed: 1 });
    // Not due again for a minute.
    expect(await sendDueNoticeDeliveries(env, adapter, NOW + 30_000, busy)).toEqual({});
    const gone = vi.fn(async () => new Response('', { status: 404 }));
    expect(await sendDueNoticeDeliveries(env, adapter, NOW + 61_000, gone)).toEqual({
      dead_letter: 1,
    });

    const second = await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'y',
      },
      NOW
    );
    await planNoticeDeliveries(adapter, NOW);
    await notices.resolve(second.id, 'lead', NOW);
    expect(await sendDueNoticeDeliveries(env, adapter, NOW + 1, busy)).toEqual({ skipped: 1 });
    expect(item.id).not.toBe(second.id);
  });

  it('stops retrying after the last attempt', async () => {
    setPref(db, 'lead', true, 'info');
    await notices.create(
      {
        scope_type: 'admin_user',
        tenant_id: 'tenant-a',
        admin_user_id: 'lead',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'x',
      },
      NOW
    );
    await planNoticeDeliveries(adapter, NOW);
    db.prepare(`UPDATE admin_notice_deliveries SET attempts = ?`).run(MAX_ATTEMPTS - 1);
    mocks.state.emailThrows = true;
    expect(await sendDueNoticeDeliveries(env, adapter, NOW, vi.fn())).toEqual({ dead_letter: 1 });
  });

  it('keeps retrying, instead of dead-lettering, while the hourly e-mail quota is used up', async () => {
    setPref(db, 'lead', true, 'info');
    await notices.create(
      {
        scope_type: 'admin_user',
        tenant_id: 'tenant-a',
        admin_user_id: 'lead',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'x',
      },
      NOW
    );
    await planNoticeDeliveries(adapter, NOW);
    db.prepare(`UPDATE admin_notice_deliveries SET attempts = ?`).run(MAX_ATTEMPTS - 1);
    const { produceNotificationDelivery, NotificationQuotaExceededError } =
      await import('@authrim/ar-lib-core');
    vi.mocked(produceNotificationDelivery).mockRejectedValueOnce(
      new NotificationQuotaExceededError('tenant')
    );
    expect(await sendDueNoticeDeliveries(env, adapter, NOW, vi.fn())).toEqual({ failed: 1 });
  });

  it('does not email someone who lost the notice’s audience or opted out after planning', async () => {
    await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'critical',
        source: 'announcement',
        category: 'announcement',
        title: 'x',
      },
      NOW
    );
    await planNoticeDeliveries(adapter, NOW);
    db.prepare(`DELETE FROM admin_role_assignments WHERE admin_user_id = 'lead'`).run();
    setPref(db, 'watcher', true, 'critical');
    setPref(db, 'root', false, 'info');
    expect(await sendDueNoticeDeliveries(env, adapter, NOW + 1, vi.fn())).toEqual({
      skipped: 2,
      sent: 1,
    });
    expect(mocks.emails.map((email) => email.to)).toEqual(['watcher@a.example']);
  });

  it('keeps the email expiry of the first attempt on a retry', async () => {
    await notices.create(
      {
        scope_type: 'admin_user',
        tenant_id: 'tenant-a',
        admin_user_id: 'lead',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'x',
      },
      NOW
    );
    await planNoticeDeliveries(adapter, NOW);
    const { produceNotificationDelivery } = await import('@authrim/ar-lib-core');
    const spy = vi.mocked(produceNotificationDelivery);
    spy.mockClear();
    mocks.state.emailThrows = true;
    await sendDueNoticeDeliveries(env, adapter, NOW + 1, vi.fn());
    mocks.state.emailThrows = false;
    await sendDueNoticeDeliveries(env, adapter, NOW + 10 * 60_000, vi.fn());
    const expiries = spy.mock.calls.map(([, input]) => input.expiresAt);
    expect(expiries).toHaveLength(2);
    expect(expiries[0]).toBe(expiries[1]);
    // A day after the delivery was planned it is no longer sent.
    db.prepare(`UPDATE admin_notice_deliveries SET status = 'failed', next_attempt_at = 0`).run();
    expect(await sendDueNoticeDeliveries(env, adapter, NOW + 25 * 3_600_000, vi.fn())).toEqual({
      skipped: 1,
    });
  });

  it('plans a tenant with more admins than one query may take', async () => {
    const user = db.prepare(
      `INSERT INTO admin_users (id, tenant_id, email, created_at, updated_at)
       VALUES (?, 'tenant-a', ?, 1, 1)`
    );
    const role = db.prepare(
      `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id,
         scope_type, scope_id, created_at) VALUES (?, 'tenant-a', ?, 'role_ar_viewer', 'tenant',
         'tenant-a', 1)`
    );
    for (let index = 0; index < 150; index += 1) {
      user.run(`many-${index}`, `many-${index}@a.example`);
      role.run(`ra-many-${index}`, `many-${index}`);
    }
    const item = await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'x',
      },
      NOW
    );
    expect(await planNoticeDeliveries(adapter, NOW)).toMatchObject({ planned: 1, failed: 0 });
    // 150 viewers, the lead, the watcher and the platform admin.
    expect(targets(item.id)).toHaveLength(153);
  });

  it('reaches global viewers of other tenants, and nobody without a sign-in role', async () => {
    const user = db.prepare(
      `INSERT INTO admin_users (id, tenant_id, email, created_at, updated_at)
       VALUES (?, ?, ?, 1, 1)`
    );
    db.prepare(
      `INSERT INTO admin_roles (id, tenant_id, name, display_name, permissions_json,
         hierarchy_level, role_type, is_system, created_at, updated_at)
       VALUES ('role_custom_reader', 'tenant-a', 'custom_reader', 'Reader',
         '["admin:settings:read"]', 1, 'custom', 0, 1, 1)`
    ).run();
    const role = db.prepare(
      `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id,
         scope_type, scope_id, created_at) VALUES (?, ?, ?, ?, ?, ?, 1)`
    );
    user.run('auditor', 'tenant-b', 'auditor@b.example');
    role.run('ra-aud', 'tenant-b', 'auditor', 'role_ar_viewer', 'global', null);
    user.run('custom', 'tenant-a', 'custom@a.example');
    role.run('ra-cus', 'tenant-a', 'custom', 'role_custom_reader', 'tenant', 'tenant-a');
    const item = await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'x',
      },
      NOW
    );
    await planNoticeDeliveries(adapter, NOW);
    // The global viewer of another tenant hears; the custom-role-only admin cannot sign in.
    expect(targets(item.id)).toEqual([
      'email:auditor',
      'email:lead',
      'email:root',
      'email:watcher',
    ]);
  });

  it('leaves the rest of a large plan for the next run', async () => {
    for (const title of ['a', 'b', 'c']) {
      await notices.create(
        {
          scope_type: 'tenant',
          tenant_id: 'tenant-a',
          severity: 'high',
          source: 'announcement',
          category: 'announcement',
          title,
        },
        NOW
      );
    }
    const first = await planNoticeDeliveries(adapter, NOW, undefined, 5);
    expect(first.planned).toBeGreaterThan(0);
    expect(first.planned).toBeLessThan(3);
    const rest = await planNoticeDeliveries(adapter, NOW);
    expect(first.planned + rest.planned).toBe(3);
  });

  it('skips a Slack post whose channel minimum was raised after planning', async () => {
    await slackChannel('tenant-a', 'high');
    setPref(db, 'lead', false, 'info');
    setPref(db, 'watcher', false, 'info');
    setPref(db, 'root', false, 'info');
    await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'x',
      },
      NOW
    );
    await planNoticeDeliveries(adapter, NOW);
    db.prepare(
      `UPDATE admin_notice_channels SET min_severity = 'critical' WHERE record_kind = 'channel'`
    ).run();
    expect(await sendDueNoticeDeliveries(env, adapter, NOW + 1, vi.fn())).toEqual({ skipped: 1 });
  });

  it('does not resend nor claim sent an email whose outbox intent conflicts', async () => {
    await notices.create(
      {
        scope_type: 'admin_user',
        tenant_id: 'tenant-a',
        admin_user_id: 'lead',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'x',
      },
      NOW
    );
    await planNoticeDeliveries(adapter, NOW);
    const { produceNotificationDelivery } = await import('@authrim/ar-lib-core');
    vi.mocked(produceNotificationDelivery).mockRejectedValueOnce(
      new Error('notification_intent_idempotency_conflict')
    );
    // Not sent again, and not claimed as sent either.
    expect(await sendDueNoticeDeliveries(env, adapter, NOW + 1, vi.fn())).toEqual({ skipped: 1 });
  });

  it('reaches another tenant only through a global sign-in role, and honours global `*`', async () => {
    const user = db.prepare(
      `INSERT INTO admin_users (id, tenant_id, email, created_at, updated_at)
       VALUES (?, ?, ?, 1, 1)`
    );
    db.prepare(
      `INSERT INTO admin_roles (id, tenant_id, name, display_name, permissions_json,
         hierarchy_level, role_type, is_system, created_at, updated_at)
       VALUES ('role_custom_all', 'tenant-b', 'custom_all', 'All', '["*"]', 1, 'custom', 0, 1, 1)`
    ).run();
    const role = db.prepare(
      `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id,
         scope_type, scope_id, created_at) VALUES (?, 'tenant-b', ?, ?, ?, ?, 1)`
    );
    // A tenant viewer at home with a global custom role: cannot open tenant-a.
    user.run('mixed', 'tenant-b', 'mixed@b.example');
    role.run('ra-m1', 'mixed', 'role_ar_viewer', 'tenant', 'tenant-b');
    role.run('ra-m2', 'mixed', 'role_custom_all', 'global', null);
    // A global viewer with a global `*` role: platform authority without super admin.
    user.run('star', 'tenant-b', 'star@b.example');
    role.run('ra-s1', 'star', 'role_ar_viewer', 'global', null);
    role.run('ra-s2', 'star', 'role_custom_all', 'global', null);
    const tenant = await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 't',
      },
      NOW
    );
    const platform = await notices.create(
      { scope_type: 'platform', severity: 'high', source: 'system', category: 'c', title: 'p' },
      NOW
    );
    await planNoticeDeliveries(adapter, NOW);
    expect(targets(tenant.id)).not.toContain('email:mixed');
    expect(targets(tenant.id)).toContain('email:star');
    // Global `*` is platform authority whichever sign-in role opened the console.
    expect(targets(platform.id)).toEqual(['email:mixed', 'email:root', 'email:star']);
  });

  it('posts a notice behind a permission only to channels whose registering admin sees it', async () => {
    const sealed = await encryptValue(SLACK, KEY, 'AES-256-GCM', 1);
    const channel = db.prepare(
      `INSERT INTO admin_notice_channels (id, scope_type, tenant_id, kind, name,
         webhook_url_encrypted, webhook_url_hint, min_severity, enabled, created_by, created_at,
         updated_at) VALUES (?, 'tenant', 'tenant-a', 'slack', ?, ?, 'hint', 'info', 1, ?, 1, 1)`
    );
    channel.run('ch-lead', 'Lead', sealed.encrypted, 'lead');
    channel.run('ch-watcher', 'Watcher', sealed.encrypted, 'watcher');
    const gated = await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'high',
        source: 'system',
        category: 'c',
        title: 'g',
        required_permission: 'admin:settings:write',
      },
      NOW
    );
    const open = await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'o',
      },
      NOW
    );
    await planNoticeDeliveries(adapter, NOW);
    expect(targets(gated.id).filter((t) => t.startsWith('slack:'))).toEqual(['slack:ch-lead']);
    expect(targets(open.id).filter((t) => t.startsWith('slack:'))).toEqual([
      'slack:ch-lead',
      'slack:ch-watcher',
    ]);
  });

  it('keeps only an error code on a delivery, never a free-form message', async () => {
    await notices.create(
      {
        scope_type: 'admin_user',
        tenant_id: 'tenant-a',
        admin_user_id: 'lead',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'x',
      },
      NOW
    );
    await planNoticeDeliveries(adapter, NOW);
    const { produceNotificationDelivery } = await import('@authrim/ar-lib-core');
    vi.mocked(produceNotificationDelivery).mockRejectedValueOnce(
      new Error('D1_ERROR: no such table: secret_things at offset 12')
    );
    await sendDueNoticeDeliveries(env, adapter, NOW + 1, vi.fn());
    expect(db.prepare('SELECT last_error FROM admin_notice_deliveries').get()).toEqual({
      last_error: 'send_failed',
    });
  });

  it('stops posting a gated notice once the channel’s registering admin loses it', async () => {
    const sealed = await encryptValue(SLACK, KEY, 'AES-256-GCM', 1);
    db.prepare(
      `INSERT INTO admin_notice_channels (id, scope_type, tenant_id, kind, name,
         webhook_url_encrypted, webhook_url_hint, min_severity, enabled, created_by, created_at,
         updated_at) VALUES ('ch-lead', 'tenant', 'tenant-a', 'slack', 'Lead', ?, 'hint', 'info',
         1, 'lead', 1, 1)`
    ).run(sealed.encrypted);
    setPref(db, 'lead', false, 'info');
    setPref(db, 'root', false, 'info');
    await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'high',
        source: 'system',
        category: 'c',
        title: 'g',
        required_permission: 'admin:settings:write',
      },
      NOW
    );
    await planNoticeDeliveries(adapter, NOW);
    db.prepare(`DELETE FROM admin_role_assignments WHERE admin_user_id = 'lead'`).run();
    const fetcher = vi.fn();
    expect(await sendDueNoticeDeliveries(env, adapter, NOW + 1, fetcher)).toEqual({ skipped: 1 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('keeps a network error of a Slack post as a code', async () => {
    await slackChannel('tenant-a', 'info');
    setPref(db, 'lead', false, 'info');
    setPref(db, 'watcher', false, 'info');
    setPref(db, 'root', false, 'info');
    await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'x',
      },
      NOW
    );
    await planNoticeDeliveries(adapter, NOW);
    const fetcher = vi.fn(async () => {
      throw new TypeError('fetch failed: ECONNREFUSED 10.0.0.1');
    });
    await sendDueNoticeDeliveries(env, adapter, NOW + 1, fetcher);
    expect(db.prepare('SELECT status, last_error FROM admin_notice_deliveries').get()).toEqual({
      status: 'failed',
      last_error: 'send_failed',
    });
  });

  it('stops planning mid-notice when deadlineMs expires without marking the notice planned or failed', async () => {
    const user = db.prepare(
      `INSERT INTO admin_users (id, tenant_id, email, created_at, updated_at)
       VALUES (?, 'tenant-a', ?, 1, 1)`
    );
    const role = db.prepare(
      `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id,
         scope_type, scope_id, created_at) VALUES (?, 'tenant-a', ?, 'role_ar_viewer', 'tenant',
         'tenant-a', 1)`
    );
    for (let index = 0; index < 120; index += 1) {
      user.run(`dl-${index}`, `dl-${index}@a.example`);
      role.run(`ra-dl-${index}`, `dl-${index}`);
    }
    const item = await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'large-deadline-notice',
      },
      NOW
    );
    let tickNow = NOW;
    let clockReads = 0;
    const partial = await planNoticeDeliveries(adapter, NOW, undefined, undefined, {
      deadlineMs: NOW + 10,
      clock: () => {
        clockReads += 1;
        if (clockReads >= 5) tickNow = NOW + 20;
        return tickNow;
      },
    });
    expect(partial).toEqual({ planned: 0, deliveries: 0, failed: 0 });
    expect(
      db.prepare('SELECT delivery_planned_at FROM admin_notices WHERE id = ?').get(item.id)
    ).toEqual({ delivery_planned_at: null });

    // Next run completes planning cleanly.
    const completed = await planNoticeDeliveries(adapter, NOW);
    expect(completed.planned).toBe(1);
    expect(completed.failed).toBe(0);
    expect(targets(item.id)).toHaveLength(123);
  });

  it('releases unattempted claimed deliveries without burning attempts when deadlineMs expires mid-batch', async () => {
    for (const title of ['n1', 'n2', 'n3']) {
      await notices.create(
        {
          scope_type: 'admin_user',
          tenant_id: 'tenant-a',
          admin_user_id: 'lead',
          severity: 'high',
          source: 'announcement',
          category: 'announcement',
          title,
        },
        NOW
      );
    }
    await planNoticeDeliveries(adapter, NOW);

    const firstCounts = await sendDueNoticeDeliveries(
      env,
      adapter,
      NOW + 1,
      vi.fn(),
      // Simulate reaching the caller deadline as soon as the first delivery is handed to the outbox.
      () => (mocks.emails.length >= 1 ? NOW + 50 : NOW + 1),
      undefined,
      NOW + 10
    );
    expect(firstCounts).toEqual({ sent: 1 });

    const remainingRows = db
      .prepare(
        `SELECT status, attempts, lease_token, lease_until
           FROM admin_notice_deliveries
          WHERE status = 'queued'
          ORDER BY id`
      )
      .all() as Array<{
      status: string;
      attempts: number;
      lease_token: string | null;
      lease_until: number | null;
    }>;
    expect(remainingRows).toHaveLength(2);
    for (const row of remainingRows) {
      expect(row.attempts).toBe(0);
      expect(row.lease_token).toBeNull();
      expect(row.lease_until).toBeNull();
    }

    // Even after repeated deadline-interrupted runs before send begins, attempts remain 0.
    const expiredBeforeSend = await sendDueNoticeDeliveries(
      env,
      adapter,
      NOW + 60,
      vi.fn(),
      () => NOW + 100,
      undefined,
      NOW + 90
    );
    expect(expiredBeforeSend).toEqual({});
    const stillUnburned = db
      .prepare(`SELECT attempts FROM admin_notice_deliveries WHERE status = 'queued'`)
      .all() as Array<{ attempts: number }>;
    expect(stillUnburned).toEqual([{ attempts: 0 }, { attempts: 0 }]);
  });

  it('aborts a Slack send without calling fetch or burning attempts if deadlineMs expires during pre-send checks', async () => {
    await slackChannel('tenant-a', 'info');
    setPref(db, 'lead', false, 'info');
    setPref(db, 'watcher', false, 'info');
    setPref(db, 'root', false, 'info');
    await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'slack-deadline',
        required_permission: 'admin:settings:write',
      },
      NOW
    );
    // Assign created_by so gated owner view lookup runs before fetch.
    db.prepare(`UPDATE admin_notice_channels SET created_by = 'lead'`).run();
    await planNoticeDeliveries(adapter, NOW);

    let tickNow = NOW + 1;
    let reads = 0;
    const fetcher = vi.fn();
    const counts = await sendDueNoticeDeliveries(
      env,
      adapter,
      NOW + 1,
      fetcher,
      () => {
        reads += 1;
        // Expire right after pre-send DB lookups, before fetcher is invoked.
        if (reads >= 8) tickNow = NOW + 20;
        return tickNow;
      },
      undefined,
      NOW + 10
    );
    expect(counts).toEqual({});
    expect(fetcher).not.toHaveBeenCalled();
    expect(
      db.prepare('SELECT status, attempts, lease_token FROM admin_notice_deliveries').get()
    ).toEqual({
      status: 'queued',
      attempts: 0,
      lease_token: null,
    });
  });

  it('resumes large-audience planning from its saved cursor across runs and reserves time to send due notices', async () => {
    // Queue an already-planned due notice first so we verify it still sends when planning hits its slice budget.
    await notices.create(
      {
        scope_type: 'admin_user',
        tenant_id: 'tenant-a',
        admin_user_id: 'lead',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'already-due',
      },
      NOW
    );
    await planNoticeDeliveries(adapter, NOW);

    // Add 120 viewers (> 3 slices of 40) and a large tenant notice.
    const user = db.prepare(
      `INSERT INTO admin_users (id, tenant_id, email, created_at, updated_at)
       VALUES (?, 'tenant-a', ?, 1, 1)`
    );
    const role = db.prepare(
      `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id,
         scope_type, scope_id, created_at) VALUES (?, 'tenant-a', ?, 'role_ar_viewer', 'tenant',
         'tenant-a', 1)`
    );
    for (let index = 0; index < 120; index += 1) {
      const padded = String(index).padStart(3, '0');
      user.run(`viewer-${padded}`, `viewer-${padded}@a.example`);
      role.run(`ra-viewer-${padded}`, `viewer-${padded}`);
    }
    const large = await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'large-resumable',
      },
      NOW + 1
    );

    // Advance the clock by 2,500 ms on every batch insert into admin_notice_deliveries.
    // With a 15,000 ms total deadline, processScheduledAdminNoticeDelivery gives planning 7,500 ms
    // (enough for 3 slices = 7,500 ms, stopping before slice 4) and reserves 7,500 ms for sending!
    let tickNow = NOW + 2;
    const origBatch = adapter.batch.bind(adapter);
    const timedAdapter = {
      ...adapter,
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(adapter),
      isHealthy: async () => ({ healthy: true }),
      getType: () => 'sqlite',
      close: async () => undefined,
      batch: async (stmts: Array<{ sql: string; params?: unknown[] }>) => {
        const res = await origBatch(stmts);
        tickNow += 2_500;
        return res;
      },
    } as unknown as DatabaseAdapter;
    const scheduledEnv = {
      ...env,
      DB_ADMIN: timedAdapter,
    } as unknown as Env;
    const log = { info: vi.fn(), warn: vi.fn() };

    await processScheduledAdminNoticeDelivery(scheduledEnv, log, NOW + 2, {
      deadlineMs: NOW + 2 + 15_000,
      clock: () => tickNow,
    });

    // 1) Already-due notice WAS sent despite planning hitting its 7.5 s sub-deadline!
    expect(mocks.emails.some((e) => e.subject.includes('already-due'))).toBe(true);

    // 2) The large notice saved a non-null planning cursor and is not yet marked delivery_planned_at.
    expect(
      db.prepare('SELECT delivery_planned_at FROM admin_notices WHERE id = ?').get(large.id)
    ).toEqual({ delivery_planned_at: null });
    const cursorRow = db
      .prepare(
        `SELECT value_json FROM admin_coordination_state
          WHERE scope_id = '__platform__'
            AND namespace = 'scheduled_task_lease'
            AND state_key = ?`
      )
      .get(`notice_plan_cursor:${large.id}`) as { value_json: string } | undefined;
    expect(cursorRow).toBeDefined();
    expect(JSON.parse(cursorRow?.value_json ?? '{}')).toMatchObject({ stage: 'email' });

    // 3) Next planning pass resumes from the saved cursor, finishes the remaining slice, marks
    //    the notice planned, and deletes the cursor row.
    const resumed = await planNoticeDeliveries(adapter, NOW + 20_000);
    expect(resumed).toMatchObject({ planned: 1, failed: 0 });
    expect(targets(large.id)).toHaveLength(123);
    expect(
      db
        .prepare(
          `SELECT value_json FROM admin_coordination_state
            WHERE scope_id = '__platform__'
              AND namespace = 'scheduled_task_lease'
              AND state_key = ?`
        )
        .get(`notice_plan_cursor:${large.id}`)
    ).toBeUndefined();
  });

  it('checkpoints stage=done when the final slice insert crosses deadlineMs so the next run marks planned without re-inserting', async () => {
    await slackChannel('tenant-a', 'info');
    const item = await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'single-slice-slow-insert',
      },
      NOW
    );

    // 1st run: 1 email slice + 1 Slack slice; suppose the Slack batch insert crosses deadlineMs!
    let tickNow = NOW;
    let batchCalls = 0;
    const origBatch = adapter.batch.bind(adapter);
    const slowInsertAdapter: DatabaseAdapter = {
      ...adapter,
      batch: async (stmts: Array<{ sql: string; params?: unknown[] }>) => {
        batchCalls += 1;
        const res = await origBatch(stmts);
        if (batchCalls >= 2) {
          // Cross deadline during the final (Slack) slice insert, before markPlanned runs.
          tickNow = NOW + 50;
        }
        return res;
      },
    };

    const first = await planNoticeDeliveries(slowInsertAdapter, NOW, undefined, undefined, {
      deadlineMs: NOW + 10,
      clock: () => tickNow,
    });
    expect(first).toEqual({ planned: 0, deliveries: 4, failed: 0 });
    expect(
      db.prepare('SELECT delivery_planned_at FROM admin_notices WHERE id = ?').get(item.id)
    ).toEqual({ delivery_planned_at: null });
    const saved = db
      .prepare(
        `SELECT value_json FROM admin_coordination_state
          WHERE scope_id = '__platform__'
            AND namespace = 'scheduled_task_lease'
            AND state_key = ?`
      )
      .get(`notice_plan_cursor:${item.id}`) as { value_json: string } | undefined;
    expect(JSON.parse(saved?.value_json ?? '{}')).toEqual({ stage: 'done', afterId: '' });

    // 2nd run: does NOT call batch() again (batchCalls stays 2) and goes straight to markPlanned!
    tickNow = NOW + 60;
    const second = await planNoticeDeliveries(slowInsertAdapter, NOW + 60, undefined, undefined, {
      deadlineMs: NOW + 70,
      clock: () => tickNow,
    });
    expect(second).toEqual({ planned: 1, deliveries: 0, failed: 0 });
    expect(batchCalls).toBe(2);
    expect(targets(item.id)).toHaveLength(4);
    expect(
      db
        .prepare(
          `SELECT value_json FROM admin_coordination_state
            WHERE scope_id = '__platform__'
              AND namespace = 'scheduled_task_lease'
              AND state_key = ?`
        )
        .get(`notice_plan_cursor:${item.id}`)
    ).toBeUndefined();
  });

  it('passes abortSignal to email delivery under deadlineMs, retries TimeoutError without dead-lettering, and bounds purgeHandledAdminNotices by deadlineMs', async () => {
    setPref(db, 'lead', true, 'info');
    await notices.create(
      {
        scope_type: 'admin_user',
        tenant_id: 'tenant-a',
        admin_user_id: 'lead',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'timed-email',
      },
      NOW
    );
    await planNoticeDeliveries(adapter, NOW);
    db.prepare(`UPDATE admin_notice_deliveries SET attempts = ?`).run(MAX_ATTEMPTS - 1);
    const { produceNotificationDelivery } = await import('@authrim/ar-lib-core');
    let capturedSignal: AbortSignal | undefined;
    vi.mocked(produceNotificationDelivery).mockImplementationOnce(async (_env, input) => {
      capturedSignal = input.abortSignal;
      const timeoutErr = new Error('The operation timed out');
      timeoutErr.name = 'TimeoutError';
      throw timeoutErr;
    });
    const sendResult = await sendDueNoticeDeliveries(
      env,
      adapter,
      NOW + 100,
      vi.fn(),
      () => NOW + 100,
      undefined,
      NOW + 2_500
    );
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    // Even on MAX_ATTEMPTS, email_delivery_timeout remains retryable (`failed`), never `dead_letter`.
    expect(sendResult).toEqual({ failed: 1 });
    const row = db
      .prepare('SELECT status, last_error FROM admin_notice_deliveries LIMIT 1')
      .get() as { status: string; last_error: string };
    expect(row).toEqual({ status: 'failed', last_error: 'email_delivery_timeout' });

    // Likewise, a Slack send shortened by deadlineMs at attempts = MAX_ATTEMPTS - 1 stays retryable (`failed`), never `dead_letter`.
    await slackChannel('tenant-a', 'info');
    setPref(db, 'lead', false, 'info');
    setPref(db, 'watcher', false, 'info');
    setPref(db, 'root', false, 'info');
    const slackNotice = await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'high',
        source: 'announcement',
        category: 'announcement',
        title: 'timed-slack',
      },
      NOW + 200
    );
    await planNoticeDeliveries(adapter, NOW + 200);
    db.prepare(
      `UPDATE admin_notice_deliveries SET attempts = ? WHERE notice_id = ? AND channel = 'slack'`
    ).run(MAX_ATTEMPTS - 1, slackNotice.id);
    const timeoutFetcher = vi.fn(async () => {
      const err = new Error('Slack request timed out');
      err.name = 'TimeoutError';
      throw err;
    });
    const slackSendResult = await sendDueNoticeDeliveries(
      env,
      adapter,
      NOW + 200,
      timeoutFetcher,
      () => NOW + 200,
      undefined,
      NOW + 2_200
    );
    expect(slackSendResult).toEqual({ failed: 1 });
    const slackRow = db
      .prepare(
        `SELECT status, last_error FROM admin_notice_deliveries WHERE notice_id = ? AND channel = 'slack'`
      )
      .get(slackNotice.id) as { status: string; last_error: string };
    expect(slackRow).toEqual({ status: 'failed', last_error: 'slack_delivery_timeout' });

    // Seed 1 old resolved notice (searches[0]) and 1 old expired open notice (searches[1]),
    // and verify deadlineMs stops purgeHandledAdminNotices before searches[1].
    const oldAt = NOW - 120 * 24 * 3600 * 1000;
    const oldResolved = await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'info',
        source: 'system',
        category: 'c',
        title: 'old-resolved',
      },
      oldAt
    );
    await notices.resolve(oldResolved.id, 'lead', oldAt);
    await notices.create(
      {
        scope_type: 'tenant',
        tenant_id: 'tenant-a',
        severity: 'info',
        source: 'system',
        category: 'c',
        title: 'old-expired',
        expires_at: oldAt + 1_000,
      },
      oldAt
    );
    let clockReads = 0;
    const purged1 = await purgeHandledAdminNotices(adapter, 90, NOW, {
      deadlineMs: NOW + 1_000,
      clock: () => {
        clockReads += 1;
        return clockReads === 1 ? NOW : NOW + 1_500;
      },
    });
    expect(purged1.deleted).toBe(1);
    const purged2 = await purgeHandledAdminNotices(adapter, 90, NOW, {
      deadlineMs: NOW + 5_000,
      clock: () => NOW,
    });
    expect(purged2.deleted).toBe(1);
  });
});
