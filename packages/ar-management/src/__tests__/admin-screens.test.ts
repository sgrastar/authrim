import { describe, it, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const db = {
    query: vi.fn(),
    queryOne: vi.fn(),
    execute: vi.fn(),
    batch: vi.fn(),
  };
  /** The tenant's `login-ui` settings as KV holds them (account pages), or null. */
  const settings = { loginUi: null as string | null };
  /** When set, recording a screen change fails with this error. */
  const audit = { failure: null as Error | null };
  return { db, settings, audit };
});

vi.mock('../admin-operation-audit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../admin-operation-audit')>();
  return {
    ...actual,
    // These contexts carry no signed-in administrator, so nothing real can be recorded.
    recordAdminOperationAudit: vi.fn<typeof actual.recordAdminOperationAudit>(async () => {
      if (mocks.audit.failure) throw mocks.audit.failure;
      return null;
    }),
  };
});

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    createAuthContextFromHono: vi.fn(() => ({ coreAdapter: mocks.db })),
    getLogger: vi.fn(() => ({
      module: vi.fn(() => ({
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
      })),
    })),
    getTenantIdFromContext: vi.fn(() => 'tenant-1'),
  };
});

import {
  adminScreenCreateHandler,
  adminScreenUpdateHandler,
  adminScreensListHandler,
} from '../admin-screens';
import { EDITABLE_DEFAULT_SCREEN_KEYS } from '@authrim/ar-lib-core/types/screens';

type ScreenRow = Record<string, unknown> & {
  id: string;
  tenant_id: string;
  screen_key: string;
  display_name: string;
  screen_kind: string;
  fields_json: string;
  settings_json: string | null;
};

const rows: ScreenRow[] = [];
const expectedLocalizationLanguages = [
  'am',
  'ar',
  'bn',
  'de',
  'en',
  'es',
  'fr',
  'hi',
  'id',
  'it',
  'ja',
  'ko',
  'pl',
  'pt',
  'ru',
  'sw',
  'th',
  'tr',
  'vi',
  'zh-CN',
  'zh-TW',
];
const expectedDefaultAuthFieldNames = [
  'auth.passkey',
  'divider.or',
  'auth.mail_otp',
  'auth.totp',
  'divider.other_accounts',
  'auth.external_idp',
  'divider.directory_password',
  'auth.directory_password',
];

const env = {
  SETTINGS: { get: vi.fn(async () => mocks.settings.loginUi) },
};

function createContext() {
  return {
    env,
    req: {},
    header: vi.fn(),
    json: vi.fn((body: unknown, status?: number) => {
      return new Response(JSON.stringify(body), {
        status: status ?? 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  } as never;
}

function createMutationContext(
  body: Record<string, unknown>,
  id = 'screen-custom',
  headers: Record<string, string> = {}
) {
  return {
    env,
    header: vi.fn(),
    req: {
      json: vi.fn().mockResolvedValue(body),
      param: vi.fn().mockReturnValue(id),
      header: vi.fn((name: string) => headers[name.toLowerCase()]),
    },
    json: vi.fn(
      (payload: unknown, status?: number) =>
        new Response(JSON.stringify(payload), {
          status: status ?? 200,
          headers: { 'content-type': 'application/json' },
        })
    ),
  } as never;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const parsed = await response.json();
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected JSON object');
  }
  return parsed as Record<string, unknown>;
}

beforeEach(() => {
  rows.length = 0;
  mocks.settings.loginUi = null;
  mocks.audit.failure = null;
  mocks.db.query.mockReset();
  mocks.db.queryOne.mockReset();
  mocks.db.execute.mockReset();
  mocks.db.batch.mockReset();
  mocks.db.batch.mockImplementation(
    async (
      statements: Array<{ sql: string; params?: unknown[]; expectedRowsAffected?: number }>
    ) => {
      const results: unknown[] = [];
      for (const statement of statements) {
        const result = (await mocks.db.execute(statement.sql, statement.params)) as
          | { rowsAffected: number }
          | undefined;
        if (
          statement.expectedRowsAffected !== undefined &&
          result?.rowsAffected !== statement.expectedRowsAffected
        ) {
          throw new Error('database_batch_rows_affected_mismatch');
        }
        results.push(result);
      }
      return results;
    }
  );

  mocks.db.queryOne.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM screens') && sql.includes('screen_key = ?')) {
      const tenantId = String(params[0]);
      const screenKey = String(params[1]);
      return rows.find((row) => row.tenant_id === tenantId && row.screen_key === screenKey) ?? null;
    }
    if (sql.includes('FROM screens') && sql.includes('id = ?')) {
      const tenantId = String(params[0]);
      const id = String(params[1]);
      return rows.find((row) => row.tenant_id === tenantId && row.id === id) ?? null;
    }
    return null;
  });

  mocks.db.execute.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('INSERT INTO screens')) {
      rows.push({
        id: String(params[0]),
        tenant_id: String(params[1]),
        screen_key: String(params[2]),
        display_name: String(params[3]),
        description: params[4],
        screen_kind: String(params[5]),
        fields_json: String(params[6]),
        localizations_json: params[7],
        settings_json: typeof params[8] === 'string' ? params[8] : null,
        is_active: params[9],
        is_system: params[10],
        created_at: params[11],
        updated_at: params[12],
      });
    }
    if (sql.includes('UPDATE screens')) {
      if (sql.includes('SET screen_kind')) {
        const screenKind = String(params[0]);
        const tenantId = String(params[2]);
        const id = String(params[3]);
        const row = rows.find((item) => item.tenant_id === tenantId && item.id === id);
        if (row) row.screen_kind = screenKind;
      } else if (sql.includes('SET is_system')) {
        const tenantId = String(params[1]);
        const id = String(params[2]);
        const row = rows.find((item) => item.tenant_id === tenantId && item.id === id);
        if (row) row.is_system = 0;
      } else if (sql.includes('SET fields_json')) {
        const fieldsJson = String(params[0]);
        const tenantId = String(params[2]);
        const id = String(params[3]);
        const row = rows.find((item) => item.tenant_id === tenantId && item.id === id);
        if (row) row.fields_json = fieldsJson;
      } else {
        const localizationsJson = String(params[0]);
        const tenantId = String(params[2]);
        const id = String(params[3]);
        const row = rows.find((item) => item.tenant_id === tenantId && item.id === id);
        if (row) row.localizations_json = localizationsJson;
      }
    }
    return { success: true, rowsAffected: 1 };
  });

  mocks.db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('SELECT * FROM screens')) {
      const tenantId = String(params[0]);
      return rows.filter((row) => row.tenant_id === tenantId);
    }
    return [];
  });
});

describe('admin screens', () => {
  describe('a link part', () => {
    const linkScreen = (link: Record<string, unknown>, kind = 'custom') =>
      adminScreenCreateHandler(
        createMutationContext({
          screen_key: 'step_two',
          display_name: 'Step two',
          screen_kind: kind,
          fields: [
            { field: 'heading.step_two', label: 'More about you', block_type: 'heading' },
            { field: 'link.back', label: 'Back', block_type: 'link', ...link },
          ],
        })
      );
    const savedLink = () => {
      const saved = rows.find((row) => row.screen_key === 'step_two');
      return (JSON.parse(String(saved?.fields_json)) as Array<Record<string, unknown>>)[1];
    };
    it.each([
      [{ link_action: 'next' }, { link_action: 'next' }],
      [
        { link_action: 'back', link_style: 'button' },
        { link_action: 'back', link_style: 'button' },
      ],
      [{ link_action: 'skip' }, { link_action: 'skip' }],
      [
        { link_action: 'exit', link_exit: ' social ' },
        { link_action: 'exit', link_exit: 'social' },
      ],
    ])('leaves the screen by an exit %j, with no URL of its own', async (link, saved) => {
      const response = await linkScreen(link);
      expect(response.status).toBe(201);
      expect(savedLink()).toMatchObject(saved);
      expect(savedLink()).not.toHaveProperty('href');
    });

    it('keeps a text link to a URL as before, with no action or style saved', async () => {
      const response = await linkScreen({ href: 'https://example.com/help', link_style: 'text' });
      expect(response.status).toBe(201);
      expect(savedLink()).toMatchObject({ href: 'https://example.com/help' });
      expect(savedLink()).not.toHaveProperty('link_style');
      expect(savedLink()).not.toHaveProperty('link_action');
    });

    it.each([
      [{ link_action: 'teleport' }, 'link_action must be'],
      [{ link_action: 'next', href: '/help' }, 'has no URL'],
      [{ link_action: 'exit' }, 'link_exit must be'],
      [{ link_action: 'exit', link_exit: 'Social Login' }, 'link_exit must be'],
      [{ link_action: 'exit', link_exit: 'submitted' }, "the screen's own"],
      [{}, 'a link needs'],
      [{ href: '/help', link_style: 'banner' }, 'link_style must be'],
      [{ href: 'javascript:alert(1)' }, 'a link needs'],
    ])('refuses %j', async (link, reason) => {
      const response = await linkScreen(link);
      expect(response.status).toBe(400);
      expect(String((await readJson(response)).error_description)).toContain(reason);
      expect(rows.some((row) => row.screen_key === 'step_two')).toBe(false);
    });

    it('leaves the account page by no exit: it is not a flow', async () => {
      const response = await adminScreenCreateHandler(
        createMutationContext({
          screen_key: 'step_two',
          display_name: 'Account links',
          screen_kind: 'account',
          fields: [{ field: 'link.back', label: 'Back', block_type: 'link', link_action: 'back' }],
        })
      );
      expect(response.status).toBe(400);
      expect(String((await readJson(response)).error_description)).toContain('can only open a URL');
    });
  });

  describe('a consent widget', () => {
    const consentScreen = (extra: Record<string, unknown>, blockType = 'consent_widget') =>
      adminScreenCreateHandler(
        createMutationContext({
          screen_key: 'terms',
          display_name: 'Terms',
          screen_kind: 'consent',
          fields: [
            {
              field: 'consent.terms',
              label: 'Terms',
              block_type: blockType,
              ...extra,
            },
          ],
        })
      );
    const saved = () => {
      const row = rows.find((item) => item.screen_key === 'terms');
      return (JSON.parse(String(row?.fields_json)) as Array<Record<string, unknown>>)[0];
    };

    it('saves how it shows a text unless the Flow step says otherwise', async () => {
      const response = await consentScreen({
        consent_display: 'modal',
        consent_require_scroll: true,
      });
      expect(response.status).toBe(201);
      expect(saved()).toMatchObject({ consent_display: 'modal', consent_require_scroll: true });
    });

    it('saves nothing for the defaults (in place, no scroll requirement)', async () => {
      const response = await consentScreen({ consent_require_scroll: false });
      expect(response.status).toBe(201);
      expect(saved()).not.toHaveProperty('consent_require_scroll');
      expect(saved()).not.toHaveProperty('consent_display');
    });

    it('does not take a list of statements: which are asked is the Flow step’s', async () => {
      const response = await consentScreen({ consent_statements: [{ statement_id: 'tos' }] });
      expect(response.status).toBe(201);
      expect(saved()).not.toHaveProperty('consent_statements');
    });

    it('drops them on any other part', async () => {
      const response = await consentScreen({ consent_display: 'modal' }, 'heading');
      expect(response.status).toBe(201);
      expect(saved()).not.toHaveProperty('consent_display');
    });

    it.each([
      [{ consent_display: 'popup' }, 'inline or modal'],
      [{ consent_require_scroll: 'yes' }, 'must be a boolean'],
    ])('refuses %j', async (extra, reason) => {
      const response = await consentScreen(extra);
      expect(response.status).toBe(400);
      expect(String((await readJson(response)).error_description)).toContain(reason);
      expect(rows.some((row) => row.screen_key === 'terms')).toBe(false);
    });
  });

  it('answers an error when a saved screen cannot be recorded in the audit log', async () => {
    const screen = {
      screen_key: 'staff_details',
      display_name: 'Staff details',
      screen_kind: 'custom',
      fields: [{ field: 'staff_note', label: 'Staff note', type: 'text' }],
    };
    expect((await adminScreenCreateHandler(createMutationContext(screen))).status).toBe(201);

    mocks.audit.failure = new Error('admin_audit_write_failed');
    const response = await adminScreenCreateHandler(
      createMutationContext({ ...screen, screen_key: 'staff_details_two' })
    );
    expect(response.status).toBe(500);
    expect(await readJson(response)).toMatchObject({ error: 'server_error' });
  });

  it('answers "key taken" only when a unique violation left a screen under that key', async () => {
    const screen = {
      screen_key: 'staff_details',
      display_name: 'Staff details',
      screen_kind: 'custom',
      fields: [{ field: 'staff_note', label: 'Staff note', type: 'text' }],
    };
    // A unique violation on a row of the batch that is not the screen's: no screen has the key.
    mocks.db.batch.mockRejectedValueOnce(
      new Error('UNIQUE constraint failed: idempotency_records.id')
    );
    const other = await adminScreenCreateHandler(createMutationContext(screen));
    expect(other.status).toBe(500);

    // Another request stored the key between this one's check and its insert.
    const stored = mocks.db.queryOne.getMockImplementation();
    let reads = 0;
    mocks.db.queryOne.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('screen_key = ?')) return (reads += 1) === 1 ? null : { id: 'other' };
      return (await stored?.(sql, params)) as unknown;
    });
    mocks.db.batch.mockRejectedValueOnce(new Error('UNIQUE constraint failed: screens.screen_key'));
    const taken = await adminScreenCreateHandler(createMutationContext(screen));
    expect(taken.status).toBe(409);
  });

  it('rejects unsupported blocks in Account screens', async () => {
    const response = await adminScreenCreateHandler(
      createMutationContext({
        screen_key: 'unsafe_account',
        display_name: 'Unsafe account',
        screen_kind: 'account',
        fields: [
          {
            field: 'auth.passkey',
            label: 'Unexpected auth action',
            required: false,
            block_type: 'auth_widget',
          },
        ],
      })
    );

    expect(response.status).toBe(400);
    expect(await readJson(response)).toMatchObject({ error: 'invalid_request' });
    expect(mocks.db.execute).not.toHaveBeenCalled();
  });

  it('sanitizes localization fields so they cannot replace widget behavior', async () => {
    const response = await adminScreenCreateHandler(
      createMutationContext({
        screen_key: 'localized_account',
        display_name: 'Localized account',
        screen_kind: 'account',
        fields: [
          {
            field: 'account.profile',
            label: 'Profile',
            required: false,
            block_type: 'account_profile_widget',
            block_id: 'profile-widget',
          },
        ],
        localizations: {
          ja: {
            fields: {
              'profile-widget': {
                label: 'プロフィール',
                block_type: 'account_totp_widget',
                href: 'javascript:alert(1)',
              },
            },
          },
          unsupported: { display_name: 'Ignored' },
        },
      })
    );

    expect(response.status).toBe(201);
    const inserted = rows.find((row) => row.screen_key === 'localized_account');
    const localizations = JSON.parse(String(inserted?.localizations_json)) as Record<
      string,
      Record<string, unknown>
    >;
    expect(localizations).toEqual({
      ja: { fields: { 'profile-widget': { label: 'プロフィール' } } },
    });
  });

  it('prevents updates to built-in screens', async () => {
    rows.push({
      id: 'screen-system',
      tenant_id: 'tenant-1',
      screen_key: 'profile_completion',
      display_name: 'Profile',
      screen_kind: 'profile_completion',
      fields_json: '[]',
      settings_json: '{}',
      is_system: 1,
    });
    const response = await adminScreenUpdateHandler(
      createMutationContext({ display_name: 'Changed' }, 'screen-system')
    );

    expect(response.status).toBe(400);
    expect(mocks.db.execute).not.toHaveBeenCalled();
  });

  it('backfills localized system screens when listing screens', async () => {
    const response = await adminScreensListHandler(createContext());
    expect(response.status).toBe(200);

    const body = await readJson(response);
    const screens = body.screens as Array<Record<string, unknown>>;
    const consent = screens.find((screen) => screen.screen_key === 'consent');
    const screensByKey = new Map(screens.map((screen) => [screen.screen_key, screen]));

    expect(consent).toMatchObject({
      screen_kind: 'consent',
      display_name: 'Consent',
      is_system: 0,
    });
    expect(consent?.settings).toEqual({ canvas_layout: 'narrow' });
    expect(screensByKey.get('code_input')).toMatchObject({
      screen_kind: 'code_input',
      display_name: 'Code input',
      is_system: 0,
    });
    for (const key of ['registration', 'login', 'consent', 'code_input']) {
      expect(screensByKey.get(key)).toMatchObject({ is_system: 0 });
      expect(screensByKey.get(`${key}_template`)).toMatchObject({ is_system: 1 });
    }
    const accountScreens = screens.filter((screen) => screen.screen_kind === 'account');
    expect(accountScreens.filter((screen) => !screen.is_system)).toHaveLength(11);
    expect(accountScreens.filter((screen) => screen.is_system)).toHaveLength(11);
    expect(screensByKey.get('account_overview_template')).toMatchObject({
      is_system: 1,
      display_name: 'Account overview',
    });
    const overviewFields = screensByKey.get('account_overview')?.fields as Array<
      Record<string, unknown>
    >;
    expect(overviewFields).toHaveLength(2);
    expect(
      overviewFields.find((field) => field.block_type === 'account_upgrade_widget')
    ).toMatchObject({ field: 'account.upgrade', order: 5 });
    expect(
      overviewFields.find((field) => field.field === 'heading.account_overview')
    ).toMatchObject({
      field: 'heading.account_overview',
      label: 'Manage your account',
      required: false,
      block_type: 'heading',
      order: 10,
    });
    expect(
      overviewFields.find((field) => field.field === 'heading.account_overview')
    ).not.toHaveProperty('text');
    for (const screenKey of [
      'code_input',
      'consent',
      'login',
      'profile_completion',
      'registration',
    ]) {
      const screen = screensByKey.get(screenKey);
      const localizations = screen?.localizations as Record<string, Record<string, unknown>>;
      expect(Object.keys(localizations).sort()).toEqual(expectedLocalizationLanguages);
      expect(localizations.ja?.display_name).toBeTruthy();
      expect(localizations.en?.display_name).toBeTruthy();
    }
    const registration = screensByKey.get('registration');
    const registrationFields = registration?.fields as Array<Record<string, unknown>>;
    expect(registrationFields.map((field) => field.field)).toEqual([
      'heading.registration',
      'auth.passkey',
      ...expectedDefaultAuthFieldNames.slice(1),
      'auth.switch_link',
    ]);
    const loginFields = screensByKey.get('login')?.fields as Array<Record<string, unknown>>;
    expect(
      registrationFields
        .slice(1)
        .filter((field) => field.block_type !== 'identity_field')
        .map((field) => field.field)
    ).toEqual(
      loginFields
        .slice(1)
        .filter((field) => field.block_type !== 'guest_login_widget')
        .map((field) => field.field)
    );
    expect(registrationFields.find((field) => field.field === 'email')).toBeUndefined();
    expect(
      registrationFields.find((field) => field.field === 'preferred_username')
    ).toBeUndefined();
    expect(registrationFields.find((field) => field.field === 'name')).toBeUndefined();
    expect(registrationFields.find((field) => field.field === 'divider.or')).toMatchObject({
      display_condition: { mode: 'feature_enabled', feature: 'mail_otp' },
    });
    expect(
      registrationFields.find((field) => field.field === 'divider.other_accounts')
    ).toMatchObject({
      display_condition: { mode: 'feature_enabled', feature: 'external_idp' },
    });
    expect(
      registrationFields.find((field) => field.field === 'divider.directory_password')
    ).toMatchObject({
      display_condition: { mode: 'feature_enabled', feature: 'directory_password' },
    });
    const registrationJaFields = (
      registration?.localizations as Record<string, Record<string, unknown>>
    ).ja?.fields as Record<string, Record<string, unknown>>;
    expect(registrationJaFields?.['heading.registration-0']?.label).toBe('アカウントを作成');
    expect(registrationJaFields?.['auth.passkey-1']?.label).toBe('Passkeyでアカウント作成');
    expect(registrationJaFields?.['auth.mail_otp-3']?.label).toBe('認証コードをメール送信');
    expect(registrationJaFields?.['auth.totp-4']?.label).toBe('認証アプリで新規登録');
    const loginJaFields = (
      screensByKey.get('login')?.localizations as Record<string, Record<string, unknown>>
    ).ja?.fields as Record<string, Record<string, unknown>>;
    expect(loginJaFields?.['heading.login-0']?.label).toBe('ログイン');
    expect(loginJaFields?.['auth.passkey-1']?.label).toBe('Passkeyでサインイン');
    const loginZhCn = (
      screensByKey.get('login')?.localizations as Record<string, Record<string, unknown>>
    )['zh-CN']?.fields as Record<string, Record<string, unknown>>;
    expect(loginZhCn?.['auth.mail_otp-3']?.label).toBe('通过电子邮件发送验证码');
    expect(loginZhCn?.['auth.totp-4']?.label).toBe('使用身份验证器应用登录');
    expect(loginZhCn?.['auth.external_idp-6']?.label).toBe('Ext. IdP');
    expect(loginZhCn?.['divider.directory_password-7']?.label).toBe('或');
    const loginAr = (
      screensByKey.get('login')?.localizations as Record<string, Record<string, unknown>>
    ).ar?.fields as Record<string, Record<string, unknown>>;
    expect(loginAr?.['heading.login-0']?.label).toBe('تسجيل الدخول');
    expect(loginAr?.['auth.passkey-1']?.label).toBe('تسجيل الدخول باستخدام مفتاح المرور');
    expect(loginAr?.['divider.directory_password-7']?.label).toBe('أو');
    const codeInputZhCn = (
      screensByKey.get('code_input')?.localizations as Record<string, Record<string, unknown>>
    )['zh-CN']?.fields as Record<string, Record<string, unknown>>;
    expect(codeInputZhCn?.['heading.code_input-0']?.label).toBe('输入验证码');
    expect(codeInputZhCn?.['auth.code_input-1']?.label).toBe('验证码');
    expect(codeInputZhCn?.['auth.code_input-1']?.text).toBe(
      '请输入电子邮件或身份验证器应用中的验证码。'
    );
    expect(rows.map((row) => row.screen_key).sort()).toEqual(
      [
        ...EDITABLE_DEFAULT_SCREEN_KEYS,
        ...EDITABLE_DEFAULT_SCREEN_KEYS.map((key) => `${key}_template`),
        'profile_completion',
      ].sort()
    );
  });

  it('removes the retired account overview description and security link from existing defaults', async () => {
    rows.push({
      id: 'screen-account-overview-default',
      tenant_id: 'tenant-1',
      screen_key: 'account_overview',
      display_name: 'Account overview',
      description: 'Account page introduction and safe navigation guidance.',
      screen_kind: 'account',
      fields_json: JSON.stringify([
        {
          field: 'heading.account_overview',
          label: 'Manage your account',
          required: false,
          block_type: 'heading',
          text: 'Review your profile, sign-in methods, sessions, and consent information.',
          order: 10,
        },
        {
          field: 'link.account_security',
          label: 'Review security settings',
          required: false,
          block_type: 'link',
          href: '#profile',
          order: 20,
        },
      ]),
      localizations_json: JSON.stringify({
        ja: {
          fields: {
            'heading.account_overview-0': {
              label: 'アカウントを管理',
              text: 'Review your profile, sign-in methods, sessions, and consent information.',
            },
            'link.account_security-1': { label: 'セキュリティ設定を確認' },
          },
        },
      }),
      settings_json: JSON.stringify({ canvas_layout: 'wide' }),
      is_active: 1,
      is_system: 1,
    });

    const response = await adminScreensListHandler(createContext());
    const body = await readJson(response);
    const overview = (body.screens as Array<Record<string, unknown>>).find(
      (screen) => screen.screen_key === 'account_overview'
    );
    const fields = overview?.fields as Array<Record<string, unknown>>;
    const jaFields = (overview?.localizations as Record<string, Record<string, unknown>>).ja
      ?.fields as Record<string, Record<string, unknown>>;

    expect(fields).toHaveLength(1);
    expect(fields[0]).toMatchObject({
      field: 'heading.account_overview',
      label: 'Manage your account',
    });
    expect(fields[0]).not.toHaveProperty('text');
    expect(jaFields['heading.account_overview-0']).toEqual({ label: 'アカウントを管理' });
    expect(jaFields).not.toHaveProperty('link.account_security-1');
    expect(overview?.is_system).toBe(0);
  });

  it('preserves email and name fields added to the registration system screen', async () => {
    rows.push({
      id: 'screen-registration-default',
      tenant_id: 'tenant-1',
      screen_key: 'registration',
      display_name: 'Registration',
      description: 'Default registration screen.',
      screen_kind: 'registration',
      fields_json: JSON.stringify([
        {
          field: 'heading.registration',
          label: 'Create your account',
          required: false,
          block_type: 'heading',
          block_id: 'heading-registration',
          order: 0,
        },
        {
          field: 'email',
          label: 'Email',
          required: true,
          block_type: 'identity_field',
          block_id: 'identity-email',
          order: 10,
        },
        {
          field: 'name',
          label: 'Name',
          required: false,
          block_type: 'identity_field',
          block_id: 'identity-name',
          order: 20,
        },
        {
          field: 'auth.passkey',
          label: 'Create Account with Passkey',
          required: false,
          block_type: 'auth_widget',
          block_id: 'auth-passkey',
          auth_method: 'passkey',
          order: 30,
        },
      ]),
      localizations_json: '{}',
      settings_json: '{"canvas_layout":"narrow"}',
      is_active: 1,
      is_system: 1,
      created_at: 0,
      updated_at: 0,
    });

    const response = await adminScreensListHandler(createContext());
    expect(response.status).toBe(200);

    const body = await readJson(response);
    const registration = (body.screens as Array<Record<string, unknown>>).find(
      (screen) => screen.screen_key === 'registration'
    );
    const fields = registration?.fields as Array<Record<string, unknown>>;
    expect(fields.map((field) => field.field)).toEqual([
      'heading.registration',
      'email',
      'name',
      'divider.or',
      'auth.passkey',
      'auth.mail_otp',
      'auth.totp',
      'divider.other_accounts',
      'auth.external_idp',
      'divider.directory_password',
      'auth.directory_password',
    ]);
  });

  it('replaces the name field in the previous uncustomized registration default', async () => {
    const previousDefaultFields = [
      ['heading.registration', 'heading', 0],
      ['auth.passkey', 'auth_widget', 10],
      ['email', 'identity_field', 15],
      ['name', 'identity_field', 17],
      ['divider.or', 'divider', 20],
      ['auth.mail_otp', 'auth_widget', 30],
      ['auth.totp', 'auth_widget', 35],
      ['divider.other_accounts', 'divider', 40],
      ['auth.external_idp', 'auth_widget', 50],
      ['divider.directory_password', 'divider', 55],
      ['auth.directory_password', 'auth_widget', 60],
    ].map(([field, blockType, order]) => ({
      field,
      label: field,
      required: field === 'email',
      block_type: blockType,
      order,
    }));
    rows.push({
      id: 'screen-registration-default',
      tenant_id: 'tenant-1',
      screen_key: 'registration',
      display_name: 'Registration',
      description: 'Default registration screen.',
      screen_kind: 'registration',
      fields_json: JSON.stringify(previousDefaultFields),
      localizations_json: '{}',
      settings_json: '{"canvas_layout":"narrow"}',
      is_active: 1,
      is_system: 1,
      created_at: 0,
      updated_at: 0,
    });

    const response = await adminScreensListHandler(createContext());
    expect(response.status).toBe(200);

    const body = await readJson(response);
    const registration = (body.screens as Array<Record<string, unknown>>).find(
      (screen) => screen.screen_key === 'registration'
    );
    const fields = registration?.fields as Array<Record<string, unknown>>;
    expect(fields.map((field) => field.field)).toEqual([
      'heading.registration',
      'auth.passkey',
      ...expectedDefaultAuthFieldNames.slice(1),
      'auth.switch_link',
    ]);
  });

  it('removes optional email from the uncustomized registration default', async () => {
    const emailOnlyDefaultFields = [
      {
        field: 'heading.registration',
        label: 'Create your account',
        required: false,
        block_type: 'heading',
        order: 0,
      },
      {
        field: 'auth.passkey',
        label: 'Create Account with Passkey',
        required: false,
        block_type: 'auth_widget',
        auth_method: 'passkey',
        order: 10,
      },
      {
        field: 'email',
        label: 'Email',
        required: false,
        block_type: 'identity_field',
        order: 15,
      },
      {
        field: 'divider.or',
        label: 'or',
        required: false,
        block_type: 'divider',
        text: 'or',
        display_condition: { mode: 'feature_enabled', feature: 'mail_otp' },
        order: 20,
      },
      {
        field: 'auth.mail_otp',
        label: 'Send code by email',
        required: false,
        block_type: 'auth_widget',
        auth_method: 'mail_otp',
        order: 30,
      },
      {
        field: 'auth.totp',
        label: 'Create account with authenticator app',
        required: false,
        block_type: 'auth_widget',
        auth_method: 'totp',
        order: 35,
      },
      {
        field: 'divider.other_accounts',
        label: 'Continue with another account',
        required: false,
        block_type: 'divider',
        text: 'Continue with another account',
        display_condition: { mode: 'feature_enabled', feature: 'external_idp' },
        order: 40,
      },
      {
        field: 'auth.external_idp',
        label: 'Ext. IdP',
        required: false,
        block_type: 'auth_widget',
        auth_method: 'external_idp',
        external_idp_show_action_text: false,
        order: 50,
      },
      {
        field: 'divider.directory_password',
        label: 'or',
        required: false,
        block_type: 'divider',
        text: 'or',
        display_condition: { mode: 'feature_enabled', feature: 'directory_password' },
        order: 55,
      },
      {
        field: 'auth.directory_password',
        label: 'Sign in with directory password',
        required: false,
        block_type: 'auth_widget',
        auth_method: 'directory_password',
        order: 60,
      },
    ];
    rows.push({
      id: 'screen-registration-default',
      tenant_id: 'tenant-1',
      screen_key: 'registration',
      display_name: 'Registration',
      description: 'Default registration screen.',
      screen_kind: 'registration',
      fields_json: JSON.stringify(emailOnlyDefaultFields),
      localizations_json: '{}',
      settings_json: '{"canvas_layout":"narrow"}',
      is_active: 1,
      is_system: 1,
      created_at: 0,
      updated_at: 0,
    });

    const response = await adminScreensListHandler(createContext());
    expect(response.status).toBe(200);

    const body = await readJson(response);
    const registration = (body.screens as Array<Record<string, unknown>>).find(
      (screen) => screen.screen_key === 'registration'
    );
    const fields = registration?.fields as Array<Record<string, unknown>>;
    expect(fields.map((field) => field.field)).toEqual([
      'heading.registration',
      'auth.passkey',
      ...expectedDefaultAuthFieldNames.slice(1),
      'auth.switch_link',
    ]);
  });

  it('removes preferred username from the uncustomized registration default', async () => {
    const usernameDefaultFields = [
      ['heading.registration', 'heading', 0],
      ['auth.passkey', 'auth_widget', 10],
      ['email', 'identity_field', 15],
      ['preferred_username', 'identity_field', 17],
      ['divider.or', 'divider', 20],
      ['auth.mail_otp', 'auth_widget', 30],
      ['auth.totp', 'auth_widget', 35],
      ['divider.other_accounts', 'divider', 40],
      ['auth.external_idp', 'auth_widget', 50],
      ['divider.directory_password', 'divider', 55],
      ['auth.directory_password', 'auth_widget', 60],
    ].map(([field, blockType, order]) => ({
      field,
      label: field,
      required: field === 'email',
      block_type: blockType,
      order,
    }));
    rows.push({
      id: 'screen-registration-default',
      tenant_id: 'tenant-1',
      screen_key: 'registration',
      display_name: 'Registration',
      description: 'Default registration screen.',
      screen_kind: 'registration',
      fields_json: JSON.stringify(usernameDefaultFields),
      localizations_json: '{}',
      settings_json: '{"canvas_layout":"narrow"}',
      is_active: 1,
      is_system: 1,
      created_at: 0,
      updated_at: 0,
    });

    const response = await adminScreensListHandler(createContext());
    expect(response.status).toBe(200);

    const body = await readJson(response);
    const registration = (body.screens as Array<Record<string, unknown>>).find(
      (screen) => screen.screen_key === 'registration'
    );
    const fields = registration?.fields as Array<Record<string, unknown>>;
    expect(fields.map((field) => field.field)).toEqual([
      'heading.registration',
      'auth.passkey',
      ...expectedDefaultAuthFieldNames.slice(1),
      'auth.switch_link',
    ]);
  });

  it('migrates only the exact legacy registration default fields', async () => {
    rows.push({
      id: 'screen-registration-default',
      tenant_id: 'tenant-1',
      screen_key: 'registration',
      display_name: 'Registration',
      description: 'Default registration screen.',
      screen_kind: 'registration',
      fields_json: JSON.stringify([
        {
          field: 'auth.passkey',
          label: 'Create Account with Passkey',
          required: false,
          block_type: 'auth_widget',
          auth_method: 'passkey',
          order: 10,
        },
        {
          field: 'auth.totp',
          label: 'Create account with authenticator app',
          required: false,
          block_type: 'auth_widget',
          auth_method: 'totp',
          order: 15,
        },
        {
          field: 'email',
          label: 'Email',
          required: true,
          block_type: 'identity_field',
          order: 20,
        },
        {
          field: 'name',
          label: 'Name',
          required: false,
          block_type: 'identity_field',
          order: 30,
        },
      ]),
      localizations_json: '{}',
      settings_json: '{"canvas_layout":"narrow"}',
      is_active: 1,
      is_system: 1,
      created_at: 0,
      updated_at: 0,
    });

    const response = await adminScreensListHandler(createContext());
    expect(response.status).toBe(200);

    const body = await readJson(response);
    const registration = (body.screens as Array<Record<string, unknown>>).find(
      (screen) => screen.screen_key === 'registration'
    );
    const fields = registration?.fields as Array<Record<string, unknown>>;
    expect(fields.map((field) => field.field)).toEqual([
      'heading.registration',
      'auth.passkey',
      ...expectedDefaultAuthFieldNames.slice(1),
      'auth.switch_link',
    ]);
  });

  it('migrates the code input system screen to the dedicated screen kind', async () => {
    rows.push({
      id: 'screen-code-input-default',
      tenant_id: 'tenant-1',
      screen_key: 'code_input',
      display_name: 'Code input',
      description: 'Default code input screen.',
      screen_kind: 'custom',
      fields_json: JSON.stringify([
        {
          field: 'auth.code_input',
          label: 'Authentication code',
          required: true,
          block_type: 'code_input_widget',
          code_input_mode: 'auto',
          order: 10,
        },
      ]),
      localizations_json: '{}',
      settings_json: '{"canvas_layout":"narrow"}',
      is_active: 1,
      is_system: 1,
      created_at: 0,
      updated_at: 0,
    });

    const response = await adminScreensListHandler(createContext());
    expect(response.status).toBe(200);

    const body = await readJson(response);
    const screens = body.screens as Array<Record<string, unknown>>;
    expect(screens.find((screen) => screen.screen_key === 'code_input')).toMatchObject({
      screen_kind: 'code_input',
    });
    const codeInput = screens.find((screen) => screen.screen_key === 'code_input');
    expect(
      (codeInput?.fields as Array<Record<string, unknown>>).map((field) => field.field)
    ).toEqual(['heading.code_input', 'auth.code_input']);
  });

  it('backfills default login divider display conditions', async () => {
    rows.push({
      id: 'screen-login-default',
      tenant_id: 'tenant-1',
      screen_key: 'login',
      display_name: 'Login',
      description: 'Default login screen.',
      screen_kind: 'login',
      fields_json: JSON.stringify([
        {
          field: 'auth.passkey',
          label: 'Sign in with Passkey',
          required: false,
          block_type: 'auth_widget',
          auth_method: 'passkey',
          order: 10,
        },
        {
          field: 'divider.or',
          label: 'or',
          required: false,
          block_type: 'divider',
          text: 'or',
          order: 20,
        },
        {
          field: 'divider.other_accounts',
          label: 'Continue with another account',
          required: false,
          block_type: 'divider',
          text: 'Continue with another account',
          order: 40,
        },
      ]),
      localizations_json: '{}',
      settings_json: '{"canvas_layout":"narrow"}',
      is_active: 1,
      is_system: 1,
      created_at: 0,
      updated_at: 0,
    });

    const response = await adminScreensListHandler(createContext());
    expect(response.status).toBe(200);

    const body = await readJson(response);
    const screens = body.screens as Array<Record<string, unknown>>;
    const login = screens.find((screen) => screen.screen_key === 'login');
    const fields = login?.fields as Array<Record<string, unknown>>;
    expect(fields.find((field) => field.field === 'divider.or')).toMatchObject({
      display_condition: { mode: 'feature_enabled', feature: 'mail_otp' },
    });
    expect(fields.find((field) => field.field === 'divider.other_accounts')).toMatchObject({
      display_condition: { mode: 'feature_enabled', feature: 'external_idp' },
    });
  });

  it('replaces default English strings in existing system screen localizations', async () => {
    rows.push({
      id: 'screen-login-default',
      tenant_id: 'tenant-1',
      screen_key: 'login',
      display_name: 'Login',
      description: 'Default login screen.',
      screen_kind: 'login',
      fields_json: JSON.stringify([
        {
          field: 'auth.passkey',
          label: 'Sign in with Passkey',
          required: false,
          block_type: 'auth_widget',
          auth_method: 'passkey',
          order: 10,
        },
      ]),
      localizations_json: JSON.stringify({
        ja: {
          display_name: 'Login',
          fields: {
            'auth.passkey-0': {
              label: 'Sign in with Passkey',
            },
          },
        },
        'zh-CN': {
          display_name: 'Login',
          fields: {
            'auth.passkey-0': {
              label: 'Passkeyでサインイン',
            },
          },
        },
      }),
      settings_json: '{"canvas_layout":"narrow"}',
      is_active: 1,
      is_system: 1,
      created_at: 0,
      updated_at: 0,
    });

    const response = await adminScreensListHandler(createContext());
    expect(response.status).toBe(200);

    const body = await readJson(response);
    const screens = body.screens as Array<Record<string, unknown>>;
    const login = screens.find((screen) => screen.screen_key === 'login');
    const ja = (login?.localizations as Record<string, Record<string, unknown>>).ja;
    expect(ja.display_name).toBe('ログイン');
    expect((ja.fields as Record<string, Record<string, unknown>>)['auth.passkey-1'].label).toBe(
      'Passkeyでサインイン'
    );
    const zhCn = (login?.localizations as Record<string, Record<string, unknown>>)['zh-CN'];
    expect(zhCn.display_name).toBe('登录');
    expect((zhCn.fields as Record<string, Record<string, unknown>>)['auth.passkey-1'].label).toBe(
      '使用 Passkey 登录'
    );
  });
});
